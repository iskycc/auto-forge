import * as XLSX from "xlsx";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { parseDdtUpload } from "../src";

function workbook(rows: unknown[][], sheet = "data", bookType: "xlsx" | "xls" = "xlsx"): Buffer {
  const result = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(result, XLSX.utils.aoa_to_sheet(rows), sheet);
  return XLSX.write(result, { bookType, type: "buffer" }) as Buffer;
}

function parse(content: Uint8Array, caseKind: "journey" | "standard", fileName = "登录旅程.xlsx") {
  return parseDdtUpload({ content, caseKind, fileName, mediaType: "application/octet-stream" });
}

describe("dedicated DDT journey spreadsheets", () => {
  it.each(["xlsx", "xls"] as const)(
    "reads one data row and groups the %s fields by step",
    async (extension) => {
      const content = workbook(
        [
          [
            "CaseID",
            "srNum",
            "环境",
            "STEP2_result",
            "step1_login",
            "STEP1_login",
            "STEP3_retries",
          ],
          ["ignored", "AUTH", "内网", "OK", "", "演示用户", 0],
          ["", "", "", "", "", "", ""],
        ],
        "data",
        extension,
      );
      const [file] = await parse(content, "journey", `登录旅程.${extension}`);
      expect(file!.errorSummary).toBeUndefined();
      expect(file!.rows).toEqual([
        {
          CaseID: "登录旅程",
          CaseName: "登录旅程",
          srNum: "AUTH",
          环境: "内网",
          用户旅程: {
            step1: { CaseID: "登录旅程", srNum: "AUTH", login: "演示用户" },
            step2: { CaseID: "登录旅程", srNum: "AUTH", result: "OK" },
            step3: { CaseID: "登录旅程", srNum: "AUTH", retries: "0" },
          },
        },
      ]);
    },
  );

  it("resolves the workbook's duplicate columns before grouping steps", async () => {
    const [file] = await parse(
      workbook([
        ["STEP1_value", "STEP1_value"],
        ["a", "b"],
      ]),
      "journey",
    );
    expect(file!.columnConflicts).toHaveLength(1);
    expect(file!.rows).toEqual([]);
  });

  it("uses the file name for independent ZIP entries and falls back to it when no SR is supplied", async () => {
    const content = zipSync({
      "region-a/支付.xlsx": workbook([["STEP1_value"], ["支付"]]),
      "region-b/确认.xlsx": workbook([
        ["STEP1_SRID", "STEP1_value"],
        ["PAYMENT", "确认"],
      ]),
    });
    const files = await parse(content, "journey", "journeys.zip");
    expect(files.map((file) => file.rows[0])).toMatchObject([
      { CaseID: "支付", srNum: "支付" },
      { CaseID: "确认", srNum: "PAYMENT" },
    ]);
    const standardFiles = await parse(content, "standard", "journeys.zip");
    expect(standardFiles.every((file) => file.rows.length === 0)).toBe(true);
  });

  it("rejects mixed or legacy formats through the dedicated management inputs", async () => {
    const standard = workbook([
      ["CaseID", "srNum"],
      ["CASE", "AUTH"],
    ]);
    const legacy = workbook(
      [
        ["CaseID", "srNum"],
        ["CASE", "AUTH"],
      ],
      "step1",
    );
    const journey = workbook([["STEP1_login"], ["test"]]);
    const moreThanOne = workbook([["STEP1_login"], ["one"], ["two"]]);
    await expect(parse(journey, "standard")).resolves.toMatchObject([
      { rows: [], errorSummary: expect.stringContaining("请在 DDT 用户旅程用例中导入") },
    ]);
    await expect(parse(standard, "journey")).resolves.toMatchObject([
      { rows: [], errorSummary: expect.stringContaining("步骤列") },
    ]);
    await expect(parse(legacy, "journey")).resolves.toMatchObject([
      { rows: [], errorSummary: expect.stringContaining("data Sheet") },
    ]);
    await expect(parse(moreThanOne, "journey")).resolves.toMatchObject([
      { rows: [], errorSummary: expect.stringContaining("恰好有一行") },
    ]);
  });
});
