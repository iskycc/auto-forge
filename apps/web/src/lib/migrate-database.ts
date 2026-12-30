import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import Database from "better-sqlite3";

export function migrateSqliteDatabase(databasePath: string, migrationsFolder: string): void {
  mkdirSync(dirname(databasePath), { recursive: true });
  const database = new Database(databasePath);
  try {
    database.pragma("foreign_keys = ON");
    database.pragma("journal_mode = WAL");
    database.pragma("busy_timeout = 5000");
    database.exec(`CREATE TABLE IF NOT EXISTS _autoforge_migrations (
      name TEXT PRIMARY KEY NOT NULL, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL
    )`);
    const find = database.prepare("SELECT sha256 FROM _autoforge_migrations WHERE name=?");
    const insert = database.prepare(
      "INSERT INTO _autoforge_migrations(name,sha256,applied_at) VALUES(?,?,?)",
    );
    const apply = database.transaction((fileName: string, sql: string, digest: string) => {
      const current = find.get(fileName) as { sha256: string } | undefined;
      if (current?.sha256 !== undefined && current.sha256 !== digest) {
        throw new Error(`Applied migration ${fileName} was modified.`);
      }
      if (current) return;
      database.exec(sql);
      insert.run(fileName, digest, new Date().toISOString());
    });
    for (const fileName of migrationFiles(migrationsFolder)) {
      const sql = readFileSync(join(migrationsFolder, fileName), "utf8");
      apply.immediate(fileName, sql, contentDigest(sql));
    }
  } finally {
    database.close();
  }
}

export async function migratePostgresDatabase(
  connectionString: string,
  migrationsFolder: string,
): Promise<void> {
  const { Pool } = await import("pg");
  const { runPostgresMigrations } = await import("@autoforge/db/postgres-migrations");
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5_000 });
  try {
    await runPostgresMigrations(pool, migrationsFolder);
  } finally {
    await pool.end();
  }
}

function migrationFiles(folder: string): string[] {
  return readdirSync(folder)
    .filter((fileName) => /^\d+_.+\.sql$/.test(fileName))
    .sort();
}

function contentDigest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
