//go:build linux

package executor

import (
	"encoding/binary"
	"errors"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

type ProcessUsage struct {
	CPUTicks      uint64
	ResidentBytes uint64
}

// ReadProcessUsage includes all threads in the process and checks the kernel
// start time in the same read so a reused PID cannot supply another process's metrics.
func ReadProcessUsage(expected ProcessIdentity) (ProcessUsage, error) {
	observed, fields, err := readProcessStat(expected.ProcessID)
	if err != nil {
		return ProcessUsage{}, err
	}
	if observed != expected || fields[0] == "Z" || fields[0] == "X" {
		return ProcessUsage{}, errors.New("attempt process no longer exists")
	}
	return parseProcessUsage(fields, uint64(os.Getpagesize()))
}

func parseProcessUsage(fields []string, pageBytes uint64) (ProcessUsage, error) {
	// Field 3 (state) is index zero after readProcessStat removes PID and command.
	if len(fields) <= 21 {
		return ProcessUsage{}, errors.New("process stat omits CPU or resident memory")
	}
	user, userErr := strconv.ParseUint(fields[11], 10, 64)
	system, systemErr := strconv.ParseUint(fields[12], 10, 64)
	pages, memoryErr := strconv.ParseUint(fields[21], 10, 64)
	if userErr != nil || systemErr != nil || memoryErr != nil {
		return ProcessUsage{}, errors.New("process stat has invalid CPU or memory metrics")
	}
	return ProcessUsage{CPUTicks: user + system, ResidentBytes: pages * pageBytes}, nil
}

// EstimateProcessStart uses the kernel boot clock once for a newly discovered
// container PID. The container CLI may have started before the test JVM.
func EstimateProcessStart(identity ProcessIdentity, observedAt time.Time) time.Time {
	ticks := ProcessClockTicks()
	if ticks == 0 {
		return time.Time{}
	}
	raw, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return time.Time{}
	}
	uptime, _, _ := strings.Cut(string(raw), " ")
	seconds, err := strconv.ParseFloat(uptime, 64)
	age := seconds - float64(identity.StartTimeTicks)/float64(ticks)
	if err != nil || age < 0 {
		return time.Time{}
	}
	return observedAt.Add(-time.Duration(age * float64(time.Second)))
}

// Linux exposes the user-space clock frequency in the ELF auxiliary vector.
// Read it once without spawning getconf or assuming a particular kernel tick rate.
var ProcessClockTicks = sync.OnceValue(func() uint64 {
	payload, err := os.ReadFile("/proc/self/auxv")
	if err != nil {
		return 0
	}
	const clockTickTag = 17 // AT_CLKTCK
	wordSize := strconv.IntSize / 8
	readWord := func(word []byte) uint64 {
		if wordSize == 4 {
			return uint64(binary.NativeEndian.Uint32(word))
		}
		return binary.NativeEndian.Uint64(word)
	}
	for ; len(payload) >= 2*wordSize; payload = payload[2*wordSize:] {
		switch readWord(payload) {
		case 0:
			return 0
		case clockTickTag:
			return readWord(payload[wordSize:])
		}
	}
	return 0
})
