import type { AiSkillRepository } from "@autoforge/application";
import {
  AI_SKILL_MAX_COUNT,
  aiSkillManifestSchema,
  aiSkillSummarySchema,
} from "@autoforge/contracts";
import type { AiSql, AiSqlBatch, AiSqlStatement } from "./ai-analysis-repository";

const summaryColumns = "id,name,description,enabled,file_count,size_bytes,updated_at";
const sql = (text: string, ...values: AiSqlStatement["values"]): AiSqlStatement => ({
  text,
  values,
});

function summary(row: Record<string, unknown>) {
  return aiSkillSummarySchema.parse({
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: Number(row.enabled) === 1,
    fileCount: Number(row.file_count),
    sizeBytes: Number(row.size_bytes),
    updatedAt: row.updated_at,
  });
}

function withManifest(row: Record<string, unknown>) {
  return {
    ...summary(row),
    manifest: aiSkillManifestSchema.parse(JSON.parse(String(row.manifest_json))),
  };
}

export class SqlAiSkills implements AiSkillRepository {
  constructor(
    private readonly query: AiSql,
    private readonly write: AiSqlBatch,
  ) {}

  async list(enabledOnly = false) {
    return (
      await this.query(
        sql(
          `SELECT ${summaryColumns} FROM ai_skills WHERE status='ready' ${enabledOnly ? "AND enabled=1" : ""}
       ORDER BY name_key,id LIMIT ?`,
          AI_SKILL_MAX_COUNT,
        ),
      )
    ).map(summary);
  }

  async find(id: string) {
    const [row] = await this.query(
      sql(
        `SELECT ${summaryColumns},manifest_json FROM ai_skills WHERE id=? AND status='ready'`,
        id,
      ),
    );
    return row ? withManifest(row) : null;
  }

  reserve(skill: Parameters<AiSkillRepository["reserve"]>[0], cleanupAt: string) {
    return this.updated(
      sql(
        `INSERT INTO ai_skills(id,name,name_key,description,status,file_count,size_bytes,manifest_json,updated_at,cleanup_at)
       SELECT ?,?,?,?,'uploading',?,?,?,?,?
       WHERE (SELECT COUNT(*) FROM ai_skills WHERE status IN ('uploading','ready')) < ?
       ON CONFLICT DO NOTHING RETURNING id`,
        skill.id,
        skill.name,
        skill.name.normalize("NFKC").toLowerCase(),
        skill.description,
        skill.fileCount,
        skill.sizeBytes,
        JSON.stringify(skill.manifest),
        skill.updatedAt,
        cleanupAt,
        AI_SKILL_MAX_COUNT,
      ),
    );
  }

  publish(id: string, now: string) {
    return this.updated(
      sql(
        "UPDATE ai_skills SET status='ready',cleanup_at=NULL WHERE id=? AND status='uploading' AND cleanup_at>? RETURNING id",
        id,
        now,
      ),
    );
  }

  async abandon(id: string, now: string) {
    await this.write([
      sql(
        "UPDATE ai_skills SET status='deleting',cleanup_at=? WHERE id=? AND status='uploading' RETURNING id",
        now,
        id,
      ),
    ]);
  }

  setEnabled(id: string, enabled: boolean, now: string) {
    return this.updated(
      sql(
        "UPDATE ai_skills SET enabled=?,updated_at=? WHERE id=? AND status='ready' RETURNING id",
        enabled ? 1 : 0,
        now,
        id,
      ),
    );
  }

  remove(id: string, now: string) {
    return this.updated(
      sql(
        "UPDATE ai_skills SET status='deleting',enabled=0,cleanup_at=? WHERE id=? AND status='ready' RETURNING id",
        now,
        id,
      ),
    );
  }

  async cleanupDue(now: string, limit: number) {
    if (
      !(await this.query(sql("SELECT id FROM ai_skills WHERE cleanup_at<=? LIMIT 1", now))).length
    )
      return [];
    const [rows] = await this.write([
      sql(
        `UPDATE ai_skills SET status='deleting',cleanup_at=?
       WHERE id IN (SELECT id FROM ai_skills WHERE cleanup_at<=? ORDER BY cleanup_at,id LIMIT ?)
       RETURNING ${summaryColumns},manifest_json`,
        new Date(Date.parse(now) + 5 * 60_000).toISOString(),
        now,
        limit,
      ),
    ]);
    return (rows ?? []).map(withManifest);
  }

  async finishCleanup(id: string) {
    await this.write([
      sql("DELETE FROM ai_skills WHERE id=? AND status='deleting' RETURNING id", id),
    ]);
  }

  private async updated(statement: AiSqlStatement) {
    const [rows] = await this.write([statement]);
    return !!rows?.length;
  }
}
