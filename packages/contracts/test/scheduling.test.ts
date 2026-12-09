import { describe, expect, it } from "vitest";

import {
  createRunBatchInputSchema,
  createSingleCaseRunInputSchema,
  runBatchPreflightResultSchema,
  rerunCaseFromAttemptInputSchema,
  caseLogRerunConfigurationSchema,
} from "../src/scheduling";
import { startPublicSuiteExecutionSchema } from "../src/public-suite-execution";

describe("createRunBatchInputSchema", () => {
  it("defaults a task execution to immediate with no overrides", () => {
    expect(createRunBatchInputSchema.parse({ suiteId: "suite-1" })).toEqual({
      suiteId: "suite-1",
      delaySeconds: 0,
    });
    expect(createRunBatchInputSchema.parse({ suiteId: "suite-1", delaySeconds: 300 })).toEqual({
      suiteId: "suite-1",
      delaySeconds: 300,
    });
    expect(() =>
      createRunBatchInputSchema.parse({ suiteId: "suite-1", delaySeconds: 604_801 }),
    ).toThrow();
    expect(() => createRunBatchInputSchema.parse({ suiteId: "suite-1", retryLimit: 2 })).toThrow();
  });

  it.each([1, 10_000])(
    "accepts the concurrency boundary %i at both execution entries",
    (concurrency) => {
      expect(createRunBatchInputSchema.parse({ suiteId: "suite-1", concurrency }).concurrency).toBe(
        concurrency,
      );
      expect(
        startPublicSuiteExecutionSchema.parse({
          requestKey: "019aa000-0000-7000-8000-000000000001",
          concurrency,
        }).concurrency,
      ).toBe(concurrency);
    },
  );

  it.each([0, -1, 1.5, 10_001, "40", null])("rejects invalid concurrency %j", (concurrency) => {
    expect(createRunBatchInputSchema.safeParse({ suiteId: "suite-1", concurrency }).success).toBe(
      false,
    );
    expect(
      startPublicSuiteExecutionSchema.safeParse({
        requestKey: "019aa000-0000-7000-8000-000000000001",
        concurrency,
      }).success,
    ).toBe(false);
  });

  it("accepts a one-execution environment override while preserving task policy boundaries", () => {
    expect(
      createRunBatchInputSchema.parse({
        suiteId: "locked-task",
        environmentAddresses: [" 10.0.0.99 ", "2001:db8::99"],
      }),
    ).toEqual({
      suiteId: "locked-task",
      delaySeconds: 0,
      environmentAddresses: ["10.0.0.99", "2001:db8::99"],
    });
    for (const environmentAddresses of [
      [],
      ["bad"],
      ["10.0.0.1", "10.0.0.1"],
      Array.from({ length: 129 }, (_, index) => `10.0.0.${index}`),
    ]) {
      expect(
        createRunBatchInputSchema.safeParse({ suiteId: "task", environmentAddresses }).success,
      ).toBe(false);
    }
    expect(
      createRunBatchInputSchema.safeParse({
        suiteId: "task",
        environmentAddresses: ["10.0.0.1"],
        policy: { concurrency: 10 },
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate runners for a single-case shortcut", () => {
    expect(() =>
      createSingleCaseRunInputSchema.parse({
        runnerIds: ["runner-1", "runner-1"],
      }),
    ).toThrow();
  });

  it("rejects single-case queue policies outside the recoverable server bounds", () => {
    expect(() =>
      createSingleCaseRunInputSchema.parse({
        runnerIds: ["runner-1"],
        queueTimeoutMs: 999,
      }),
    ).toThrow();
  });

  it("rejects removed single-case parameter overrides", () => {
    expect(() =>
      createSingleCaseRunInputSchema.parse({
        runnerIds: ["runner-1"],
        parameters: { REGION: "cn" },
      }),
    ).toThrow();
  });

  it("accepts exactly one resource selection mode for a single-case shortcut", () => {
    expect(
      createSingleCaseRunInputSchema.parse({
        runnerGroupId: "group-1",
        adapter: {
          enabled: true,
          suiteName: "Project",
          testName: "Version",
          environmentAddresses: ["10.0.0.1"],
        },
      }),
    ).toMatchObject({
      runnerIds: [],
      runnerGroupId: "group-1",
    });
    for (const resourceSelection of [{}, { runnerIds: ["runner-1"], runnerGroupId: "group-1" }]) {
      expect(() => createSingleCaseRunInputSchema.parse(resourceSelection)).toThrow();
    }
  });

  it("requires and preserves Adapter environment addresses for a single case", () => {
    const parsed = createSingleCaseRunInputSchema.parse({
      runnerIds: ["runner-1"],
      adapter: {
        enabled: true,
        suiteName: "IP Suite",
        testName: "IP Test",
        environmentAddresses: ["10.0.0.21"],
      },
    });
    expect(parsed.adapter.environmentAddresses).toEqual(["10.0.0.21"]);
    expect(() =>
      createSingleCaseRunInputSchema.parse({
        runnerIds: ["runner-1"],
        adapter: {
          enabled: true,
          suiteName: "IP Suite",
          testName: "IP Test",
          environmentAddresses: [],
        },
      }),
    ).toThrow();
  });

  it("defines bounded, addressable preflight blockers", () => {
    expect(
      runBatchPreflightResultSchema.parse({
        ready: false,
        blockers: [
          {
            code: "RUNNER_JAVA_VERSION_UNKNOWN",
            category: "toolchain",
            message: "Runner 未上报 Java 工具链版本。",
            path: ["runnerIds", 0],
            runnerId: "runner-1",
          },
        ],
      }),
    ).toMatchObject({ ready: false, blockers: [{ runnerId: "runner-1" }] });
  });
});

describe("log rerun environment override", () => {
  it("keeps the existing task address length for read-only legacy defaults", () => {
    const environmentIp = "x".repeat(2048);
    expect(caseLogRerunConfigurationSchema.parse({ adapterEnabled: true, environmentIp })).toEqual({
      adapterEnabled: true,
      environmentIp,
    });
  });
  it("accepts an optional single IPv4 or IPv6 address and trims it", () => {
    expect(rerunCaseFromAttemptInputSchema.parse({})).toEqual({});
    expect(rerunCaseFromAttemptInputSchema.parse({ environmentIp: " 10.0.0.99 " })).toEqual({
      environmentIp: "10.0.0.99",
    });
    expect(rerunCaseFromAttemptInputSchema.parse({ environmentIp: "2001:db8::99" })).toEqual({
      environmentIp: "2001:db8::99",
    });
  });
  it.each(["", "10.0.0.999", "node.example", "10.0.0.1,10.0.0.2", "http://10.0.0.1"])(
    "rejects an invalid edited IP: %s",
    (environmentIp) => {
      expect(rerunCaseFromAttemptInputSchema.safeParse({ environmentIp }).success).toBe(false);
    },
  );
  it("rejects task or Adapter configuration changes", () => {
    expect(
      rerunCaseFromAttemptInputSchema.safeParse({ environmentIp: "10.0.0.99", suiteId: "task" })
        .success,
    ).toBe(false);
  });
});
