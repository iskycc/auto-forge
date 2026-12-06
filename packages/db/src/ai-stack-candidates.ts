import {
  AI_SAME_SCOPE_RECALL_BONUS,
  type AiIssueBatchWork,
  type AiStackCandidate,
  type AiStackDecision,
} from "@autoforge/application";
import { aiBulkIssueMinimum, AI_STACK_CONTEXT_PAGE_LIMIT } from "@autoforge/contracts";
import type { AiSql, AiSqlBatch, AiSqlStatement } from "./ai-analysis-repository";
import { issueStatement as sql, moveIssueBatch, ownedIssueBatch } from "./ai-issue-batch-write";

const FEATURE_MATCH_LIMIT = 48;
const CANDIDATE_LIMIT = 8;
const MEMBER_PAGE_SIZE = 100;

const REPRESENTATIVES = `(SELECT i.evidence_key FROM ai_analysis_items i
  WHERE i.job_id=s.job_id AND i.signature=s.signature AND i.status='group_ready'
  ORDER BY i.id LIMIT 1) AS first_key,
  (SELECT i.evidence_key FROM ai_analysis_items i
  WHERE i.job_id=s.job_id AND i.signature=s.signature AND i.status='group_ready'
  ORDER BY i.id DESC LIMIT 1) AS last_key`;

// Separate index windows keep a same-scope root discoverable even when common
// framework features exhaust the global window. Both keys represent ONE symptom.
function featureKeys(features: readonly string[], scopeKey?: string) {
  return features.flatMap((feature, symptom) => [
    { key: feature, symptom, bonus: 0 },
    ...(scopeKey
      ? [{ key: `${scopeKey}:${feature}`, symptom, bonus: AI_SAME_SCOPE_RECALL_BONUS }]
      : []),
  ]);
}

function stackCandidate(row: Record<string, unknown>, count: unknown): AiStackCandidate {
  return {
    signature: String(row.signature),
    memberCount: Number(count),
    evidenceKeys: [
      ...new Set(
        [row.first_key, row.last_key].filter((key): key is string => typeof key === "string"),
      ),
    ],
    ...(typeof row.summary === "string" ? { summary: row.summary } : {}),
  };
}

/** A classified signature points directly to the representative of its provisional group. */
export class SqlAiStackCandidates {
  constructor(
    private readonly query: AiSql,
    private readonly write: AiSqlBatch,
  ) {}

  async pending(work: AiIssueBatchWork, limit: number): Promise<AiStackCandidate[]> {
    const rows = await this.query(
      sql(
        `SELECT s.signature,s.member_count,${REPRESENTATIVES}
       FROM ai_analysis_stack_candidates s WHERE s.job_id=? AND s.group_signature IS NULL
       ORDER BY s.signature LIMIT ?`,
        work.jobId,
        Math.min(limit, AI_STACK_CONTEXT_PAGE_LIMIT),
      ),
    );
    return rows.map((row) => stackCandidate(row, row.member_count));
  }

  async matches(
    work: AiIssueBatchWork,
    features: readonly string[],
    scopeKey?: string,
  ): Promise<AiStackCandidate[]> {
    if (!features.length) return [];
    // Bound every feature lookup separately so ubiquitous framework frames stay cheap.
    const keys = featureKeys(features, scopeKey);
    const windows = keys.map(
      (_, index) => `feature_${index} AS (
        SELECT signature FROM ai_analysis_stack_features WHERE job_id=? AND feature=?
        ORDER BY signature LIMIT ?
      )`,
    );
    const union = keys
      .map(
        ({ symptom, bonus }, index) =>
          `SELECT signature,${symptom} AS symptom,${bonus} AS bonus FROM feature_${index}`,
      )
      .join(" UNION ALL ");
    const rows = await this.query(
      sql(
        `WITH ${windows.join(",")}, recalled AS (${union}), candidates AS (
         SELECT signature,COUNT(DISTINCT symptom)+MAX(bonus) AS score FROM recalled GROUP BY signature
         HAVING COUNT(DISTINCT symptom)>=2 ORDER BY score DESC,signature LIMIT ?
       )
       SELECT s.signature,s.group_member_count,s.summary,c.score,${REPRESENTATIVES}
       FROM candidates c JOIN ai_analysis_stack_candidates s ON s.signature=c.signature
       WHERE s.job_id=? AND s.group_signature=s.signature
       ORDER BY c.score DESC,c.signature`,
        ...keys.flatMap(({ key }) => [work.jobId, key, FEATURE_MATCH_LIMIT]),
        CANDIDATE_LIMIT,
        work.jobId,
      ),
    );
    return rows.map((row) => ({
      ...stackCandidate(row, row.group_member_count),
      score: Number(row.score),
    }));
  }

