import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthenticatedIdentity, Project, ProjectStructure } from "@autoforge/domain";
import { AUTHENTICATION_PAGE_PATH_HEADER } from "./authentication-return-path";

const request = vi.hoisted(() => ({ path: "/case-suites" }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => ({
      value: {
        autoforge_project: "read-only-project",
        autoforge_project_version: "version-one",
        autoforge_test_stage: "stage-one",
      }[name],
    }),
  }),
  headers: async () => new Headers({ [AUTHENTICATION_PAGE_PATH_HEADER]: request.path }),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("not found");
  },
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));

import { selectedProjectHierarchy, selectedProjectId } from "./selected-project";
import { canonicalWorkspaceResource } from "./request-workspace-location";

const identity = {
  systemPermissions: [],
  projectPermissions: {
    "read-only-project": ["case.read"],
    "executable-project": ["run.create"],
  },
} as unknown as AuthenticatedIdentity;
const projects = [{ id: "read-only-project" }, { id: "executable-project" }] as Project[];
const structure = {
  versions: [
    { id: "version-one", status: "active", stages: [{ id: "stage-one", status: "active" }] },
    { id: "version-two", status: "active", stages: [{ id: "stage-two", status: "active" }] },
  ],
} as ProjectStructure;

beforeEach(() => {
  request.path = "/case-suites";
});

describe("selected project authorization boundary", () => {
  it("keeps the selected project instead of silently substituting an executable project", async () => {
    expect(await selectedProjectId(identity, projects, "run.create")).toBe("read-only-project");
  });

  it("uses the specified project, version and stage even when the browser remembers another one", async () => {
    request.path +=
      "?projectId=executable-project&projectVersionId=version-two&testStageId=stage-two";
    expect(await selectedProjectId(identity, projects, "run.create")).toBe("executable-project");
    expect(await selectedProjectHierarchy(structure)).toEqual({
      projectVersionId: "version-two",
      testStageId: "stage-two",
    });
  });

  it("rejects a project outside the identity's visible projects", async () => {
    request.path += "?projectId=another-project";
    await expect(selectedProjectId(identity, projects, "run.create")).rejects.toThrow(
      "redirect:/forbidden",
    );
  });

  it("rejects a stage that belongs to a different version", async () => {
    request.path +=
      "?projectId=executable-project&projectVersionId=version-two&testStageId=stage-one";
    await expect(selectedProjectHierarchy(structure)).rejects.toThrow("not found");
  });

  it("preserves the task section when canonicalizing a legacy record link", async () => {
    request.path = "/case-suites/suite-b?section=settings";
    const owned = { projectId: "executable-project", projectVersionId: "version-two" };
    await expect(canonicalWorkspaceResource(owned, structure.versions[1]?.stages)).rejects.toThrow(
      "redirect:/case-suites/suite-b?section=settings&projectId=executable-project&projectVersionId=version-two&testStageId=stage-two",
    );
    request.path += "&projectId=read-only-project";
    await expect(canonicalWorkspaceResource(owned, structure.versions[1]?.stages)).rejects.toThrow(
      "not found",
    );
  });
});
