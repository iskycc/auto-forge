import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DEFAULT_PROJECT_ID } from "@autoforge/domain";
import { createAttemptLogStore } from "../../../packages/db/src/attempt-log-store";
import { AesGcmSecretCipher } from "../../../apps/web/src/lib/secret-cipher-core";
import { openHistoryFixtureConnection } from "./history-fixture-connection";

export type StackContextCase = {
  stack: string;
  cause: string;
  classPath: string;
  caseId?: string;
  srId?: string;
  diagnostic?: string;
  inputs: Record<string, string>;
};

async function openLogFixture(directory: string, postgresUrl: string | undefined) {
  const local = createAttemptLogStore(resolve(directory, "attempt-logs"));
  if (!postgresUrl) return { store: local, close: async () => local.close() };
  const masterKey = process.env.E2E_RUNNER_BOOTSTRAP_MASTER_KEY;
  if (!masterKey) {
    local.close();
    throw new Error("Full AI fixture requires the test platform master key.");
  }
  const {
    createPostgresDatabase,
    logStoragePlatformId,
    PostgresLogDatabaseRepository,
    PostgresRoutedAttemptLogStore,
    readOnlyLegacyAttemptLogs,
  } = await import("@autoforge/db/postgres");
  const database = createPostgresDatabase({
    connectionString: postgresUrl,
    migrationsFolder: resolve("packages/db/drizzle/postgresql"),
    poolMax: 1,
  });
  const registry = new PostgresLogDatabaseRepository(
    database,
    new AesGcmSecretCipher(masterKey),
    logStoragePlatformId(masterKey),
    resolve("packages/db/drizzle/log-postgresql"),
  );
  const store = new PostgresRoutedAttemptLogStore(registry, readOnlyLegacyAttemptLogs(local));
  return {
    store,
    close: async () => {
      try {
        await store.close();
      } finally {
        local.close();
        await database.close();
      }
    },
  };
}

export async function insertStackContextFixture(
  projectVersionId: string,
  cases: StackContextCase[],
) {
  const directory = process.env.AUTOFORGE_E2E_DATA_DIR;
  if (!directory) throw new Error("Missing E2E data directory.");
  const postgresUrl = process.env.AUTOFORGE_E2E_POSTGRES_URL;
  const db = await openHistoryFixtureConnection(postgresUrl ? { postgresUrl } : { directory });
  const batchId = randomUUID();
  const runnerId = randomUUID();
  const now = new Date().toISOString();
  const startedAt = new Date(Date.parse(now) - 5_000).toISOString();
  try {
    await db.execute(
      `INSERT INTO run_batches(id,sequence_number,suite_id,suite_name,suite_version,status,retry_limit,
         environment_json,total_runs,project_id,policy_json,scheduled_for,created_at,updated_at)
       VALUES (?,${db.nextBatchSequence},?,'跨堆栈分类验证',1,'failed',0,'[]',?,?,?,?,?,?)`,
      [
        batchId,
        randomUUID(),
        cases.length,
        DEFAULT_PROJECT_ID,
        JSON.stringify({ projectVersionId }),
        startedAt,
        startedAt,
        now,
      ],
    );
    await db.execute(
      `INSERT INTO runners(id,credential_hash,name,os,architecture,agent_version,protocol_version,
         labels_json,capabilities_json,max_concurrency,busy_slots,last_seen_at,created_at,updated_at)
       VALUES (?,?,'分析验收节点','linux','amd64','1.0.0',1,'[]','[]',4,0,?,?,?)`,
      [runnerId, runnerId, now, now, now],
    );
    const logs = await openLogFixture(directory, postgresUrl);
    try {
      for (const [index, member] of cases.entries()) {
        const id = `${batchId}-case-${String(index).padStart(2, "0")}`;
        const attemptId = `${id}-attempt`;
        await db.execute(
          `INSERT INTO execution_runs(id,batch_id,case_definition_id,case_version,display_name,class_name,
             case_type,parameters_json,class_data_json,status,attempt_count,terminal_outcome,created_at,updated_at)
           VALUES (?,?,?,1,?,?,?,?,?,'failed',1,'failed',?,?)`,
          [
            id,
            batchId,
            id,
            member.caseId ?? member.classPath,
            member.classPath,
            member.caseId ? "ddt" : "testng",
            JSON.stringify(member.inputs),
            member.srId ? JSON.stringify({ SRID: member.srId }) : null,
            now,
            now,
          ],
        );
        await db.execute(
          `INSERT INTO run_attempts(id,execution_run_id,runner_id,attempt_number,status,scheduling_score,
             outcome,result_code,result_summary,created_at,started_at,finished_at)
           VALUES (?,?,?,1,'failed',1,'failed','TEST_ASSERTION_FAILED',?,?,?,?)`,
          [attemptId, id, runnerId, member.stack, startedAt, startedAt, now],
        );
        await logs.store.appendChunks({
          batchId,
          attemptId,
          receivedAt: now,
          chunks: [
            {
              stream: "stdout",
              sequence: 0,
              recordedAt: now,
              content: `\u001b[31m${member.stack}\u001b[0m\n\tat example.Profile.publish(Profile.java:29)\n\n${member.diagnostic ?? ""}\n实际原因=${member.cause}\nTestNG exit code:1\n`,
            },
            { stream: "stderr", sequence: 0, recordedAt: now, content: "排除流哨兵" },
          ],
        });
      }
    } finally {
      await logs.close();
    }
    return batchId;
  } finally {
    await db.close();
  }
}
