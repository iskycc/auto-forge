import { DomainError, assertCaseSuiteLockOwner } from "@autoforge/domain";
import { batchEnvironmentAddresses } from "./run-batch-environment-addresses";
import { storedActor } from "./run-batch-actors";
import {
  publicSuiteLinkUnavailable,
  type PublicSuiteExecutionRepository,
} from "@autoforge/application";
import {
  executionActorSchema,
  publicSuiteEnvironmentStateSchema,
  type ChangePublicSuiteEnvironment,
  type ExecutionActor,
  type PublicSuiteAliasBinding,
  type PublicSuiteExecutionContext,
  publicExecutionPath,
  publicSuiteBatchSchema,
  publicSuiteExecutionContextSchema,
} from "@autoforge/contracts";
import type { SqliteDatabaseHandle } from "./database";
import { retrySqliteLockContention, retrySqliteWriteTransaction } from "./database";
import type { PostgresDatabaseHandle } from "./postgres-database";
import { retryPostgresWrite, runPostgresTransaction } from "./postgres-transaction";

const BATCH_COLUMNS =
  "id,sequence_number,status,total_runs,current_round,requested_by_username,public_execution_json,terminated_by_json,cancel_requested_at,pause_requested_at,scheduled_for,created_at";

type Query = (
  statement: string,
  parameters: readonly string[],
) => Promise<Record<string, unknown>[]>;

type WriteLink = (
  statement: string,
  parameters: readonly string[],
  suiteId: string,
  actorId: string,
) => Promise<Record<string, unknown>[]>;

class PublicSuiteExecutionQueries implements PublicSuiteExecutionRepository {
  constructor(
    private readonly query: Query,
    private readonly parameter: (index: number) => string,
    private readonly environmentProjection: string,
    private readonly writeLink: WriteLink,
  ) {}

  async alias(projectId: string, suffix: string) {
    const [row] = await this.query(
      `SELECT suffix,revision,publisher_id,suite_id FROM public_suite_execution_aliases
       WHERE project_id=${this.parameter(1)} AND suffix=${this.parameter(2)}`,
      [projectId, suffix],
    );
    return row
      ? {
          projectId,
          ...aliasBinding(row),
          publisherId: row.publisher_id == null ? null : String(row.publisher_id),
          suiteId: row.suite_id == null ? null : String(row.suite_id),
        }
      : null;
  }

  async aliasForSuite(suiteId: string, publisherId: string) {
    const [row] = await this.query(
      `SELECT suffix,revision FROM public_suite_execution_aliases
       WHERE suite_id=${this.parameter(1)} AND publisher_id=${this.parameter(2)}`,
      [suiteId, publisherId],
    );
    return row ? aliasBinding(row) : null;
  }

  async bindAlias(input: Parameters<PublicSuiteExecutionRepository["bindAlias"]>[0]) {
    const { projectId, suiteId, publisherId, suffix, expectedRevision } = input;
    const [row] = await this.writeLink(
      `INSERT INTO public_suite_execution_aliases (project_id,suffix,publisher_id,suite_id,revision)
       SELECT s.project_id,${this.parameter(1)},${this.parameter(2)},s.id,1 FROM case_suites s
       WHERE s.id=${this.parameter(3)} AND s.project_id=${this.parameter(4)} AND s.status='active' AND s.enabled
         AND NOT EXISTS (SELECT 1 FROM public_suite_execution_aliases WHERE suite_id=s.id AND publisher_id=${this.parameter(5)})
       ON CONFLICT (project_id,suffix) DO UPDATE
       SET suite_id=excluded.suite_id,revision=public_suite_execution_aliases.revision+1,
           environment_revision=0,environment_state_json=NULL
       WHERE public_suite_execution_aliases.publisher_id=excluded.publisher_id
         AND public_suite_execution_aliases.revision=${this.parameter(6)}
       RETURNING suffix,revision`,
      [suffix, publisherId, suiteId, projectId, publisherId, String(expectedRevision)],
      suiteId,
      publisherId,
    );
    return row ? aliasBinding(row) : null;
  }

  async revokeAlias(suiteId: string, publisherId: string, alias: PublicSuiteAliasBinding) {
    const { table, predicate, parameters } = this.grant(suiteId, publisherId, alias);
    const rows = await this.writeLink(
      `UPDATE ${table} AS l SET suite_id=NULL,revision=revision+1,
       environment_revision=0,environment_state_json=NULL WHERE ${predicate} RETURNING suffix`,
      parameters,
      suiteId,
      publisherId,
    );
    return rows.length > 0;
  }

