import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "path";
import Database from "better-sqlite3";

import { afterEach, describe, expect, it } from "vitest";

import { RunBatchSchedulingService, type JarObjectStorePort } from "@autoforge/application";
import { DEFAULT_PROJECT_ID, defaultCaseSuiteExecutionPolicy } from "@autoforge/domain";

import { createSqliteDatabase } from "../src/database";
import { SqliteCaseCatalogRepository } from "../src/sqlite-case-catalog";
import { SqliteCaseSuiteRepository } from "../src/sqlite-case-suite";
import { SqliteDdtRepository } from "../src/sqlite-ddt";
import { SqliteProjectStructureRepository } from "../src/sqlite-project-structure";
import { SqliteRunBatchRepository } from "../src/sqlite-run-batch";
import { SqliteRunnerRepository } from "../src/sqlite-runner";

const timestamp = "2026-08-09T00:00:00.000Z";
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("SQLite case suite lifecycle", () => {
  it.each(["create", "add", "remove", "add-ddt", "remove-ddt", "save", "copy"] as const)(
    "retries the complete %s transaction after a short writer lock without blocking the event loop",
    async (operation) => {
      const { handle, suites } = await fixture();
      handle.client.pragma("busy_timeout = 25");
      const writer = new Database(handle.client.name);
      let release: ReturnType<typeof setImmediate> | undefined;
      try {
        await suites.create({ id: "locked", name: "Source", createdAt: timestamp });
        await suites.addCases({
          suiteId: "locked",
          items: [{ id: "member", caseDefinitionId: "case-1" }],
          versionId: "initial",
          updatedAt: timestamp,
        });
        handle.client
          .prepare(
            `INSERT INTO ddt_cases (id, project_id, project_version_id, test_stage_id, case_id, case_id_normalized, sr_num, sr_num_normalized, case_kind, data_json, created_at, updated_at)
          VALUES ('ddt-lock', ?, 'project-version-1', 'stage-1', 'DDT', 'ddt', 'SR', 'sr', 'standard', '{}', ?, ?)`,
          )
          .run(DEFAULT_PROJECT_ID, timestamp, timestamp);
        if (operation === "remove-ddt")
          await suites.addDdtCases({
            suiteId: "locked",
            items: [{ id: "ddt-member", ddtCaseId: "ddt-lock" }],
            versionId: "initial-ddt",
            updatedAt: timestamp,
          });
        const mutations = {
          create: () => suites.create({ id: "new", name: "Created", createdAt: timestamp }),
          add: () =>
            suites.addCases({
              suiteId: "locked",
              items: [{ id: "member-2", caseDefinitionId: "case-2" }],
              versionId: "mutation",
              updatedAt: timestamp,
            }),
          remove: () =>
            suites.removeCases({
              suiteId: "locked",
              caseDefinitionIds: ["case-1"],
              versionId: "mutation",
              updatedAt: timestamp,
            }),
          "add-ddt": () =>
            suites.addDdtCases({
              suiteId: "locked",
              items: [{ id: "ddt-member", ddtCaseId: "ddt-lock" }],
              versionId: "mutation",
              updatedAt: timestamp,
            }),
          "remove-ddt": () =>
            suites.removeDdtCases({
              suiteId: "locked",
              ddtCaseIds: ["ddt-lock"],
              versionId: "mutation",
              updatedAt: timestamp,
            }),
          save: () =>
            suites.updateSuite({
              suiteId: "locked",
              expectedRevision: 2,
              name: "Saved",
              versionId: "mutation",
              changeReason: "suite.update",
              updatedAt: timestamp,
            }),
          copy: () =>
            suites.copySuite({
              id: "copied",
              name: "Copy",
              policy: defaultCaseSuiteExecutionPolicy,
              items: [],
              versionId: "mutation",
              createdAt: timestamp,
            }),
        };
        writer.exec("BEGIN IMMEDIATE");
        release = setImmediate(() => writer.exec("COMMIT"));
        const result = await mutations[operation]();
        expect(writer.inTransaction).toBe(false);
        expect(result.caseCount).toBe(
          { create: 0, add: 2, remove: 0, "add-ddt": 2, "remove-ddt": 1, save: 1, copy: 0 }[
            operation
          ],
        );
        if (operation !== "create")
          expect(
            handle.client
              .prepare("SELECT count(*) AS count FROM case_suite_versions WHERE id = 'mutation'")
              .get(),
          ).toEqual({ count: 1 });
      } finally {
        clearImmediate(release);
        if (writer.inTransaction) writer.exec("ROLLBACK");
        writer.close();
        handle.close();
      }
    },
  );

  it("rolls back exhausted lock retries and preserves genuine revision conflicts", async () => {
    const { handle, suites } = await fixture();
    handle.client.pragma("busy_timeout = 25");
    const writer = new Database(handle.client.name);
    const mutation = {
      suiteId: "locked",
      expectedRevision: 1,
      name: "Saved",
      versionId: "mutation",
      changeReason: "suite.update",
      updatedAt: timestamp,
    };
    try {
      await suites.create({ id: "locked", name: "Original", createdAt: timestamp });
      writer.exec("BEGIN IMMEDIATE");
      await expect(suites.updateSuite(mutation)).rejects.toMatchObject({ code: "SQLITE_BUSY" });
      writer.exec("ROLLBACK");
      expect(await suites.getSummary("locked")).toMatchObject({ revision: 1, name: "Original" });
      expect(suiteVersionRows(handle, "locked")).toEqual([]);
      expect(await suites.updateSuite(mutation)).toMatchObject({ revision: 2, name: "Saved" });
      await expect(suites.updateSuite({ ...mutation, versionId: "stale" })).rejects.toMatchObject({
        code: "CASE_SUITE_REVISION_CONFLICT",
      });
      expect(suiteVersionRows(handle, "locked")).toHaveLength(1);
    } finally {
      if (writer.inTransaction) writer.exec("ROLLBACK");
      writer.close();
      handle.close();
    }
  });

  it("filters tasks by their bound project version before applying the result limit", async () => {
    const { handle, suites } = await fixture();
    try {
      for (const [id, projectVersionId, updatedAt] of [
        ["suite-v1-old", "version-1", "2026-08-09T00:00:00.000Z"],
        ["suite-v2", "version-2", "2026-08-09T00:01:00.000Z"],
        ["suite-v1-new", "version-1", "2026-08-09T00:02:00.000Z"],
      ] as const) {
        await suites.create({
          id,
          name: id,
          policy: { ...defaultCaseSuiteExecutionPolicy, projectVersionId },
          createdAt: updatedAt,
        });
      }

      await expect(suites.list(1, [DEFAULT_PROJECT_ID], "version-1")).resolves.toMatchObject([
        { id: "suite-v1-new", policy: { projectVersionId: "version-1" } },
      ]);
      await expect(suites.list(10, [DEFAULT_PROJECT_ID], "version-2")).resolves.toMatchObject([
        { id: "suite-v2" },
      ]);
    } finally {
      handle.close();
    }
  });

  it("reads ordinary and DDT export projections with stable cursors and project scope", async () => {
    const { handle, suites } = await fixture();
    try {
      await suites.create({ id: "suite-export", name: "Export", createdAt: timestamp });
      await suites.addCases({
        suiteId: "suite-export",
        items: [
          { id: "export-item-1", caseDefinitionId: "case-1" },
          { id: "export-item-2", caseDefinitionId: "case-2" },
        ],
        versionId: "suite-export-v2",
        updatedAt: timestamp,
      });
      handle.client
        .prepare(
          `INSERT INTO ddt_cases
           (id, project_id, project_version_id, test_stage_id, case_id, case_id_normalized,
            sr_num, sr_num_normalized, case_kind, data_json,
            source_name, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'standard', '{}', ?, 1, ?, ?)`,
        )
        .run(
          "export-ddt-1",
          DEFAULT_PROJECT_ID,
          "project-version-1",
          "stage-1",
          "ORDER-EXPORT-1",
          "order-export-1",
          "SR-EXPORT",
          "sr-export",
          "export.xlsx",
          timestamp,
          timestamp,
        );
      await associateSr(handle, "SR-EXPORT");
      await suites.addDdtCases({
        suiteId: "suite-export",
        items: [{ id: "export-ddt-item-1", ddtCaseId: "export-ddt-1" }],
        versionId: "suite-export-v3",
        updatedAt: timestamp,
      });

      const firstPage = await suites.listExportRowsPage({
        suiteId: "suite-export",
        memberType: "standard",
        limit: 1,
        projectIds: [DEFAULT_PROJECT_ID],
      });
      expect(firstPage).toEqual([
        {
          memberId: "export-item-1",
          casePath: "com.example.SmokeTest",
          displayName: "SmokeTest",
        },
      ]);
      await expect(
        suites.listExportRowsPage({
          suiteId: "suite-export",
          memberType: "standard",
          afterMemberId: firstPage[0]!.memberId,
          limit: 1,
          projectIds: [DEFAULT_PROJECT_ID],
        }),
      ).resolves.toEqual([
        {
          memberId: "export-item-2",
          casePath: "com.example.SecondTest",
          displayName: "SecondTest",
        },
      ]);
      await expect(
        suites.listExportRowsPage({
          suiteId: "suite-export",
          memberType: "ddt",
          limit: 10,
          projectIds: [DEFAULT_PROJECT_ID],
        }),
      ).resolves.toEqual([
        {
          memberId: "export-ddt-item-1",
          casePath: "com.example.SmokeTest",
          displayName: "ORDER-EXPORT-1",
        },
      ]);
      await expect(
        suites.listExportRowsPage({
          suiteId: "suite-export",
          memberType: "standard",
          limit: 10,
          projectIds: ["another-project"],
        }),
      ).resolves.toEqual([]);
    } finally {
      handle.close();
    }
  });

  it("keeps Jenkins credentials outside policy JSON and removes them with deleted rules", async () => {
    const { handle, suites } = await fixture();
    try {
      await suites.create({ id: "suite-recovery", name: "Recovery", createdAt: timestamp });
      const recoveryPolicy = {
        ...defaultCaseSuiteExecutionPolicy,
        retryMode: "round" as const,
        retryLimit: 1,
        roundRecoveryRules: [
          {
            id: "recovery-1",
            afterRound: 1,
            jenkinsJobUrl: "https://jenkins.internal/job/reset/",
            waitMinutes: 5,
            apiKeyConfigured: true,
          },
        ],
      };
      await suites.updateSuite({
        suiteId: "suite-recovery",
        expectedRevision: 1,
        versionId: "sv-recovery-2",
        changeReason: "suite.update:policy",
        updatedAt: timestamp,
        policy: recoveryPolicy,
        roundRecoveryCredentialUpserts: { "recovery-1": "encrypted-credential" },
      });
      await expect(
        suites.getRoundRecoveryCredentials("suite-recovery", ["recovery-1"]),
      ).resolves.toEqual({ "recovery-1": "encrypted-credential" });

      await suites.updateSuite({
        suiteId: "suite-recovery",
        expectedRevision: 2,
        versionId: "sv-recovery-3",
        changeReason: "suite.update:policy",
        updatedAt: timestamp,
        policy: { ...defaultCaseSuiteExecutionPolicy },
      });
      await expect(
        suites.getRoundRecoveryCredentials("suite-recovery", ["recovery-1"]),
      ).resolves.toEqual({});
    } finally {
      handle.close();
    }
  });

  it("records version snapshots for updates and case changes, and enforces revisions", async () => {
    const { handle, suites } = await fixture();
    try {
      insertUser(handle);
      await suites.create({ id: "suite-1", name: "Smoke", createdAt: timestamp });
      expect((await suites.get("suite-1"))?.policy).toMatchObject({
        retryMode: "round",
        retryLimit: 0,
      });
      await suites.addCases({
        suiteId: "suite-1",
        items: [{ id: "item-1", caseDefinitionId: "case-1" }],
        versionId: "sv-2",
        actorId: "actor-1",
        updatedAt: timestamp,
      });

      const updated = await suites.updateSuite({
        suiteId: "suite-1",
        expectedRevision: 2,
        versionId: "sv-3",
        changeReason: "suite.update:rename+policy",
        actorId: "actor-1",
        updatedAt: "2026-08-09T00:02:00.000Z",
        name: "Smoke Nightly",
        policy: {
          ...defaultCaseSuiteExecutionPolicy,
          concurrency: 8,
          retryMode: "immediate",
          runnerLabels: ["gpu"],
          artifactPatterns: ["reports/**", "logs/*.txt"],
        },
      });
      expect(updated).toMatchObject({
        name: "Smoke Nightly",
        version: 3,
        revision: 3,
        status: "active",
        enabled: true,
        updatedBy: "actor-1",
      });
      expect(updated.policy).toMatchObject({
        concurrency: 8,
        retryMode: "immediate",
        runnerLabels: ["gpu"],
        artifactPatterns: [],
      });

      const snapshots = suiteVersionRows(handle, "suite-1");
      expect(snapshots.map((row) => [row.version, row.change_reason])).toEqual([
        [2, "suite.cases.add"],
        [3, "suite.update:rename+policy"],
      ]);
      const latest = JSON.parse(snapshots[1]!.snapshot_json) as {
        name: string;
        policy: { concurrency: number };
        caseDefinitionIds: string[];
      };
      expect(latest.name).toBe("Smoke Nightly");
      expect(latest.policy.concurrency).toBe(8);
      expect(latest.caseDefinitionIds).toEqual(["case-1"]);

      await expect(
        suites.updateSuite({
          suiteId: "suite-1",
          expectedRevision: 2,
          versionId: "sv-stale",
          changeReason: "suite.update:rename",
          updatedAt: timestamp,
          name: "stale write",
        }),
      ).rejects.toMatchObject({ code: "CASE_SUITE_REVISION_CONFLICT" });
      await expect(
        suites.updateSuite({
          suiteId: "suite-missing",
          expectedRevision: 1,
          versionId: "sv-missing",
          changeReason: "suite.update:rename",
          updatedAt: timestamp,
          name: "missing",
        }),
      ).rejects.toMatchObject({ code: "CASE_SUITE_NOT_FOUND" });
    } finally {
      handle.close();
    }
  });

  it("archives, disables and copies suites with inherited policy", async () => {
    const { handle, suites } = await fixture();
    try {
      await suites.create({
        id: "suite-1",
        name: "Smoke",
        description: "base",
        createdAt: timestamp,
      });
      await suites.addCases({
        suiteId: "suite-1",
        items: [{ id: "item-1", caseDefinitionId: "case-1" }],
        versionId: "sv-2",
        updatedAt: timestamp,
      });
      const archived = await suites.updateSuite({
        suiteId: "suite-1",
        expectedRevision: 2,
        versionId: "sv-3",
        changeReason: "suite.update:archive+disable",
        updatedAt: timestamp,
        archived: true,
        enabled: false,
      });
      expect(archived).toMatchObject({ status: "archived", enabled: false });
      const markers = ["冒烟", "", "版本回归", "", "005"];
      handle.client
        .prepare("INSERT INTO case_suite_standard_markers(member_id, markers_json) VALUES (?, ?)")
        .run("item-1", JSON.stringify(markers));

      const copy = {
        id: "suite-copy",
        name: "Smoke 副本",
        description: "base",
        policy: { ...defaultCaseSuiteExecutionPolicy, runnerLabels: ["gpu"] },
        markerSource: { suiteId: archived.id, revision: archived.revision },
        items: [{ id: "item-copy-1", caseDefinitionId: "case-1" }],
        versionId: "sv-copy-1",
        createdAt: "2026-08-09T00:03:00.000Z",
      };
      await expect(
        suites.copySuite({
          ...copy,
          markerSource: { suiteId: archived.id, revision: archived.revision - 1 },
        }),
      ).rejects.toMatchObject({ code: "CASE_SUITE_REVISION_CONFLICT" });
      expect(await suites.getSummary(copy.id)).toBeNull();
      const copied = await suites.copySuite(copy);
      expect(copied).toMatchObject({
        id: "suite-copy",
        name: "Smoke 副本",
        version: 1,
        revision: 1,
        status: "active",
        enabled: true,
        caseCount: 1,
      });
      expect(copied.policy.runnerLabels).toEqual(["gpu"]);
      expect((await suites.get(copied.id))?.items[0]?.caseDefinition.id).toBe("case-1");
      expect(
        await suites.listMarkerMembers(copied.id, "standard", undefined, 20, ""),
      ).toMatchObject({
        items: [{ memberId: "item-copy-1", markers }],
      });
      const snapshots = suiteVersionRows(handle, "suite-copy");
      expect(snapshots.map((row) => [row.version, row.change_reason])).toEqual([[1, "suite.copy"]]);
      const configurationCopy = await suites.copySuite({
        id: "configuration-copy",
        name: "Configuration only",
        policy: copied.policy,
        items: [],
        ddtItems: [],
        versionId: "configuration-copy-v1",
        createdAt: timestamp,
      });
      expect(configurationCopy).toMatchObject({ caseCount: 0, version: 1, policy: copied.policy });
      expect(await suites.get(configurationCopy.id)).toMatchObject({ items: [], ddtItems: [] });
      const emptySnapshot = JSON.parse(
        suiteVersionRows(handle, configurationCopy.id)[0]!.snapshot_json,
      );
      expect(emptySnapshot.caseDefinitionIds).toEqual([]);
      expect(emptySnapshot.ddtCaseIds ?? []).toEqual([]);
    } finally {
      handle.close();
    }
  });

  it("freezes merged suite policy on the batch and into assignment specs", async () => {
    const { handle, catalog, suites, runners, batches } = await fixture();
    try {
      handle.client
        .prepare(
          `INSERT INTO project_runtime_assets
           (id, project_id, kind, source_type, file_name, url, object_key, sha256, size_bytes,
            archive_format, created_by, created_at)
           VALUES (?, ?, ?, 'url', ?, ?, NULL, ?, ?, 'zip', NULL, ?)`,
        )
        .run(
          "jdk-runtime",
          DEFAULT_PROJECT_ID,
          "jdk",
          "jdk.zip",
          "http://10.0.0.8/jdk.zip",
          "a".repeat(64),
          1024,
          timestamp,
        );
      handle.client
        .prepare(
          `INSERT INTO project_runtime_assets
           (id, project_id, kind, source_type, file_name, url, object_key, sha256, size_bytes,
            archive_format, created_by, created_at)
           VALUES (?, ?, ?, 'url', ?, ?, NULL, ?, ?, 'zip', NULL, ?)`,
        )
        .run(
          "jar-runtime",
          DEFAULT_PROJECT_ID,
          "jar-bundle",
          "jars.zip",
          "http://10.0.0.8/jars.zip",
          "b".repeat(64),
          2048,
          timestamp,
        );
      handle.client
        .prepare(
          `INSERT INTO project_adapter_configurations
           (project_id, suite_name, test_name, environment_address, jdk_asset_id,
            jar_bundle_asset_id, revision, updated_by, updated_at)
           VALUES (?, 'legacy-project-suite', 'legacy-project-test', '192.0.2.1', ?, ?, 1, NULL, ?)`,
        )
        .run(DEFAULT_PROJECT_ID, "jdk-runtime", "jar-runtime", timestamp);
      await new SqliteProjectStructureRepository(handle).updateAdapterConfiguration({
        projectId: DEFAULT_PROJECT_ID,
        projectVersionId: "project-version-1",
        jdkAssetId: "jdk-runtime",
        jarBundleAssetId: "jar-runtime",
        expectedRevision: 0,
        updatedAt: timestamp,
      });
      await suites.create({ id: "suite-1", name: "Smoke", createdAt: timestamp });
      await suites.addCases({
        suiteId: "suite-1",
        items: [
          { id: "item-1", caseDefinitionId: "case-1" },
          { id: "item-2", caseDefinitionId: "case-2" },
        ],
        versionId: "sv-2",
        updatedAt: timestamp,
      });
      handle.client
        .prepare(
          `INSERT INTO ddt_cases
           (id, project_id, project_version_id, test_stage_id, case_id, case_id_normalized,
            sr_num, sr_num_normalized, case_kind, data_json,
            source_name, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'standard', ?, ?, 1, ?, ?)`,
        )
        .run(
          "ddt-1",
          DEFAULT_PROJECT_ID,
          "project-version-1",
          "stage-1",
          "ORDER-1",
          "order-1",
          "SR-ORDER",
          "sr-order",
          JSON.stringify({ CaseID: "ORDER-1", srNum: "SR-ORDER", amount: 100 }),
          "orders.xlsx",
          timestamp,
          timestamp,
        );
      await suites.addDdtCases({
        suiteId: "suite-1",
        items: [{ id: "ddt-item-1", ddtCaseId: "ddt-1" }],
        versionId: "sv-ddt-3",
        updatedAt: timestamp,
      });
      await suites.updateSuite({
        suiteId: "suite-1",
        expectedRevision: 3,
        versionId: "sv-4",
        changeReason: "suite.update:policy",
        updatedAt: timestamp,
        policy: {
          ...defaultCaseSuiteExecutionPolicy,
          adapter: {
            enabled: true,
            suiteName: "task-suite",
            testName: "task-test",
            environmentAddresses: ["10.0.0.9", "10.0.0.10", "10.0.0.11"],
          },
          priority: 5,
          concurrency: 3,
          retryLimit: 3,
          projectVersionId: "project-version-1",
          queueTimeoutMs: 120_000,
          runnerIds: ["runner-1"],
          runnerLabels: ["gpu"],
          artifactPatterns: ["reports/**", "logs/*.txt"],
        },
      });
      await runners.register({
        id: "runner-1",
        bootstrapTokenHash: "bootstrap-1",
        credentialHash: "credential-1",
        name: "gpu-runner",
        os: "linux",
        architecture: "amd64",
        agentVersion: "0.2.0",
        protocolVersion: 1,
        labels: ["java", "testng", "gpu"],
        capabilities: [
          "executor:testng-v1",
          "adapter:cotest-testng-v1",
          "adapter:ddt-insight-url-v1",
          "adapter:ddt-case-id-v1",
          "runtime:project-assets-v1",
          "isolation:cgroup-v2",
          "java:21.0.8",
          "testng:7.11.0",
        ],
        maxConcurrency: 4,
        terminalEnabled: false,
        recordedAt: timestamp,
      });
      await runners.heartbeat({
        runnerId: "runner-1",
        labels: ["java", "testng", "gpu"],
        capabilities: [
          "executor:testng-v1",
          "adapter:cotest-testng-v1",
          "adapter:ddt-insight-url-v1",
          "adapter:ddt-case-id-v1",
          "runtime:project-assets-v1",
          "isolation:cgroup-v2",
          "java:21.0.8",
          "testng:7.11.0",
        ],
        maxConcurrency: 4,
        busySlots: 0,
        agentVersion: "0.2.0",
        terminalEnabled: false,
        resourceSnapshot: {
          cpuUtilizationPercent: 10,
          memoryUtilizationPercent: 20,
          loadAverage1m: 0.1,
          logicalCpuCount: 2,
          observedAt: timestamp,
        },
        recordedAt: timestamp,
      });
      const scheduler = new RunBatchSchedulingService(
        batches,
        suites,
        runners,
        { now: () => new Date(timestamp) },
        sequenceIds(),
        {
          maximumCpuUtilizationPercent: 80,
          maximumMemoryUtilizationPercent: 85,
          maximumLoadPerCpu: 1,
        },
        45,
        { catalog, objectStore: { exists: async () => true } as unknown as JarObjectStorePort },
        128,
        5,
        new SqliteProjectStructureRepository(handle),
      );

      const unmapped = await scheduler.preflight({ suiteId: "suite-1" });
      expect(unmapped.blockers).toEqual([
        expect.objectContaining({
          caseDefinitionId: "ddt-1",
          code: "DDT_EXECUTION_CLASS_REQUIRED",
        }),
      ]);
      await associateSr(handle, "SR-ORDER");
      const runnerCapabilities = handle.client
        .prepare("SELECT id, capabilities_json FROM runners LIMIT 1")
        .get() as { id: string; capabilities_json: string };
      handle.client
        .prepare("UPDATE runners SET capabilities_json = ? WHERE id = ?")
        .run(
          JSON.stringify(
            (JSON.parse(runnerCapabilities.capabilities_json) as string[]).filter(
              (capability) => capability !== "adapter:ddt-case-id-v1",
            ),
          ),
          runnerCapabilities.id,
        );
      const legacyRunnerPreflight = await scheduler.preflight({ suiteId: "suite-1" });
      expect(legacyRunnerPreflight.blockers).toContainEqual(
        expect.objectContaining({ code: "RUNNER_DDT_CASE_ID_CAPABILITY_MISSING" }),
      );
      handle.client
        .prepare("UPDATE runners SET capabilities_json = ? WHERE id = ?")
        .run(runnerCapabilities.capabilities_json, runnerCapabilities.id);
      const preflight = await scheduler.preflight({ suiteId: "suite-1" });
      expect(preflight.blockers).toEqual([]);
      const batch = await scheduler.create({ suiteId: "suite-1" });
      expect(
        handle.client.prepare("SELECT id FROM assignments WHERE batch_id = ?").all(batch.id),
      ).toHaveLength(0);
      await scheduler.schedule(batch.id);

      expect(batch).toMatchObject({
        priority: 5,
        retryLimit: 3,
        queueTimeoutMs: 120_000,
        executionTimeoutMs: 600_000,
        policy: {
          concurrency: 3,
          runnerLabels: ["gpu"],
          artifactPatterns: [],
        },
      });
      const specRows = handle.client
        .prepare(
          "SELECT execution_spec_json FROM assignments WHERE batch_id = ? ORDER BY execution_run_id",
        )
        .all(batch.id) as Array<{ execution_spec_json: string }>;
      expect(specRows).toHaveLength(3);
      const specs = specRows.map((row) => JSON.parse(row.execution_spec_json)) as Array<{
        requiredLabels: string[];
        requiredCapabilities: string[];
        artifactRules: Array<{ pattern: string; mediaType: string }>;
        parameters: Record<string, string>;
        adapter: {
          suiteName: string;
          testName: string;
          environmentAddress: string;
          caseTimeoutSeconds: number;
          caseId?: string;
        };
        inputs: Array<{
          inputId: string;
          kind: string;
          targetPath: string;
          mediaType: string;
          sizeBytes: number;
          sha256: string;
          downloadUrl?: string;
        }>;
        timeoutMs: number;
      }>;
      const spec = specs[0]!;
      expect(spec.requiredLabels).toEqual(expect.arrayContaining(["java", "testng", "gpu"]));
      expect(spec.artifactRules).toEqual([]);
      expect(spec.parameters).toEqual({ CASE: "level" });
      expect(spec.adapter).toEqual({
        suiteName: "task-suite",
        testName: "task-test",
        environmentAddress: "10.0.0.9",
        caseTimeoutSeconds: 600,
      });
      expect(specs.map((candidate) => candidate.adapter.environmentAddress)).toEqual([
        "10.0.0.9",
        "10.0.0.10",
        "10.0.0.11",
      ]);
      const ddtSpec = specs.find((candidate) => candidate.adapter.caseId === "ORDER-1");
      expect(ddtSpec).toBeDefined();
      expect(ddtSpec?.adapter?.caseId).toBe("ORDER-1");
      expect(ddtSpec?.adapter).toHaveProperty("ddtScope", {
        projectId: DEFAULT_PROJECT_ID,
        projectVersionId: "project-version-1",
        testStageId: "stage-1",
      });
      for (const ordinarySpec of specs.filter((candidate) => !candidate.adapter.caseId)) {
        expect(ordinarySpec.adapter).not.toHaveProperty("ddtScope");
        expect(ordinarySpec.requiredCapabilities).not.toContain("adapter:ddt-insight-url-v1");
      }
      expect(ddtSpec?.inputs.some((input) => input.kind === "class-data")).toBe(false);
      const storedDdtRun = handle.client
        .prepare(
          `SELECT case_type, ddt_sr_num, class_data_json, class_data_size_bytes,
                  class_data_sha256, execution_case_definition_id
           FROM execution_runs WHERE case_type = 'ddt' LIMIT 1`,
        )
        .get() as {
        case_type: string;
        ddt_sr_num: string;
        class_data_json: string | null;
        class_data_size_bytes: number | null;
        class_data_sha256: string | null;
        execution_case_definition_id: string;
      };
      expect(storedDdtRun).toMatchObject({
        case_type: "ddt",
        ddt_sr_num: "SR-ORDER",
        execution_case_definition_id: "case-1",
      });
      expect(storedDdtRun.class_data_json).toBeNull();
      expect(storedDdtRun.class_data_size_bytes).toBeNull();
      expect(storedDdtRun.class_data_sha256).toBeNull();
      expect(spec.requiredCapabilities).toEqual(
        expect.arrayContaining(["adapter:cotest-testng-v1", "runtime:project-assets-v1"]),
      );
      expect(ddtSpec?.requiredCapabilities).toContain("adapter:ddt-case-id-v1");
      expect(spec.inputs.map((input) => input.kind)).toEqual([
        "test-jar",
        "jdk-archive",
        "jar-bundle",
      ]);
      expect(spec.inputs[1]?.downloadUrl).toBe("http://10.0.0.8/jdk.zip");
      expect(spec.timeoutMs).toBe(600_000);
    } finally {
      handle.close();
    }
  });
});

