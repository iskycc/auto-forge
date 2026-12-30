import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";
import { isPostgresLockContentionError } from "./lock-contention.ts";

const PUBLISHED_MIGRATION = "0122_quality_insights.sql";
const PUBLISHED_MIGRATION_DIGEST =
  "068e4e8428ef0ae38692054b093579c9f3192852851daa38951f560f8289c90c";

export async function runPostgresMigrations(
  pool: Pool,
  migrationsFolder: string,
  budgets?: { statementTimeoutMs: number; lockTimeoutMs: number },
): Promise<void> {
  const migrations = readdirSync(migrationsFolder)
    .filter((name) => /^\d+_.+\.sql$/.test(name))
    .sort()
    .map((name) => {
      const sql = readFileSync(join(migrationsFolder, name), "utf8");
      return { name, sql, sha256: createHash("sha256").update(sql).digest("hex") };
    });
  const maximumAttempts = budgets ? 1 : 6;
  for (let attempt = 1; ; attempt++) {
    try {
      return await applyPostgresMigrations(
        pool,
        migrations,
        budgets ?? {
          statementTimeoutMs: 0,
          lockTimeoutMs: 5_000,
        },
      );
    } catch (error) {
      if (attempt >= maximumAttempts || pool.ending || !isPostgresLockContentionError(error))
        throw error;
      console.warn(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "warn",
          requestId: "platform-startup",
          message: "PostgreSQL schema migration is waiting for a database lock",
          attempt,
          error: error instanceof Error ? error.message : "Database lock wait",
        }),
      );
      await delay(Math.min(2_000, 250 * 2 ** (attempt - 1)));
    }
  }
}

type MigrationFile = { name: string; sql: string; sha256: string };

async function applyPostgresMigrations(
  pool: Pool,
  migrations: readonly MigrationFile[],
  budgets: { statementTimeoutMs: number; lockTimeoutMs: number },
): Promise<void> {
  const client = await pool.connect();
  let transaction = false;
  let discardClient = false;
  let stage = "migration history";
  try {
    await client.query("BEGIN");
    transaction = true;
    // Required schema changes retain their migration statement budget, but
    // waiting for locks is bounded and retried with a diagnostic at startup.
    await client.query(
      "SELECT set_config('statement_timeout',$1,true),set_config('lock_timeout',$2,true)",
      [String(budgets.statementTimeoutMs), String(budgets.lockTimeoutMs)],
    );
    // Every Web/Worker pool attaches here. A fully migrated database needs
    // only checksum reads, even while another process owns a migration lock.
    const history = await existingMigrationHistory(client);
    if (history && pendingMigrations(migrations, history).length === 0) {
      await client.query("COMMIT");
      transaction = false;
      return;
    }
    stage = "migration lock";
    await client.query("SELECT pg_advisory_xact_lock(hashtext('autoforge_migrations'))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS _autoforge_migrations (
        name TEXT PRIMARY KEY NOT NULL,
        sha256 TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )
    `);
    stage = "migration history";
    const pending = pendingMigrations(migrations, await readMigrationHistory(client));
    for (const migration of pending) {
      stage = migration.name;
      await client.query(
        qualityInsightStartupMigration(migration.name, migration.sql, migration.sha256),
      );
      await client.query(
        "INSERT INTO _autoforge_migrations (name, sha256, applied_at) VALUES ($1, $2, $3)",
        [migration.name, migration.sha256, new Date().toISOString()],
      );
    }
    await client.query("COMMIT");
    transaction = false;
  } catch (error) {
    if (transaction) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        discardClient = true;
        throw new AggregateError([error, rollbackError], `PostgreSQL ${stage} rollback failed.`);
      }
    }
    throw new Error(
      `PostgreSQL ${stage}: ${error instanceof Error ? error.message : "Migration failed"}`,
      { cause: error },
    );
  } finally {
    client.release(discardClient);
  }
}

async function existingMigrationHistory(client: PoolClient) {
  const result = await client.query<{ exists: boolean }>(
    "SELECT to_regclass(format('%I.%I',current_schema(),'_autoforge_migrations')) IS NOT NULL AS exists",
  );
  return result.rows[0]?.exists ? readMigrationHistory(client) : undefined;
}

async function readMigrationHistory(client: PoolClient) {
  const result = await client.query<{ name: string; sha256: string }>(
    "SELECT name, sha256 FROM _autoforge_migrations",
  );
  return new Map(result.rows.map((row) => [row.name, row.sha256]));
}

function pendingMigrations(
  migrations: readonly MigrationFile[],
  applied: ReadonlyMap<string, string>,
) {
  return migrations.filter((migration) => {
    const existing = applied.get(migration.name);
    if (existing !== undefined && existing !== migration.sha256)
      throw new Error(`Applied migration ${migration.name} was modified.`);
    return existing === undefined;
  });
}

/** Preserve the released checksum; only the nullable column is required for platform readiness. */
function qualityInsightStartupMigration(name: string, sql: string, digest: string): string {
  if (name !== PUBLISHED_MIGRATION) return sql;
  if (digest !== PUBLISHED_MIGRATION_DIGEST)
    throw new Error(`Published migration ${name} has unexpected contents.`);
  return "ALTER TABLE read_model_snapshots ADD COLUMN progress_json TEXT;";
}
