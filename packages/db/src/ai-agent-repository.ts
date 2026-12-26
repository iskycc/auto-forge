import {
  AI_AGENT_MODEL_PREPARATION_PRIORITY_MS,
  hasNewAiAgentReply,
  normalizeProjectStructureName,
  type AiAgentBatch,
  type AiAgentCase,
  type AiAgentDeferredReport,
  type AiAgentHttpReply,
  type AiAgentRepository,
  type AiAgentRequest,
  type AiAgentStoredSettings,
  type AiAgentTarget,
  type AiAgentTaskExecution,
  type AiAgentWork,
} from "@autoforge/application";
import {
  aiAgentActionSchema,
  aiAgentConversationTurnSchema,
  aiAgentRequestPhaseSchema,
  aiAgentResultSchema,
  aiAgentStoredWebhookMappingsSchema,
  runBatchCountersSchema,
} from "@autoforge/contracts";
import type { RunBatchStatus } from "@autoforge/domain";
import type { AiSql, AiSqlBatch, AiSqlStatement } from "./ai-analysis-repository";
import {
  aiAgentBatchEventTime,
  aiAgentPolicyText,
  aiAgentTaskExecutionCounters,
  aiAgentTaskExecutionSnapshotJoin,
  aiAgentTerminalBatch,
  readAiAgentExecutionProgress,
  readAiAgentExecutionTimingHistory,
  readAiAgentRunnerCapacity,
} from "./ai-agent-execution-queries";
import { aiAgentTurnReady } from "./ai-agent-turn-query";
import { taskExecutionRecordBatchFilter } from "./execution-record-kind";

const runnable = "phase IN ('queued','action','waiting','callback')";
const due = `${runnable} AND available_at<=? AND (lease_expires_at IS NULL OR lease_expires_at<=?)`;
const requestReady = `(candidate.phase='callback' OR ${aiAgentTurnReady})`;
const sql = (text: string, ...values: AiSqlStatement["values"]): AiSqlStatement => ({
  text,
  values,
});
type BatchSelection = Parameters<AiAgentRepository["batches"]>[0];
type TaskExecutionSelection = Parameters<AiAgentRepository["taskExecutions"]>[0];

export class SqlAiAgentRepository implements AiAgentRepository {
  constructor(
    private readonly query: AiSql,
    private readonly write: AiSqlBatch,
    private readonly dialect: "sqlite" | "postgres",
  ) {}

  async settings(): Promise<AiAgentStoredSettings> {
    const [row] = await this.query(sql("SELECT * FROM ai_agent_settings WHERE id='default'"));
    return row
      ? {
          revision: Number(row.revision),
          enabled: Number(row.enabled) === 1,
          webhookUrl: nullableText(row.webhook_url),
          webhookMappings: readWebhookMappings(row.webhook_mappings_json),
          keyHash: nullableText(row.key_hash),
        }
      : { revision: 0, enabled: false, webhookUrl: null, webhookMappings: [], keyHash: null };
  }

  async saveSettings(input: AiAgentStoredSettings): Promise<boolean> {
    const [rows] = await this.write([
      sql(
        `INSERT INTO ai_agent_settings(id,enabled,webhook_url,webhook_mappings_json,allowed_user_ids_json,key_hash,revision)
       SELECT 'default',?,?,?,'[]',?,? WHERE ?=1 OR EXISTS(SELECT 1 FROM ai_agent_settings WHERE id='default')
       ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,webhook_url=excluded.webhook_url,
         webhook_mappings_json=excluded.webhook_mappings_json,key_hash=excluded.key_hash,revision=excluded.revision
       WHERE ai_agent_settings.revision=excluded.revision-1 RETURNING id`,
        Number(input.enabled),
        input.webhookUrl,
        JSON.stringify({ schemaVersion: 1, mappings: input.webhookMappings }),
        input.keyHash,
        input.revision,
        input.revision,
      ),
    ]);
    return Boolean(rows?.length);
  }

