import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type Database from "better-sqlite3";

export function runSqliteMigrations(client: Database.Database, migrationsFolder: string): void {
  const historyExists = client
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '_autoforge_migrations'")
    .get();
  if (!historyExists) {
    client.exec(`
      CREATE TABLE IF NOT EXISTS _autoforge_migrations (
        name TEXT PRIMARY KEY NOT NULL,
        sha256 TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
  }

  const files = readdirSync(migrationsFolder)
    .filter((fileName) => /^\d+_.+\.sql$/.test(fileName))
    .sort();
  const history = client.prepare("SELECT name, sha256 FROM _autoforge_migrations").all() as Array<{
    name: string;
    sha256: string;
  }>;
  const appliedHashes = new Map(history.map(({ name, sha256 }) => [name, sha256]));
  const findMigration = client.prepare("SELECT sha256 FROM _autoforge_migrations WHERE name = ?");
  const insertMigration = client.prepare(
    "INSERT INTO _autoforge_migrations (name, sha256, applied_at) VALUES (?, ?, ?)",
  );
  const applyMigration = client.transaction((migration: MigrationFile) => {
    const existing = findMigration.get(migration.name) as { sha256: string } | undefined;
    if (alreadyApplied(migration, existing?.sha256)) return;

    client.exec(migration.sql);
    if (migration.rebuild && (client.pragma("foreign_key_check") as unknown[]).length > 0) {
      throw new Error(`Migration ${migration.name} would leave invalid foreign keys.`);
    }
    insertMigration.run(migration.name, migration.sha256, new Date().toISOString());
  });

  for (const fileName of files) {
    const sql = readFileSync(join(migrationsFolder, fileName), "utf8");
    const sha256 = createHash("sha256").update(sql).digest("hex");
    const rebuild = sql.startsWith("-- autoforge:rebuild-with-foreign-keys-disabled");
    const migration = { name: fileName, sql, sha256, rebuild };
    // Existing volumes only need checksum reads, even while another connection is writing.
    if (alreadyApplied(migration, appliedHashes.get(fileName))) continue;
    // BEGIN IMMEDIATE serializes the read-before-DDL decision across processes.
    // A deferred transaction lets multiple startup workers cache the same stale
    // "not applied" result and then repeat an ALTER TABLE after waiting for the writer.
    // SQLite cannot drop a CHECK constraint directly. Rebuild only under the migration
    // writer transaction, and restore this connection’s FK enforcement on every exit.
    if (rebuild) client.pragma("foreign_keys = OFF");
    try {
      applyMigration.immediate(migration);
    } finally {
      if (rebuild) client.pragma("foreign_keys = ON");
    }
  }
}

function alreadyApplied(migration: MigrationFile, recordedHash: string | undefined): boolean {
  if (recordedHash === undefined) return false;
  if (recordedHash !== migration.sha256) {
    throw new Error(`Applied migration ${migration.name} was modified.`);
  }
  return true;
}

type MigrationFile = {
  name: string;
  sql: string;
  sha256: string;
  rebuild: boolean;
};
