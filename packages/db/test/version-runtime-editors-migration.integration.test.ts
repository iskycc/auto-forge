import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_PROJECT_ID } from "@autoforge/domain";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { createSqliteDatabase } from "../src/database";
import { runSqliteMigrations } from "../src/migrations";
import { createPostgresDatabase, runPostgresMigrations } from "../src/postgres-database";
import { PostgresProjectStructureRepository } from "../src/postgres-project-structure";
import { SqliteProjectStructureRepository } from "../src/sqlite-project-structure";

const migration = "0120_version_runtime_editors.sql";
const postgresUrl = process.env.AUTOFORGE_TEST_POSTGRES_URL;

for (const dialect of ["sqlite", "postgresql"] as const) {
  describe.skipIf(dialect === "postgresql" && !postgresUrl)(
    `${dialect} runtime editor migration`,
    () => {
      it("recovers from partial DDL and keeps the existing version with an empty whitelist", async () => {
        const directory = await mkdtemp(join(tmpdir(), "autoforge-runtime-editors-upgrade-"));
        const prior = join(directory, "prior");
        const broken = join(directory, "broken");
        const migrations = resolve("packages/db/drizzle", dialect);
        await Promise.all([mkdir(prior), mkdir(broken)]);
        const previousFiles = (await readdir(migrations)).filter(
          (name) => name.endsWith(".sql") && name < migration,
        );
        await Promise.all(
          previousFiles.map((name) => copyFile(join(migrations, name), join(prior, name))),
        );
        await writeFile(
          join(broken, migration),
          `${await readFile(join(migrations, migration), "utf8")}\nINVALID SQL;`,
        );

        const schema = `runtime_editors_${randomUUID().replaceAll("-", "")}`;
        const admin =
          dialect === "postgresql"
            ? new Pool({ connectionString: postgresUrl!, max: 1 })
            : undefined;
        let postgres: ReturnType<typeof createPostgresDatabase> | undefined;
        let sqlite: ReturnType<typeof createSqliteDatabase> | undefined;
        try {
          if (admin) {
            await admin.query(`CREATE SCHEMA ${schema}`);
            const url = new URL(postgresUrl!);
            url.searchParams.set("options", `-c search_path=${schema}`);
            postgres = createPostgresDatabase({
              connectionString: url.toString(),
              migrationsFolder: prior,
              poolMax: 1,
            });
            await postgres.ready;
          } else {
            sqlite = createSqliteDatabase({
              databasePath: join(directory, "platform.sqlite"),
              migrationsFolder: prior,
            });
          }
          const repository = sqlite
            ? new SqliteProjectStructureRepository(sqlite)
            : new PostgresProjectStructureRepository(postgres!);
          const recordedAt = "2026-12-23T00:00:00.000Z";
          await repository.createVersion({
            id: "existing-version",
            projectId: DEFAULT_PROJECT_ID,
            name: "已有版本",
            normalizedName: "已有版本",
            recordedAt,
          });
          const target = { projectId: DEFAULT_PROJECT_ID, versionId: "existing-version" };
          async function migrate(source: string) {
            if (sqlite) runSqliteMigrations(sqlite.client, source);
            else await runPostgresMigrations(postgres!.pool, source);
          }
          await expect(migrate(broken)).rejects.toThrow();
          await expect(repository.readVersionRuntimeEditors(target)).rejects.toThrow();
          await migrate(migrations);
          expect((await repository.list(DEFAULT_PROJECT_ID)).versions).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                id: target.versionId,
                name: "已有版本",
                createdAt: recordedAt,
              }),
            ]),
          );
          expect(await repository.readVersionRuntimeEditors(target)).toEqual({
            status: "active",
            revision: 0,
            userIds: [],
          });
        } finally {
          sqlite?.close();
          await postgres?.close();
          if (admin) {
            await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
            await admin.end();
          }
          await rm(directory, { recursive: true, force: true });
        }
      }, 30_000);
    },
  );
}
