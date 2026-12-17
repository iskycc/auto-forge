import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "@autoforge/domain";

vi.mock("server-only", () => ({}));
const f = vi.hoisted(() => ({
  authenticate: vi.fn(),
  sameOrigin: vi.fn(),
  scope: vi.fn(),
  authorize: vi.fn(),
  summary: vi.fn(),
  start: vi.fn(),
  changeEnvironment: vi.fn(),
  terminate: vi.fn(),
  changeScheduling: vi.fn(),
  read: vi.fn(),
  publish: vi.fn(),
  revoke: vi.fn(),
  linkPath: vi.fn(),
  aliasLink: vi.fn(),
  publishAlias: vi.fn(),
  audit: vi.fn(),
  allow: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({
  authenticateRequest: f.authenticate,
  requireSameOrigin: f.sameOrigin,
  requestId: () => "request-public-task",
}));
vi.mock("@/lib/services", () => ({
  getPlatformServices: async () => ({
    identityAccess: {
      projectScope: f.scope,
      authorize: f.authorize,
      recordAuthorizedOperation: f.audit,
    },
    caseSuites: { getSummary: f.summary },
    publicSuiteExecutions: {
      start: f.start,
      changeEnvironment: f.changeEnvironment,
      terminate: f.terminate,
      changeScheduling: f.changeScheduling,
      read: f.read,
      publish: f.publish,
      revoke: f.revoke,
      linkPath: f.linkPath,
      aliasLink: f.aliasLink,
      publishAlias: f.publishAlias,
    },
    runnerRequestLimiter: { allow: f.allow },
    configurationStore: { read: () => ({ web: { publicBaseUrl: "http://localhost" } }) },
  }),
}));

import { PUT as changeEnvironment } from "../app/api/v1/public/case-suites/[suiteId]/environment/route";
import { POST as start } from "../app/api/v1/public/case-suites/[suiteId]/executions/route";
import { POST as terminate } from "../app/api/v1/public/case-suites/[suiteId]/executions/[batchId]/terminate/route";
import { POST as changeScheduling } from "../app/api/v1/public/case-suites/[suiteId]/executions/[batchId]/scheduling/route";
import { GET as read } from "../app/api/v1/public/case-suites/[suiteId]/route";
import {
  GET as readLink,
  POST as publish,
  DELETE as revoke,
} from "../app/api/v1/case-suites/[suiteId]/execution-link/route";

const actor = { id: "visitor", username: "visitor-without-project-permissions", source: "local" };
const identity = { user: actor, sessionId: "session" };
const context = { params: Promise.resolve({ suiteId: "suite", batchId: "batch" }) };
const key = "019aa000-0000-7000-8000-000000000001";
function request(method = "POST", body?: unknown) {
  return new Request(
    "http://localhost/api/v1/public/case-suites/suite/executions?PublisherId=owner",
    {
      method,
      ...(body
        ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } }
        : {}),
    },
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  f.authenticate.mockResolvedValue(identity);
  f.allow.mockResolvedValue(true);
  f.start.mockResolvedValue({ batchId: "batch", progressPath: "/Execution?BatchId=batch" });
  f.terminate.mockResolvedValue(1);
  f.summary.mockResolvedValue({ projectId: "project" });
  f.scope.mockReturnValue(["project"]);
  f.publish.mockResolvedValue("/RunTask?SuiteId=suite&PublisherId=visitor");
});

