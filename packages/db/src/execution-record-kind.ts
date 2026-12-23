import { sql, type SQLWrapper } from "drizzle-orm";

function singleExecutionRecordPredicate<Column, Predicate>(
  render: (template: TemplateStringsArray, ...columns: Column[]) => Predicate,
  suiteId: Column,
  batchKind: Column,
): Predicate {
  return render`(${batchKind} = 'standard' AND substr(${suiteId}, 1, 7) = 'single:')`;
}

/** The persisted single: identity also classifies historical manual executions. */
export function executionRecordKindCondition(
  kind: "task" | "single" | undefined,
  suiteId: SQLWrapper,
  batchKind: SQLWrapper,
) {
  const single = singleExecutionRecordPredicate(sql, suiteId, batchKind);
  return kind === "single" ? single : kind === "task" ? sql`NOT ${single}` : undefined;
}

export const taskExecutionRecordBatchFilter = `NOT ${singleExecutionRecordPredicate(
  String.raw,
  "b.suite_id",
  "b.batch_kind",
)}`;