type SuiteVersionRow = { version: number; change_reason: string; snapshot_json: string };

function suiteVersionRows(
  handle: ReturnType<typeof createSqliteDatabase>,
  suiteId: string,
): SuiteVersionRow[] {
  return handle.client
    .prepare(
      "SELECT version, change_reason, snapshot_json FROM case_suite_versions WHERE suite_id = ? ORDER BY version",
    )
    .all(suiteId) as SuiteVersionRow[];
}

function insertUser(handle: ReturnType<typeof createSqliteDatabase>): void {
  handle.client
    .prepare(
      `INSERT INTO users
       (id, username, normalized_username, display_name, source, status,
        force_password_change, failed_login_attempts, created_at, updated_at, version)
       VALUES ('actor-1', 'actor', 'actor', 'Actor', 'local', 'active', 0, 0, ?, ?, 1)`,
    )
    .run(timestamp, timestamp);
}

function sequenceIds(): { next: () => string } {
  let next = 0;
  return { next: () => `policy-${++next}` };
}

async function associateSr(handle: ReturnType<typeof createSqliteDatabase>, srNum: string) {
  const repository = new SqliteDdtRepository(handle);
  const scope = {
    projectId: DEFAULT_PROJECT_ID,
    projectVersionId: "project-version-1",
    testStageId: "stage-1",
  };
  await repository.changeExecutionClassRange({
    scope,
    executionCaseDefinitionId: "case-1",
    included: true,
    expectedRevision: 0,
    updatedAt: timestamp,
  });
  await repository.setSrExecutionClass({
    scope,
    srNum,
    executionCaseDefinitionId: "case-1",
    expectedRevision: 0,
    updatedAt: timestamp,
  });
}

