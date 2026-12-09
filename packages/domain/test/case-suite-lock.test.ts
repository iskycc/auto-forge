import { describe, expect, it } from "vitest";
import {
  assertCaseSuiteEditable,
  assertCaseSuiteEditorListOwner,
  assertCaseSuiteLockOwner,
  assertCaseSuiteUpdateAllowed,
} from "../src/case-suite";

describe("task edit ownership", () => {
  const suite = { status: "active" as const, lockedBy: "owner" };
  it("blocks other users and missing identities while allowing its owner", () => {
    expect(() => assertCaseSuiteEditable(suite, "other")).toThrow("锁定");
    expect(() => assertCaseSuiteEditable(suite)).toThrow("锁定");
    expect(() => assertCaseSuiteEditable(suite, "owner")).not.toThrow();
  });
  it("protects deletion and restore even when the archived task is otherwise readable", () => {
    expect(() => assertCaseSuiteLockOwner(suite, "other")).toThrow("锁定");
    expect(() =>
      assertCaseSuiteUpdateAllowed({ ...suite, status: "archived" }, { archived: false }, "other"),
    ).toThrow("锁定");
    expect(() =>
      assertCaseSuiteUpdateAllowed({ ...suite, status: "archived" }, { archived: false }, "owner"),
    ).not.toThrow();
  });
  it("lets an editor edit while only the owner can change access or lifecycle", () => {
    const shared = { ...suite, lockEditorIds: ["editor"] };
    expect(() =>
      assertCaseSuiteEditable(shared, "editor", { requireEditorGrant: true }),
    ).not.toThrow();
    expect(() =>
      assertCaseSuiteUpdateAllowed(shared, { name: "New name", archived: false }, "editor"),
    ).not.toThrow();
    expect(() => assertCaseSuiteUpdateAllowed(shared, { archived: true }, "editor")).toThrow(
      "锁定",
    );
    expect(() => assertCaseSuiteLockOwner(shared, "editor")).toThrow("锁定");
    expect(() => assertCaseSuiteEditorListOwner(shared, "editor")).toThrow("锁定");
    expect(() =>
      assertCaseSuiteEditable({ status: "active" }, "editor", { requireEditorGrant: true }),
    ).toThrow("没有授予");
    expect(() => assertCaseSuiteEditorListOwner({ lockedBy: null }, "owner")).toThrow("请先锁定");
  });
});