  private saveDecision(
    work: AiIssueBatchWork,
    decision: AiStackDecision,
    now: string,
    reason?: string,
  ) {
    const owned = ownedIssueBatch(work, now);
    const ownedJob = `EXISTS(SELECT 1 FROM ai_analysis_jobs WHERE ${owned.text})`;
    const pending = `SELECT member_count FROM ai_analysis_stack_candidates
      WHERE job_id=? AND signature=? AND group_signature IS NULL`;
    const pendingValues = [work.jobId, decision.signature];
    const group = decision.groupSignature;
    const root = group === decision.signature;
    const statements: AiSqlStatement[] = [];
    if (root && decision.features.length) {
      const keys = featureKeys(decision.features, decision.scopeKey);
      const features = keys.map(() => "(CAST(? AS TEXT))").join(",");
      statements.push(
        sql(
          `WITH new_features(feature) AS (VALUES ${features})
         INSERT INTO ai_analysis_stack_features(job_id,feature,signature)
         SELECT ?,feature,? FROM new_features WHERE ${ownedJob} AND EXISTS(${pending})
         ON CONFLICT(job_id,feature,signature) DO NOTHING RETURNING signature`,
          ...keys.map(({ key }) => key),
          work.jobId,
          group,
          ...owned.values,
          ...pendingValues,
        ),
      );
    }
    if (!root) {
      statements.push(
        sql(
          `UPDATE ai_analysis_stack_candidates
         SET group_member_count=group_member_count+COALESCE((${pending}),0),summary=?
         WHERE job_id=? AND signature=? AND group_signature=signature
           AND ${ownedJob} AND EXISTS(${pending}) RETURNING signature`,
          ...pendingValues,
          decision.summary,
          work.jobId,
          group,
          ...owned.values,
          ...pendingValues,
        ),
      );
    }
    statements.push(
      sql(
        `UPDATE ai_analysis_stack_candidates SET group_signature=?,summary=?,reason=?,
           group_member_count=CASE WHEN signature=? THEN member_count ELSE 0 END
         WHERE job_id=? AND signature=? AND group_signature IS NULL AND ${ownedJob}
           AND (signature=? OR EXISTS(SELECT 1 FROM ai_analysis_stack_candidates root
             WHERE root.job_id=? AND root.signature=? AND root.group_signature=root.signature))
         RETURNING signature`,
        group,
        decision.summary,
        reason ?? null,
        group,
        ...pendingValues,
        ...owned.values,
        group,
        work.jobId,
        group,
      ),
    );
    return statements;
  }

  async savePage(
    work: AiIssueBatchWork,
    decisions: readonly AiStackDecision[],
    now: string,
    reason?: string,
  ) {
    await this.write([
      ...decisions.flatMap((decision) => this.saveDecision(work, decision, now, reason)),
      moveIssueBatch(work, "classify", "", now),
    ]);
  }

  async fallback(work: AiIssueBatchWork, reason: string, now: string) {
    const stacks = await this.pending(work, 1);
    await this.savePage(
      work,
      stacks.map((stack) => ({
        signature: stack.signature,
        groupSignature: stack.signature,
        summary: "待按原堆栈复核",
        features: [],
      })),
      now,
      reason.slice(0, 500),
    );
  }

  async seal(work: AiIssueBatchWork, now: string) {
    const rows = await this.query(
      sql(
        `SELECT i.id,s.group_signature,r.group_member_count,r.summary
       FROM ai_analysis_items i
       LEFT JOIN ai_analysis_stack_candidates s ON s.job_id=i.job_id AND s.signature=i.signature
       LEFT JOIN ai_analysis_stack_candidates r ON r.job_id=s.job_id AND r.signature=s.group_signature
       WHERE i.job_id=? AND i.status='group_ready' AND i.id>? ORDER BY i.id LIMIT ?`,
        work.jobId,
        work.cursor,
        MEMBER_PAGE_SIZE,
      ),
    );
    const owned = ownedIssueBatch(work, now);
    const guard = `EXISTS(SELECT 1 FROM ai_analysis_jobs WHERE ${owned.text})`;
    const groups = new Map<string, { ids: string[]; count: number; summary: string }>();
    const independent: string[] = [];
    for (const row of rows) {
      const count = Number(row.group_member_count);
      if (count < aiBulkIssueMinimum(work.strategy) || typeof row.group_signature !== "string") {
        independent.push(String(row.id));
        continue;
      }
      const signature = row.group_signature;
      const candidate = groups.get(signature) ?? { ids: [], count, summary: String(row.summary) };
      candidate.ids.push(String(row.id));
      groups.set(signature, candidate);
    }
    const statements: AiSqlStatement[] = [];
    for (const [signature, group] of groups) {
      const groupId = `${work.jobId}:${signature}`;
      statements.push(
        sql(
          `INSERT INTO ai_analysis_groups
             (id,job_id,signature,member_count,status,initial_summary,available_at,updated_at)
           SELECT ?,?,?,?,'queued',?,?,? WHERE ${guard}
           ON CONFLICT(job_id,signature) DO NOTHING RETURNING id`,
          groupId,
          work.jobId,
          signature,
          group.count,
          group.summary,
          now,
          now,
          ...owned.values,
        ),
        sql(
          `UPDATE ai_analysis_items SET candidate_group_id=?,updated_at=?
           WHERE job_id=? AND status='group_ready' AND id IN (${group.ids.map(() => "?").join(",")})
           AND ${guard} RETURNING id`,
          groupId,
          now,
          work.jobId,
          ...group.ids,
          ...owned.values,
        ),
      );
    }
    if (independent.length)
      statements.push(
        sql(
          `UPDATE ai_analysis_items SET status='ready',available_at=?,updated_at=?
         WHERE job_id=? AND status='group_ready' AND id IN (${independent.map(() => "?").join(",")})
         AND ${guard} RETURNING id`,
          now,
          now,
          work.jobId,
          ...independent,
          ...owned.values,
        ),
      );
    statements.push(
      moveIssueBatch(
        work,
        rows.length < MEMBER_PAGE_SIZE ? "refine" : "seal",
        rows.length < MEMBER_PAGE_SIZE ? "" : String(rows.at(-1)!.id),
        now,
      ),
    );
    await this.write(statements);
  }
}