async function fixture() {
  const directory = await mkdtemp(resolve(tmpdir(), "autoforge-case-suites-"));
  temporaryDirectories.push(directory);
  const handle = createSqliteDatabase({
    databasePath: resolve(directory, "autoforge.sqlite"),
    migrationsFolder: resolve(import.meta.dirname, "../drizzle/sqlite"),
  });
  const catalog = new SqliteCaseCatalogRepository(handle);
  await new SqliteProjectStructureRepository(handle).createVersion({
    id: "project-version-1",
    projectId: DEFAULT_PROJECT_ID,
    name: "V1",
    normalizedName: "v1",
    recordedAt: timestamp,
  });
  await new SqliteProjectStructureRepository(handle).createStage({
    id: "stage-1",
    projectId: DEFAULT_PROJECT_ID,
    projectVersionId: "project-version-1",
    name: "System Test",
    normalizedName: "system test",
    description: "",
    recordedAt: timestamp,
  });
  await catalog.importCatalog({
    projectId: DEFAULT_PROJECT_ID,
    projectVersionId: "project-version-1",
    testStageId: "stage-1",
    sourceId: "source-1",
    objectKey: "jars/aa/source.jar",
    displayName: "source",
    importedAt: timestamp,
    inspection: {
      schemaVersion: 1,
      fileName: "source.jar",
      sha256: "a".repeat(64),
      sizeBytes: 128,
      classFileCount: 2,
      testClassCount: 2,
      testMethodCount: 2,
      hasRootTestNgXml: false,
      discoveryMode: "bytecode-annotations",
      warnings: [],
      classes: [
        {
          className: "com.example.SmokeTest",
          packageName: "com.example",
          simpleName: "SmokeTest",
          enabled: true,
          classLevelTest: false,
          groups: ["smoke"],
          methods: [
            {
              methodName: "smoke",
              descriptor: "()V",
              enabled: true,
              annotationSource: "method",
              groups: ["smoke"],
              dependsOnMethods: [],
              dependsOnGroups: [],
            },
          ],
        },
        {
          className: "com.example.SecondTest",
          packageName: "com.example",
          simpleName: "SecondTest",
          enabled: true,
          classLevelTest: false,
          groups: ["smoke"],
          methods: [
            {
              methodName: "second",
              descriptor: "()V",
              enabled: true,
              annotationSource: "method",
              groups: ["smoke"],
              dependsOnMethods: [],
              dependsOnGroups: [],
            },
          ],
        },
      ],
    },
    cases: [
      {
        caseDefinitionId: "case-1",
        caseVersionId: "version-1",
        candidate: {
          className: "com.example.SmokeTest",
          packageName: "com.example",
          simpleName: "SmokeTest",
          enabled: true,
          classLevelTest: false,
          groups: ["smoke"],
          parameters: { CASE: "level" },
          methods: [
            {
              methodName: "smoke",
              descriptor: "()V",
              enabled: true,
              annotationSource: "method",
              groups: ["smoke"],
              dependsOnMethods: [],
              dependsOnGroups: [],
            },
          ],
        },
        methods: [{ methodId: "method-1", methodIndex: 0 }],
      },
      {
        caseDefinitionId: "case-2",
        caseVersionId: "version-2",
        candidate: {
          className: "com.example.SecondTest",
          packageName: "com.example",
          simpleName: "SecondTest",
          enabled: true,
          classLevelTest: false,
          groups: ["smoke"],
          parameters: { CASE: "second" },
          methods: [
            {
              methodName: "second",
              descriptor: "()V",
              enabled: true,
              annotationSource: "method",
              groups: ["smoke"],
              dependsOnMethods: [],
              dependsOnGroups: [],
            },
          ],
        },
        methods: [{ methodId: "method-2", methodIndex: 0 }],
      },
    ],
  });
  await catalog.setAuthoritativeSource("source-1", DEFAULT_PROJECT_ID);
  return {
    handle,
    catalog,
    suites: new SqliteCaseSuiteRepository(handle),
    runners: new SqliteRunnerRepository(handle),
    batches: new SqliteRunBatchRepository(handle),
  };
}
