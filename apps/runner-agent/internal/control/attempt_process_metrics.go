package control

import (
	"context"
	"errors"
	"math"
	"sort"
	"sync"
	"time"

	"github.com/iskycc/auto-forge/apps/runner-agent/internal/executor"
)

const (
	firstCaseProcessSample    = 5 * time.Second
	caseProcessSampleInterval = 25 * time.Second
)

type caseProcessReport struct {
	AttemptID            string   `json:"attemptId"`
	ProcessID            int      `json:"processId,omitempty"`
	State                string   `json:"state"`
	SampleCount          int      `json:"sampleCount,omitempty"`
	AverageCPUPercent    *float64 `json:"averageCpuPercent,omitempty"`
	AverageResidentBytes *uint64  `json:"averageResidentBytes,omitempty"`
	SampledAt            string   `json:"sampledAt,omitempty"`
}

type attemptProcessMetrics struct {
	mu         sync.Mutex
	active     map[string]*caseProcessReport
	readUsage  func(executor.ProcessIdentity) (executor.ProcessUsage, error)
	clockTicks func() uint64
}

func newAttemptProcessMetrics() *attemptProcessMetrics {
	return &attemptProcessMetrics{
		active:     make(map[string]*caseProcessReport),
		readUsage:  executor.ReadProcessUsage,
		clockTicks: executor.ProcessClockTicks,
	}
}

func (metrics *attemptProcessMetrics) start(ctx context.Context, attemptID string, process executor.ProcessObservation) func() {
	report := &caseProcessReport{AttemptID: attemptID, ProcessID: process.Identity.ProcessID, State: "waiting"}
	canSample := process.Identity.ProcessID > 0 || process.ResolveIdentity != nil
	if !canSample {
		report.State = "unavailable"
	}
	sampling, cancel := context.WithCancel(ctx)
	metrics.mu.Lock()
	metrics.active[attemptID] = report
	metrics.mu.Unlock()
	if canSample {
		go metrics.collect(sampling, report, process)
	}
	return func() {
		cancel()
		metrics.mu.Lock()
		if metrics.active[attemptID] == report {
			delete(metrics.active, attemptID)
		}
		metrics.mu.Unlock()
	}
}

func (metrics *attemptProcessMetrics) collect(ctx context.Context, report *caseProcessReport, process executor.ProcessObservation) {
	ticksPerSecond := metrics.clockTicks()
	timer := time.NewTimer(time.Until(process.StartedAt.Add(firstCaseProcessSample)))
	defer timer.Stop()
	var sampleCount int
	var averageRSS float64
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		if ctx.Err() != nil {
			return
		}
		if process.ResolveIdentity != nil {
			identity, err := process.ResolveIdentity(ctx)
			if errors.Is(err, executor.ErrContainerProcessNotStarted) {
				timer.Reset(caseProcessSampleInterval)
				continue
			}
			process.Identity = identity
			process.ResolveIdentity = nil
			if identity.ProcessID > 0 {
				started := executor.EstimateProcessStart(identity, time.Now())
				if started.After(process.StartedAt) {
					process.StartedAt = started
					if remaining := time.Until(started.Add(firstCaseProcessSample)); remaining > 0 {
						timer.Reset(remaining)
						continue
					}
				}
			}
		}
		if ctx.Err() != nil {
			return
		}
		identity := process.Identity
		next := caseProcessReport{AttemptID: report.AttemptID, ProcessID: identity.ProcessID, State: "unavailable"}
		if identity.ProcessID == 0 || ticksPerSecond == 0 {
			metrics.mu.Lock()
			*report = next
			metrics.mu.Unlock()
			return
		}
		usage, err := metrics.readUsage(identity)
		now := time.Now()
		if err == nil {
			sampleCount++
			averageRSS += (float64(usage.ResidentBytes) - averageRSS) / float64(sampleCount)
			// The counter is cumulative from process start. Dividing by elapsed
			// wall time gives the time-weighted mean, including the five-second window.
			cpu := math.Min(409600, 100*float64(usage.CPUTicks)/(float64(ticksPerSecond)*now.Sub(process.StartedAt).Seconds()))
			rss := uint64(math.Round(averageRSS))
			next.State = "sampled"
			next.SampleCount = sampleCount
			next.AverageCPUPercent = &cpu
			next.AverageResidentBytes = &rss
			next.SampledAt = now.UTC().Format(time.RFC3339Nano)
		}
		metrics.mu.Lock()
		*report = next
		metrics.mu.Unlock()
		timer.Reset(caseProcessSampleInterval)
	}
}

func (metrics *attemptProcessMetrics) snapshot() []caseProcessReport {
	metrics.mu.Lock()
	reports := make([]caseProcessReport, 0, len(metrics.active))
	for _, report := range metrics.active {
		reports = append(reports, *report)
	}
	metrics.mu.Unlock()
	sort.Slice(reports, func(i, j int) bool { return reports[i].AttemptID < reports[j].AttemptID })
	return reports
}
