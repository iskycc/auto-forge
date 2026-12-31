import { describe, expect, it } from "vitest";

import {
  DEFAULT_RUNNER_DATA_DIRECTORY,
  installRunnerAgentRequestSchema,
  installRunnerAgentInputSchema,
  inspectRoundRecoveryConfigurationInputSchema,
  runnerRegistrationResultSchema,
  runnerHeartbeatInputSchema,
  runnerHeartbeatResultSchema,
  probeRunnerHostRequestSchema,
  updateRunnerAgentInputSchema,
  caseSuiteExecutionPolicySchema,
  caseSuiteCopyBatchPolicySchema,
  updateCaseSuiteItemsInputSchema,
  createWebhookConfigurationInputSchema,
  copyCaseSuiteInputSchema,
  createFailureCaseSuiteInputSchema,
  updateCaseSuiteInputSchema,
} from "../src/management";

describe("case suite copy scope", () => {
  it("accepts batch-only metadata exclusively at the stored snapshot boundary", () => {
    const batchPolicy = {
      aiAnalysisAfterCompletion: true,
      aiAnalysisExecutionId: "batch-1",
      testStageIds: ["stage-1", "stage-2"],
      environmentAddresses: ["10.20.0.21"],
    };
    expect(caseSuiteCopyBatchPolicySchema.parse(batchPolicy)).toEqual(batchPolicy);
    expect(caseSuiteExecutionPolicySchema.safeParse(batchPolicy).success).toBe(false);
    expect(caseSuiteExecutionPolicySchema.safeParse({ testStageIds: ["stage-1"] }).success).toBe(
      false,
    );
    expect(caseSuiteCopyBatchPolicySchema.safeParse({ testStageIds: [42] }).success).toBe(false);
    expect(
      caseSuiteCopyBatchPolicySchema.safeParse({ ...batchPolicy, unknown: true }).success,
    ).toBe(false);
  });
  it("accepts an optional custom name; the server owns automatic naming, scope and configuration", () => {
    expect(createFailureCaseSuiteInputSchema.parse({})).toEqual({});
    expect(createFailureCaseSuiteInputSchema.parse({ name: "  Failures  " })).toEqual({
      name: "Failures",
    });
    for (const input of [
      { name: " " },
      { name: "x".repeat(121) },
      { name: "Failures", caseIds: ["other-case"] },
      { name: "Failures", policy: { concurrency: 1 } },
    ]) {
      expect(createFailureCaseSuiteInputSchema.safeParse(input).success).toBe(false);
    }
  });
  it("accepts an explicit configuration-only copy and retains legacy requests", () => {
    expect(copyCaseSuiteInputSchema.parse({ name: "Copy", includeCases: false })).toEqual({
      name: "Copy",
      includeCases: false,
    });
    expect(copyCaseSuiteInputSchema.parse({ name: "Copy" })).toEqual({ name: "Copy" });
    expect(
      copyCaseSuiteInputSchema.safeParse({ name: "Copy", includeCases: "false" }).success,
    ).toBe(false);
  });
});

describe("retired execution artifact input", () => {
  it("keeps partial task edits free of retired fields when omitted", () => {
    const input = { expectedRevision: 2, policy: { concurrency: 8 } };

    expect(updateCaseSuiteInputSchema.parse(input)).toEqual(input);
  });

  it("normalizes explicitly supplied legacy rules to an empty list", () => {
    expect(caseSuiteExecutionPolicySchema.parse({ artifactPatterns: ["reports/*.xml"] })).toEqual({
      artifactPatterns: [],
    });
  });
});

describe("Runner registration contracts", () => {
  it("accepts the optional startup terminal ticket without changing protocol v1", () => {
    expect(
      runnerRegistrationResultSchema.parse({
        schemaVersion: 1,
        runnerId: "runner-1",
        credential: "runner-credential-with-more-than-32-bytes",
        heartbeatIntervalSeconds: 15,
        terminalConnectionToken: "short-lived-terminal-ticket",
      }),
    ).toMatchObject({ terminalConnectionToken: "short-lived-terminal-ticket" });
  });
});

