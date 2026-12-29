import type { PlatformOperationsRepository } from "@autoforge/application";
import type {
  AnalyticsFilter,
  AnalyticsSummary,
  QualityInsightProgress,
  QualityInsightSnapshot,
} from "@autoforge/contracts";
import {
  ADAPTER_FAILURE_RESULT_CODES,
  ADAPTER_SUCCESS_RESULT_CODES,
  isRetryableRunnerFailure,
} from "@autoforge/domain";
import { ANALYTICS_FACT_SCHEMA_VERSION, analyticsDateBucket } from "./platform-operations-shared";

// Scan compact facts before applying non-indexed filters. LIMIT on a filtered
// aggregate alone cannot bound either the scan or a large intermediate sort.
export const QUALITY_INSIGHT_WINDOW = 2_000;
const TOP_GROUPS = 20;
const SMALL_DURATION_WINDOW = 20_000;

type InsightInput = Parameters<PlatformOperationsRepository["readQualityInsight"]>[0];
type SqlValue = string | number;
type QueryRows = <Row>(sql: string, values: SqlValue[]) => Promise<Row[]>;
type Dialect = "sqlite" | "postgresql";
type ScanOrder = "overview" | "duration" | "failures" | "flaky";
type SortKey = "completed_at" | "duration_ms" | "failure_signature" | "case_definition_id";
type Cursor = { key: SqlValue; attemptId: string };
type Fact = {
  attempt_id: string;
  case_definition_id: string;
  completed_at: string;
  duration_ms: number | string | null;
  failure_signature: string | null;
  result_code: string | null;
  outcome: string;
  passed: number;
  failed: number;
  skipped: number;
  included: number;
};

const sortKeys: Record<ScanOrder, SortKey> = {
  overview: "completed_at",
  duration: "duration_ms",
  failures: "failure_signature",
  flaky: "case_definition_id",
};

function parameters(dialect: Dialect) {
  const values: SqlValue[] = [];
  return {
    values,
    add(value: SqlValue) {
      values.push(value);
      return dialect === "postgresql" ? `$${values.length}` : "?";
    },
  };
}

/** The expensive grouping is streamed in index order, with one window and twenty candidates in memory. */
export async function buildQualityInsight(
  dialect: Dialect,
  query: QueryRows,
  input: InsightInput,
): Promise<QualityInsightSnapshot> {
  const scope = { ...input.filter, projectId: input.projectId };
  const coverageParameter = dialect === "postgresql" ? "$1" : "?";
  // The adapters hold the same read transaction for coverage, windows and detail lookup.
  const [coverage] = await query<{
    historical_complete: boolean | number;
    pending: boolean | number;
  }>(
    `SELECT COALESCE((SELECT finished FROM analytics_fact_backfill WHERE schema_version=${coverageParameter}),FALSE) AS historical_complete,
            EXISTS(SELECT 1 FROM analytics_fact_pending LIMIT 1) AS pending`,
    [ANALYTICS_FACT_SCHEMA_VERSION],
  );
  const summary = emptySummary(input.generatedAt);
  const scan = (order: ScanOrder, consume: (rows: Fact[]) => boolean | void, total?: number) =>
    scanFacts(dialect, query, scope, input.projectId, order, consume, input.reportProgress, total);

  if (input.section === "overview") {
    const trend = new Map<string, AnalyticsSummary["trend"][number]>();
    let durationCount = 0;
    let durations: number[] | undefined = [];
    await scan("overview", (rows) => {
      for (const row of rows) {
        summary.sampleCount++;
        summary.passed += row.passed;
        summary.failed += row.failed;
        summary.skipped += row.skipped;
        if (row.duration_ms !== null && Number(row.duration_ms) >= 0) {
          durationCount++;
          if (durations && durations.length < SMALL_DURATION_WINDOW)
            durations.push(Number(row.duration_ms));
          else durations = undefined;
        }
        const total = row.passed + row.failed + row.skipped;
        if (total === 0) continue;
        const bucket = analyticsDateBucket(row.completed_at, scope.timeZone ?? "UTC");
        const day = trend.get(bucket) ?? { bucket, total: 0, passed: 0, failed: 0, skipped: 0 };
        day.total += total;
        day.passed += row.passed;
        day.failed += row.failed;
        day.skipped += row.skipped;
        trend.set(bucket, day);
      }
    });
    summary.trend = [...trend.values()].sort((left, right) => textOrder(left.bucket, right.bucket));
    const methods = summary.passed + summary.failed + summary.skipped;
    summary.successRate = ratio(summary.passed, methods);
    summary.failureRate = ratio(summary.failed, methods);
    summary.skippedRate = ratio(summary.skipped, methods);
    if (durationCount > 0) {
      // Nearest-rank matches PostgreSQL PERCENTILE_DISC and the shared analytics definition.
      const p50 = Math.ceil(durationCount * 0.5);
      const p95 = Math.ceil(durationCount * 0.95);
      if (durations) {
        durations.sort((left, right) => left - right);
        summary.durationP50Ms = durations[p50 - 1]!;
        summary.durationP95Ms = durations[p95 - 1]!;
      } else {
        let seen = 0;
        await scan(
          "duration",
          (rows) => {
            const through = seen + rows.length;
            if (p50 > seen && p50 <= through)
              summary.durationP50Ms = Number(rows[p50 - seen - 1]!.duration_ms);
            if (p95 > seen && p95 <= through)
              summary.durationP95Ms = Number(rows[p95 - seen - 1]!.duration_ms);
            seen = through;
            return seen < p95;
          },
          durationCount,
        );
      }
    }
  } else if (input.section === "failures") {
    summary.failures = await failureGroups(dialect, query, scan);
  } else {
    summary.flakyCases = await flakyGroups(dialect, query, scan);
  }
  return {
    summary,
    factCoverage: {
      historicalComplete: Boolean(coverage?.historical_complete),
      pending: Boolean(coverage?.pending),
    },
  };
}

