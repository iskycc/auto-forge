package control

import (
	"context"
	"testing"
	"testing/synctest"
	"time"

	"github.com/iskycc/auto-forge/apps/runner-agent/internal/executor"
)

func TestAttemptProcessMetricsSampleAtFiveSecondsThenEveryTwentyFive(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		started := time.Now()
		sampleTimes := make(chan time.Duration, 4)
		tracker := newAttemptProcessMetrics()
		tracker.clockTicks = func() uint64 { return 100 }
		tracker.readUsage = func(identity executor.ProcessIdentity) (executor.ProcessUsage, error) {
			if identity.ProcessID != 42 || identity.StartTimeTicks != 10 {
				t.Errorf("unexpected process %+v", identity)
			}
			sampleTimes <- time.Since(started)
			if len(sampleTimes) == 1 {
				return executor.ProcessUsage{CPUTicks: 250, ResidentBytes: 100 << 20}, nil
			}
			return executor.ProcessUsage{CPUTicks: 6000, ResidentBytes: 300 << 20}, nil
		}
		stop := tracker.start(context.Background(), "a", executor.ProcessObservation{
			Identity:  executor.ProcessIdentity{ProcessID: 42, StartTimeTicks: 10},
			StartedAt: started,
		})
		defer stop()
		time.Sleep(4 * time.Second)
		synctest.Wait()
		if len(sampleTimes) != 0 || tracker.snapshot()[0].State != "waiting" {
			t.Fatal("process sampled before its five-second warmup")
		}
		time.Sleep(time.Second)
		synctest.Wait()
		first := tracker.snapshot()[0]
		if first.SampleCount != 1 || first.AverageCPUPercent == nil || first.AverageResidentBytes == nil ||
			*first.AverageCPUPercent != 50 || *first.AverageResidentBytes != 100<<20 {
			t.Fatalf("unexpected first sample: %+v", first)
		}
		time.Sleep(25 * time.Second)
		synctest.Wait()
		next := tracker.snapshot()[0]
		if len(sampleTimes) != 2 {
			t.Fatalf("expected two samples, got %d", len(sampleTimes))
		}
		if firstAt, secondAt := <-sampleTimes, <-sampleTimes; firstAt != 5*time.Second || secondAt != 30*time.Second {
			t.Fatalf("unexpected sample times: %v and %v", firstAt, secondAt)
		}
		if next.SampleCount != 2 || next.AverageCPUPercent == nil || next.AverageResidentBytes == nil ||
			*next.AverageCPUPercent != 200 || *next.AverageResidentBytes != 200<<20 {
			t.Fatalf("unexpected running average: %+v", next)
		}
		stop()
		time.Sleep(time.Minute)
		synctest.Wait()
		if len(tracker.snapshot()) != 0 || len(sampleTimes) != 0 {
			t.Fatal("a finished process remained in the report or was sampled again")
		}
	})
}

func TestAttemptProcessMetricsResolveContainerOnlyUntilItsProcessStarts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		tracker := newAttemptProcessMetrics()
		tracker.clockTicks = func() uint64 { return 100 }
		process := executor.ProcessIdentity{ProcessID: 51, StartTimeTicks: 10}
		tracker.readUsage = func(identity executor.ProcessIdentity) (executor.ProcessUsage, error) {
			if identity != process {
				t.Errorf("wrong container process: %+v", identity)
			}
			return executor.ProcessUsage{CPUTicks: 600, ResidentBytes: 110 << 20}, nil
		}
		resolveCount := 0
		defer tracker.start(context.Background(), "container", executor.ProcessObservation{
			StartedAt: time.Now(),
			ResolveIdentity: func(context.Context) (executor.ProcessIdentity, error) {
				resolveCount++
				if resolveCount == 1 {
					return executor.ProcessIdentity{}, executor.ErrContainerProcessNotStarted
				}
				return process, nil
			},
		})()
		time.Sleep(5 * time.Second)
		synctest.Wait()
		if report := tracker.snapshot()[0]; report.State != "waiting" || report.ProcessID != 0 {
			t.Fatalf("expected pending container process, got %+v", report)
		}
		time.Sleep(50 * time.Second)
		synctest.Wait()
		if report := tracker.snapshot()[0]; resolveCount != 2 || report.SampleCount != 2 || report.ProcessID != 51 {
			t.Fatalf("expected two kernel samples after process resolution, got %+v", report)
		}
	})
}