describe("webhook configuration contracts", () => {
  it("accepts GET endpoints and POST JSON templates with documented variables", () => {
    expect(
      createWebhookConfigurationInputSchema.parse({
        projectId: "project-1",
        name: "内部通知",
        targetUrl: "http://quality-gateway.internal/autoforge",
        method: "GET",
      }),
    ).toMatchObject({ method: "GET", enabled: true });
    expect(
      createWebhookConfigurationInputSchema.parse({
        projectId: "project-1",
        name: "质量机器人",
        targetUrl: "https://hooks.example.test/quality",
        method: "POST",
        bodyTemplate: '{"batch":"{{batch.id}}","failed":"{{summary.failed}}"}',
      }),
    ).toMatchObject({ method: "POST" });
  });

  it("rejects credentials, non-HTTP targets, invalid JSON and unknown variables", () => {
    for (const input of [
      { targetUrl: "file:///tmp/result", bodyTemplate: '{"batch":"{{batch.id}}"}' },
      {
        targetUrl: "https://user:password@hooks.example.test/result",
        bodyTemplate: '{"batch":"{{batch.id}}"}',
      },
      { targetUrl: "https://hooks.example.test/result", bodyTemplate: "not-json" },
      {
        targetUrl: "https://hooks.example.test/result",
        bodyTemplate: '{"batch":"{{unknown.value}}"}',
      },
    ]) {
      expect(() =>
        createWebhookConfigurationInputSchema.parse({
          projectId: "project-1",
          name: "错误配置",
          method: "POST",
          ...input,
        }),
      ).toThrow();
    }
  });
});

const connection = {
  host: "10.20.30.40",
  port: 22,
  username: "runner-admin",
  password: "correct-password",
};

describe("case suite execution policy", () => {
  it("accepts a saved credential reference and rejects ambiguous secret inputs", () => {
    const apiKeySource = { suiteId: "source-suite", ruleId: "source-rule" };
    const inspection = {
      ruleId: "target",
      jenkinsJobUrl: "https://jenkins.internal/job/reset/",
      apiKeySource,
    };
    expect(inspectRoundRecoveryConfigurationInputSchema.parse(inspection)).toMatchObject({
      apiKeySource,
    });
    expect(
      updateCaseSuiteInputSchema.parse({
        expectedRevision: 1,
        policy: {
          roundRecoveryRules: [
            {
              id: "target",
              afterRound: 1,
              waitMinutes: 0,
              jenkinsJobUrl: inspection.jenkinsJobUrl,
              apiKeySource,
            },
          ],
        },
      }).policy?.roundRecoveryRules?.[0],
    ).toMatchObject({ apiKeySource });
    expect(
      inspectRoundRecoveryConfigurationInputSchema.safeParse({
        ...inspection,
        apiKey: "user:token",
      }).success,
    ).toBe(false);
    expect(
      inspectRoundRecoveryConfigurationInputSchema.safeParse({
        ...inspection,
        apiKeySource: { suiteId: "", ruleId: "source" },
      }).success,
    ).toBe(false);
  });
  it("accepts a read-only Jenkins recovery inspection request", () => {
    expect(
      inspectRoundRecoveryConfigurationInputSchema.parse({
        ruleId: "recovery-1",
        jenkinsJobUrl: "https://jenkins.internal/job/reset/",
        apiKey: "jenkins-user:api-token",
      }),
    ).toMatchObject({ ruleId: "recovery-1" });
  });

  it("rejects the retired task parameter template", () => {
    expect(() => caseSuiteExecutionPolicySchema.parse({ parameters: { REGION: "cn" } })).toThrow();
  });

  it("accepts ordered retry concurrency and Jenkins round recovery rules", () => {
    expect(
      caseSuiteExecutionPolicySchema.parse({
        retryMode: "round",
        retryConcurrencyRules: [
          {
            id: "rule-1",
            executionRound: 3,
            previousRoundPassRateMaximum: 20,
            remainingRunsMinimum: 50,
            concurrency: 10,
          },
        ],
        roundRecoveryRules: [
          {
            id: "recovery-1",
            afterRound: 1,
            jenkinsJobUrl: "https://jenkins.internal/job/reset-environment/",
            waitMinutes: 5,
            apiKey: "jenkins-user:api-token",
          },
        ],
      }),
    ).toMatchObject({ retryMode: "round" });
  });

  it("accepts multiple Jenkins recoveries at the same round boundary", () => {
    expect(
      caseSuiteExecutionPolicySchema.parse({
        retryMode: "round",
        roundRecoveryRules: [
          { id: "a", afterRound: 1, jenkinsJobUrl: "https://jenkins/job/a/", waitMinutes: 0 },
          { id: "b", afterRound: 1, jenkinsJobUrl: "https://jenkins/job/b/", waitMinutes: 5 },
        ],
      }).roundRecoveryRules,
    ).toHaveLength(2);
  });

  it("maps legacy ranges and rejects duplicate rule IDs and credentials in Jenkins URLs", () => {
    expect(
      caseSuiteExecutionPolicySchema.parse({
        retryConcurrencyRules: [
          { id: "rule", executionRoundFrom: 4, executionRoundTo: 6, concurrency: 10 },
        ],
      }).retryConcurrencyRules,
    ).toEqual([{ id: "rule", executionRound: 4, concurrency: 10 }]);
    expect(() =>
      caseSuiteExecutionPolicySchema.parse({
        roundRecoveryRules: [
          { id: "same", afterRound: 1, jenkinsJobUrl: "https://jenkins/job/a/", waitMinutes: 0 },
          { id: "same", afterRound: 2, jenkinsJobUrl: "https://jenkins/job/b/", waitMinutes: 0 },
        ],
      }),
    ).toThrow();
    expect(() =>
      caseSuiteExecutionPolicySchema.parse({
        roundRecoveryRules: [
          {
            id: "a",
            afterRound: 1,
            jenkinsJobUrl: "https://user:token@jenkins/job/a/",
            waitMinutes: 0,
          },
        ],
      }),
    ).toThrow();
  });
});

