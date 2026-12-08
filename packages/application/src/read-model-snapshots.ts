import { createHash } from "node:crypto";
import {
  readModelQuerySchema,
  type ReadModelQuery,
  type ReadModelStatus,
} from "@autoforge/contracts";
import type { Clock, IdGenerator } from "./ports";

const CLEANUP_SNAPSHOT_BATCH_SIZE = 25;
export const READ_MODEL_CLEANUP_PARTS_PER_SNAPSHOT = 20;

/** JSON readers require a synchronized generation; a waiting request must not starve its rebuild. */
export const PAGE_BLOCKING_READ_MODEL_KINDS: readonly ReadModelQuery["kind"][] = [
  "case_directory",
  "suite_directory",
  "source_directory",
  "execution_case_page",
  "execution_overview",
  "batch_counters",
  "ddt_dashboard",
  "analytics_scope",
  "batch_comparison",
  "analysis_batches",
  "analysis_batch",
  "analysis_statistics",
];

export type ReadModelSnapshot = {
  id: string;
  query: ReadModelQuery;
  payload: unknown | null;
  generation: string | null;
  generatedAt: string | null;
  refreshAfter: string;
  requestedRevision: number;
  generatedRevision: number;
  failed: boolean;
};

export type ReadModelLease = ReadModelSnapshot & { token: string };

export interface ReadModelSnapshotRepository {
  request(id: string, query: ReadModelQuery, now: string): Promise<ReadModelSnapshot>;
  /** Mark a due generation as requested by a reader, without fencing an active builder. */
  requestExpiredRefresh(id: string, now: string): Promise<ReadModelSnapshot | null>;
  get(id: string): Promise<ReadModelSnapshot | null>;
  /** Single-batch projections share one active generation lease; unrelated batches remain independent. */
  claim(
    now: string,
    expiresAt: string,
    token: string,
    options?: { onlyPageBlocking: true },
  ): Promise<ReadModelLease | null>;
  renew(lease: ReadModelLease, now: string, expiresAt: string): Promise<boolean>;
  complete(
    lease: ReadModelLease,
    payload: unknown,
    generatedAt: string,
    refreshAfter: string,
  ): Promise<boolean>;
  fail(lease: ReadModelLease, retryAt: string, options?: { deferred: true }): Promise<void>;
  invalidate(projectId: string, now: string): Promise<void>;
  putPart(lease: ReadModelLease, ordinal: number, payload: unknown): Promise<void>;
  getPart(id: string, generation: string, ordinal: number): Promise<unknown | null>;
  cleanup(before: string, limit: number): Promise<void>;
}

export class ReadModelSnapshotService {
  constructor(
    private readonly repository: ReadModelSnapshotRepository,
    private readonly clock: Clock,
  ) {}

  async read(input: ReadModelQuery, options?: { readCachedOn: (error: unknown) => boolean }) {
    const query = readModelQuerySchema.parse(input);
    const id = readModelKey(query);
    const now = this.clock.now().toISOString();
    let snapshot: ReadModelSnapshot | null;
    try {
      snapshot = await this.repository.request(id, query, now);
      if (
        isLiveExecutionReadModel(query) &&
        snapshot.generation !== null &&
        snapshot.refreshAfter <= now &&
        snapshot.generatedRevision === snapshot.requestedRevision
      ) {
        // A visible execution reader can use the waiting-page budget once the old result expires.
        snapshot =
          (await this.repository.requestExpiredRefresh(id, now)) ??
          (await this.repository.get(id)) ??
          snapshot;
      }
    } catch (error) {
      if (!options?.readCachedOn(error)) throw error;
      snapshot = await this.repository.get(id);
    }
    const status: ReadModelStatus = snapshot
      ? snapshotStatus(snapshot, this.clock.now())
      : { id, generation: null, generatedAt: null, state: "pending" };
    return {
      ...status,
      status,
      payload: snapshot?.payload ?? null,
      synchronized: snapshot !== null && snapshot.generatedRevision === snapshot.requestedRevision,
    };
  }

  invalidate(projectId: string): Promise<void> {
    return this.repository.invalidate(projectId, this.clock.now().toISOString());
  }

  async inspect(id: string) {
    const snapshot = await this.repository.get(id);
    return snapshot
      ? { query: snapshot.query, status: snapshotStatus(snapshot, this.clock.now()) }
      : null;
  }

  async part(id: string, generation: string, ordinal: number) {
    return this.repository.getPart(id, generation, ordinal);
  }
}

export function isLiveExecutionReadModel(query: ReadModelQuery): boolean {
  return (
    (query.kind === "execution_overview" || query.kind === "execution_case_page") &&
    query.terminalVersion === undefined
  );
}

export type ReadModelBuilder = (
  query: ReadModelQuery,
  writePart: (ordinal: number, payload: unknown) => Promise<void>,
) => Promise<unknown>;

