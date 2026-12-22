import { randomUUID } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@autoforge/domain";
import { createAttemptLogStore } from "../src/attempt-log-store";
import { createSqliteDatabase } from "../src/database";
import { runSqliteMigrations } from "../src/migrations";
import { createPostgresDatabase, runPostgresMigrations } from "../src/postgres-database";
import { PostgresAiAgentRepository } from "../src/postgres-ai-agent";
import { PostgresExecutionControlRepository } from "../src/postgres-execution-control";
import { PostgresIdentityAccessRepository } from "../src/postgres-identity-access";
import { SqliteAiAgentRepository } from "../src/sqlite-ai-agent";
import { SqliteExecutionControlRepository } from "../src/sqlite-execution-control";
import { SqliteIdentityAccessRepository } from "../src/sqlite-identity-access";

const since = "2026-12-21T00:00:00.000Z";
const afterLease = "2026-12-21T00:00:11.000Z";
const postgresUrl = process.env.AUTOFORGE_TEST_POSTGRES_URL;
const webhookMappingMigration = "0116_ai_agent_webhook_mappings.sql";

for (const dialect of ["sqlite", "postgresql"] as const) {
  describe.skipIf(dialect === "postgresql" && !postgresUrl)(
    `${dialect} asynchronous AI Agent`,
    () => {
      it("upgrades pending callbacks with defaults and snapshots new mappings at acceptance", async () => {
        const migrations = resolve(`packages/db/drizzle/${dialect}`);
        const previousMigrations = await mkdtemp(resolve(tmpdir(), "ai-agent-migrations-"));
        try {
          await cp(migrations, previousMigrations, {
            recursive: true,
            filter: (path) => !path.endsWith(".sql") || basename(path) < webhookMappingMigration,
          });
          const { repository, query, migrate, close } = await fixture(dialect, previousMigrations);
          try {
            await seedCaller(query, "operator");
            const url = "http://callback.internal/results";
            await query(
              `INSERT INTO ai_agent_settings(id,enabled,webhook_url,allowed_user_ids_json,key_hash,revision)
               VALUES ('default',1,?,'[]','fixture-hash',1)`,
              [url],
            );
            await query(
              `INSERT INTO ai_agent_requests(id,actor_id,username,content,webhook_url,phase,available_at,created_at,updated_at)
               VALUES ('before-upgrade','operator','operator','检查结果',?,'callback',?,?,?)`,
              [url, since, since, since],
            );
            await migrate(migrations);

            const initial = await repository.settings();
            expect(initial).toMatchObject({ revision: 1, webhookUrl: url, webhookMappings: [] });
            const webhookMappings = [
              { field: "receiver", source: "username" },
              { field: "content", source: "msg" },
              { field: "messageType", source: "literal", value: "执行反馈" },
            ] as const;
            const configured = { ...initial, revision: 2, webhookMappings: [...webhookMappings] };
            expect(await repository.saveSettings(configured)).toBe(true);
            expect(await repository.settings()).toEqual(configured);
            const request = {
              id: randomUUID(),
              actorId: "operator",
              username: "operator",
              content: "查看任务",
              newSession: false,
              requestKey: "mapped-request",
              settingsRevision: configured.revision,
              receivedAt: since,
            };
            expect(await repository.enqueue(request)).toMatchObject({ webhookMappings });
            expect(
              await repository.saveSettings({ ...initial, revision: 3, webhookMappings: [] }),
            ).toBe(true);
            expect(await repository.get(request.id)).toMatchObject({ webhookMappings });
            expect(await repository.get("before-upgrade")).toMatchObject({
              webhookUrl: url,
              webhookMappings: [],
            });
          } finally {
            await close();
          }
        } finally {
          await rm(previousMigrations, { recursive: true, force: true });
        }
      });

      it("persists one wakeup per request and fences abandoned background leases", async () => {
        const { repository, query, close } = await fixture(dialect);
        try {
          await seedCaller(query, "operator");
          const settings = {
            revision: 1,
            enabled: true,
            webhookUrl: "http://callback.internal/results",
            webhookMappings: [],
            keyHash: "fixture-hash",
          };
          expect(await repository.saveSettings(settings)).toBe(true);
          expect(await repository.saveSettings(settings)).toBe(false);
          expect(await repository.settings()).toEqual(settings);
          const request = {
            id: randomUUID(),
            actorId: "operator",
            username: "operator",
            content: "  查看任务  ",
            newSession: false,
            requestKey: "integration-017",
            settingsRevision: 1,
            receivedAt: since,
          };
          const [first, replay] = await Promise.all([
            repository.enqueue(request),
            repository.enqueue({ ...request, id: randomUUID() }),
          ]);
          expect(first?.id).toBe(replay?.id);
          expect(first?.content).toBe(request.content);
          const table = dialect === "sqlite" ? "queue_jobs" : "transactional_outbox";
          const wakeups = await query(`SELECT payload_json FROM ${table}`);
          const raw = wakeups[0]?.payload_json;
          const payload = typeof raw === "string" ? JSON.parse(raw) : raw;
          expect(wakeups).toHaveLength(1);
          expect(dialect === "sqlite" ? payload : payload.payload).toEqual({
            requestId: first!.id,
          });
          expect(
            await repository.enqueue({
              ...request,
              id: randomUUID(),
              requestKey: null,
              settingsRevision: 88,
            }),
          ).toBeNull();

          const leases = await Promise.all(
            ["worker-1", "worker-2"].map((leaseToken) =>
              repository.claim({
                leaseToken,
                now: since,
                expiresAt: "2026-12-21T00:00:10.000Z",
              }),
            ),
          );
          expect(leases.filter(Boolean)).toHaveLength(1);
          const active = await repository.claim({
            leaseToken: "recovered",
            now: afterLease,
            expiresAt: "2026-12-21T00:00:50.000Z",
          });
          expect(active?.id).toBe(first?.id);
          expect(
            await repository.transition(leases.find(Boolean)!, { phase: "delivered" }, afterLease),
          ).toBe(false);
          expect(
            await repository.transition(
              active!,
              { phase: "callback", result: { content: "已处理", access: [] } },
              afterLease,
            ),
          ).toBe(true);
          expect((await repository.get(first!.id))?.result).toEqual({
            content: "已处理",
            access: [],
          });
        } finally {
          await close();
        }
      });

      it("serializes conversation turns, keeps old sessions and advances while a batch is running", async () => {
        const { repository, query, close } = await fixture(dialect);
        try {
          await seedCaller(query, "operator");
          await seedCaller(query, "viewer");
          await repository.saveSettings({
            revision: 1,
            enabled: true,
            webhookUrl: "http://callback.internal/results",
            webhookMappings: [],
            keyHash: "fixture-hash",
          });
          const request = {
            actorId: "operator",
            username: "operator",
            content: "发起回归",
            settingsRevision: 1,
            newSession: false,
            receivedAt: since,
            requestKey: "start",
            id: randomUUID(),
          };
          const first = await repository.enqueue(request);
          expect(first).toMatchObject({ sessionId: request.id, turnNumber: 1 });
          const second = await repository.enqueue({
            ...request,
            content: "暂停它",
            requestKey: "pause",
            id: randomUUID(),
          });
          expect(second).toMatchObject({ sessionId: request.id, turnNumber: 2 });
          const lease = (leaseToken: string) =>
            repository.claim({ leaseToken, now: since, expiresAt: afterLease });
          const running = await lease("first");
          expect(running?.id).toBe(first?.id);
          expect(await lease("blocked")).toBeNull();
          const session = { actorId: request.actorId, sessionId: request.id };
          expect(await repository.conversationRevision(session)).toBe(0);
          expect(
            await repository.transition(
              running!,
              {
                phase: "waiting",
                result: { content: "回归批次已发起", access: [] },
                availableAt: afterLease,
              },
              since,
            ),
          ).toBe(true);
          expect(await repository.conversationRevision(session)).toBe(1);
          expect(await repository.conversationTurns(session, 16)).toEqual([
            {
              content: request.content,
              result: { content: "回归批次已发起", access: [] },
              turnNumber: 1,
            },
          ]);
          const paused = await lease("second");
          expect(paused?.id).toBe(second?.id);
          expect(
            await repository.transition(
              paused!,
              {
                phase: "callback",
                result: { content: "已暂停", access: [] },
                availableAt: afterLease,
              },
              since,
            ),
          ).toBe(true);

          const reset = { ...request, id: randomUUID(), requestKey: "reset", newSession: true };
          const [opened, replay] = await Promise.all([
            repository.enqueue(reset),
            repository.enqueue({ ...reset, id: randomUUID() }),
          ]);
          expect(replay?.sessionId).toBe(opened?.sessionId);
          expect(opened?.turnNumber).toBe(1);
          expect(opened?.sessionId).not.toBe(first?.sessionId);
          const active = {
            ...request,
            id: randomUUID(),
            requestKey: "second-reset",
            newSession: true,
          };
          await repository.enqueue(active);
          expect((await repository.enqueue(reset))?.sessionId).toBe(opened?.sessionId);
          const followUp = await repository.enqueue({
            ...request,
            id: randomUUID(),
            requestKey: "follow-up",
          });
          expect(followUp).toMatchObject({ sessionId: active.id, turnNumber: 2 });
          expect(await repository.conversationTurns(session, 16)).toHaveLength(2);

          const other = {
            ...request,
            id: randomUUID(),
            actorId: "viewer",
            username: "viewer",
            requestKey: "start",
          };
          expect(await repository.enqueue(other)).toMatchObject({
            sessionId: other.id,
            turnNumber: 1,
          });
          expect(
            await repository.conversationRevision({ ...session, actorId: "viewer" }),
          ).toBeNull();
          expect(await repository.conversationTurns({ ...session, actorId: "viewer" }, 16)).toEqual(
            [],
          );

          const history = await repository.listHistory({ username: "operator", limit: 2 });
          expect(history).toHaveLength(2);
          const cursor = { createdAt: history[1]!.createdAt, id: history[1]!.id };
          const older = await repository.listHistory({ username: "operator", cursor, limit: 10 });
          expect(new Set([...history, ...older].map(({ id }) => id)).size).toBe(5);
          expect(older.every(({ username }) => username === "operator")).toBe(true);
        } finally {
          await close();
        }
      });

      it("replays a saved pause after a later resume without pausing the batch again", async () => {
        const { controls, identities, query, close } = await fixture(dialect);
        try {
          await query(
            `INSERT INTO run_batches(id,suite_id,suite_name,suite_version,status,retry_limit,environment_json,total_runs,project_id,created_at,updated_at)
          VALUES ('batch','suite','Assistant test',1,'running',0,'[]',1,?,?,?)`,
            [DEFAULT_PROJECT_ID, since, since],
          );
          await query(
            `INSERT INTO execution_runs(id,batch_id,case_definition_id,case_version,display_name,class_name,status,attempt_count,created_at,updated_at)
          VALUES ('run','batch','case',1,'Case','Example.Test','queued',0,?,?)`,
            [since, since],
          );
          const pause = {
            batchId: "batch",
            actorId: "operator",
            action: "pause" as const,
            requestedAt: since,
            eventId: "pause-event",
            commandId: "agent-pause",
          };
          expect(await controls.changeBatchScheduling(pause)).toBe(true);
          expect(
            await controls.changeBatchScheduling({
              ...pause,
              action: "resume",
              requestedAt: afterLease,
              eventId: "resume-event",
              commandId: "agent-resume",
            }),
          ).toBe(true);
          expect(
            await controls.changeBatchScheduling({
              ...pause,
              requestedAt: afterLease,
              eventId: "replayed-pause",
            }),
          ).toBe(true);
          expect(
            (await query("SELECT pause_requested_at FROM run_batches WHERE id='batch'"))[0]
              ?.pause_requested_at,
          ).toBeNull();
          const stop = {
            batchId: "batch",
            actorId: "operator",
            reason: "已完成测试",
            requestedAt: afterLease,
            eventId: "stop-event",
            commandId: "agent-stop",
          };
          const cancelled = await controls.terminateBatch(stop);
          expect(cancelled).toBe(1);
          expect(await controls.terminateBatch(stop)).toBe(cancelled);

          const audit = {
            id: pause.commandId,
            actorType: "user" as const,
            actorId: pause.actorId,
            action: "run_batch.pause",
            resourceType: "run_batch",
            resourceId: pause.batchId,
            projectId: DEFAULT_PROJECT_ID,
            result: "succeeded" as const,
            requestId: pause.commandId,
            details: {},
            recordedAt: since,
          };
          await identities.appendAudit(audit, { onDuplicate: "ignore" });
          await identities.appendAudit(
            { ...audit, recordedAt: afterLease },
            { onDuplicate: "ignore" },
          );
          expect(
            await query("SELECT actor_id,recorded_at FROM audit_events WHERE id=?", [audit.id]),
          ).toEqual([{ actor_id: pause.actorId, recorded_at: since }]);
        } finally {
          await close();
        }
      });

      it("resolves display versions and task names within scope and keeps historical batches readable", async () => {
        const { repository, query, close } = await fixture(dialect);
        try {
          for (const project of ["payments", "unrelated"])
            await query(
              "INSERT INTO projects(id,name,slug,created_at,updated_at) VALUES (?,?,?,?,?)",
              [project, project === "payments" ? "支付项目" : "其他项目", project, since, since],
            );
          for (const [id, project, name] of [
            ["version-231", "payments", "2.3.1"],
            ["version-232", "payments", "2.3.2"],
            ["other-version", "unrelated", "2.3.1"],
          ] as const)
            await query(
              "INSERT INTO project_versions(id,project_id,name,normalized_name,created_at,updated_at) VALUES (?,?,?,?,?,?)",
              [id, project, name, name, since, since],
            );
          for (const [id, project, version, status] of [
            ["task-231", "payments", "version-231", "active"],
            ["task-232", "payments", "version-232", "active"],
            ["other-task", "unrelated", "other-version", "active"],
            ["archived-task", "payments", "version-231", "archived"],
          ] as const)
            await query(
              "INSERT INTO case_suites(id,name,version,project_id,policy_json,status,created_at,updated_at) VALUES (?,?,1,?,?,?,?,?)",
              [
                id,
                "支付回归",
                project,
                JSON.stringify({ projectVersionId: version }),
                status,
                since,
                since,
              ],
            );

          const taskQuery = {
            project: null,
            version: "２.３.１",
            query: "支付回归",
            exact: true,
            projectIds: ["payments"],
            limit: 6,
          };
          expect((await repository.tasks(taskQuery)).map(({ id }) => id)).toEqual(["task-231"]);
          expect(await repository.tasks({ ...taskQuery, version: "2.3.3" })).toEqual([]);
          expect(
            (await repository.tasks({ ...taskQuery, version: null })).map(({ id }) => id),
          ).toEqual(["task-231", "task-232"]);

          await query(
            `INSERT INTO run_batches(id,suite_id,suite_name,suite_version,status,retry_limit,environment_json,total_runs,project_id,policy_json,sequence_number,created_at,updated_at)
             VALUES ('historical-batch','archived-task','支付旧回归',1,'succeeded',0,'[]',1,'payments',?,42,?,?)`,
            [JSON.stringify({ projectVersionId: "version-231" }), since, since],
          );
          const batchQuery = {
            project: "支付项目",
            version: "2.3.1",
            task: "支付旧回归",
            reference: "＃４２",
            activeOnly: false,
            projectIds: ["payments"],
            limit: 6,
          };
          expect((await repository.batches(batchQuery)).map(({ id }) => id)).toEqual([
            "historical-batch",
          ]);
          expect(
            (await repository.batches({ ...batchQuery, task: "支付回归", reference: null })).map(
              ({ id }) => id,
            ),
          ).toEqual(["historical-batch"]);
          expect(await repository.batches({ ...batchQuery, activeOnly: true })).toEqual([]);
          expect(await repository.batches({ ...batchQuery, projectIds: ["unrelated"] })).toEqual(
            [],
          );

          for (const number of [43, 44])
            await query(
              `INSERT INTO run_batches(id,suite_id,suite_name,suite_version,status,retry_limit,environment_json,total_runs,project_id,policy_json,sequence_number,created_at,updated_at)
               VALUES (?,'task-231','支付回归',1,'running',0,'[]',1,'payments',?,?,?,?)`,
              [
                `active-${number}`,
                JSON.stringify({ projectVersionId: "version-231" }),
                number,
                since,
                since,
              ],
            );
          const activeQuery = {
            ...batchQuery,
            task: "支付回归",
            reference: null,
            activeOnly: true,
          };
          expect(
            (await repository.batches(activeQuery)).map(({ sequenceNumber }) => sequenceNumber),
          ).toEqual([44, 43]);
          expect(
            (await repository.batches({ ...activeQuery, reference: "#43" })).map(({ id }) => id),
          ).toEqual(["active-43"]);
        } finally {
          await close();
        }
      });
    },
  );
}

