import type { PostgresStorageCapacity } from "@autoforge/contracts";
import { runtimeDiagnosticContext } from "@autoforge/contracts/runtime-diagnostics";
import { isDomainError } from "@autoforge/domain";
import type { LogDatabaseMonitoringTargets } from "./log-database-monitoring";
import type { Clock } from "./ports";

const MINIMUM_AVAILABLE_BYTES = 10 * 1024 ** 3;
const CANDIDATE_SEARCH_MS = 5_000;
const CONCURRENT_CANDIDATE_PROBES = 2;

interface LogDatabaseCapacityFailoverRepository {
  settings(): Promise<{ activeDatabaseId: string | null; revision: number }>;
  storageCapacity(id: string, now: Date): Promise<PostgresStorageCapacity>;
  listFailoverCandidates(currentId: string, cursor?: string): Promise<LogDatabaseMonitoringTargets>;
  heartbeat(id: string, options: { requireWritable: true }): Promise<void>;
  select(id: string, revision: number): Promise<void>;
}

type FailoverLogger = {
  info(message: string, details: Record<string, unknown>): void;
  warn(message: string, details: Record<string, unknown>): void;
};

export class LogDatabaseCapacityFailover {
  private pending: Promise<void> | undefined;

  constructor(
    private readonly repository: LogDatabaseCapacityFailoverRepository,
    private readonly clock: Clock,
    private readonly logger: FailoverLogger,
  ) {}

  prepareBatchWriteTarget(): Promise<void> {
    this.pending ??= this.switchIfLow()
      .catch((cause: unknown) => {
        this.logger.warn(
          "Batch log database capacity check failed; retaining the current write target",
          runtimeDiagnosticContext(cause, {
            operation: "logs.databases.capacityFailover",
            database: "postgresql",
            requestId: "batch-log-capacity",
          }),
        );
      })
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }

  private async switchIfLow(): Promise<void> {
    const { activeDatabaseId, revision } = await this.repository.settings();
    if (!activeDatabaseId) return;
    const previousAvailableBytes = await this.availableBytes(activeDatabaseId);
    if (previousAvailableBytes === undefined || previousAvailableBytes >= MINIMUM_AVAILABLE_BYTES)
      return;

    const candidate = await this.findCandidate(activeDatabaseId);
    if (!candidate) {
      this.logger.warn("Log write volume below 10 GiB without a usable replacement", {
        requestId: "batch-log-capacity",
        logDatabaseId: activeDatabaseId,
        availableBytes: previousAvailableBytes,
      });
      return;
    }

    try {
      // The shared registry revision prevents simultaneous starts from overriding a newer selection.
      await this.repository.select(candidate.id, revision);
    } catch (cause) {
      if (isDomainError(cause) && cause.code === "LOG_DATABASE_CONFLICT") return;
      throw cause;
    }
    this.logger.info("Log write database switched due to low available disk space", {
      requestId: "batch-log-capacity",
      previousDatabaseId: activeDatabaseId,
      previousAvailableBytes,
      logDatabaseId: candidate.id,
      availableBytes: candidate.availableBytes,
    });
  }

  private async findCandidate(currentId: string) {
    const deadline = AbortSignal.timeout(CANDIDATE_SEARCH_MS);
    let cursor: string | undefined;
    do {
      const page = await this.repository.listFailoverCandidates(currentId, cursor);
      for (let index = 0; index < page.items.length; index += CONCURRENT_CANDIDATE_PROBES) {
        if (deadline.aborted) return;
        const candidates = await Promise.allSettled(
          page.items.slice(index, index + CONCURRENT_CANDIDATE_PROBES).map(async ({ id }) => {
            const availableBytes = await this.availableBytes(id);
            if (availableBytes === undefined || availableBytes <= MINIMUM_AVAILABLE_BYTES) return;
            await this.repository.heartbeat(id, { requireWritable: true });
            return { id, availableBytes };
          }),
        );
        // A failing or unreachable candidate must not hide another usable server.
        const ready = candidates.flatMap((candidate) =>
          candidate.status === "fulfilled" && candidate.value ? [candidate.value] : [],
        );
        if (ready.length) return ready.sort((a, b) => b.availableBytes - a.availableBytes)[0];
      }
      cursor = page.nextCursor;
    } while (cursor && !deadline.aborted);
  }

  private async availableBytes(id: string): Promise<number | undefined> {
    const sample = await this.repository.storageCapacity(id, this.clock.now());
    if (sample.status === "available") return sample.availableBytes;
  }
}