describe("case suite item mutation contracts", () => {
  it.each([undefined, "", "  \n  "])("rejects a missing or blank change reason (%j)", (remark) => {
    expect(
      updateCaseSuiteItemsInputSchema.safeParse({ caseDefinitionIds: ["case-1"], remark }).success,
    ).toBe(false);
  });

  it("accepts one atomic 100,000-case task mutation", () => {
    const caseDefinitionIds = Array.from({ length: 100_000 }, (_, index) => `case-${index}`);

    expect(
      updateCaseSuiteItemsInputSchema.parse({ caseDefinitionIds, remark: "补充测试覆盖" })
        .caseDefinitionIds,
    ).toHaveLength(100_000);
  });

  it("keeps the HTTP mutation payload bounded above the required scale", () => {
    const caseDefinitionIds = Array.from({ length: 100_001 }, (_, index) => `case-${index}`);

    expect(() =>
      updateCaseSuiteItemsInputSchema.parse({ caseDefinitionIds, remark: "补充测试覆盖" }),
    ).toThrow();
  });
});

const installInput = {
  connection,
  expectedHostKeySha256: `SHA256:${"a".repeat(43)}`,
  name: "runner-west-1",
};

describe("runner data directory contracts", () => {
  it("defaults to the standard directory when the field is omitted", () => {
    expect(DEFAULT_RUNNER_DATA_DIRECTORY).toBe("/var/lib/autoforge-agent");
    const parsed = installRunnerAgentInputSchema.parse(installInput);
    expect(parsed.dataDirectory).toBeUndefined();
  });

  it("accepts an absolute custom directory for install and update", () => {
    expect(
      installRunnerAgentInputSchema.parse({ ...installInput, dataDirectory: "/data/autoforge" })
        .dataDirectory,
    ).toBe("/data/autoforge");
    expect(
      updateRunnerAgentInputSchema.parse({
        connection,
        expectedHostKeySha256: `SHA256:${"a".repeat(43)}`,
        dataDirectory: "/mnt/large/runner",
      }).dataDirectory,
    ).toBe("/mnt/large/runner");
  });

  it("rejects relative paths, empty values, and traversal segments", () => {
    for (const invalid of ["", "relative/path", "/data/../etc", "/data/..", "//", "/a b/c"]) {
      expect(() =>
        installRunnerAgentInputSchema.parse({ ...installInput, dataDirectory: invalid }),
      ).toThrow();
    }
  });
});

