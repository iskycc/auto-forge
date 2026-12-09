import { describe, expect, it } from "vitest";
import {
  inheritWorkspaceHref,
  readWorkspaceScope,
  switchWorkspaceHref,
  workspaceHref,
} from "./workspace-location";

const scope = { projectId: "project-a", projectVersionId: "version-a", testStageId: "stage-a" };

describe("workspace addresses", () => {
  it("keeps the existing search and fragment when adding the current hierarchy", () => {
    const target = workspaceHref("/cases?tab=ddt&ddtGroup=%E6%94%AF%E4%BB%98#detail", scope);
    const url = new URL(target, "http://platform.local");
    expect(url.hash).toBe("#detail");
    expect(url.searchParams.get("ddtGroup")).toBe("支付");
    expect(readWorkspaceScope(url.searchParams)).toEqual(scope);
  });

  it("does not extend an explicit foreign scope or a record that resolves its own owner", () => {
    for (const path of [
      "/cases?projectId=project-b",
      "/case-suites/suite-b",
      "/run-batches/batch-b?round=2",
      "/Execution?BatchId=batch-b",
      "/CaseLog?CaseId=case-b",
      "/share/case/legacy",
      "/docs/case-tasks#rerun-task",
      "/api/v1/cases",
      "/login?returnTo=%2Fcases",
      "https://example.com/cases",
    ])
      expect(inheritWorkspaceHref(path, scope)).toBe(path);
  });

  it("rejects missing parents, repeated IDs, and invalid identifiers", () => {
    for (const invalid of [
      "projectVersionId=version-a",
      "projectId=a&testStageId=s",
      "projectId=a&projectId=b",
      "projectId=%20",
      `projectId=${"p".repeat(129)}`,
    ])
      expect(readWorkspaceScope(new URLSearchParams(invalid))).toBeNull();
    expect(readWorkspaceScope(new URLSearchParams("tab=ddt"))).toBeUndefined();
  });

  it("unsets record-specific selections when changing the working scope", () => {
    const cases = new URL(
      "http://platform.local/cases?tab=ddt&ddtView=cases&ddtCaseId=abc&ddtPanel=execution&cursor=123&missingSuiteId=suite-b&runCase=case-b",
    );
    const suite = new URL(
      "http://platform.local/case-suites/suite-b?section=settings#suite-settings",
    );
    expect(switchWorkspaceHref(cases, scope)).toBe(
      workspaceHref("/cases?tab=ddt&ddtView=cases", scope),
    );
    expect(switchWorkspaceHref(suite, scope)).toBe(workspaceHref("/case-suites", scope));
  });
});