type Scan = (order: ScanOrder, consume: (rows: Fact[]) => boolean | void) => Promise<void>;

async function failureGroups(
  dialect: Dialect,
  query: QueryRows,
  scan: Scan,
): Promise<AnalyticsSummary["failures"]> {
  type Group = {
    signature: string;
    count: number;
    lastSeenAt: string;
    attemptId: string;
    resultCode?: string;
  };
  const top: Group[] = [];
  let current: Group | undefined;
  const finish = () => {
    if (current)
      retainTop(
        top,
        current,
        (left, right) => right.count - left.count || textOrder(left.signature, right.signature),
      );
  };
  await scan("failures", (rows) => {
    for (const row of rows) {
      const signature = row.failure_signature!;
      if (current?.signature !== signature) {
        finish();
        current = { signature, count: 0, lastSeenAt: "", attemptId: "" };
      }
      current.count++;
      if (
        row.completed_at > current.lastSeenAt ||
        (row.completed_at === current.lastSeenAt && row.attempt_id > current.attemptId)
      ) {
        current.lastSeenAt = row.completed_at;
        current.attemptId = row.attempt_id;
        if (row.result_code) current.resultCode = row.result_code;
        else delete current.resultCode;
      }
    }
  });
  finish();
  if (!top.length) return [];
  // Only the latest attempt of the top groups needs its error text. Never sort
  // or transfer the complete stack for every failure in the fact table.
  const bindings = parameters(dialect);
  const ids = top.map((entry) => bindings.add(entry.attemptId));
  const descriptions = new Map(
    (
      await query<{ id: string; description: string | null }>(
        `SELECT id,substr(trim(result_summary),1,4096) AS description FROM run_attempts WHERE id IN (${ids.join(",")})`,
        bindings.values,
      )
    ).map((row) => [row.id, row.description]),
  );
  return top.map(({ attemptId, ...group }) => ({
    ...group,
    description:
      descriptions.get(attemptId)?.trim().slice(0, 4_096) || "执行失败，但执行机未提供错误描述。",
  }));
}

async function flakyGroups(
  dialect: Dialect,
  query: QueryRows,
  scan: Scan,
): Promise<AnalyticsSummary["flakyCases"]> {
  type Group = { caseDefinitionId: string; samples: number; passed: number; failed: number };
  const top: Group[] = [];
  let current: Group | undefined;
  const finish = () => {
    if (current && current.samples >= 5 && current.passed > 0 && current.failed > 0)
      retainTop(
        top,
        current,
        (left, right) =>
          right.samples - left.samples || textOrder(left.caseDefinitionId, right.caseDefinitionId),
      );
  };
  await scan("flaky", (rows) => {
    for (const row of rows) {
      if (row.outcome !== "succeeded" && row.outcome !== "failed") continue;
      if (row.case_definition_id !== current?.caseDefinitionId) {
        finish();
        current = { caseDefinitionId: row.case_definition_id, samples: 0, passed: 0, failed: 0 };
      }
      current.samples++;
      if (
        row.outcome === "succeeded" ||
        ADAPTER_SUCCESS_RESULT_CODES.includes(row.result_code ?? "")
      )
        current.passed++;
      if (row.outcome === "failed" && ADAPTER_FAILURE_RESULT_CODES.includes(row.result_code ?? ""))
        current.failed++;
    }
  });
  finish();
  if (!top.length) return [];
  const bindings = parameters(dialect);
  const ids = top.map((entry) => bindings.add(entry.caseDefinitionId));
  const names = new Map(
    (
      await query<{ id: string; display_name: string }>(
        `SELECT id,display_name FROM case_definitions WHERE id IN (${ids.join(",")})`,
        bindings.values,
      )
    ).map((row) => [row.id, row.display_name]),
  );
  return top.map((group) => ({
    ...group,
    displayName: (names.get(group.caseDefinitionId) || group.caseDefinitionId).slice(0, 240),
    confidence: rounded(1 - 1 / Math.sqrt(group.samples)),
  }));
}