  async environment(suiteId: string, publisherId: string, alias?: PublicSuiteAliasBinding) {
    const { table, predicate, parameters } = this.grant(suiteId, publisherId, alias);
    const [row] = await this.query(
      `SELECT l.environment_revision,l.environment_state_json FROM ${table} l
       JOIN users u ON u.id=l.publisher_id WHERE ${predicate} AND u.status='active'`,
      parameters,
    );
    if (!row) return null;
    return publicSuiteEnvironmentStateSchema.parse(
      row.environment_state_json
        ? JSON.parse(String(row.environment_state_json))
        : { revision: Number(row.environment_revision), change: null },
    );
  }

  async changeEnvironment(
    suiteId: string,
    publisherId: string,
    input: ChangePublicSuiteEnvironment,
    actor: ExecutionActor,
    modifiedAt: string,
    alias?: PublicSuiteAliasBinding,
  ) {
    const state = publicSuiteEnvironmentStateSchema.parse({
      revision: input.revision + 1,
      change: { addresses: input.addresses, modifiedBy: actor, modifiedAt },
    });
    const { table, predicate, parameters } = this.grant(suiteId, publisherId, alias, 2);
    const rows = await this.query(
      `UPDATE ${table} AS l SET environment_revision=environment_revision+1,environment_state_json=${this.parameter(1)}
       WHERE ${predicate} AND environment_revision=${this.parameter(parameters.length + 2)}
         AND EXISTS (SELECT 1 FROM users WHERE id=l.publisher_id AND status='active')
         AND EXISTS (SELECT 1 FROM case_suites WHERE id=l.suite_id AND status='active' AND enabled) RETURNING environment_revision`,
      [JSON.stringify(state), ...parameters, String(input.revision)],
    );
    if (!rows.length) {
      if (alias && !(await this.publisher(suiteId, publisherId, alias)))
        throw publicSuiteLinkUnavailable(alias);
      throw new DomainError(
        "PUBLIC_SUITE_ENVIRONMENT_REVISION_CONFLICT",
        "环境 IP 已更新或任务已不可用，请刷新后确认最新配置再修改。",
      );
    }
    return state;
  }

  async publish(suiteId: string, publisherId: string, createdAt: string) {
    const rows = await this.writeLink(
      `INSERT INTO public_suite_execution_links (suite_id,publisher_id,created_at) VALUES (${this.parameters(3)}) ON CONFLICT(suite_id,publisher_id) DO UPDATE SET revoked_at=NULL,created_at=excluded.created_at RETURNING suite_id`,
      [suiteId, publisherId, createdAt],
      suiteId,
      publisherId,
    );
    if (!rows.length)
      throw new DomainError("CASE_SUITE_LOCKED", "任务已锁定或不存在，不能修改公开执行接入。");
  }
  async revoke(suiteId: string, publisherId: string, revokedAt: string) {
    await this.writeLink(
      `UPDATE public_suite_execution_links SET revoked_at=${this.parameter(1)} WHERE suite_id=${this.parameter(2)} AND publisher_id=${this.parameter(3)}`,
      [revokedAt, suiteId, publisherId],
      suiteId,
      publisherId,
    );
  }
  async publisher(suiteId: string, publisherId: string, alias?: PublicSuiteAliasBinding) {
    const { table, predicate, parameters } = this.grant(suiteId, publisherId, alias);
    const [row] = await this.query(
      `SELECT u.id,u.username,u.source FROM ${table} l
       JOIN users u ON u.id=l.publisher_id WHERE ${predicate} AND u.status='active'`,
      parameters,
    );
    return row ? executionActorSchema.parse(row) : null;
  }
  async executions(suiteId: string) {
    const active = await this.query(
      `SELECT ${BATCH_COLUMNS}, ${this.environmentProjection} AS environment_addresses_json FROM run_batches WHERE suite_id=${this.parameter(1)} AND status IN ('queued','dispatching','scheduled','running') AND batch_kind<>'case_log_rerun' ORDER BY created_at DESC,id DESC LIMIT 10`,
      [suiteId],
    );
    const recent = await this.query(
      `SELECT ${BATCH_COLUMNS}, ${this.environmentProjection} AS environment_addresses_json FROM run_batches WHERE suite_id=${this.parameter(1)} AND public_execution_json IS NOT NULL AND status IN ('succeeded','failed','cancelled') ORDER BY created_at DESC,id DESC LIMIT 5`,
      [suiteId],
    );
    return { active: active.map(publicBatch), recent: recent.map(publicBatch) };
  }
  async batch(suiteId: string, batchId: string) {
    const [row] = await this.query(
      `SELECT ${BATCH_COLUMNS}, ${this.environmentProjection} AS environment_addresses_json FROM run_batches WHERE suite_id=${this.parameter(1)} AND id=${this.parameter(2)}`,
      [suiteId, batchId],
    );
    return row ? publicBatch(row) : null;
  }
  async replay(suiteId: string, publisherId: string, requestKey: string) {
    const [row] = await this.query(
      `SELECT id FROM run_batches WHERE public_request_key=${this.parameter(1)}`,
      [publicRequestKey(suiteId, publisherId, requestKey)],
    );
    return row ? String(row.id) : null;
  }