  async enqueue(input: Parameters<AiAgentRepository["enqueue"]>[0]) {
    // Lock only this caller in Full. Lite already holds a short SQLite write transaction.
    const locks =
      this.dialect === "postgres"
        ? [
            sql("SELECT id FROM users WHERE id=? FOR NO KEY UPDATE", input.actorId),
            sql("SELECT id FROM ai_agent_settings WHERE id='default' FOR SHARE"),
          ]
        : [];
    const mayEnqueue = `EXISTS(SELECT 1 FROM users WHERE id=?)
       AND EXISTS(SELECT 1 FROM ai_agent_settings WHERE id='default' AND enabled=1 AND revision=? AND webhook_url IS NOT NULL)
       AND NOT EXISTS(SELECT 1 FROM ai_agent_requests WHERE actor_id=? AND request_key=?)`;
    const gate = [input.actorId, input.settingsRevision, input.actorId, input.requestKey];
    const sessionStatements = [
      ...(input.newSession
        ? [
            sql(
              `UPDATE ai_agent_sessions SET active=0 WHERE actor_id=? AND active=1 AND ${mayEnqueue}`,
              input.actorId,
              ...gate,
            ),
          ]
        : []),
      sql(
        `INSERT INTO ai_agent_sessions(id,actor_id,active,created_at)
         SELECT ?,?,1,? WHERE ${mayEnqueue}
         AND NOT EXISTS(SELECT 1 FROM ai_agent_sessions WHERE actor_id=? AND active=1)`,
        input.id,
        input.actorId,
        input.receivedAt,
        ...gate,
        input.actorId,
      ),
      sql(
        `UPDATE ai_agent_sessions SET last_turn=last_turn+1 WHERE actor_id=? AND active=1 AND ${mayEnqueue}`,
        input.actorId,
        ...gate,
      ),
    ];
    const results = await this.write([
      ...locks,
      ...sessionStatements,
      sql(
        `INSERT INTO ai_agent_requests(id,actor_id,username,content,request_key,webhook_url,webhook_mappings_json,phase,available_at,
          created_at,updated_at,session_id,turn_number,new_session,http_reply_deadline_at,actor_request_number)
         SELECT ?,?,?,?,?,settings.webhook_url,settings.webhook_mappings_json,'queued',?,?,?,sessions.id,sessions.last_turn,?,?,
           COALESCE((SELECT MAX(actor_request_number) FROM ai_agent_requests
             WHERE actor_id=sessions.actor_id AND actor_request_number IS NOT NULL),0)+1
         FROM ai_agent_settings settings CROSS JOIN ai_agent_sessions sessions
         WHERE settings.id='default' AND sessions.actor_id=? AND sessions.active=1 AND ${mayEnqueue}
         RETURNING *`,
        input.id,
        input.actorId,
        input.username,
        input.content,
        input.requestKey,
        input.receivedAt,
        input.receivedAt,
        input.receivedAt,
        Number(input.newSession),
        input.httpReplyDeadlineAt ?? null,
        input.actorId,
        ...gate,
      ),
      this.wakeup(input.id, input.receivedAt),
      sql(
        "SELECT * FROM ai_agent_requests WHERE actor_id=? AND request_key=?",
        input.actorId,
        input.requestKey,
      ),
    ]);
    const [inserted, , replay] = results.slice(-3);
    const row = inserted?.[0] ?? replay?.[0];
    return row ? mapRequest(row) : null;
  }

  async get(id: string) {
    const [row] = await this.query(sql("SELECT * FROM ai_agent_requests WHERE id=?", id));
    return row ? mapRequest(row) : null;
  }

  async resultForActor(id: string, actorId: string) {
    const [row] = await this.query(
      sql("SELECT result_json FROM ai_agent_requests WHERE id=? AND actor_id=?", id, actorId),
    );
    if (!row) return null;
    return { result: readResult(row.result_json) };
  }