function seedCaller(query: Awaited<ReturnType<typeof fixture>>["query"], id: string) {
  return query(
    `INSERT INTO users(id,username,normalized_username,display_name,source,status,created_at,updated_at)
     VALUES (?,?,?,?,'local','active',?,?)`,
    [id, id, id, id, since, since],
  );
}

async function fixture(
  dialect: "sqlite" | "postgresql",
  migrationsFolder = resolve(`packages/db/drizzle/${dialect}`),
) {
  const directory = await mkdtemp(resolve(tmpdir(), "autoforge-agent-"));
  const logStore = createAttemptLogStore(directory);
  if (dialect === "sqlite") {
    const sqlite = createSqliteDatabase({
      databasePath: resolve(directory, "agent.sqlite"),
      migrationsFolder,
    });
    return {
      repository: new SqliteAiAgentRepository(sqlite),
      controls: new SqliteExecutionControlRepository(sqlite, logStore),
      identities: new SqliteIdentityAccessRepository(sqlite),
      migrate: (folder: string) => runSqliteMigrations(sqlite.client, folder),
      query: async (text: string, values: Array<string | number | null> = []) => {
        const statement = sqlite.client.prepare(text);
        if (statement.reader) return statement.all(...values) as Array<Record<string, unknown>>;
        statement.run(...values);
        return [];
      },
      close: async () => {
        sqlite.close();
        await rm(directory, { recursive: true, force: true });
      },
    };
  }
  const schema = `ai_agent_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: postgresUrl!, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(postgresUrl!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const postgres = createPostgresDatabase({
    connectionString: url.toString(),
    migrationsFolder,
    poolMax: 2,
  });
  const close = async () => {
    await postgres.close();
    try {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await admin.end();
      await rm(directory, { recursive: true, force: true });
    }
  };
  try {
    await postgres.ready;
  } catch (error) {
    await close();
    throw error;
  }
  return {
    repository: new PostgresAiAgentRepository(postgres),
    controls: new PostgresExecutionControlRepository(postgres, logStore),
    identities: new PostgresIdentityAccessRepository(postgres),
    migrate: (folder: string) => runPostgresMigrations(postgres.pool, folder),
    query: async (text: string, values: Array<string | number | null> = []) => {
      let index = 0;
      return (
        await postgres.pool.query(
          text.replaceAll("?", () => `$${++index}`),
          values,
        )
      ).rows as Array<Record<string, unknown>>;
    },
    close,
  };
}
