import { DomainError } from "@autoforge/domain";
import type { PostgresStorageCapacity } from "@autoforge/contracts";
import { describe, expect, it, vi } from "vitest";
import { LogDatabaseCapacityFailover } from "../src/log-database-capacity-failover";

const gibibyte = 1024 ** 3;
const now = new Date("2026-12-08T00:00:00.000Z");

function capacity(gib: number): PostgresStorageCapacity {
  return {
    status: "available",
    detail: "measured",
    capacityBytes: 100 * gibibyte,
    availableBytes: gib * gibibyte,
    sampledAt: now.toISOString(),
  };
}

function fixture() {
  const repository = {
    settings: vi.fn().mockResolvedValue({ activeDatabaseId: "current", revision: 3 }),
    storageCapacity: vi
      .fn<(id: string, sampledAt: Date) => Promise<PostgresStorageCapacity>>()
      .mockResolvedValue(capacity(9)),
    listFailoverCandidates: vi.fn().mockResolvedValue({ items: [] }),
    heartbeat: vi.fn().mockResolvedValue(undefined),
    select: vi.fn().mockResolvedValue(undefined),
  };
  const logger = { warn: vi.fn(), info: vi.fn() };
  const service = new LogDatabaseCapacityFailover(repository, { now: () => now }, logger);
  return { repository, logger, service };
}

describe("batch log database capacity failover", () => {
  it.each([
    { status: "not_configured", detail: "not configured" },
    { ...capacity(3), status: "stale" },
    { status: "unavailable", detail: "unavailable" },
    capacity(10),
    capacity(12),
  ] satisfies PostgresStorageCapacity[])(
    "keeps the current write target for sample $status with $availableBytes bytes",
    async (sample) => {
      const { service, repository, logger } = fixture();
      repository.storageCapacity.mockResolvedValueOnce(sample);

      await service.prepareBatchWriteTarget();

      expect(repository.storageCapacity).toHaveBeenCalledExactlyOnceWith("current", now);
      expect(repository.listFailoverCandidates).not.toHaveBeenCalled();
      expect(repository.select).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    },
  );

  it("paginates past insufficient and unreachable servers to select a healthy one above 10 GiB", async () => {
    const { service, repository, logger } = fixture();
    repository.listFailoverCandidates
      .mockResolvedValueOnce({
        items: [{ id: "at-threshold" }, { id: "offline" }],
        nextCursor: "offline",
      })
      .mockResolvedValueOnce({ items: [{ id: "unmeasured" }, { id: "healthy" }] });
    repository.storageCapacity.mockImplementation(async (id) => {
      if (id === "unmeasured") return { status: "unavailable", detail: "cannot sample" };
      return capacity({ current: 9, "at-threshold": 10, offline: 24, healthy: 20 }[id]!);
    });
    repository.heartbeat.mockImplementation(async (id: string) => {
      if (id === "offline") throw new DomainError("PLATFORM_LOG_DATABASE_UNAVAILABLE", "offline");
    });

    await service.prepareBatchWriteTarget();

    expect(repository.listFailoverCandidates).toHaveBeenNthCalledWith(2, "current", "offline");
    expect(repository.heartbeat.mock.calls).toEqual([
      ["offline", { requireWritable: true }],
      ["healthy", { requireWritable: true }],
    ]);
    expect(repository.select).toHaveBeenCalledExactlyOnceWith("healthy", 3);
    expect(logger.info).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        previousDatabaseId: "current",
        previousAvailableBytes: 9 * gibibyte,
        logDatabaseId: "healthy",
        availableBytes: 20 * gibibyte,
      }),
    );
  });

  it("allows creation to continue when the current volume is low and no suitable target exists", async () => {
    const { service, repository, logger } = fixture();

    await service.prepareBatchWriteTarget();

    expect(repository.select).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it("coalesces concurrent starts and leaves a newer manual or automatic switch in place", async () => {
    const { service, repository, logger } = fixture();
    repository.listFailoverCandidates.mockResolvedValue({ items: [{ id: "backup" }] });
    repository.storageCapacity.mockResolvedValueOnce(capacity(9)).mockResolvedValue(capacity(20));
    repository.select.mockRejectedValueOnce(new DomainError("LOG_DATABASE_CONFLICT", "changed"));

    await Promise.all([service.prepareBatchWriteTarget(), service.prepareBatchWriteTarget()]);

    expect(repository.settings).toHaveBeenCalledOnce();
    expect(repository.select).toHaveBeenCalledExactlyOnceWith("backup", 3);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    await service.prepareBatchWriteTarget();
    expect(repository.settings).toHaveBeenCalledTimes(2);
  });

  it("reports transient check failures without blocking the start or exposing private endpoints", async () => {
    const { service, repository, logger } = fixture();
    repository.storageCapacity.mockRejectedValueOnce(
      new DomainError("PLATFORM_LOG_BUSY", "private endpoint"),
    );

    await service.prepareBatchWriteTarget();

    expect(repository.select).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ errorCode: "PLATFORM_LOG_BUSY" }),
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("private endpoint");
  });
});