describe("public task execution HTTP boundary", () => {
  it("records the logged-in IP modifier through the public grant without project permissions", async () => {
    f.changeEnvironment.mockResolvedValue({ schemaVersion: 1, revision: 1, change: null });
    const response = await changeEnvironment(
      request("PUT", { revision: 0, addresses: ["10.0.0.21"] }),
      context,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(f.changeEnvironment).toHaveBeenCalledWith(
      "suite",
      "owner",
      { revision: 0, addresses: ["10.0.0.21"] },
      actor,
      undefined,
    );
    expect(f.audit).toHaveBeenCalledWith(
      identity,
      expect.objectContaining({ action: "public_suite.environment.change", resourceId: "suite" }),
    );
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.scope).not.toHaveBeenCalled();
  });
  it("rejects anonymous, service-token, invalid and stale IP changes", async () => {
    f.authenticate.mockRejectedValueOnce(new DomainError("AUTH_REQUIRED", "请登录"));
    expect(
      (await changeEnvironment(request("PUT", { revision: 0, addresses: null }), context)).status,
    ).toBe(401);
    f.authenticate.mockResolvedValueOnce({ ...identity, sessionId: "api-token:service" });
    expect(
      (await changeEnvironment(request("PUT", { revision: 0, addresses: null }), context)).status,
    ).toBe(401);
    expect(
      (await changeEnvironment(request("PUT", { revision: 0, addresses: [], actor }), context))
        .status,
    ).toBe(400);
    expect(f.changeEnvironment).not.toHaveBeenCalled();
    f.changeEnvironment.mockRejectedValueOnce(
      new DomainError("PUBLIC_SUITE_ENVIRONMENT_REVISION_CONFLICT", "环境已更新"),
    );
    expect(
      (await changeEnvironment(request("PUT", { revision: 0, addresses: null }), context)).status,
    ).toBe(409);
    f.allow.mockResolvedValue(false);
    expect(
      (await changeEnvironment(request("PUT", { revision: 0, addresses: null }), context)).status,
    ).toBe(429);
  });
  it("keeps link ownership on actual users rather than service accounts", async () => {
    f.authenticate.mockResolvedValue({ ...identity, sessionId: "api-token:service" });
    expect((await publish(request(), context)).status).toBe(401);
    expect(f.publish).not.toHaveBeenCalled();
    expect(f.scope).not.toHaveBeenCalled();
  });
  it("requires a login, without consulting project execution permissions", async () => {
    f.scope.mockImplementation(() => {
      throw new Error("Project permission must not be checked here");
    });
    expect((await start(request("POST", { requestKey: key }), context)).status).toBe(201);
    expect(f.start).toHaveBeenCalledWith(
      "suite",
      "owner",
      { requestKey: key, delaySeconds: 0 },
      actor,
      undefined,
    );
    expect(f.scope).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.sameOrigin).toHaveBeenCalled();
  });
  it.each(["AUTH_REQUIRED", "AUTHENTICATION_FAILED"])(
    "rejects unauthenticated/expired sessions: %s",
    async (code) => {
      f.authenticate.mockRejectedValue(new DomainError(code, "请登录"));
      expect((await start(request("POST", { requestKey: key }), context)).status).toBe(401);
      expect(f.start).not.toHaveBeenCalled();
    },
  );
  it("does not turn an API token into a public execution bypass", async () => {
    f.authenticate.mockResolvedValue({ ...identity, sessionId: "api-token:service" });
    expect((await start(request("POST", { requestKey: key }), context)).status).toBe(401);
    expect(f.start).not.toHaveBeenCalled();
  });
  it("rejects actor/task configuration overrides and rate limits actual submissions", async () => {
    expect(
      (
        await start(
          request("POST", { requestKey: key, publisherId: "forged", concurrency: 100 }),
          context,
        )
      ).status,
    ).toBe(400);
    f.allow.mockResolvedValue(false);
    expect((await start(request("POST", { requestKey: key }), context)).status).toBe(429);
    expect(f.start).not.toHaveBeenCalled();
  });
  it("checks same-origin before modifying state", async () => {
    f.sameOrigin.mockImplementation(() => {
      throw new DomainError("AUTH_FORBIDDEN", "跨站请求被拒绝");
    });
    expect((await start(request("POST", { requestKey: key }), context)).status).toBe(403);
    expect(f.start).not.toHaveBeenCalled();
  });
  it("accepts a full 128-address pool without relaxing other task overrides", async () => {
    const environmentAddresses = Array.from(
      { length: 128 },
      (_, index) => `2001:db8:0:1:2:3:4:${index.toString(16)}`,
    );
    expect(
      (await start(request("POST", { requestKey: key, environmentAddresses }), context)).status,
    ).toBe(201);
    expect(f.start).toHaveBeenCalledWith(
      "suite",
      "owner",
      { requestKey: key, delaySeconds: 0, environmentAddresses },
      actor,
      undefined,
    );
    expect(
      (await start(request("POST", { requestKey: key, environmentAddresses: [] }), context)).status,
    ).toBe(400);
  });
  it("validates typed confirmation and attributes termination to the logged-in user", async () => {
    const confirmation = {
      initiatorUsername: "actual-starter",
      environmentAddresses: ["10.0.0.21"],
    };
    expect((await terminate(request("POST", { confirmation }), context)).status).toBe(200);
    expect(f.terminate).toHaveBeenCalledWith(
      "suite",
      "owner",
      "batch",
      actor,
      confirmation,
      undefined,
    );
    expect(f.scope).not.toHaveBeenCalled();
    expect(f.allow).toHaveBeenCalled();
    expect((await terminate(request(), context)).status).toBe(200);
    expect(f.terminate).toHaveBeenLastCalledWith(
      "suite",
      "owner",
      "batch",
      actor,
      undefined,
      undefined,
    );
    f.terminate.mockClear();
    expect((await terminate(request("POST", { actor: { id: "forged" } }), context)).status).toBe(
      400,
    );
    expect(f.terminate).not.toHaveBeenCalled();
  });
  it("accepts the empty request stream produced by the HTTP server for legacy initiators", async () => {
    const empty = new Request(
      "http://localhost/api/v1/public/case-suites/suite/executions/batch/terminate?PublisherId=owner",
      { method: "POST", body: new Uint8Array(0) },
    );
    expect(empty.body).not.toBeNull();
    expect((await terminate(empty, context)).status).toBe(200);
    expect(f.terminate).toHaveBeenCalledWith(
      "suite",
      "owner",
      "batch",
      actor,
      undefined,
      undefined,
    );
  });
  it("preserves confirmation failures without stopping or auditing success", async () => {
    f.terminate.mockRejectedValue(
      new DomainError("PUBLIC_SUITE_TERMINATION_CONFIRMATION_MISMATCH", "确认信息不匹配"),
    );
    const response = await terminate(
      request("POST", { confirmation: { initiatorUsername: "wrong", environmentAddresses: [] } }),
      context,
    );
    expect(response.status).toBe(400);
    expect(f.audit).not.toHaveBeenCalled();
    f.authenticate.mockRejectedValueOnce(new DomainError("AUTH_REQUIRED", "请登录"));
    expect((await terminate(request(), context)).status).toBe(401);
    f.authenticate.mockResolvedValueOnce({ ...identity, sessionId: "api-token:service" });
    expect((await terminate(request(), context)).status).toBe(401);
    f.allow.mockResolvedValue(false);
    expect((await terminate(request(), context)).status).toBe(429);
  });
  it("keeps anonymous status reads bounded behind the publication service", async () => {
    f.read.mockResolvedValue({ name: "public projection" });
    const response = await read(request("GET"), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(f.read).toHaveBeenCalledWith("suite", "owner", undefined);
    expect(f.authenticate).not.toHaveBeenCalled();
  });
  it("requires both task management scope and execution permission to publish/revoke", async () => {
    expect((await publish(request(), context)).status).toBe(200);
    expect(f.scope).toHaveBeenCalledWith(identity, "case_suite.manage");
    expect(f.authorize).toHaveBeenCalledWith(identity, "run.create", "project");
    expect(f.publish).toHaveBeenCalledWith("suite", "visitor");
    expect((await revoke(request("DELETE"), context)).status).toBe(200);
    expect(f.revoke).toHaveBeenCalledWith("suite", "visitor");
    f.scope.mockImplementation(() => {
      throw new DomainError("AUTH_FORBIDDEN", "无权管理任务");
    });
    f.publish.mockClear();
    expect((await publish(request(), context)).status).toBe(403);
    expect(f.publish).not.toHaveBeenCalled();
  });
  it("can rediscover the owner's existing link without re-enabling a revoked grant", async () => {
    f.linkPath.mockResolvedValue(null);
    expect(await (await readLink(request("GET"), context)).json()).toEqual({
      url: null,
      customLink: null,
    });
    expect(f.publish).not.toHaveBeenCalled();
  });
  it("returns the previous task and revision so the authorized publisher can confirm a move", async () => {
    const previous = { revision: 3, taskName: "旧任务", versionName: "v1" };
    f.publishAlias.mockRejectedValueOnce(
      new DomainError("PUBLIC_SUITE_ALIAS_MOVE_REQUIRED", "确认切换", { details: previous }),
    );
    const conflict = await publish(request("POST", { suffix: "Release-Check" }), context);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { details: previous } });
    f.publishAlias.mockResolvedValue({
      suffix: "release-check",
      revision: 4,
      path: "/RunTask/project/release-check",
    });
    const saved = await publish(
      request("POST", { suffix: "Release-Check", expectedRevision: 3 }),
      context,
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      customLink: {
        suffix: "release-check",
        revision: 4,
        url: "http://localhost/RunTask/project/release-check",
      },
    });
    expect(f.publishAlias).toHaveBeenLastCalledWith("suite", "visitor", "release-check", 3);
    expect(f.publish).not.toHaveBeenCalled();
  });
});

describe("public task scheduling", () => {
  it.each(["pause", "resume"])(
    "uses the grant and authenticated visitor for %s",
    async (action) => {
      f.changeScheduling.mockResolvedValue(true);
      const response = await changeScheduling(request("POST", { action }), context);
      expect(response.status).toBe(200);
      expect(f.changeScheduling).toHaveBeenCalledWith(
        "suite",
        "owner",
        "batch",
        actor,
        action,
        undefined,
      );
      expect(f.scope).not.toHaveBeenCalled();
    },
  );
  it("rejects API tokens from a browser-only public grant", async () => {
    f.authenticate.mockResolvedValue({ ...identity, sessionId: "api-token:test" });
    expect((await changeScheduling(request("POST", { action: "pause" }), context)).status).toBe(
      401,
    );
    expect(f.changeScheduling).not.toHaveBeenCalled();
  });
});
