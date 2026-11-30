//go:build linux

package executor

import (
	"os"
	"testing"
)

func TestProcessUsageReadsLinuxTicksAndRSS(t *testing.T) {
	fields := make([]string, 22)
	fields[11], fields[12], fields[21] = "200", "25", "64"
	snapshot, err := parseProcessUsage(fields, 4096)
	if err != nil || snapshot.CPUTicks != 225 || snapshot.ResidentBytes != 262144 {
		t.Fatalf("unexpected process counters: %+v, %v", snapshot, err)
	}
}

func TestReadProcessUsageRejectsReusedPID(t *testing.T) {
	identity, err := ReadProcessIdentity(os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	if sample, readErr := ReadProcessUsage(identity); readErr != nil || sample.ResidentBytes == 0 {
		t.Fatalf("cannot sample the live process: %+v, %v", sample, readErr)
	}
	if ProcessClockTicks() == 0 {
		t.Fatal("Linux did not expose a process clock tick frequency")
	}
	identity.StartTimeTicks++
	if _, err := ReadProcessUsage(identity); err == nil {
		t.Fatal("a different process identity was accepted")
	}
}