async function scanFacts(
  dialect: Dialect,
  query: QueryRows,
  filter: AnalyticsFilter,
  projectId: string,
  order: ScanOrder,
  consume: (rows: Fact[]) => boolean | void,
  report: InsightInput["reportProgress"],
  total?: number,
): Promise<void> {
  let cursor: Cursor | undefined;
  const progress: QualityInsightProgress = {
    phase: order,
    scanned: 0,
    matched: 0,
    ...(total === undefined ? {} : { total }),
  };
  await report({ ...progress });
  for (;;) {
    const window = qualityFactWindow(dialect, filter, projectId, order, cursor);
    const facts = await query<Fact>(window.sql, window.values);
    const matches = facts.filter(
      (fact) => fact.included !== 0 && !isRetryableRunnerFailure(fact.result_code),
    );
    progress.scanned += facts.length;
    progress.matched += matches.length;
    const more = consume(matches);
    await report({ ...progress });
    if (more === false || facts.length < QUALITY_INSIGHT_WINDOW) return;
    const last = facts.at(-1)!;
    const key = last[sortKeys[order]];
    if (key === null) throw new Error("Quality insight scan returned an invalid cursor.");
    cursor = { key, attemptId: last.attempt_id };
  }
}

export function qualityFactWindow(
  dialect: Dialect,
  filter: AnalyticsFilter,
  projectId: string,
  order: ScanOrder,
  cursor?: Cursor,
): { sql: string; values: SqlValue[] } {
  const { add, values } = parameters(dialect);
  const column = sortKeys[order];
  const candidate = [`project_id=${add(projectId)}`];
  if (order === "duration") candidate.push("duration_ms>=0");
  if (order === "failures") candidate.push("failure_signature IS NOT NULL");
  if (order === "flaky") candidate.push("outcome IN ('succeeded','failed')");
  if (order === "overview") {
    if (filter.completedAfter) candidate.push(`completed_at>=${add(filter.completedAfter)}`);
    if (filter.completedBefore) candidate.push(`completed_at<=${add(filter.completedBefore)}`);
  }
  if (cursor)
    candidate.push(`(${column},attempt_id)>(${add(cursor.key)},${add(cursor.attemptId)})`);
  const limit = add(QUALITY_INSIGHT_WINDOW);
  const match: string[] = [];
  function equal(field: string, value: string | undefined) {
    if (value !== undefined) match.push(`fact.${field}=${add(value)}`);
  }
  equal("suite_id", filter.suiteId);
  equal("case_definition_id", filter.caseDefinitionId);
  equal("runner_id", filter.runnerId);
  equal("outcome", filter.outcome);
  equal("failure_signature", filter.failureSignature);
  if (order !== "overview") {
    if (filter.completedAfter) match.push(`fact.completed_at>=${add(filter.completedAfter)}`);
    if (filter.completedBefore) match.push(`fact.completed_at<=${add(filter.completedBefore)}`);
  }
  const definition = ["c.id=fact.case_definition_id"];
  if (filter.projectVersionId)
    definition.push(`c.project_version_id=${add(filter.projectVersionId)}`);
  if (filter.testStageId) definition.push(`c.test_stage_id=${add(filter.testStageId)}`);
  if (filter.tag) {
    const tag = add(filter.tag);
    definition.push(
      dialect === "sqlite"
        ? `EXISTS(SELECT 1 FROM json_each(c.tags_json) WHERE value=${tag})`
        : `c.tags_json::jsonb ? ${tag}`,
    );
  }
  if (definition.length > 1)
    match.push(
      `(SELECT 1 FROM case_definitions c WHERE ${definition.join(" AND ")} LIMIT 1) IS NOT NULL`,
    );

  return {
    sql: `WITH fact_window AS MATERIALIZED (
      SELECT attempt_id,case_definition_id,completed_at,duration_ms,failure_signature,result_code,
        outcome,passed,failed,skipped,suite_id,runner_id
      FROM analytics_facts WHERE ${candidate.join(" AND ")}
      ORDER BY ${column},attempt_id LIMIT ${limit}
    ) SELECT fact.*,CASE WHEN ${match.length ? match.join(" AND ") : "1=1"} THEN 1 ELSE 0 END AS included
      FROM fact_window fact ORDER BY ${column},attempt_id`,
    values,
  };
}

function textOrder(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function retainTop<T>(top: T[], entry: T, compare: (left: T, right: T) => number) {
  if (top.length === TOP_GROUPS && compare(entry, top.at(-1)!) >= 0) return;
  top.push(entry);
  top.sort(compare);
  if (top.length > TOP_GROUPS) top.pop();
}

function rounded(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function ratio(value: number, total: number): number {
  return total === 0 ? 0 : rounded(value / total);
}

function emptySummary(generatedAt: string): AnalyticsSummary {
  return {
    generatedAt,
    sampleCount: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    successRate: 0,
    failureRate: 0,
    skippedRate: 0,
    trend: [],
    failures: [],
    flakyCases: [],
    dimensions: { projects: [], suites: [], runners: [], outcomes: [] },
  };
}
