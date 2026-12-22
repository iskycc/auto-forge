import {
  hasNewAiAgentReply,
  normalizeProjectStructureName,
  type AiAgentBatch,
  type AiAgentRepository,
  type AiAgentRequest,
  type AiAgentStoredSettings,
  type AiAgentTarget,
} from "@autoforge/application";
import {
  aiAgentActionSchema,
  aiAgentConversationTurnSchema,
  aiAgentRequestPhaseSchema,
  aiAgentResultSchema,
  aiAgentStoredWebhookMappingsSchema,
} from "@autoforge/contracts";
import type { RunBatchStatus } from "@autoforge/domain";
import type { AiSql, AiSqlBatch, AiSqlStatement } from "./ai-analysis-repository";

const runnable = "phase IN ('queued','action','waiting','callback')";
const due = `${runnable} AND available_at<=? AND (lease_expires_at IS NULL OR lease_expires_at<=?)`;
const conversationReady = `(candidate.phase<>'queued' OR candidate.session_id IS NULL OR NOT EXISTS (
  SELECT 1 FROM ai_agent_requests previous WHERE previous.session_id=candidate.session_id
  AND previous.turn_number<candidate.turn_number AND previous.phase IN ('queued','action')
))`;
const sql = (text: string, ...values: AiSqlStatement["values"]): AiSqlStatement => ({
  text,
  values,
});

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
          created_at,updated_at,session_id,turn_number,new_session)
         SELECT ?,?,?,?,?,settings.webhook_url,settings.webhook_mappings_json,'queued',?,?,?,sessions.id,sessions.last_turn,?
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

  async claim({ leaseToken, now, expiresAt }: Parameters<AiAgentRepository["claim"]>[0]) {
    if (
      !(
        await this.query(
          sql(
            `SELECT 1 FROM ai_agent_requests candidate WHERE ${due} AND ${conversationReady} LIMIT 1`,
            now,
            now,
          ),
        )
      ).length
    )
      return null;
    const lock = this.dialect === "postgres" ? "FOR UPDATE SKIP LOCKED" : "";
    const [rows] = await this.write([
      sql(
        `UPDATE ai_agent_requests SET lease_token=?,lease_expires_at=?
       WHERE id=(SELECT candidate.id FROM ai_agent_requests candidate WHERE ${due} AND ${conversationReady}
         ORDER BY available_at,candidate.id LIMIT 1 ${lock})
       AND ${due} RETURNING *`,
        leaseToken,
        expiresAt,
        now,
        now,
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
    const changes = await this.write([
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
       callback_attempts=?,error_summary=?,available_at=?,updated_at=?,lease_token=NULL,lease_expires_at=NULL
       WHERE id=? AND phase=? AND lease_token=? RETURNING id`,
        updated.phase,
        updated.action ? JSON.stringify(updated.action) : null,
        updated.result ? JSON.stringify(updated.result) : null,
        updated.batchId,
        updated.modelFailures,
        updated.callbackAttempts,
        updated.errorSummary,
        next.availableAt ?? now,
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

  async batches(input: Parameters<AiAgentRepository["batches"]>[0]): Promise<AiAgentBatch[]> {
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
    if (input.reference) {
      const sequence = /^#?0*([1-9][0-9]{0,9})$/u.exec(input.reference.normalize("NFKC"));
      if (sequence && Number(sequence[1]) <= 2_147_483_647)
        filter.add("b.sequence_number=?", Number(sequence[1]));
      else filter.add("b.id=?", input.reference);
    }
    const rows = await this.query(
      sql(
        `SELECT b.id,b.suite_name AS name,b.sequence_number,b.status,b.created_at,
      p.id AS project_id,p.name AS project_name,v.name AS version_name FROM run_batches b
      JOIN projects p ON p.id=b.project_id
      LEFT JOIN project_versions v ON v.id=${this.versionId("b")} AND v.project_id=p.id
      ${input.task ? "LEFT JOIN case_suites s ON s.id=b.suite_id AND s.project_id=b.project_id" : ""}
      ${filter.where} ORDER BY b.created_at DESC,b.id DESC LIMIT ?`,
        ...filter.values,
        input.limit,
      ),
    );
    return rows.map((row) => ({
      ...mapTarget(row),
      sequenceNumber: Number(row.sequence_number),
      status: row.status as RunBatchStatus,
      createdAt: String(row.created_at),
    }));
  }

  private versionId(table: "s" | "b") {
    return this.dialect === "sqlite"
      ? `json_extract(${table}.policy_json,'$.projectVersionId')`
      : `(${table}.policy_json::jsonb ->> 'projectVersionId')`;
  }

  private wakeup(id: string, createdAt: string) {
    const kind = "ai-agent-wakeup";
    const deduplicationKey = `ai-agent:${id}`;
    const payload = { requestId: id };
    if (this.dialect === "sqlite")
      return sql(
        `INSERT INTO queue_jobs(message_id,run_id,attempt,schema_version,kind,payload_json,priority,deduplication_key,status,available_at,created_at,updated_at)
       SELECT ?,?,1,1,?,?,-100,?,'available',?,?,? WHERE EXISTS(SELECT 1 FROM ai_agent_requests WHERE id=?)
       ON CONFLICT(deduplication_key) DO NOTHING RETURNING message_id`,
        id,
        id,
        kind,
        JSON.stringify(payload),
        deduplicationKey,
        createdAt,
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
        priority: -100,
        deduplicationKey,
        kind,
        payload,
      }),
      deduplicationKey,
      createdAt,
      createdAt,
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
    phase: aiAgentRequestPhaseSchema.parse(row.phase),
    action:
      row.action_json === null
        ? null
        : aiAgentActionSchema.parse(JSON.parse(String(row.action_json))),
    result:
      row.result_json === null
        ? null
        : aiAgentResultSchema.parse(JSON.parse(String(row.result_json))),
    batchId: nullableText(row.batch_id),
    modelFailures: Number(row.model_failures),
    callbackAttempts: Number(row.callback_attempts),
    errorSummary: nullableText(row.error_summary),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
