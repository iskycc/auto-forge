import type { AiGroupWork, AiIssueBatchWork } from "@autoforge/application";
import { AI_SEMANTIC_CLASSIFICATION_STRATEGY } from "@autoforge/contracts";
import type { AiSqlStatement } from "./ai-analysis-repository";

export function issueStatement(text: string, ...values: AiSqlStatement["values"]): AiSqlStatement {
  return { text, values };
}

export function issueMemberKey(work: AiGroupWork) {
  return work.strategy === AI_SEMANTIC_CLASSIFICATION_STRATEGY
    ? { column: "candidate_group_id", value: work.id }
    : { column: "signature", value: work.signature };
}

export function ownedIssueBatch(work: AiIssueBatchWork, now: string) {
  return issueStatement(
    "id=? AND status='summarizing' AND issue_phase=? AND lease_token=? AND lease_expires_at>?",
    work.jobId,
    work.phase,
    work.leaseToken,
    now,
  );
}

export function moveIssueBatch(
  work: AiIssueBatchWork,
  phase: AiIssueBatchWork["phase"],
  cursor: string,
  now: string,
) {
  const owned = ownedIssueBatch(work, now);
  return issueStatement(
    `UPDATE ai_analysis_jobs SET issue_phase=?,issue_cursor=?,issue_attempts=0,
     lease_token=NULL,lease_expires_at=NULL,reason=NULL,revision=revision+1,updated_at=?
     WHERE ${owned.text} RETURNING id`,
    phase,
    cursor,
    now,
    ...owned.values,
  );
}
