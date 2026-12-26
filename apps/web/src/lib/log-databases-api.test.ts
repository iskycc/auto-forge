import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "@autoforge/domain";

const access = vi.hoisted(() => ({
  authorize: vi.fn(),
  sameOrigin: vi.fn(),
  register: vi.fn(),
  select: vi.fn(),
  check: vi.fn(),
  update: vi.fn(),
  list: vi.fn(),
  audit: vi.fn(),
  capacity: vi.fn(),
  status: vi.fn(),
  currentCleanup: vi.fn(),
  startCleanup: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({
  authorizeRequest: access.authorize,
  requireSameOrigin: access.sameOrigin,
  requestId: () => "log-db-test",
}));
vi.mock("@/lib/log-databases", () => ({
  requireLogDatabases: async () => ({
    logDatabases: {
      register: access.register,
      select: access.select,
      check: access.check,
      updateConnection: access.update,
      list: access.list,
      storageCapacity: access.capacity,
      monitoring: { read: access.status },
      currentExpiryCleanup: access.currentCleanup,
      requestExpiryCleanup: access.startCleanup,
    },
    services: {
      identityAccess: { recordAuthorizedOperation: access.audit },
      clock: { now: () => new Date("2026-10-27T00:00:00.000Z") },
    },
  }),
}));
import { GET, POST } from "../app/api/v1/settings/log-databases/route";
import { PUT } from "../app/api/v1/settings/log-databases/active/route";
import { PATCH } from "../app/api/v1/settings/log-databases/[databaseId]/route";
import { POST as check } from "../app/api/v1/settings/log-databases/[databaseId]/check/route";

import { GET as capacity } from "../app/api/v1/settings/log-databases/[databaseId]/capacity/route";
import { GET as status } from "../app/api/v1/settings/log-databases/[databaseId]/status/route";
import {
  GET as cleanupStatus,
  POST as requestCleanup,
} from "../app/api/v1/settings/log-databases/[databaseId]/expiry-cleanup/route";

const id = "019a25a1-0000-7000-8000-000000000001";
const context = { params: Promise.resolve({ databaseId: id }) };
const registration = {
  name: "日志库",
  host: "logs",
  port: 5432,
  username: "postgres",
  password: "private-password",
  maintenanceDatabase: "postgres",
  databasePrefix: "autoforge_logs",
  sslMode: "disable",
};
function request(method: string, body?: unknown) {
  return new Request("http://localhost/api/v1/settings/log-databases", {
    method,
    ...(body
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  access.authorize.mockResolvedValue({ id: "admin" });
  access.sameOrigin.mockImplementation(() => {});
});
describe("log database HTTP authorization and secret handling", () => {
  it("requires settings.read for heartbeat snapshots and honors explicit refresh", async () => {
    const snapshot = {
      heartbeat: {
        status: "healthy",
        checkedAt: "2026-11-17T00:00:00.000Z",
        durationMs: 2,
        detail: "ready",
      },
      capacity: { status: "not_configured", detail: "no exporter" },
    };
    access.status.mockResolvedValue(snapshot);
    const response = await status(
      new Request(`http://localhost/api/v1/settings/log-databases/${id}/status?refresh=1`),
      context,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(snapshot);
    expect(access.authorize).toHaveBeenCalledWith(expect.any(Request), "settings.read", undefined);
    expect(access.status).toHaveBeenCalledWith(id, true);
    expect(response.headers.get("cache-control")).toContain("no-store");
    access.status.mockClear();
    access.authorize.mockRejectedValue(new DomainError("AUTH_FORBIDDEN", "无权限"));
    expect((await status(request("GET"), context)).status).toBe(403);
    expect(access.status).not.toHaveBeenCalled();
  });
  it.each(["register", "select", "check", "update", "list"] as const)(
    "rejects unauthorized %s before accessing any log database",
    async (operation) => {
      access.authorize.mockRejectedValue(new DomainError("AUTH_FORBIDDEN", "无权限"));
      const response = await {
        register: () => POST(request("POST", registration)),
        select: () => PUT(request("PUT", { databaseId: id, revision: 1 })),
        check: () => check(request("POST"), context),
        update: () => PATCH(request("PATCH", registration), context),
        list: () => GET(request("GET")),
      }[operation]();
      expect(response.status).toBe(403);
      expect(access[operation]).not.toHaveBeenCalled();
    },
  );
  it("registers with settings.manage, keeps credentials out of responses and audit details", async () => {
    access.register.mockResolvedValue({
      id,
      name: "日志库",
      address: "logs:5432/logs",
      active: false,
      batchCount: 0,
      storedBytes: 0,
      createdAt: "2026-10-27T00:00:00Z",
    });
    const response = await POST(request("POST", registration));
    expect(response.status).toBe(201);
    expect(access.authorize).toHaveBeenCalledWith(
      expect.any(Request),
      "settings.manage",
      undefined,
    );
    expect(JSON.stringify(await response.json())).not.toContain("private-password");
    expect(JSON.stringify(access.audit.mock.calls)).not.toContain("private-password");
  });
  it("enforces same-origin protection before a write", async () => {
    access.sameOrigin.mockImplementation(() => {
      throw new DomainError("CSRF_REJECTED", "来源错误");
    });
    expect((await PUT(request("PUT", { databaseId: id, revision: 1 }))).status).toBe(403);
    expect(access.select).not.toHaveBeenCalled();
  });
  it("protects cleanup progress and requires confirmation before queuing it for the selected database", async () => {
    access.currentCleanup.mockResolvedValue(null);
    const initial = await cleanupStatus(request("GET"), context);
    expect(initial.headers.get("cache-control")).toContain("no-store");
    expect(await initial.json()).toEqual({ cleanup: null });
    expect(access.authorize).toHaveBeenCalledWith(
      expect.any(Request),
      "settings.manage",
      undefined,
    );
    access.authorize.mockRejectedValueOnce(new DomainError("AUTH_FORBIDDEN", "无权限"));
    expect((await requestCleanup(request("POST", { confirmed: true }), context)).status).toBe(403);
    expect((await requestCleanup(request("POST", { confirmed: false }), context)).status).toBe(400);
    expect(
      (
        await requestCleanup(
          request("POST", { confirmed: true, cutoffAt: "2999-01-01T00:00:00Z" }),
          context,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await requestCleanup(request("POST", { confirmed: true }), {
          params: Promise.resolve({ databaseId: "another-database" }),
        })
      ).status,
    ).toBe(400);
    expect(access.startCleanup).not.toHaveBeenCalled();
    const cleanup = { id, cutoffAt: "2026-07-27T00:00:00.000Z", status: "queued" };
    access.startCleanup.mockResolvedValue(cleanup);
    const accepted = await requestCleanup(request("POST", { confirmed: true }), context);
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ cleanup });
    expect(access.startCleanup).toHaveBeenCalledExactlyOnceWith(id);
    expect(access.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        resourceId: id,
        action: "platform.log_database_expiry_cleanup_requested",
      }),
    );
  });
  it("rejects cross-origin requests before reading cleanup permissions or queuing deletion", async () => {
    access.sameOrigin.mockImplementationOnce(() => {
      throw new DomainError("CSRF_REJECTED", "来源错误");
    });
    const response = await requestCleanup(request("POST", { confirmed: true }), context);
    expect(response.status).toBe(403);
    expect(access.authorize).not.toHaveBeenCalled();
    expect(access.startCleanup).not.toHaveBeenCalled();
  });
});

it("protects capacity reads with settings.read and validates database IDs before probing", async () => {
  access.capacity.mockResolvedValue({
    status: "not_configured",
    detail: "sampling is not configured",
  });
  const response = await capacity(new Request("http://localhost/capacity?refresh=1"), context);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(access.authorize).toHaveBeenLastCalledWith(
    expect.any(Request),
    "settings.read",
    undefined,
  );
  expect(access.capacity).toHaveBeenCalledWith(id, true);
  access.capacity.mockClear();
  expect(
    (await capacity(request("GET"), { params: Promise.resolve({ databaseId: "invalid" }) })).status,
  ).toBe(400);
  expect(access.capacity).not.toHaveBeenCalled();
  access.authorize.mockRejectedValueOnce(new DomainError("AUTH_FORBIDDEN", "无权限"));
  expect((await capacity(request("GET"), context)).status).toBe(403);
  expect(access.capacity).not.toHaveBeenCalled();
});
