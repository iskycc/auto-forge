import { expect, it, vi } from "vitest";
import { runnerCaseProcessReportSchema, runnerHeartbeatInputSchema } from "@autoforge/contracts";
import type { Runner } from "@autoforge/domain";
import { RunnerCaseProcessService } from "../src/runner-case-processes";

const observedAt = "2026-11-30T03:00:00Z";
const runner = { id: "runner", state: "online" } as Runner;
const sample = {
  attemptId: "active",
  state: "sampled",
  processId: 42,
  sampleCount: 1,
  averageCpuPercent: 0,
  averageResidentBytes: 0,
  sampledAt: observedAt,
} as const;

it("keeps live reports separate from heartbeat validity and treats zero as sampled", () => {
  expect(runnerCaseProcessReportSchema.parse([sample])).toEqual([sample]);
  const heartbeat = runnerHeartbeatInputSchema.parse({
    schemaVersion: 1,
    busySlots: 0,
    labels: [],
    maxConcurrency: 2,
    agentVersion: "1.0.0",
    terminalEnabled: false,
    caseProcesses: [sample, sample],
  });
  expect(heartbeat.caseProcesses).toBeUndefined();
});

it("joins only present and authorized active attempts without exposing project IDs", async () => {
  const processes = [
    sample,
    { ...sample, attemptId: "restricted" },
    { ...sample, attemptId: "completed" },
  ];
  const context = {
    batchId: "batch",
    batchName: "Regression",
    caseName: "A test",
    className: "test.A",
    caseType: "testng" as const,
    round: 1,
  };
  const cache = {
    set: vi.fn(async () => {}),
    get: vi.fn<() => Promise<string | null>>(async () => JSON.stringify({ observedAt, processes })),
    delete: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  const caseProcessContexts = vi.fn(async () => [
    { ...context, attemptId: "active", projectId: "allowed" },
    { ...context, attemptId: "restricted", projectId: "another" },
  ]);
  const service = new RunnerCaseProcessService(cache, { caseProcessContexts });
  await service.record(runner.id, { observedAt, processes });
  expect(cache.set).toHaveBeenCalledWith(
    expect.objectContaining({ key: runner.id, ttlMs: 45_000 }),
  );
  expect(await service.read(runner, ["allowed"])).toEqual({
    state: "ready",
    observedAt,
    processes: [{ ...sample, ...context }],
  });
  expect(caseProcessContexts).toHaveBeenCalledWith("runner", ["active", "restricted", "completed"]);
  expect(await service.read({ ...runner, state: "offline" }, undefined)).toEqual({
    state: "offline",
    processes: [],
  });
  cache.get.mockResolvedValueOnce(null);
  expect(await service.read(runner, undefined)).toEqual({
    state: "awaiting-report",
    processes: [],
  });
});