describe("saved Runner installation contracts", () => {
  it("requires a fresh host-key confirmation and complete explicit configuration", () => {
    expect(
      installRunnerAgentRequestSchema.parse({
        profileId: "profile-1",
        expectedHostKeySha256: `SHA256:${"a".repeat(43)}`,
        name: "recovered-runner",
        labels: ["linux", "recovered"],
        maxConcurrency: 8,
        terminalEnabled: true,
        runAsRoot: false,
        installationMode: "auto",
        dataDirectory: "/data/autoforge",
      }),
    ).toMatchObject({ profileId: "profile-1", maxConcurrency: 8, terminalEnabled: true });
    expect(() =>
      installRunnerAgentRequestSchema.parse({
        profileId: "profile-1",
        name: "must-probe-first",
      }),
    ).toThrow();
  });

  it("allows probing with encrypted stored credentials", () => {
    expect(
      probeRunnerHostRequestSchema.parse({ profileId: "profile-1", installationMode: "ubuntu" }),
    ).toEqual({ profileId: "profile-1", installationMode: "ubuntu" });
  });
});

describe("runner heartbeat cache reconciliation contracts", () => {
  it("accepts bounded cached batch IDs and defaults the response list", () => {
    const input = runnerHeartbeatInputSchema.parse({
      schemaVersion: 1,
      busySlots: 0,
      labels: [],
      capabilities: [],
      maxConcurrency: 2,
      agentVersion: "0.2.0",
      terminalEnabled: false,
      cachedBatchIds: ["batch-1"],
    });
    expect(input.cachedBatchIds).toEqual(["batch-1"]);
    const result = runnerHeartbeatResultSchema.parse({
      schemaVersion: 1,
      acceptedAt: "2026-08-19T00:00:00.000Z",
      heartbeatIntervalSeconds: 15,
      draining: false,
    });
    expect(result.closedBatchIds).toEqual([]);
    expect(result.disabled).toBe(false);
  });

  it("rejects an unbounded cached batch list", () => {
    expect(() =>
      runnerHeartbeatInputSchema.parse({
        schemaVersion: 1,
        busySlots: 0,
        labels: [],
        capabilities: [],
        maxConcurrency: 2,
        agentVersion: "0.2.0",
        terminalEnabled: false,
        cachedBatchIds: Array.from({ length: 1_025 }, (_, index) => `batch-${index}`),
      }),
    ).toThrow();
  });
});