  async readyHttpReplies(ids: readonly string[]): Promise<AiAgentHttpReply[]> {
    if (!ids.length) return [];
    const rows = await this.query(
      sql(
        `SELECT id,actor_id,result_json,http_reply_delivered_at FROM ai_agent_requests
         WHERE id IN (${ids.map(() => "?").join(",")}) AND result_json IS NOT NULL
         AND (http_reply_delivered_at IS NOT NULL OR (
           http_reply_deadline_at IS NOT NULL AND phase='callback'
           AND callback_attempts=0 AND lease_token IS NULL
         ))`,
        ...ids,
      ),
    );
    return rows.map((row) => ({
      id: String(row.id),
      actorId: String(row.actor_id),
      result: aiAgentResultSchema.parse(JSON.parse(String(row.result_json))),
      httpReplyDeliveredAt: nullableText(row.http_reply_delivered_at),
    }));
  }

  async completeHttpReply(id: string, now: string): Promise<boolean> {
    // Evaluate the deadline when the update reaches the database, including after connection waits.
    const databaseNow =
      this.dialect === "postgres"
        ? `to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
        : "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
    const lock = this.dialect === "postgres" ? " FOR UPDATE SKIP LOCKED" : "";
    const rows = await this.query(
      sql(
        `UPDATE ai_agent_requests SET phase='delivered',http_reply_delivered_at=?,updated_at=?
         WHERE id=(SELECT id FROM ai_agent_requests WHERE id=?${lock})
         AND phase='callback' AND result_json IS NOT NULL AND lease_token IS NULL
         AND callback_attempts=0 AND http_reply_deadline_at>? AND http_reply_deadline_at>${databaseNow}
         RETURNING id`,
        now,
        now,
        id,
        now,
      ),
    );
    return rows.length > 0;
  }

  async listHistory(input: Parameters<AiAgentRepository["listHistory"]>[0]) {
    const filter = new Filters("1=1");
    if (input.username) filter.add("LOWER(TRIM(username))=?", input.username);
    if (input.cursor) filter.add("(created_at,id)<(?,?)", input.cursor.createdAt, input.cursor.id);
    const records = await this.query(
      sql(
        `SELECT * FROM ai_agent_requests ${filter.where} ORDER BY created_at DESC,id DESC LIMIT ?`,
        ...filter.values,
        input.limit,
      ),
    );
    return records.map(mapRequest);
  }

  async conversationRevision(session: Parameters<AiAgentRepository["conversationRevision"]>[0]) {
    const [row] = await this.query(
      sql(
        "SELECT context_revision FROM ai_agent_sessions WHERE id=? AND actor_id=?",
        session.sessionId,
        session.actorId,
      ),
    );
    return row ? Number(row.context_revision) : null;
  }

  async conversationTurns(
    session: Parameters<AiAgentRepository["conversationTurns"]>[0],
    limit: number,
  ) {
    const rows = await this.query(
      sql(
        `SELECT turn_number,content,result_json FROM ai_agent_requests
       WHERE session_id=? AND actor_id=? AND result_json IS NOT NULL ORDER BY turn_number DESC LIMIT ?`,
        session.sessionId,
        session.actorId,
        limit,
      ),
    );
    return rows.map((row) =>
      aiAgentConversationTurnSchema.parse({
        turnNumber: Number(row.turn_number),
        content: row.content,
        result: JSON.parse(String(row.result_json)),
      }),
    );
  }

  async claim({
    leaseToken,
    now,
    expiresAt,
    lane,
    createdBefore,
  }: Parameters<AiAgentRepository["claim"]>[0]) {
    const laneFilter =
      lane === "request"
        ? " AND candidate.phase<>'callback'"
        : lane === "callback"
          ? " AND candidate.phase='callback'"
          : "";
    const ageFilter = createdBefore === undefined ? "" : " AND candidate.created_at<=?";
    const claimable = `${due} AND ${requestReady}${laneFilter}${ageFilter}`;
    const claimTimes = createdBefore === undefined ? [now, now] : [now, now, createdBefore];
    if (
      !(
        await this.query(
          sql(
            `SELECT 1 FROM ai_agent_requests candidate WHERE ${claimable} LIMIT 1`,
            ...claimTimes,
          ),
        )
      ).length
    )
      return null;
    const lock = this.dialect === "postgres" ? "FOR UPDATE SKIP LOCKED" : "";
    const [rows] = await this.write([
      sql(
        `UPDATE ai_agent_requests SET lease_token=?,lease_expires_at=?,
         model_priority_until=CASE WHEN phase='queued' THEN ? ELSE NULL END
       WHERE id=(SELECT candidate.id FROM ai_agent_requests candidate WHERE ${claimable}
         ORDER BY available_at,candidate.id LIMIT 1 ${lock})
       AND ${due} RETURNING *`,
        leaseToken,
        expiresAt,
        new Date(Date.parse(now) + AI_AGENT_MODEL_PREPARATION_PRIORITY_MS).toISOString(),
        ...claimTimes,
        now,
        now,
      ),
    ]);
    const row = rows?.[0];
    return row ? { ...mapRequest(row), leaseToken } : null;
  }

  async transition(
    work: Parameters<AiAgentRepository["transition"]>[0],
    next: Parameters<AiAgentRepository["transition"]>[1],
    now: string,
  ) {
    const updated = { ...work, ...next };
    const availableAt = next.availableAt ?? now;
    const replyDeadline = next.phase === "callback" ? work.httpReplyDeadlineAt : null;
    const changes = await this.write([
      ...(next.scheduledReport ? this.deferReport(work, next.scheduledReport, now) : []),
      ...(work.sessionId && hasNewAiAgentReply(work, next)
        ? [
            sql(
              `UPDATE ai_agent_sessions SET context_revision=context_revision+1 WHERE id=?
             AND EXISTS(SELECT 1 FROM ai_agent_requests WHERE id=? AND phase=? AND lease_token=?)`,
              work.sessionId,
              work.id,
              work.phase,
              work.leaseToken,
            ),
          ]
        : []),
      sql(
        `UPDATE ai_agent_requests SET phase=?,action_json=?,result_json=?,batch_id=?,model_failures=?,
       callback_attempts=?,error_summary=?,available_at=?,updated_at=?,lease_token=NULL,lease_expires_at=NULL,model_priority_until=NULL
       WHERE id=? AND phase=? AND lease_token=? RETURNING id`,
        updated.phase,
        updated.action ? JSON.stringify(updated.action) : null,
        updated.result ? JSON.stringify(updated.result) : null,
        updated.batchId,
        updated.modelFailures,
        updated.callbackAttempts,
        updated.errorSummary,
        replyDeadline && replyDeadline > availableAt ? replyDeadline : availableAt,
        now,
        work.id,
        work.phase,
        work.leaseToken,
      ),
    ]);
    return Boolean(changes.at(-1)?.length);
  }

  async projects(input: Parameters<AiAgentRepository["projects"]>[0]) {
    if (input.projectIds?.length === 0) return [];
    const filter = new Filters("NOT p.archived");
    filter.inScope(input.projectIds);
    if (input.query)
      filter.add("LOWER(p.name) LIKE ? ESCAPE '!' OR p.id=?", keyword(input.query), input.query);
    const rows = await this.query(
      sql(
        `SELECT p.id,p.name FROM projects p ${filter.where}
      ORDER BY p.name,p.id LIMIT ?`,
        ...filter.values,
        input.limit,
      ),
    );
    return rows.map((row) => ({ id: String(row.id), name: String(row.name) }));
  }

  async tasks(input: Parameters<AiAgentRepository["tasks"]>[0]) {
    if (input.projectIds?.length === 0) return [];
    const filter = new Filters("NOT p.archived", "s.status='active'");
    filter.scopedTarget(input);
    if (input.query) {
      if (input.exact)
        filter.add(
          "s.id=? OR s.name=? OR LOWER(s.name)=?",
          input.query,
          input.query,
          input.query.toLocaleLowerCase("en-US"),
        );
      else
        filter.add("s.id=? OR LOWER(s.name) LIKE ? ESCAPE '!'", input.query, keyword(input.query));
    }
    const rows = await this.query(
      sql(
        `SELECT s.id,s.name,s.enabled,s.updated_at,p.id AS project_id,p.name AS project_name,v.name AS version_name
      FROM case_suites s JOIN projects p ON p.id=s.project_id
      LEFT JOIN project_versions v ON v.id=${this.versionId("s")} AND v.project_id=p.id
      ${filter.where} ORDER BY s.updated_at DESC,s.id LIMIT ?`,
        ...filter.values,
        input.limit,
      ),
    );
    return rows.map((row) => ({
      ...mapTarget(row),
      enabled: Boolean(row.enabled),
      updatedAt: String(row.updated_at),
    }));
  }

  async batches(input: BatchSelection): Promise<AiAgentBatch[]> {
    return (await this.selectBatches(input)).map(mapBatch);
  }

  async taskExecutions(input: TaskExecutionSelection): Promise<AiAgentTaskExecution[]> {
    const rows = await this.selectBatches(
      { ...input, reference: null, activeOnly: false, tasksOnly: true },
      input.state,
    );
    return rows.map((row) => ({
      ...mapBatch(row),
      currentRound: Number(row.current_round),
      total: Number(row.total_runs),
      passed:
        typeof row.counters_json === "string"
          ? runBatchCountersSchema.parse(JSON.parse(row.counters_json)).succeededRuns
          : Number(row.passed),
      assigned: Number(row.assigned),
      running: Number(row.running),
    }));
  }

  private async selectBatches(input: BatchSelection, state?: TaskExecutionSelection["state"]) {
    if (input.projectIds?.length === 0) return [];
    const filter = new Filters("NOT p.archived", "b.batch_kind<>'case_log_rerun'");
    filter.scopedTarget(input);
    if (input.task) {
      const name = input.task.toLocaleLowerCase("en-US");
      filter.add(
        "b.suite_id=? OR b.suite_name=? OR LOWER(b.suite_name)=? OR s.name=? OR LOWER(s.name)=?",
        input.task,
        input.task,
        name,
        input.task,
        name,
      );
    }
    if (input.activeOnly) filter.add("b.status IN ('queued','scheduled','dispatching','running')");
    if (input.terminalOnly || state === "completed") filter.add(aiAgentTerminalBatch);
    if (state === "running") {
      filter.add("b.status='running'");
      filter.add(`(b.pause_requested_at IS NULL AND b.cancel_requested_at IS NULL) OR EXISTS (
        SELECT 1 FROM execution_runs r WHERE r.batch_id=b.id AND r.status IN ('assigned','running')
      )`);
    }
    if (state === "recent")
      filter.add(
        `b.status='running' OR ${aiAgentTerminalBatch} OR ${aiAgentBatchEventTime("b", "start")} IS NOT NULL`,
      );
    if (input.inFlightAt) filter.add("b.status='running' OR b.scheduled_for<=?", input.inFlightAt);
    if (input.tasksOnly) filter.add(taskExecutionRecordBatchFilter);
    if (input.suiteId) filter.add("b.suite_id=?", input.suiteId);
    if (input.before)
      filter.add(
        "b.created_at<? OR (b.created_at=? AND b.id<?)",
        input.before.createdAt,
        input.before.createdAt,
        input.before.id,
      );
    if (input.reference) {
      const sequence = /^#?0*([1-9][0-9]{0,9})$/u.exec(input.reference.normalize("NFKC"));
      if (sequence && Number(sequence[1]) <= 2_147_483_647)
        filter.add("b.sequence_number=?", Number(sequence[1]));
      else filter.add("b.id=?", input.reference);
    }
    const order = input.inFlightAt
      ? "CASE WHEN b.status='running' THEN 0 ELSE 1 END,b.created_at DESC,b.id DESC"
      : "b.created_at DESC,b.id DESC";
    return this.query(
      sql(
        `WITH matches AS (
        SELECT b.id,b.suite_id,b.suite_name AS name,b.sequence_number,b.status,b.created_at,b.pause_requested_at,b.cancel_requested_at,
      ${state ? "b.version,b.current_round,b.total_runs," : ""}
      p.id AS project_id,p.name AS project_name,v.name AS version_name FROM run_batches b
      JOIN projects p ON p.id=b.project_id
      LEFT JOIN project_versions v ON v.id=${this.versionId("b")} AND v.project_id=p.id
      ${input.task ? "LEFT JOIN case_suites s ON s.id=b.suite_id AND s.project_id=b.project_id" : ""}
      ${filter.where} ORDER BY ${order} LIMIT ?
      ) SELECT b.*,${aiAgentBatchEventTime("b", "start")} AS started_at
        ${state ? `,${aiAgentTaskExecutionCounters}` : ""}
      FROM matches b ${state ? aiAgentTaskExecutionSnapshotJoin : ""}
      ORDER BY ${order}`,
        ...filter.values,
        input.limit,
      ),
    );
  }

  async cases(input: Parameters<AiAgentRepository["cases"]>[0]): Promise<AiAgentCase[]> {
    if (input.projectIds?.length === 0) return [];
    const filter = new Filters("NOT p.archived");
    filter.scopedTarget(input);
    if (input.activeScopeOnly) filter.add("v.status='active' AND t.status='active'");
    if (input.stage)
      filter.add(
        "t.id=? OR t.normalized_name=?",
        input.stage,
        normalizeProjectStructureName(input.stage),
      );
    const ddt = "caseId" in input.target;
    if ("caseId" in input.target) {
      filter.add("c.case_id_normalized=?", input.target.caseId.trim().toLocaleLowerCase("en-US"));
      if (input.target.caseKind) filter.add("c.case_kind=?", input.target.caseKind);
    } else {
      filter.add("c.class_name=?", input.target.className);
      filter.add("NOT c.archived");
    }
    const rows = await this.query(
      sql(
        `SELECT c.id,${ddt ? "c.case_id" : "c.display_name"} AS name,
          ${ddt ? "c.case_id" : "c.class_name"} AS identifier,
          ${ddt ? "c.case_kind" : "'testng'"} AS kind,p.id AS project_id,p.name AS project_name,
          v.id AS project_version_id,v.name AS version_name,t.id AS test_stage_id,t.name AS stage_name
        FROM projects p
        JOIN project_versions v ON v.project_id=p.id
        JOIN test_stages t ON t.project_id=p.id AND t.project_version_id=v.id
        ${ddt && this.dialect === "sqlite" ? "CROSS JOIN" : "JOIN"} ${ddt ? "ddt_cases" : "case_definitions"} c
          ON c.project_id=p.id AND c.project_version_id=v.id AND c.test_stage_id=t.id
        ${filter.where} ORDER BY p.name,v.name,t.name,c.id LIMIT ?`,
        ...filter.values,
        input.limit,
      ),
    );
    return rows.map((row) => ({
      ...mapTarget(row),
      projectVersionId: String(row.project_version_id),
      testStageId: String(row.test_stage_id),
      stageName: nullableText(row.stage_name),
      identifier: String(row.identifier),
      kind: row.kind as AiAgentCase["kind"],
    }));
  }

  async runnerTargets(reference: string, limit: number) {
    const normalized = reference.toLocaleLowerCase("en-US");
    const rows = await this.query(
      sql(
        `SELECT id,name FROM runners WHERE purged_at IS NULL AND deregistered_at IS NULL
         AND (id=? OR name=? OR LOWER(name) LIKE ? ESCAPE '!')
       ORDER BY CASE WHEN id=? OR name=? OR LOWER(name)=? THEN 0 ELSE 1 END,name,id LIMIT ?`,
        reference,
        reference,
        keyword(reference),
        reference,
        reference,
        normalized,
        limit,
      ),
    );
    return rows.map((row) => ({ id: String(row.id), name: String(row.name) }));
  }

  executionProgress(batchId: string, projectId: string) {
    return readAiAgentExecutionProgress(this.query, this.dialect, batchId, projectId);
  }

  executionTimingHistory(batchId: string, projectId: string) {
    return readAiAgentExecutionTimingHistory(this.query, this.dialect, batchId, projectId);
  }

  runnerCapacity(input: Parameters<AiAgentRepository["runnerCapacity"]>[0]) {
    return readAiAgentRunnerCapacity(this.query, this.dialect, input);
  }

  private versionId(table: "s" | "b") {
    return aiAgentPolicyText(this.dialect, table, "projectVersionId");
  }

  private deferReport(work: AiAgentWork, report: AiAgentDeferredReport, now: string) {
    // Holding the source row prevents an expired claim from inserting a second occurrence.
    const lock =
      this.dialect === "postgres"
        ? [sql("SELECT id FROM ai_agent_requests WHERE id=? FOR NO KEY UPDATE", work.id)]
        : [];
    return [
      ...lock,
      sql(
        `INSERT INTO ai_agent_requests(id,actor_id,username,content,webhook_url,webhook_mappings_json,phase,
          action_json,batch_id,available_at,created_at,updated_at,report_schedule_id,report_scheduled_for)
         SELECT ?,actor_id,username,?,webhook_url,webhook_mappings_json,'action',?,?,?,?,?,COALESCE(report_schedule_id,id),?
         FROM ai_agent_requests WHERE id=? AND phase=? AND lease_token=?`,
        report.id,
        report.content,
        JSON.stringify(report.action),
        report.action.targetId,
        report.scheduledFor,
        now,
        now,
        report.scheduledFor,
        work.id,
        work.phase,
        work.leaseToken,
      ),
      this.wakeup(report.id, now, report.scheduledFor),
    ];
  }

  private wakeup(id: string, createdAt: string, availableAt = createdAt) {
    const kind = "ai-agent-wakeup";
    const deduplicationKey = `ai-agent:${id}`;
    const payload = { requestId: id };
    if (this.dialect === "sqlite")
      return sql(
        `INSERT INTO queue_jobs(message_id,run_id,attempt,schema_version,kind,payload_json,priority,deduplication_key,status,available_at,created_at,updated_at)
       SELECT ?,?,1,1,?,?,-90,?,'available',?,?,? WHERE EXISTS(SELECT 1 FROM ai_agent_requests WHERE id=?)
       ON CONFLICT(deduplication_key) DO NOTHING RETURNING message_id`,
        id,
        id,
        kind,
        JSON.stringify(payload),
        deduplicationKey,
        availableAt,
        createdAt,
        createdAt,
        id,
      );
    return sql(
      `INSERT INTO transactional_outbox(message_id,run_id,attempt,schema_version,subject,payload_json,deduplication_key,created_at,available_at)
       SELECT ?,?,1,1,'autoforge.jobs.v1.ready',CAST(? AS jsonb),?,?,? WHERE EXISTS(SELECT 1 FROM ai_agent_requests WHERE id=?)
       ON CONFLICT(deduplication_key) DO NOTHING RETURNING message_id`,
      id,
      id,
      JSON.stringify({
        schemaVersion: 1,
        messageId: id,
        runId: id,
        attempt: 1,
        createdAt,
        priority: -90,
        deduplicationKey,
        kind,
        payload,
      }),
      deduplicationKey,
      createdAt,
      availableAt,
      id,
    );
  }
}

class Filters {
  private readonly clauses: string[];
  readonly values: AiSqlStatement["values"] = [];

  constructor(...clauses: string[]) {
    this.clauses = clauses;
  }
  get where() {
    return `WHERE ${this.clauses.join(" AND ")}`;
  }
  add(expression: string, ...values: AiSqlStatement["values"]) {
    this.clauses.push(`(${expression})`);
    this.values.push(...values);
  }
  inScope(projectIds: readonly string[] | undefined) {
    if (projectIds) this.add(`p.id IN (${projectIds.map(() => "?").join(",")})`, ...projectIds);
  }
  scopedTarget({
    projectIds,
    project,
    version,
  }: {
    projectIds: readonly string[] | undefined;
    project: string | null;
    version: string | null;
  }) {
    this.inScope(projectIds);
    if (project)
      this.add(
        "p.id=? OR p.name=? OR LOWER(p.name)=?",
        project,
        project,
        project.toLocaleLowerCase("en-US"),
      );
    if (version)
      this.add("v.id=? OR v.normalized_name=?", version, normalizeProjectStructureName(version));
  }
}

function keyword(text: string) {
  return `%${text.toLocaleLowerCase("en-US").replace(/[!%_]/gu, "!$&")}%`;
}
function nullableText(value: unknown): string | null {
  return value === null ? null : String(value);
}

function readWebhookMappings(value: unknown) {
  return aiAgentStoredWebhookMappingsSchema.parse(JSON.parse(String(value))).mappings;
}

function mapTarget(row: Record<string, unknown>): AiAgentTarget {
  return {
    id: String(row.id),
    name: String(row.name),
    projectId: String(row.project_id),
    projectName: String(row.project_name),
    versionName: nullableText(row.version_name),
  };
}

function mapBatch(row: Record<string, unknown>): AiAgentBatch {
  return {
    ...mapTarget(row),
    suiteId: String(row.suite_id),
    sequenceNumber: Number(row.sequence_number),
    status: row.status as RunBatchStatus,
    createdAt: String(row.created_at),
    startedAt: nullableText(row.started_at),
    pauseRequestedAt: nullableText(row.pause_requested_at),
    terminationRequestedAt: nullableText(row.cancel_requested_at),
  };
}

function mapRequest(row: Record<string, unknown>): AiAgentRequest {
  return {
    id: String(row.id),
    actorId: String(row.actor_id),
    sessionId: nullableText(row.session_id),
    turnNumber: row.turn_number === null ? null : Number(row.turn_number),
    newSession: Number(row.new_session) === 1,
    username: String(row.username),
    content: String(row.content),
    requestKey: nullableText(row.request_key),
    webhookUrl: String(row.webhook_url),
    webhookMappings: readWebhookMappings(row.webhook_mappings_json),
    httpReplyDeadlineAt: nullableText(row.http_reply_deadline_at),
    httpReplyDeliveredAt: nullableText(row.http_reply_delivered_at),
    reportScheduleId: nullableText(row.report_schedule_id),
    reportScheduledFor: nullableText(row.report_scheduled_for),
    phase: aiAgentRequestPhaseSchema.parse(row.phase),
    action:
      row.action_json === null
        ? null
        : aiAgentActionSchema.parse(JSON.parse(String(row.action_json))),
    result: readResult(row.result_json),
    batchId: nullableText(row.batch_id),
    modelFailures: Number(row.model_failures),
    callbackAttempts: Number(row.callback_attempts),
    errorSummary: nullableText(row.error_summary),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function readResult(value: unknown) {
  return value === null ? null : aiAgentResultSchema.parse(JSON.parse(String(value)));
}