export class ReadModelSnapshotWorker {
  constructor(
    private readonly repository: ReadModelSnapshotRepository,
    private readonly build: ReadModelBuilder,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly reportError: (error: unknown, query: ReadModelQuery) => void,
    private readonly canRefresh: () => boolean = () => true,
    private readonly canServeWaitingPage: () => boolean = canRefresh,
    private readonly isResourceContention: (error: unknown) => boolean = () => false,
  ) {}

  async refreshOne(): Promise<boolean> {
    const regularBudget = this.canRefresh();
    if (!regularBudget && !this.canServeWaitingPage()) return false;
    const now = this.clock.now();
    const lease = await this.repository.claim(
      now.toISOString(),
      after(now, 120_000),
      this.ids.next(),
      regularBudget ? undefined : { onlyPageBlocking: true },
    );
    if (!lease) return false;
    const assertBudget = () => {
      // Explicitly invalidated JSON projections block their readers. The single waiting
      // lane must finish them even while those readers consume the foreground budget.
      const pageIsWaiting =
        lease.generatedAt === null ||
        (PAGE_BLOCKING_READ_MODEL_KINDS.includes(lease.query.kind) &&
          lease.requestedRevision > lease.generatedRevision);
      if (!this.canRefresh() && !(pageIsWaiting && this.canServeWaitingPage()))
        throw new ReadModelRefreshDeferred();
    };
    let writtenParts = 0;
    // Long directory projections renew between bounded chunks. Expired owners cannot publish.
    const writePart = async (ordinal: number, payload: unknown) => {
      assertBudget();
      if (
        !(await this.repository.renew(
          lease,
          this.clock.now().toISOString(),
          after(this.clock.now(), 120_000),
        ))
      )
        throw new ReadModelRefreshSuperseded("Read model refresh lease was superseded.");
      await this.repository.putPart(lease, ordinal, payload);
      writtenParts += 1;
    };
    try {
      assertBudget();
      const payload = await this.build(lease.query, writePart);
      assertBudget();
      const finishedAt = this.clock.now();
      const published = await this.repository.complete(
        lease,
        payload,
        finishedAt.toISOString(),
        after(
          finishedAt,
          lease.query.kind === "execution_overview" || lease.query.kind === "execution_case_page"
            ? lease.query.terminalVersion === undefined
              ? 5_000
              : 86_400_000
            : lease.query.kind === "batch_counters"
              ? lease.query.batches.every((batch) => batch.terminalVersion !== undefined)
                ? 86_400_000
                : 5_000
              : lease.query.kind === "public_statistics"
                ? lease.query.refreshSeconds * 1_000
                : 60_000,
        ),
      );
      // Periodic cleanup alone can fall behind a 1,000-part directory refreshed every minute.
      // Match cleanup throughput to published parts while keeping each transaction bounded.
      if (published) {
        const batchSize = CLEANUP_SNAPSHOT_BATCH_SIZE * READ_MODEL_CLEANUP_PARTS_PER_SNAPSHOT;
        for (let remaining = writtenParts; remaining > 0; remaining -= batchSize) {
          if (!this.canRefresh()) break;
          await this.cleanup();
        }
      }
    } catch (error) {
      const deferred =
        error instanceof ReadModelRefreshDeferred || this.isResourceContention(error);
      if (
        !(error instanceof ReadModelRefreshDeferred) &&
        !(error instanceof ReadModelRefreshSuperseded)
      )
        this.reportError(error, lease.query);
      await this.repository.fail(
        lease,
        after(this.clock.now(), deferred ? 1_000 : 30_000),
        deferred ? { deferred: true } : undefined,
      );
    }
    return true;
  }

  cleanup(): Promise<void> {
    if (!this.canRefresh()) return Promise.resolve();
    return this.repository.cleanup(
      after(this.clock.now(), -86_400_000),
      CLEANUP_SNAPSHOT_BATCH_SIZE,
    );
  }
}

export function readModelKey(query: ReadModelQuery): string {
  return createHash("sha256")
    .update(`read-model:v1:${JSON.stringify(canonical(query))}`)
    .digest("hex");
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  return value;
}

export function snapshotStatus(snapshot: ReadModelSnapshot, now: Date): ReadModelStatus {
  return {
    id: snapshot.id,
    generation: snapshot.generation,
    generatedAt: snapshot.generatedAt,
    state: snapshot.failed
      ? "failed"
      : snapshot.generatedAt === null
        ? "pending"
        : snapshot.requestedRevision !== snapshot.generatedRevision ||
            snapshot.refreshAfter <= now.toISOString()
          ? "stale"
          : "ready",
  };
}

function after(now: Date, durationMs: number): string {
  return new Date(now.getTime() + durationMs).toISOString();
}

/** An invalidation during a build is expected competition, not a refresh failure. */
class ReadModelRefreshSuperseded extends Error {}
class ReadModelRefreshDeferred extends Error {}
