import * as XLSX from "xlsx";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { DdtJourneyCaseIdSource } from "@autoforge/contracts";
import { ddtCaseEditableData, ddtCaseParameters, updateDdtCaseField } from "@autoforge/domain";
import { ddtJourneyWorkbookName, parseDdtUpload } from "../src";

function workbook(rows: unknown[][], sheet = "data", bookType: "xlsx" | "xls" = "xlsx"): Buffer {
  const result = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(result, XLSX.utils.aoa_to_sheet(rows), sheet);
  return XLSX.write(result, { bookType, type: "buffer" }) as Buffer;
}

function parse(
  content: Uint8Array,
  caseKind: "journey" | "standard",
  fileName = "登录旅程.xlsx",
  journeyCaseIdSource?: DdtJourneyCaseIdSource,
) {
  return parseDdtUpload({
    content,
    caseKind,
    fileName,
    journeyCaseIdSource,
    mediaType: "application/octet-stream",
  });
}

describe("dedicated DDT journey spreadsheets", () => {
  it.each(["xlsx", "xls"] as const)(
    "uses the %s filename and its first SR segment without shared identity columns",
    async (extension) => {
      const caseId = "SR20261217_提交-查回执";
      const content = workbook(
        [
          ["STEP2_result", "step1_login", "STEP1_login", "STEP3_retries"],
          ["OK", "", "演示用户", 0],
          ["", "", "", ""],
        ],
        "data",
        extension,
      );
      const [file] = await parse(content, "journey", `${caseId}.${extension}`);
      expect(file!.errorSummary).toBeUndefined();
      expect(file!.rows.map(ddtCaseEditableData)).toEqual([
        {
          CaseID: caseId,
          CaseName: caseId,
          srNum: "SR20261217",
          用户旅程: {
            step1: { CaseID: caseId, srNum: "SR20261217", login: "演示用户" },
            step2: { CaseID: caseId, srNum: "SR20261217", result: "OK" },
            step3: { CaseID: caseId, srNum: "SR20261217", retries: "0" },
          },
        },
      ]);
    },
  );

  it.each(["xlsx", "xls"] as const)(
    "retains shared CaseId handling for an existing %s import preview",
    async (extension) => {
      const content = workbook(
        [
          [
            "CaseId",
            "CaseName",
            "srNum",
            "环境",
            "STEP2_result",
            "step1_login",
            "STEP1_login",
            "STEP3_retries",
          ],
          ["登录/内网", "内网登录", "AUTH", "内网", "OK", "", "演示用户", 0],
          ["外网登录", "", "AUTH-EXT", "外网", "DENIED", "", "访客", ""],
          ["", "", "", "", "", "", "", ""],
        ],
        "data",
        extension,
      );
      const [file] = await parse(content, "journey", `登录旅程.${extension}`, "column");
      expect(file!.errorSummary).toBeUndefined();
      expect(file!.rows.map(ddtCaseEditableData)).toEqual([
        {
          CaseID: "登录/内网",
          CaseName: "内网登录",
          srNum: "AUTH",
          环境: "内网",
          用户旅程: {
            step1: { CaseID: "登录/内网", srNum: "AUTH", login: "演示用户" },
            step2: { CaseID: "登录/内网", srNum: "AUTH", result: "OK" },
            step3: { CaseID: "登录/内网", srNum: "AUTH", retries: "0" },
          },
        },
        {
          CaseID: "外网登录",
          srNum: "AUTH-EXT",
          环境: "外网",
          用户旅程: {
            step1: { CaseID: "外网登录", srNum: "AUTH-EXT", login: "访客" },
            step2: { CaseID: "外网登录", srNum: "AUTH-EXT", result: "DENIED" },
            step3: { CaseID: "外网登录", srNum: "AUTH-EXT" },
          },
        },
      ]);
    },
  );

  it("keeps original header spellings and workbook identity values in the flat parameters", async () => {
    const [file] = await parse(
      workbook([
        [
          "CaseId",
          "CaseName",
          "srNum",
          "环境",
          "STEP1_CaseID",
          "step01_输入",
          "STEP2_结果",
          "STEP3_空白",
        ],
        ["表格内ID", "表格内名称", "表格内SR", "内网", "原步骤ID", "提交", "成功", ""],
      ]),
      "journey",
      "SR123_实际文件名.xlsx",
    );
    const [item] = file!.rows;
    expect(item).toMatchObject({ CaseID: "SR123_实际文件名", srNum: "SR123" });
    const parameters = {
      CaseId: "表格内ID",
      CaseName: "表格内名称",
      srNum: "表格内SR",
      环境: "内网",
      STEP1_CaseID: "原步骤ID",
      step01_输入: "提交",
      STEP2_结果: "成功",
    };
    expect(ddtCaseParameters(item!)).toEqual(parameters);
    expect(ddtCaseParameters(updateDdtCaseField(item!, "输入", "重试", "step1"))).toEqual({
      ...parameters,
      step01_输入: "重试",
    });
  });

  it("resolves the workbook's duplicate columns before grouping steps", async () => {
    const [file] = await parse(
      workbook([
        ["CaseId", "STEP1_value", "STEP1_value"],
        ["case-a", "a", "b"],
      ]),
      "journey",
    );
    expect(file!.columnConflicts).toHaveLength(1);
    expect(file!.rows).toEqual([]);
  });

  it("uses each ZIP entry basename and lets the first hyphen take precedence over a later underscore", async () => {
    const content = zipSync({
      "region-a/SR0156-支付_确认.xlsx": workbook([
        ["CaseId", "srNum", "STEP1_value"],
        ["工作簿内标识", "误填的SR", "支付"],
      ]),
      "region-b/SR0156_退款-确认.xlsx": workbook([
        ["STEP1_srNum", "STEP1_value"],
        ["误填的步骤SR", "退款"],
      ]),
    });
    const files = await parse(content, "journey", "journeys.zip");
    expect(files.flatMap((file) => file.rows)).toMatchObject([
      { CaseID: "SR0156-支付_确认", srNum: "SR0156", 用户旅程: { step1: { srNum: "SR0156" } } },
      { CaseID: "SR0156_退款-确认", srNum: "SR0156", 用户旅程: { step1: { srNum: "SR0156" } } },
    ]);
    const standardFiles = await parse(content, "standard", "journeys.zip");
    expect(standardFiles.every((file) => file.rows.length === 0)).toBe(true);
  });

  it.each([
    { caseId: "钱包-SR0156_核验", originalSr: "WALLET", srNum: "WALLET" },
    { caseId: "未编号旅程", originalSr: "", srNum: "未编号旅程" },
    { caseId: "SR0555", originalSr: "", srNum: "SR0555" },
  ])("keeps a usable SR grouping for $caseId", async ({ caseId, originalSr, srNum }) => {
    const [file] = await parse(
      workbook([
        ["STEP1_SRID", "STEP1_action"],
        [originalSr, "完成"],
      ]),
      "journey",
      `${caseId}.xlsx`,
    );
    expect(file!.rows).toMatchObject([{ CaseID: caseId, srNum }]);
  });

  it("rejects a second data row when the file provides the identity", async () => {
    await expect(
      parse(workbook([["STEP1_action"], ["one"], ["another"]]), "journey", "SR178-回归.xlsx"),
    ).resolves.toMatchObject([{ rows: [], errorSummary: expect.stringContaining("恰好有一行") }]);
  });

  it("round-trips numbered exports of legacy CaseIDs that cannot be filenames", async () => {
    const originalCaseId = "登录/内网";
    const content = zipSync({
      [ddtJourneyWorkbookName(originalCaseId, 1)]: workbook([
        ["CaseID", "CaseName", "srNum", "STEP1_action"],
        [originalCaseId, "内网验证", "AUTH", "登录"],
      ]),
      "编号用例/2.xlsx": workbook([["STEP1_action"], ["校验"]]),
    });
    const files = await parse(content, "journey", "journeys.zip");
    expect(files.flatMap((file) => file.rows)).toMatchObject([
      { CaseID: originalCaseId, CaseName: "内网验证", srNum: "AUTH" },
      { CaseID: "2", CaseName: "2", srNum: "2" },
    ]);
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
    const journey = workbook([
      ["CaseId", "STEP1_login"],
      ["one", "test"],
    ]);
    await expect(parse(journey, "standard")).resolves.toMatchObject([
      { rows: [], errorSummary: expect.stringContaining("请在 DDT 用户旅程用例中导入") },
    ]);
    await expect(parse(standard, "journey")).resolves.toMatchObject([
      { rows: [], errorSummary: expect.stringContaining("步骤列") },
    ]);
    await expect(parse(legacy, "journey")).resolves.toMatchObject([
      { rows: [], errorSummary: expect.stringContaining("data Sheet") },
    ]);
  });

  it.each([
    {
      rows: [
        ["STEP1_CaseId", "STEP1_login"],
        ["step-only", "test"],
      ],
      error: "缺少必需列 CaseID",
    },
    {
      rows: [
        ["CaseId", "STEP1_login"],
        ["one", "test"],
        [" ", "guest"],
      ],
      error: "第 3 行的 CaseID 为空",
    },
    {
      rows: [
        ["CaseId", "STEP1_login"],
        ["Case-A", "test"],
        ["case-a", "guest"],
      ],
      error: "CaseID “case-a”在 data Sheet 中重复",
    },
  ])("rejects an invalid shared CaseId with $error", async ({ rows, error }) => {
    await expect(parse(workbook(rows), "journey", "旧任务.xlsx", "column")).resolves.toMatchObject([
      { rows: [], errorSummary: expect.stringContaining(error) },
    ]);
  });
});
