import { describe, expect, it } from "vitest";
import { ddtCaseParameters } from "../src/ddt";
import {
  countDdtExactValueMatches,
  findDdtValueMatches,
  replaceDdtExactValue,
} from "../src/ddt-value-search";

describe("DDT value-only search", () => {
  it("unions keyword matches without duplicating fields or searching keys", () => {
    const data = {
      KEY_ONLY: "different",
      description: "钱包 Payment",
      用户旅程: { step1: { result: "payment approved" } },
      literal: "a,b",
    };
    expect(findDdtValueMatches(data, [" 钱包 ", "PAYMENT", "payment", "KEY_ONLY", "a,b"])).toEqual({
      matchCount: 3,
      matches: [
        { path: ["description"], value: "钱包 Payment" },
        { path: ["用户旅程", "step1", "result"], value: "payment approved" },
        { path: ["literal"], value: "a,b" },
      ],
    });
    expect(findDdtValueMatches(data, ["", " "]).matchCount).toBe(0);
  });
  it("excludes keys and containers while returning literal paths for nested values", () => {
    const data = {
      KEY_ONLY: "different",
      "quoted.key[0]": "中文 Payment",
      用户旅程: { step1: { KEY_ONLY: "payment approved" } },
    };
    expect(findDdtValueMatches(data, "KEY_ONLY").matches).toEqual([]);
    expect(findDdtValueMatches(data, "step1").matches).toEqual([]);
    expect(findDdtValueMatches(data, "payment")).toEqual({
      matchCount: 2,
      matches: [
        { path: ["quoted.key[0]"], value: "中文 Payment" },
        { path: ["用户旅程", "step1", "KEY_ONLY"], value: "payment approved" },
      ],
    });
  });
  it("matches scalar numbers, booleans, null and literal wildcard characters", () => {
    const data = { amount: 123.5, enabled: false, blank: null, text: "50%_\\price" };
    for (const keyword of ["123.5", "FALSE", "null", "%_\\"]) {
      expect(findDdtValueMatches(data, keyword).matchCount).toBe(1);
    }
    expect(findDdtValueMatches(data, " ").matchCount).toBe(0);
    expect(findDdtValueMatches(data, "missing").matchCount).toBe(0);
  });
  it("bounds previews without overlooking matches late in long values or many fields", () => {
    const data = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [
        `field-${index}`,
        "x".repeat(10000) + "NEEDLE" + "y".repeat(10000),
      ]),
    );
    const result = findDdtValueMatches(data, "needle");
    expect(result.matchCount).toBe(12);
    expect(result.matches).toHaveLength(8);
    expect(result.matches[0]!.value).toContain("NEEDLE");
    expect(result.matches[0]!.value.length).toBeLessThan(300);
  });
});

describe("exact DDT value replacement", () => {
  it("replaces full string values and keeps keys, identity, case, whitespace and substrings", () => {
    const data = {
      CaseID: "abc",
      srNum: "abc",
      direct: "abc",
      differentCase: "ABC",
      padded: " abc ",
      prefix: "ab",
      longer: "abcd",
      abc: "other",
      multiline: "abc\n",
    };
    expect(countDdtExactValueMatches(data, "abc")).toBe(1);
    expect(replaceDdtExactValue(data, "abc", "edf")).toEqual({
      fieldCount: 1,
      nextData: { ...data, direct: "edf" },
    });
    expect(data.direct).toBe("abc");
  });

  it("replaces journey step and shared content and preserves step identities and export headers", () => {
    const data = {
      CaseID: "abc",
      srNum: "abc",
      用户旅程: {
        step1: { "street.name": "abc", CaseID: "abc", srNum: "abc" },
        step2: { "street.name": "abcd", abc: "other", CaseID: "abc", srNum: "abc" },
        workbookColumns: { "STEP1_street.name": "abc", "STEP2_street.name": "STEP2_street.name" },
      },
      shared: "abc",
    };
    const { fieldCount, nextData } = replaceDdtExactValue(data, "abc", "原值已更新");
    expect(fieldCount).toBe(2);
    expect(nextData).toEqual({
      ...data,
      shared: "原值已更新",
      用户旅程: {
        ...data.用户旅程,
        step1: { "street.name": "原值已更新", CaseID: "abc", srNum: "abc" },
      },
    });
    expect(Object.keys(ddtCaseParameters(nextData))).toEqual(Object.keys(ddtCaseParameters(data)));
  });

  it("distinguishes numeric, boolean, null and textual values and retains explicit empty values", () => {
    const data = { number: 42, text: "42", active: false, textFlag: "false", blank: null };
    expect(replaceDdtExactValue(data, 42, 0).nextData).toEqual({ ...data, number: 0 });
    expect(replaceDdtExactValue(data, false, true).nextData).toEqual({ ...data, active: true });
    expect(replaceDdtExactValue(data, null, "").nextData).toEqual({ ...data, blank: "" });
    expect(replaceDdtExactValue(data, "42", "").nextData).toEqual({ ...data, text: "" });
  });
});