describe("runner memory budget compatibility", () => {
  const heartbeat = {
    schemaVersion: 1,
    busySlots: 0,
    labels: [],
    maxConcurrency: 8,
    agentVersion: "1.20.0",
    terminalEnabled: false,
  };
  const metrics = {
    cpuUtilizationPercent: 10,
    memoryUtilizationPercent: 20,
    loadAverage1m: 0,
    logicalCpuCount: 4,
    observedAt: "2026-10-24T00:00:00.000Z",
  };
  it("preserves optional Agent filesystem capacity, including a completely full disk", () => {
    const disk = { path: "/var/lib/autoforge-agent", totalBytes: 4096, availableBytes: 0 };
    expect(
      runnerHeartbeatInputSchema.parse({ ...heartbeat, resourceSnapshot: { ...metrics, disk } })
        .resourceSnapshot?.disk,
    ).toEqual(disk);
  });
  it.each([
    { path: "", totalBytes: 4096, availableBytes: 10 },
    { path: "/data", totalBytes: 0, availableBytes: 0 },
    { path: "/data", totalBytes: 4096, availableBytes: -1 },
    { path: "/data", totalBytes: 4096, availableBytes: 4097 },
    { path: "/data", totalBytes: Number.MAX_SAFE_INTEGER + 1, availableBytes: 0 },
    { path: "/data", totalBytes: 4096 },
  ])("rejects incomplete or unsafe filesystem capacity %j", (disk) => {
    expect(
      runnerHeartbeatInputSchema.safeParse({ ...heartbeat, resourceSnapshot: { ...metrics, disk } })
        .success,
    ).toBe(false);
  });
  it("keeps old Agents compatible and preserves zero available bytes", () => {
    expect(
      runnerHeartbeatInputSchema.parse({ ...heartbeat, resourceSnapshot: metrics })
        .resourceSnapshot,
    ).toEqual(metrics);
    expect(
      runnerHeartbeatInputSchema.parse({
        ...heartbeat,
        resourceSnapshot: { ...metrics, memoryTotalBytes: 4000, memoryAvailableBytes: 0 },
      }).resourceSnapshot,
    ).toMatchObject({ memoryTotalBytes: 4000, memoryAvailableBytes: 0 });
  });
  it("preserves measured execution credit without making it required for older Agents", () => {
    expect(
      runnerHeartbeatInputSchema.parse({
        ...heartbeat,
        resourceSnapshot: {
          ...metrics,
          memoryTotalBytes: 4000,
          memoryAvailableBytes: 1000,
          memoryExecutionCreditBytes: 2000,
        },
      }).resourceSnapshot,
    ).toMatchObject({ memoryExecutionCreditBytes: 2000 });
  });
  it.each([
    { memoryExecutionCreditBytes: 0 },
    { memoryTotalBytes: 4000, memoryAvailableBytes: 1000, memoryExecutionCreditBytes: 3001 },
    { memoryTotalBytes: 4000, memoryAvailableBytes: 1000, memoryExecutionCreditBytes: -1 },
    { memoryTotalBytes: 4000 },
    { memoryAvailableBytes: 0 },
    { memoryTotalBytes: 4000, memoryAvailableBytes: 4001 },
    { memoryTotalBytes: 0, memoryAvailableBytes: 0 },
    { memoryTotalBytes: Number.MAX_SAFE_INTEGER + 1, memoryAvailableBytes: 0 },
    { memoryTotalBytes: 4000, memoryAvailableBytes: -1 },
  ])("rejects incomplete or unsafe memory capacity %j", (capacity) => {
    expect(
      runnerHeartbeatInputSchema.safeParse({
        ...heartbeat,
        resourceSnapshot: { ...metrics, ...capacity },
      }).success,
    ).toBe(false);
  });
});

describe("unbounded task retries", () => {
  it("accepts retry limits above ten and recovery round lists, rejecting invalid boundaries", () => {
    expect(
      caseSuiteExecutionPolicySchema.parse({
        retryLimit: 50000,
        unlimitedRetries: true,
        retryStopRules: [
          { id: "stop", afterRound: 10, metric: "remainingRuns", operator: "gt", value: 1000 },
        ],
      }).retryLimit,
    ).toBe(50000);
    const rule = {
      id: "reset",
      afterRound: 7,
      afterRounds: [7, 10, 13],
      jenkinsJobUrl: "https://jenkins.internal/job/reset/",
      waitMinutes: 0,
    };
    expect(caseSuiteExecutionPolicySchema.safeParse({ roundRecoveryRules: [rule] }).success).toBe(
      true,
    );
    for (const afterRounds of [[7, 7], [0], [7, 10.5], [8, 9], ["8*9"]])
      expect(
        caseSuiteExecutionPolicySchema.safeParse({ roundRecoveryRules: [{ ...rule, afterRounds }] })
          .success,
      ).toBe(false);
    for (const retryLimit of [-1, 0.1, Number.MAX_SAFE_INTEGER + 1, Infinity])
      expect(caseSuiteExecutionPolicySchema.safeParse({ retryLimit }).success).toBe(false);
    expect(
      caseSuiteExecutionPolicySchema.safeParse({
        retryStopRules: [
          { id: "stop", afterRound: 10, metric: "cumulativePassRate", operator: "gt", value: 101 },
        ],
      }).success,
    ).toBe(false);
  });
});