  private grant(suiteId: string, publisherId: string, alias?: PublicSuiteAliasBinding, offset = 1) {
    const owner = `l.suite_id=${this.parameter(offset)} AND l.publisher_id=${this.parameter(offset + 1)}`;
    return alias
      ? {
          table: "public_suite_execution_aliases",
          predicate: `${owner} AND l.suffix=${this.parameter(offset + 2)} AND l.revision=${this.parameter(offset + 3)}`,
          parameters: [suiteId, publisherId, alias.suffix, String(alias.revision)],
        }
      : {
          table: "public_suite_execution_links",
          predicate: `${owner} AND l.revoked_at IS NULL`,
          parameters: [suiteId, publisherId],
        };
  }

  private parameters(count: number) {
    return Array.from({ length: count }, (_, index) => this.parameter(index + 1)).join(",");
  }
}

function aliasBinding(row: Record<string, unknown>): PublicSuiteAliasBinding {
  return { suffix: String(row.suffix), revision: Number(row.revision) };
}

export function publicRequestKey(suiteId: string, publisherId: string, requestKey: string): string {
  return JSON.stringify([suiteId, publisherId, requestKey]);
}

export function publicExecutionHistoryJson(context: PublicSuiteExecutionContext | undefined) {
  if (!context) return null;
  // The binding is a condition of submission. Historical readers still use the original schema.
  const history = { ...context, schemaVersion: 1 };
  delete history.alias;
  return JSON.stringify(history);
}

function publicBatch(row: Record<string, unknown>) {
  const context = row.public_execution_json
    ? publicSuiteExecutionContextSchema.parse(JSON.parse(String(row.public_execution_json)))
    : null;
  const terminatedBy = row.terminated_by_json ? storedActor(String(row.terminated_by_json)) : null;
  return publicSuiteBatchSchema.parse({
    environmentAddresses: batchEnvironmentAddresses(
      row.environment_addresses_json as string | null,
    ),
    id: row.id,
    sequenceNumber: row.sequence_number,
    status: row.status,
    totalRuns: row.total_runs,
    currentRound: row.current_round,
    requestedBy: row.requested_by_username ?? null,
    initiator: context?.initiator ?? null,
    publisher: context?.publisher.username ?? null,
    terminatedBy: terminatedBy?.username ?? null,
    pauseRequestedAt: row.pause_requested_at ?? null,
    terminationRequestedAt: row.cancel_requested_at ?? null,
    scheduledFor: row.scheduled_for,
    createdAt: row.created_at,
    publicExecution: !!context,
    progressPath: context ? publicExecutionPath(String(row.id)) : null,
  });
}

export class SqlitePublicSuiteExecutionRepository extends PublicSuiteExecutionQueries {
  constructor(handle: SqliteDatabaseHandle) {
    super(
      async (statement, parameters) => {
        const prepared = handle.client.prepare(statement);
        return retrySqliteLockContention(() => {
          if (prepared.reader) return prepared.all(...parameters) as Record<string, unknown>[];
          prepared.run(...parameters);
          return [];
        });
      },
      () => "?",
      "coalesce(json_extract(policy_json, '$.environmentAddresses'), json_extract(adapter_runtime_json, '$.environmentAddresses'))",
      async (statement, parameters, suiteId, actorId) =>
        retrySqliteWriteTransaction(handle, () => {
          const suite = handle.client
            .prepare("SELECT locked_by AS lockedBy FROM case_suites WHERE id=?")
            .get(suiteId) as { lockedBy: string | null } | undefined;
          assertCaseSuiteLockOwner(suite, actorId);
          const prepared = handle.client.prepare(statement);
          if (prepared.reader) return prepared.all(...parameters) as Record<string, unknown>[];
          prepared.run(...parameters);
          return [];
        }),
    );
  }
}

export class PostgresPublicSuiteExecutionRepository extends PublicSuiteExecutionQueries {
  constructor(handle: PostgresDatabaseHandle) {
    super(
      async (statement, parameters) => {
        await handle.ready;
        return retryPostgresWrite(
          async () => (await handle.pool.query(statement, [...parameters])).rows,
        );
      },
      (index) => `$${index}`,
      "coalesce(policy_json::jsonb ->> 'environmentAddresses', adapter_runtime_json::jsonb ->> 'environmentAddresses')",
      async (statement, parameters, suiteId, actorId) => {
        await handle.ready;
        return runPostgresTransaction(handle, async (client) => {
          const result = await client.query<{ lockedBy: string | null }>(
            'SELECT locked_by AS "lockedBy" FROM case_suites WHERE id=$1 FOR UPDATE',
            [suiteId],
          );
          assertCaseSuiteLockOwner(result.rows[0], actorId);
          return (await client.query(statement, [...parameters])).rows as Record<string, unknown>[];
        });
      },
    );
  }
}
