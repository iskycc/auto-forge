import { randomUUID } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { aiModelConfigurationSchema } from "@autoforge/contracts";
import { DEFAULT_PROJECT_ID } from "@autoforge/domain";
import { createAttemptLogStore } from "../src/attempt-log-store";
import { createSqliteDatabase } from "../src/database";
import { runSqliteMigrations } from "../src/migrations";
import { createPostgresDatabase, runPostgresMigrations } from "../src/postgres-database";
import { PostgresAiAgentRepository } from "../src/postgres-ai-agent";
import { PostgresAiAnalysisRepository } from "../src/postgres-ai-analysis";
import { PostgresExecutionControlRepository } from "../src/postgres-execution-control";
import { PostgresIdentityAccessRepository } from "../src/postgres-identity-access";
import { SqliteAiAgentRepository } from "../src/sqlite-ai-agent";
import { SqliteAiAnalysisRepository } from "../src/sqlite-ai-analysis";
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
              { field: "content", source: "message" },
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
              httpReplyDeadlineAt: null,
              httpReplyDeliveredAt: null,
            });
            const legacyMappings = JSON.stringify({
              schemaVersion: 1,
              mappings: [{ field: "content", source: "msg" }],
            });
            await query(
              "UPDATE ai_agent_requests SET webhook_mappings_json=? WHERE id='before-upgrade'",
              [legacyMappings],
            );
            await query("UPDATE ai_agent_settings SET webhook_mappings_json=? WHERE id='default'", [
              legacyMappings,
            ]);
            const renamed = [{ field: "content", source: "message" }];
            expect(await repository.settings()).toMatchObject({ webhookMappings: renamed });
            expect(await repository.get("before-upgrade")).toMatchObject({
              webhookMappings: renamed,
            });
          } finally {
            await close();
          }
        } finally {
          await rm(previousMigrations, { recursive: true, force: true });
        }
      });

      it("claims different users concurrently and preserves a user's order across new conversations", async () => {
        const { repository, query, close } = await fixture(dialect);
        try {
          await enableAssistant(repository);
          await seedCaller(query, "alice");
          await seedCaller(query, "bob");
          const first = await repository.enqueue(assistantRequest("alice", "alice-first"));
          const second = await repository.enqueue({
            ...assistantRequest("alice", "alice-second"),
            newSession: true,
            receivedAt: new Date(Date.parse(since) - 50).toISOString(),
          });
          const independent = await repository.enqueue(assistantRequest("bob", "bob-first"));
          expect(first?.sessionId).not.toBe(second?.sessionId);
          const claim = (leaseToken: string, lane: "request" | "callback" = "request") =>
            repository.claim({ leaseToken, now: since, expiresAt: afterLease, lane });
          expect(await claim("callback-before-result", "callback")).toBeNull();
          expect(
            await repository.claim({
              leaseToken: "web-head-start",
              now: since,
              expiresAt: afterLease,
              lane: "request",
              createdBefore: new Date(Date.parse(since) - 1_000).toISOString(),
            }),
          ).toBeNull();
          const simultaneous = await Promise.all([
            claim("lane-1"),
            claim("lane-2"),
            claim("lane-3"),
          ]);
          expect(simultaneous.flatMap((work) => (work ? [work.id] : [])).sort()).toEqual(
            [first!.id, independent!.id].sort(),
          );
          const alice = simultaneous.find((work) => work?.id === first?.id)!;
          expect(await repository.transition(alice, { phase: "action" }, since)).toBe(true);
          const command = await claim("alice-action");
          expect(command?.id).toBe(first?.id);
          expect(await claim("same-user-still-blocked")).toBeNull();

          const result = { content: "操作已提交", access: [] };
          expect(await repository.transition(command!, { phase: "callback", result }, since)).toBe(
            true,
          );
          expect((await claim("slow-callback", "callback"))?.id).toBe(first?.id);
          expect((await claim("alice-next"))?.id).toBe(second?.id);
        } finally {
          await close();
        }
      });

      it("scopes live results to the caller and preserves them after webhook failure", async () => {
        const { repository, query, close } = await fixture(dialect);
        try {
          await enableAssistant(repository);
          await seedCaller(query, "alice");
          await seedCaller(query, "bob");
          const { id } = (await repository.enqueue(assistantRequest("alice", "live-result")))!;
          expect(await repository.resultForActor(id, "alice")).toEqual({ result: null });
          expect(await repository.resultForActor(id, "bob")).toBeNull();
          expect(await repository.resultForActor("unavailable", "alice")).toBeNull();
          const work = await repository.claim({
            lane: "request",
            leaseToken: "result-lease",
            now: since,
            expiresAt: afterLease,
          });
          const result = { content: "请提供版本号。", access: [] };
          expect(await repository.transition(work!, { phase: "callback", result }, since)).toBe(
            true,
          );
          const callback = await repository.claim({
            lane: "callback",
            leaseToken: "callback-lease",
            now: since,
            expiresAt: afterLease,
          });
          expect(await repository.resultForActor(id, "alice")).toEqual({ result });
          expect(
            await repository.transition(
              callback!,
              { phase: "delivery_failed", callbackAttempts: 6, result },
              since,
            ),
          ).toBe(true);
          expect(await repository.resultForActor(id, "alice")).toEqual({ result });
          expect(await repository.resultForActor(id, "bob")).toBeNull();
        } finally {
          await close();
        }
      });

      it("gives waiting assistants the next model slot and lets initial analysis use the remaining quota", async () => {
        const { repository, models, query, close } = await fixture(dialect);
        try {
          await enableAssistant(repository);
          await seedCaller(query, "alice");
          await seedCaller(query, "bob");
          const configuration = aiModelConfigurationSchema.parse({
            baseUrl: "http://model.internal/v1",
            modelId: "fixture",
            concurrency: 2,
          });
          await models.saveConfiguration({ revision: 1, configuration, encryptedKey: null }, 0);
          const time = (offset: number) => new Date(Date.parse(since) + offset).toISOString();
          const admission = (token: string, now = since) => ({
            token,
            configuration,
            revision: 1,
            now,
            expiresAt: time(60_000),
            tokens: 100,
          });
          const claim = (leaseToken: string, now = since) =>
            repository.claim({ leaseToken, now, expiresAt: afterLease, lane: "request" });
          expect(await models.reserveModel(admission("already-analyzing"))).toBe(true);
          const alice = await repository.enqueue(assistantRequest("alice", "alice-one"));
          await repository.enqueue({ ...assistantRequest("alice", "alice-two"), newSession: true });
          expect(await models.reserveModel(admission("analysis-must-yield"))).toBe(false);
          const waiting = (await claim("alice-preparing"))!;
          expect(waiting.id).toBe(alice?.id);
          expect(await models.reserveModel(admission("not-before-preparation"))).toBe(false);
          expect(
            await repository.transition(
              waiting,
              { phase: "queued", availableAt: time(1_000) },
              since,
            ),
          ).toBe(true);
          expect(await models.reserveModel(admission("not-during-short-retry"))).toBe(false);

          const work = (await claim("alice-model", time(1_000)))!;
          expect(
            await models.reserveModel({
              ...admission("obsolete-worker", time(1_000)),
              assistant: { requestId: work.id, leaseToken: waiting.leaseToken },
            }),
          ).toBe(false);
          expect(
            await models.reserveModel({
              ...admission("alice-active", time(1_000)),
              assistant: { requestId: work.id, leaseToken: work.leaseToken },
            }),
          ).toBe(true);
          expect((await models.runtime({ now: time(1_000) })).activeRequests).toBe(2);
          await models.releaseModel("already-analyzing");
          expect(await models.reserveModel(admission("analysis-in-parallel", time(1_000)))).toBe(
            true,
          );

          const bob = await repository.enqueue(assistantRequest("bob", "bob-one"));
          const preparing = await claim("abandoned-preparation", time(1_000));
          expect(preparing?.id).toBe(bob?.id);
          await models.releaseModel("analysis-in-parallel");
          expect(await models.reserveModel(admission("bob-has-priority", time(2_000)))).toBe(false);
          expect(
            await models.reserveModel(admission("abandoned-priority-expired", time(7_000))),
          ).toBe(true);
          expect((await models.runtime({ now: time(7_000) })).activeRequests).toBe(2);
        } finally {
          await close();
        }
      });

      it("reserves fast replies for HTTP and releases expired requests to the callback worker", async () => {
        const { repository, query, close } = await fixture(dialect);
        try {
          await seedCaller(query, "operator");
          await repository.saveSettings({
            revision: 1,
            enabled: true,
            webhookUrl: "http://callback.internal/results",
            webhookMappings: [],
            keyHash: "fixture-hash",
          });
          const time = (offset: number) => new Date(Date.now() + offset).toISOString();
          const claim = (leaseToken: string) =>
            repository.claim({ leaseToken, now: time(0), expiresAt: time(60_000) });
          const submission = {
            actorId: "operator",
            username: "operator",
            content: "查看任务",
            newSession: false,
            settingsRevision: 1,
          };
          const fast = {
            ...submission,
            id: randomUUID(),
            requestKey: "fast-query",
            receivedAt: time(0),
            httpReplyDeadlineAt: time(25_000),
          };
          await repository.enqueue(fast);
          expect(await repository.readyHttpReplies([fast.id])).toEqual([]);
          const answer = { content: "项目中的任务", access: [] };
          const work = (await claim("fast-working"))!;
          expect(
            await repository.transition(work, { phase: "callback", result: answer }, time(0)),
          ).toBe(true);
          expect(await claim("callback-too-early")).toBeNull();
          expect(await repository.readyHttpReplies([fast.id])).toEqual([
            { id: fast.id, actorId: "operator", result: answer, httpReplyDeliveredAt: null },
          ]);
          expect(
            (
              await Promise.all([
                repository.completeHttpReply(fast.id, time(0)),
                repository.completeHttpReply(fast.id, time(0)),
              ])
            ).filter(Boolean),
          ).toHaveLength(1);
          expect(await repository.get(fast.id)).toMatchObject({
            phase: "delivered",
            callbackAttempts: 0,
            httpReplyDeliveredAt: expect.any(String),
          });
          expect(await claim("no-duplicate-callback")).toBeNull();
          expect(
            await repository.enqueue({
              ...fast,
              id: randomUUID(),
              httpReplyDeadlineAt: time(60_000),
            }),
          ).toMatchObject({
            id: fast.id,
            httpReplyDeadlineAt: fast.httpReplyDeadlineAt,
            result: answer,
          });

          const slow = {
            ...submission,
            id: randomUUID(),
            requestKey: "slow-query",
            receivedAt: time(-28_000),
            httpReplyDeadlineAt: time(-3_000),
          };
          await repository.enqueue(slow);
          const delayed = (await claim("slow-working"))!;
          expect(
            await repository.transition(delayed, { phase: "callback", result: answer }, time(0)),
          ).toBe(true);
          // A delayed HTTP write must also lose with a timestamp captured before the expiry.
          expect(await repository.completeHttpReply(slow.id, slow.receivedAt)).toBe(false);
          const callback = (await claim("slow-callback"))!;
          expect(callback).toMatchObject({ id: slow.id, phase: "callback", result: answer });
          expect(await repository.readyHttpReplies([slow.id])).toEqual([]);
          expect(await repository.completeHttpReply(slow.id, time(0))).toBe(false);
          expect(
            await repository.transition(
              callback,
              { phase: "delivered", callbackAttempts: 1 },
              time(0),
            ),
          ).toBe(true);
          expect(await repository.get(slow.id)).toMatchObject({
            phase: "delivered",
            callbackAttempts: 1,
            httpReplyDeliveredAt: null,
          });
        } finally {
          await close();
        }
      });

      it("persists a report and future wakeup once and recovers abandoned occurrences", async () => {
        const { repository, query, close } = await fixture(dialect);
        try {
          await seedCaller(query, "operator");
          const webhookUrl = "http://callback.internal/results";
          const webhookMappings = [{ field: "reply", source: "message" as const }];
          await repository.saveSettings({
            revision: 1,
            enabled: true,
            webhookUrl,
            webhookMappings,
            keyHash: "fixture-hash",
          });
          const parent = await repository.enqueue({
            id: randomUUID(),
            actorId: "operator",
            username: "operator",
            content: "定时汇报进展",
            requestKey: "report-plan",
            newSession: false,
            settingsRevision: 1,
            receivedAt: since,
          });
          const claim = (leaseToken: string, now: string) =>
            repository.claim({
              leaseToken,
              now,
              expiresAt: new Date(Date.parse(now) + 10_000).toISOString(),
            });
          const expired = (await claim("plan-abandoned", since))!;
          const plan = (await claim("plan-recovered", afterLease))!;
          const firstDue = "2026-12-21T00:30:00.000Z";
          const followingDue = "2026-12-21T01:00:00.000Z";
          const report = {
            id: randomUUID(),
            content: "定时汇报批次 #123 的执行进展",
            scheduledFor: firstDue,
            action: {
              action: "report_progress" as const,
              targetId: "batch-123",
              projectId: DEFAULT_PROJECT_ID,
              intervalMinutes: 30,
              timeZone: "Asia/Shanghai",
            },
          };
          const next = {
            phase: "callback" as const,
            result: { content: "已安排汇报", access: [] },
            scheduledReport: report,
          };
          expect(await repository.transition(expired, next, afterLease)).toBe(false);
          expect(await repository.get(report.id)).toBeNull();
          await expect(
            repository.transition(
              plan,
              { ...next, scheduledReport: { ...report, id: plan.id } },
              afterLease,
            ),
          ).rejects.toThrow();
          expect(await repository.get(plan.id)).toMatchObject({ phase: "queued" });
          expect(await repository.transition(plan, next, afterLease)).toBe(true);
          expect(await repository.transition(plan, next, afterLease)).toBe(false);
          const wakeupTable = dialect === "sqlite" ? "queue_jobs" : "transactional_outbox";
          const wakeups = await query(
            `SELECT available_at FROM ${wakeupTable} WHERE message_id=?`,
            [report.id],
          );
          expect(new Date(String(wakeups[0]?.available_at)).toISOString()).toBe(firstDue);
          const acknowledgement = (await claim("acknowledgement", afterLease))!;
          expect(acknowledgement.id).toBe(parent?.id);
          await repository.transition(acknowledgement, { phase: "delivered" }, afterLease);
          await repository.saveSettings({
            revision: 2,
            enabled: true,
            webhookUrl: "http://callback.internal/new",
            webhookMappings: [],
            keyHash: "fixture-hash",
          });
          expect(await claim("too-early", "2026-12-21T00:29:59.999Z")).toBeNull();
          const [first, duplicate] = await Promise.all([
            claim("first", firstDue),
            claim("duplicate", firstDue),
          ]);
          expect([first, duplicate].filter(Boolean)).toHaveLength(1);
          const live = (first ?? duplicate)!;
          expect(live).toMatchObject({
            id: report.id,
            sessionId: null,
            reportScheduleId: parent?.id,
            reportScheduledFor: firstDue,
            webhookUrl,
            webhookMappings,
          });
          const following = { ...report, id: randomUUID(), scheduledFor: followingDue };
          expect(
            await repository.transition(live, { ...next, scheduledReport: following }, firstDue),
          ).toBe(true);
          expect(await repository.get(following.id)).toMatchObject({
            reportScheduleId: parent?.id,
            reportScheduledFor: followingDue,
            webhookUrl,
            webhookMappings,
          });
        } finally {
          await close();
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

          for (const [stage, version, name, kind] of [
            ["journey-stage", "version-231", "SIT", "journey"],
            ["standard-stage", "version-232", "SIT", "standard"],
          ] as const) {
            await query(
              `INSERT INTO test_stages(id,project_id,project_version_id,name,normalized_name,position,created_at,updated_at)
                VALUES (?,'payments',?,?,LOWER(?),1,?,?)`,
              [stage, version, name, name, since, since],
            );
            await query(
              `INSERT INTO ddt_cases(id,project_id,project_version_id,test_stage_id,case_id,case_id_normalized,
                 sr_num,sr_num_normalized,case_kind,data_json,created_at,updated_at)
                VALUES (?,'payments',?,?,'支付_A','支付_a','SR123','sr123',?,'{}',?,?)`,
              [`case-${kind}`, version, stage, kind, since, since],
            );
          }
          const caseQuery = {
            projectIds: ["payments"],
            project: null,
            version: null,
            stage: "SIT",
            target: { caseId: "支付_A", caseKind: null },
            limit: 6,
          };
          expect((await repository.cases(caseQuery)).map(({ kind }) => kind)).toEqual([
            "journey",
            "standard",
          ]);
          expect(
            await repository.cases({
              ...caseQuery,
              version: "2.3.1",
              target: { caseId: "支付_a", caseKind: "journey" },
            }),
          ).toMatchObject([
            { projectId: "payments", testStageId: "journey-stage", kind: "journey" },
          ]);
          expect(await repository.cases({ ...caseQuery, projectIds: ["unrelated"] })).toEqual([]);
          await query("UPDATE test_stages SET status='archived' WHERE id=?", ["journey-stage"]);
          expect(
            (await repository.cases({ ...caseQuery, activeScopeOnly: true })).map(
              ({ kind }) => kind,
            ),
          ).toEqual(["standard"]);
          await query("UPDATE project_versions SET status='archived' WHERE id=?", ["version-232"]);
          expect(await repository.cases({ ...caseQuery, activeScopeOnly: true })).toEqual([]);
          expect(await repository.cases(caseQuery)).toHaveLength(2);
        } finally {
          await close();
        }
      });

      it("reads pending runs and true batch timestamps with only comparable history", async () => {
        const { repository, query, close } = await fixture(dialect);
        const firstClaim = "2026-12-21T00:05:00.000Z";
        const finish = "2026-12-21T00:25:00.000Z";
        try {
          for (const [id, status, concurrency, revision] of [
            ["current", "running", 4, 2],
            ["comparable", "succeeded", 4, 2],
            ["other-parallelism", "succeeded", 8, 2],
            ["other-suite-revision", "succeeded", 4, 1],
            ["cancelled", "cancelled", 4, 2],
            ["abnormal", "failed", 4, 2],
            ["baseline-only", "succeeded", 4, 2],
            ["paused-history", "succeeded", 4, 2],
            ["future", "scheduled", 4, 2],
          ] as const) {
            await query(
              `INSERT INTO run_batches(id,suite_id,suite_name,suite_version,status,retry_limit,environment_json,
                  total_runs,project_id,policy_json,created_at,updated_at,scheduled_for)
                VALUES (?,'suite','支付回归',?,?,1,'[]',4,?,?,?,?,?)`,
              [
                id,
                revision,
                status,
                DEFAULT_PROJECT_ID,
                JSON.stringify({ concurrency }),
                since,
                finish,
                id === "future" ? finish : since,
              ],
            );
            if (id === "future") continue;
            const baselineOnly = id === "baseline-only";
            await query(
              `INSERT INTO run_batch_status_events(id,batch_id,from_status,to_status,batch_version,reason,recorded_at)
                VALUES (?,?,?,'running',2,?,?)`,
              [
                `${id}-running`,
                id,
                baselineOnly ? null : "scheduled",
                baselineOnly ? "history.baseline" : "assignment.claimed",
                firstClaim,
              ],
            );
            if (status !== "running")
              await query(
                `INSERT INTO run_batch_status_events(id,batch_id,from_status,to_status,batch_version,reason,recorded_at)
                  VALUES (?,?,'running',?,3,'attempt.completed',?)`,
                [`${id}-end`, id, status, finish],
              );
          }
          await query(
            `INSERT INTO run_batch_status_events(id,batch_id,from_status,to_status,batch_version,reason,recorded_at)
              VALUES ('historical-pause','baseline-only','running','running',3,'batch.scheduling_paused',?)`,
            [firstClaim],
          );
          await query("UPDATE run_batches SET queue_resumed_at=? WHERE id='paused-history'", [
            "2026-12-21T00:10:00.000Z",
          ]);
          for (const status of ["succeeded", "queued", "assigned", "running"]) {
            await query(
              `INSERT INTO execution_runs(id,batch_id,case_definition_id,case_version,display_name,class_name,
                status,attempt_count,created_at,updated_at)
                VALUES (?,'current',?,1,'Case','Example.Test',?,0,?,?)`,
              [`case-${status}`, status, status, since, since],
            );
          }
          expect(await repository.executionProgress("current", DEFAULT_PROJECT_ID)).toMatchObject({
            startedAt: firstClaim,
            endedAt: null,
            total: 4,
            queued: 1,
            assigned: 1,
            running: 1,
            passed: 1,
          });
          expect(await repository.executionProgress("current", "other-project")).toBeNull();
          expect(await repository.executionProgress("cancelled", DEFAULT_PROJECT_ID)).toMatchObject(
            {
              startedAt: firstClaim,
              endedAt: finish,
              status: "cancelled",
            },
          );
          expect(await repository.executionTimingHistory("current", DEFAULT_PROJECT_ID)).toEqual([
            { startedAt: firstClaim, endedAt: finish },
          ]);
          expect(await repository.executionTimingHistory("current", "other-project")).toEqual([]);
          expect(
            (
              await repository.batches({
                projectIds: [DEFAULT_PROJECT_ID],
                project: null,
                version: null,
                task: null,
                reference: null,
                limit: 10,
                activeOnly: true,
                inFlightAt: firstClaim,
                tasksOnly: true,
              })
            ).map((batch) => batch.id),
          ).toEqual(["current"]);
        } finally {
          await close();
        }
      });

      it("lists running task executions ahead of queued batches using the execution records classification", async () => {
        const { repository, query, close } = await fixture(dialect);
        const observedAt = "2026-12-21T00:05:00.000Z";
        const future = "2026-12-21T00:25:00.000Z";
        try {
          for (const [id, suiteId, kind, status, createdAt, scheduledFor] of [
            ["running-task", "suite", "standard", "running", since, future],
            [
              "running-derived-task",
              "single:case-a",
              "final_failure_rerun",
              "running",
              afterLease,
              since,
            ],
            ["single-case", "single:case-a", "standard", "running", observedAt, since],
            ["diagnostic-rerun", "suite", "case_log_rerun", "running", observedAt, since],
            ["future-task", "suite", "standard", "scheduled", observedAt, future],
            ["finished-task", "suite", "standard", "succeeded", observedAt, since],
            ...Array.from(
              { length: 12 },
              (_, index) =>
                [`queued-${index}`, "suite", "standard", "queued", observedAt, observedAt] as const,
            ),
          ] as const) {
            await query(
              `INSERT INTO run_batches(id,suite_id,suite_name,suite_version,batch_kind,status,retry_limit,
                 total_runs,environment_json,project_id,created_at,updated_at,scheduled_for)
                 VALUES (?,?,?,1,?,?,0,1,'[]',?,?,?,?)`,
              [
                id,
                suiteId,
                id,
                kind,
                status,
                DEFAULT_PROJECT_ID,
                createdAt,
                createdAt,
                scheduledFor,
              ],
            );
          }
          const filter = {
            projectIds: [DEFAULT_PROJECT_ID],
            project: null,
            version: null,
            task: null,
            reference: null,
            activeOnly: true,
            inFlightAt: observedAt,
            tasksOnly: true,
            limit: 2,
          };
          expect((await repository.batches(filter)).map(({ id }) => id)).toEqual([
            "running-derived-task",
            "running-task",
          ]);
          const all = (await repository.batches({ ...filter, limit: 20 })).map(({ id }) => id);
          expect(all).toHaveLength(14);
          expect(all).not.toContain("future-task");
          expect(all).not.toContain("single-case");
          expect(all).not.toContain("diagnostic-rerun");
          expect(all).not.toContain("finished-task");
          expect(await repository.batches({ ...filter, projectIds: ["other-project"] })).toEqual(
            [],
          );
        } finally {
          await close();
        }
      });

      it("reads current and recent task batches across versions with scoped, authoritative pass counts", async () => {
        const { repository, query, close } = await fixture(dialect);
        try {
          await query(
            "INSERT INTO projects(id,name,slug,created_at,updated_at) VALUES ('private','Private','private',?,?)",
            [since, since],
          );
          for (const [id, version] of [
            ["v-old", "2.3.1"],
            ["v-new", "2.3.2"],
          ] as const)
            await query(
              "INSERT INTO project_versions(id,project_id,name,normalized_name,created_at,updated_at) VALUES (?,?,?,?,?,?)",
              [id, DEFAULT_PROJECT_ID, version, version, since, since],
            );
          for (const [index, [id, version, suiteId, kind, status]] of [
            ["between-rounds", "v-old", "suite", "standard", "queued"],
            ["paused", "v-old", "suite", "standard", "running"],
            ["legacy", "v-new", "suite", "standard", "failed"],
            ["snapshotted", "v-old", "suite", "standard", "succeeded"],
            ["live", "v-new", "suite", "standard", "running"],
            ["planned", "v-new", "suite", "standard", "scheduled"],
            ["single-case", "v-new", "single:case", "standard", "running"],
            ["diagnostic", "v-new", "suite", "case_log_rerun", "running"],
            ["private-batch", "v-new", "suite", "standard", "running"],
          ].entries()) {
            const createdAt = new Date(Date.parse(since) + index * 1_000).toISOString();
            await query(
              `INSERT INTO run_batches(id,suite_id,suite_name,suite_version,batch_kind,status,
                retry_limit,environment_json,total_runs,project_id,policy_json,created_at,updated_at,pause_requested_at)
               VALUES (?,?,?,1,?,?,0,'[]',643,?,?,?,?,?)`,
              [
                id!,
                suiteId!,
                id!,
                kind!,
                status!,
                id === "private-batch" ? "private" : DEFAULT_PROJECT_ID,
                JSON.stringify({ projectVersionId: version }),
                createdAt,
                createdAt,
                id === "paused" ? afterLease : null,
              ],
            );
          }
          await query(
            `INSERT INTO run_batch_status_events(id,batch_id,from_status,to_status,batch_version,reason,recorded_at)
              VALUES ('started','between-rounds','scheduled','running',1,'assignment.claimed',?)`,
            [since],
          );
          for (const [id, batch, status] of [
            ["live-passed", "live", "succeeded"],
            ["live-running", "live", "running"],
            ["live-claimed", "live", "assigned"],
            ["legacy-run", "legacy", "failed"],
          ])
            await query(
              `INSERT INTO execution_runs(id,batch_id,case_definition_id,case_version,display_name,class_name,
                status,attempt_count,created_at,updated_at) VALUES (?,?,?,1,'Case','Example.Test',?,1,?,?)`,
              [id!, batch!, id!, status!, since, since],
            );
          await query(
            `INSERT INTO runners(id,name,credential_hash,os,architecture,agent_version,protocol_version,
              labels_json,max_concurrency,busy_slots,last_seen_at,created_at,updated_at)
              VALUES ('runner','Runner','hash','linux','amd64','1.0.0',1,'[]',1,0,?,?,?)`,
            [since, since, since],
          );
          await query(
            `INSERT INTO run_attempts(id,execution_run_id,runner_id,attempt_number,status,outcome,scheduling_score,created_at)
             VALUES ('pass','legacy-run','runner',1,'succeeded','succeeded',0,?)`,
            [since],
          );
          const counters = JSON.stringify({
            queuedRuns: 0,
            assignedRuns: 0,
            runningRuns: 0,
            succeededRuns: 628,
            failedRuns: 15,
            timedOutRuns: 0,
            cancelledRuns: 0,
          });
          await query(
            `INSERT INTO run_batch_history_snapshots(batch_id,batch_version,snapshot_version,counters_json,created_at)
             VALUES ('snapshotted',1,1,?,?),('legacy',2,1,?,?)`,
            [counters, since, counters, since],
          );

          const scope = {
            projectIds: [DEFAULT_PROJECT_ID],
            project: null,
            version: null,
            task: null,
            limit: 2,
          };
          const running = await repository.taskExecutions({ ...scope, state: "running" });
          expect(running).toMatchObject([
            {
              id: "live",
              versionName: "2.3.2",
              status: "running",
              passed: 1,
              assigned: 1,
              running: 1,
            },
          ]);
          expect(running).toHaveLength(1);
          const latest = await repository.taskExecutions({ ...scope, state: "recent" });
          expect(latest).toMatchObject([
            { id: "live", versionName: "2.3.2", total: 643, passed: 1 },
            { id: "snapshotted", versionName: "2.3.1", total: 643, passed: 628 },
          ]);
          expect(await repository.taskExecutions({ ...scope, state: "completed" })).toMatchObject([
            { id: "snapshotted", passed: 628 },
            { id: "legacy", passed: 1 },
          ]);
          const earlier = await repository.taskExecutions({
            ...scope,
            state: "recent",
            before: latest[1]!,
            limit: 4,
          });
          expect(earlier.map(({ id }) => id)).toEqual(["legacy", "paused", "between-rounds"]);
          expect(
            await repository.taskExecutions({ ...scope, state: "recent", projectIds: [] }),
          ).toEqual([]);
        } finally {
          await close();
        }
      });

      it("counts the greater of live slot usage and persisted reservations and excludes unavailable runners", async () => {
        const { repository, query, close } = await fixture(dialect);
        try {
          for (const [id, busySlots, heartbeat, revoked] of [
            ["reserved-node", 1, afterLease, null],
            ["busy-node", 3, afterLease, null],
            ["offline-node", 0, since, null],
            ["revoked-node", 0, afterLease, since],
          ] as const) {
            await query(
              `INSERT INTO runners(id,name,credential_hash,credential_revoked_at,disabled,os,
                architecture,agent_version,protocol_version,labels_json,max_concurrency,busy_slots,last_seen_at,created_at,updated_at)
                VALUES (?,?,?,?,FALSE,'linux','amd64','0.7.2',1,'[]',5,?,?,?,?)`,
              [id, id, `hash-${id}`, revoked, busySlots, heartbeat, since, since],
            );
          }
          await query(
            `INSERT INTO run_batches(id,suite_id,suite_name,suite_version,status,retry_limit,environment_json,
              total_runs,project_id,created_at,updated_at)
              VALUES ('batch','suite','支付回归',1,'running',0,'[]',3,?,?,?)`,
            [DEFAULT_PROJECT_ID, since, since],
          );
          for (const status of ["assigned", "running", "succeeded"]) {
            await query(
              `INSERT INTO execution_runs(id,batch_id,case_definition_id,case_version,display_name,class_name,
                status,attempt_count,created_at,updated_at)
                VALUES (?,'batch',?,1,'Case','Example.Test',?,1,?,?)`,
              [`run-${status}`, `case-${status}`, status, since, since],
            );
            await query(
              `INSERT INTO run_attempts(id,execution_run_id,runner_id,attempt_number,status,scheduling_score,created_at)
                VALUES (?,?,'reserved-node',1,?,0,?)`,
              [`attempt-${status}`, `run-${status}`, status, since],
            );
          }
          const input = { runner: null, offlineBefore: afterLease, limit: 1 };
          expect(await repository.runnerCapacity(input)).toEqual({
            matchedNodes: 4,
            onlineNodes: 2,
            totalSlots: 10,
            freeSlots: 5,
            runners: [{ name: "reserved-node", state: "online", freeSlots: 3, totalSlots: 5 }],
          });
          expect(await repository.runnerCapacity({ ...input, runner: "BUSY" })).toMatchObject({
            matchedNodes: 1,
            onlineNodes: 1,
            freeSlots: 2,
          });
          expect(await repository.runnerTargets("RESERVED", 6)).toEqual([
            { id: "reserved-node", name: "reserved-node" },
          ]);
          await query("UPDATE runners SET name='Δ节点' WHERE id='revoked-node'", []);
          expect(await repository.runnerTargets("Δ节点", 6)).toEqual([
            { id: "revoked-node", name: "Δ节点" },
          ]);
          expect(
            await repository.runnerCapacity({ ...input, runner: "offline-node" }),
          ).toMatchObject({
            matchedNodes: 1,
            onlineNodes: 0,
            freeSlots: 0,
            runners: [{ state: "offline" }],
          });
          expect(
            await repository.runnerCapacity({ ...input, runner: "revoked-node" }),
          ).toMatchObject({
            matchedNodes: 1,
            onlineNodes: 0,
            freeSlots: 0,
            runners: [{ state: "disabled" }],
          });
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

function enableAssistant(repository: Awaited<ReturnType<typeof fixture>>["repository"]) {
  return repository.saveSettings({
    revision: 1,
    enabled: true,
    webhookUrl: "http://callback.internal/results",
    webhookMappings: [],
    keyHash: "fixture-hash",
  });
}

function assistantRequest(actorId: string, id: string) {
  return {
    id,
    actorId,
    username: actorId,
    content: "查看任务",
    requestKey: id,
    newSession: false,
    settingsRevision: 1,
    receivedAt: since,
  };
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
      models: new SqliteAiAnalysisRepository(sqlite),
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
    models: new PostgresAiAnalysisRepository(postgres),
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
