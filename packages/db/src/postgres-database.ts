import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import { postgresSchema } from "./postgres-schema";
import { runPostgresMigrations } from "./postgres-migrations";

export { runPostgresMigrations } from "./postgres-migrations";

export type PostgresDatabaseHandle = {
  pool: Pool;
  clockPool: Pool;
  db: NodePgDatabase<typeof postgresSchema>;
  ready: Promise<void>;
  close(): Promise<void>;
};

export function createPostgresDatabase(options: {
  connectionString: string;
  migrationsFolder: string;
  poolMax?: number;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  /** Attach to a migrated database without DDL or diagnostic write transactions. */
  access?: "read-write" | "read-only";
}): PostgresDatabaseHandle {
  const poolMax = options.poolMax ?? 10;
  const pool = new Pool({
    connectionString: options.connectionString,
    // 默认 10 与历史行为一致；高并发部署可通过平台配置调大，避免完成上报
    // 事务排队等待连接时拖慢同进程的只读探针。
    max: poolMax,
    connectionTimeoutMillis: 5_000,
    // 预热连接在突发到来前保持可用：保留少量常驻连接，其余空闲 10 分钟回收，覆盖执行批次
    // “导入-创建-领取-完成”各阶段之间的短暂间歇。
    idleTimeoutMillis: 600_000,
    min: Math.min(2, poolMax),
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    // A stalled writer must not occupy all request connections indefinitely.
    statement_timeout: options.statementTimeoutMs ?? 30_000,
    lock_timeout: options.lockTimeoutMs ?? 1_000,
    ...(options.access === "read-only" ? { options: "-c default_transaction_read_only=on" } : {}),
  });
  // Time samples must not wait behind business transactions, even with poolMax=1.
  // This pool connects lazily and is used only by the platform clock adapter.
  const clockPool = new Pool({
    connectionString: options.connectionString,
    max: 1,
    connectionTimeoutMillis: 2_000,
    idleTimeoutMillis: 600_000,
    min: 1,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    statement_timeout: 2_000,
    application_name: "autoforge-clock",
  });
  for (const [name, connectionPool] of [
    ["primary", pool],
    ["clock", clockPool],
  ] as const) {
    // pg discards the failed idle client; observing the event lets the next request reconnect.
    connectionPool.on("error", (error: Error & { code?: string }) => {
      console.warn(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "warn",
          requestId: "postgres-idle-connection",
          message: "PostgreSQL idle connection closed; a replacement will be opened on demand",
          pool: name,
          code: error.code ?? "CONNECTION_CLOSED",
        }),
      );
    });
  }
  return {
    pool,
    clockPool,
    db: drizzle(pool, { schema: postgresSchema }),
    ready: (options.access === "read-only"
      ? Promise.resolve()
      : runPostgresMigrations(pool, options.migrationsFolder)
    ).then(() => warmPoolConnections(pool, poolMax)),
    close: async () => {
      await Promise.all([pool.end(), clockPool.end()]);
    },
  };
}

/**
 * 启动时预热连接池：Postgres 按需建连在高并发突发下每次要付出 fork 后端与
 * 认证握手的成本（实测突发中 connect 等待可达数百毫秒），读探针与完成上报
 * 会一并被拖慢。预先建立“池上限与 40 中较小者”数量的空闲连接，突发到达时
 * 直接复用；预热失败不阻断启动，退回按需建连。
 */
export async function warmPoolConnections(pool: Pool, poolMax: number): Promise<void> {
  const warmTarget = Math.min(poolMax, 40);
  const allocations = await Promise.allSettled(
    Array.from({ length: warmTarget }, () => pool.connect()),
  );
  for (const allocation of allocations) {
    if (allocation.status === "fulfilled") allocation.value.release();
  }
  const failure = allocations.find((allocation) => allocation.status === "rejected");
  if (failure) {
    console.warn(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "warn",
        requestId: "postgres-pool-warmup",
        message: "PostgreSQL pool warm-up incomplete; using on-demand connections",
        error:
          failure.reason instanceof Error ? failure.reason.message : "Connection warm-up failed",
      }),
    );
  }
}
