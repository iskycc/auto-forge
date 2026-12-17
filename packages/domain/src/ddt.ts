export type DdtCellValue = string | number | boolean | null;

export type DdtCaseStep = Record<string, DdtCellValue>;
export type DdtJourneySteps = Record<string, DdtCaseStep>;
export type DdtCaseData = Record<string, DdtCellValue | DdtJourneySteps>;
export type DdtCaseKind = "standard" | "journey";

export const DDT_JOURNEY_FIELD = "用户旅程";
const JOURNEY_WORKBOOK_COLUMNS = "workbookColumns";

export function isEmptyDdtCell(value: DdtCaseData[string] | undefined): boolean {
  return value === undefined || value === null || (typeof value === "string" && !value.trim());
}

/** Spreadsheet blanks are absent parameters; explicit zero and false remain meaningful. */
export function omitEmptyDdtFields(input: DdtCaseData): DdtCaseData {
  const fields: Array<[string, DdtCaseData[string]]> = [];
  for (const [field, value] of Object.entries(input)) {
    if (isEmptyDdtCell(value)) continue;
    if (field !== DDT_JOURNEY_FIELD || typeof value !== "object" || value === null) {
      fields.push([field, value]);
      continue;
    }
    fields.push([
      field,
      Object.fromEntries(
        Object.entries(value).map(([step, cells]) => [
          step,
          step === JOURNEY_WORKBOOK_COLUMNS
            ? cells
            : Object.fromEntries(Object.entries(cells).filter(([, cell]) => !isEmptyDdtCell(cell))),
        ]),
      ),
    ]);
  }
  return Object.fromEntries(fields);
}

export type DdtScope = {
  projectId: string;
  projectVersionId: string;
  testStageId: string;
  caseKind?: DdtCaseKind | undefined;
};

/** DDT 用例实际执行时复用的 TestNG 类。来源必须与 DDT 用例处于同一项目版本和测试阶段。 */
export type DdtExecutionClass = {
  caseDefinitionId: string;
  className: string;
  displayName: string;
  sourceId: string;
  currentVersion: number;
  enabled: boolean;
  archived: boolean;
};

export type DdtRequirementCategory = {
  id: string;
  name: string;
  revision: number;
  executionClass?: DdtExecutionClass;
};
export type DdtRequirementCategoryPage = { items: DdtRequirementCategory[]; nextCursor?: string };

export type DdtSrExecutionMapping = {
  category?: { id: string; name: string };
  srNum: string;
  caseCount: number;
  revision: number;
  legacyConflict: boolean;
  executionClass?: DdtExecutionClass;
};
export type DdtSrExecutionMappingPage = { items: DdtSrExecutionMapping[]; nextCursor?: string };
export type DdtExecutionClassRangePage = {
  revision: number;
  items: DdtExecutionClass[];
  nextCursor?: string;
};

export type DdtCaseSummary = DdtScope & {
  id: string;
  caseId: string;
  srNum: string;
  kind: DdtCaseKind;
  sourceName: string;
  revision: number;
  updatedAt: string;
  executionClass?: DdtExecutionClass;
};

export type DdtCase = DdtCaseSummary & {
  data: DdtCaseData;
  createdAt: string;
  updatedBy?: string;
};

export type DdtHistoryChange = {
  field: string;
  beforeExists: boolean;
  afterExists: boolean;
  before: DdtCellValue | DdtJourneySteps | undefined;
  after: DdtCellValue | DdtJourneySteps | undefined;
};

export type DdtCaseHistory = {
  id: string;
  ddtCaseId: string;
  caseId: string;
  changeType: "edit" | "bulk_edit" | "import_overwrite" | "restore";
  actorId?: string;
  actorName?: string;
  changeReason?: string;
  sourceName: string;
  changes: DdtHistoryChange[];
  before: DdtCaseData;
  after: DdtCaseData;
  createdAt: string;
};

export type DdtTemplateFieldType = "string" | "number" | "boolean" | "date";

export type DdtTemplateFieldRule = {
  field: string;
  required: boolean;
  type: DdtTemplateFieldType;
  enumValues?: DdtCellValue[];
  defaultValue?: DdtCellValue;
};

export type DdtCaseTemplate = DdtScope & {
  id: string;
  srNum: string;
  name: string;
  description: string;
  rules: DdtTemplateFieldRule[];
  revision: number;
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  updatedBy?: string;
};

export type DdtValidationIssue = {
  field: string;
  code: "required" | "type" | "enum" | "case_id" | "sr_num";
  message: string;
};

export function normalizeDdtStepName(value: string): string | null {
  const match = /^step(\d+)$/i.exec(value.trim());
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) && number > 0 ? `step${number}` : null;
}

export function ddtJourneyFieldLocation(
  column: string,
): { step: string; field: string } | undefined {
  const match = /^(step\d+)_(.+)$/i.exec(column);
  if (!match) return undefined;
  const step = normalizeDdtStepName(match[1]!);
  const field = match[2]!.trim();
  return step && field ? { step, field } : undefined;
}

export function ddtStepNames(data: DdtCaseData): string[] {
  const steps = ddtJourneySteps(data);
  return steps
    ? Object.keys(steps).sort((left, right) => ddtStepNumber(left) - ddtStepNumber(right))
    : [];
}

export function ddtJourneySteps(data: DdtCaseData): DdtJourneySteps | null {
  const value = data[DDT_JOURNEY_FIELD];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!Object.hasOwn(value, JOURNEY_WORKBOOK_COLUMNS)) return value;
  const steps = { ...value };
  delete steps[JOURNEY_WORKBOOK_COLUMNS];
  return steps;
}

function ddtJourneyWorkbookColumns(data: DdtCaseData): DdtCaseStep | undefined {
  const journey = data[DDT_JOURNEY_FIELD];
  return journey && typeof journey === "object" ? journey[JOURNEY_WORKBOOK_COLUMNS] : undefined;
}

export function ddtCommonFields(data: DdtCaseData): DdtCaseStep {
  return Object.fromEntries(
    Object.entries(data).filter(([, value]) => value === null || typeof value !== "object"),
  ) as DdtCaseStep;
}

export function isDdtJourney(data: DdtCaseData): boolean {
  return ddtJourneySteps(data) !== null;
}

export function ddtKindOf(data: DdtCaseData): DdtCaseKind {
  return isDdtJourney(data) ? "journey" : "standard";
}

export function ddtCaseCell(data: DdtCaseData, field: string): DdtCellValue {
  const direct = data[field];
  if (direct === null || ["string", "number", "boolean"].includes(typeof direct)) {
    return direct as DdtCellValue;
  }
  const steps = ddtJourneySteps(data);
  const location = steps && ddtJourneyFieldLocation(field);
  if (location) return steps[location.step]?.[location.field] ?? null;
  const firstStep = steps?.[ddtStepNames(data)[0] ?? ""];
  const value = firstStep?.[field];
  return value === undefined ? null : value;
}

export function createDdtJourney(
  caseId: string,
  srNum: string,
  steps: DdtJourneySteps,
  workbookColumns?: DdtCaseStep,
): DdtCaseData {
  return {
    CaseID: caseId,
    srNum,
    [DDT_JOURNEY_FIELD]: {
      ...synchronizeDdtJourney(steps, caseId, srNum),
      ...(workbookColumns ? { [JOURNEY_WORKBOOK_COLUMNS]: workbookColumns } : {}),
    },
  };
}

export function ddtCaseEditableData(data: DdtCaseData): DdtCaseData {
  const steps = ddtJourneySteps(data);
  return steps ? { ...data, [DDT_JOURNEY_FIELD]: steps } : data;
}

export function restoreDdtJourneyWorkbookColumns(previous: DdtCaseData, next: DdtCaseData) {
  const columns = ddtJourneyWorkbookColumns(previous);
  const steps = ddtJourneySteps(next);
  if (!steps) return next;
  return {
    ...next,
    [DDT_JOURNEY_FIELD]: columns ? { ...steps, [JOURNEY_WORKBOOK_COLUMNS]: columns } : steps,
  };
}

function isJourneyStepIdentity(field: string): boolean {
  return field === "CaseID" || field === "srNum";
}

export function isDdtJourneyWorkbookIdentityColumn(column: string): boolean {
  const location = ddtJourneyFieldLocation(column);
  return location
    ? isJourneyStepIdentity(location.field)
    : ["CaseName", "srNum", DDT_JOURNEY_FIELD].includes(column) ||
        column.toLocaleLowerCase("en-US") === "caseid";
}

/** Project a stored journey to the flat worksheet shape used by the data provider. */
export function ddtCaseParameters(data: DdtCaseData): DdtCaseData {
  const steps = ddtJourneySteps(data);
  if (!steps) return data;
  const common = ddtCommonFields(data);
  const sourceColumns = ddtJourneyWorkbookColumns(data);
  const normalizedColumns: [string, DdtCellValue][] = [
    ...Object.entries(common).filter(
      ([column]) => !sourceColumns || !isDdtJourneyWorkbookIdentityColumn(column),
    ),
    ...Object.entries(steps).flatMap(([step, fields]) =>
      Object.entries(fields).flatMap(([field, value]): [string, DdtCellValue][] =>
        isJourneyStepIdentity(field) && (sourceColumns || Object.is(value, common[field]))
          ? []
          : [[`${step.toUpperCase()}_${field}`, value]],
      ),
    ),
  ];
  if (!sourceColumns) return Object.fromEntries(normalizedColumns);

  const remaining = new Map(normalizedColumns);
  const parameters: [string, DdtCellValue][] = [];
  for (const [header, originalValue] of Object.entries(sourceColumns)) {
    if (isDdtJourneyWorkbookIdentityColumn(header)) {
      parameters.push([header, originalValue]);
      continue;
    }
    const location = ddtJourneyFieldLocation(header);
    const column = location ? `${location.step.toUpperCase()}_${location.field}` : header;
    const current = remaining.get(column);
    if (current !== undefined) {
      parameters.push([header, current]);
      remaining.delete(column);
    }
  }
  return Object.fromEntries([...parameters, ...remaining]);
}

export function synchronizeDdtJourney(
  steps: DdtJourneySteps,
  caseId: string,
  srNum: string,
): DdtJourneySteps {
  return Object.fromEntries(
    Object.entries(steps).map(([name, step]) => [name, { ...step, CaseID: caseId, srNum }]),
  );
}

export function normalizeDdtCaseData(input: DdtCaseData): DdtCaseData {
  const caseId = String(ddtCaseCell(input, "CaseID") ?? "").trim();
  const srNum = String(ddtCaseCell(input, "srNum") ?? "").trim();
  if (!caseId) throw new Error("CaseID 不能为空。");
  if (caseId.length > 512) throw new Error("CaseID 不能超过 512 个字符。");
  if (/[\r\n\u0085\u2028\u2029]/u.test(caseId)) throw new Error("CaseID 不能包含换行符。");
  if (!srNum) throw new Error("srNum 不能为空。");
  if (srNum.length > 512) throw new Error("srNum 不能超过 512 个字符。");
  const steps = ddtJourneySteps(input);
  return steps
    ? { ...input, ...createDdtJourney(caseId, srNum, steps, ddtJourneyWorkbookColumns(input)) }
    : { ...input, CaseID: caseId, srNum };
}

export function updateDdtCaseField(
  input: DdtCaseData,
  field: string,
  value: DdtCellValue,
  stepName?: string,
): DdtCaseData {
  const steps = ddtJourneySteps(input);
  if (!steps) {
    if (stepName) throw new Error("普通 DDT 用例不支持 Step 参数。");
    return normalizeDdtCaseData({ ...input, [field]: value });
  }
  const normalizedStep = normalizeDdtStepName(stepName ?? "");
  if (stepName && (!normalizedStep || !steps[normalizedStep]))
    throw new Error("请选择有效的用户旅程 Step。");
  if (field === "CaseID" || field === "srNum") {
    const caseId = field === "CaseID" ? String(value ?? "") : String(ddtCaseCell(input, "CaseID"));
    const srNum = field === "srNum" ? String(value ?? "") : String(ddtCaseCell(input, "srNum"));
    return normalizeDdtCaseData({
      ...input,
      ...createDdtJourney(caseId, srNum, steps, ddtJourneyWorkbookColumns(input)),
    });
  }
  if (!normalizedStep) return normalizeDdtCaseData({ ...input, [field]: value });
  const next = {
    ...input,
    [DDT_JOURNEY_FIELD]: {
      ...steps,
      [normalizedStep]: { ...steps[normalizedStep], [field]: value },
    },
  };
  return normalizeDdtCaseData(restoreDdtJourneyWorkbookColumns(input, next));
}

export function validateDdtCaseAgainstTemplate(
  input: DdtCaseData,
  template?: DdtCaseTemplate | null,
  applyDefaults = true,
): { data: DdtCaseData; errors: DdtValidationIssue[] } {
  let data: DdtCaseData;
  try {
    data = normalizeDdtCaseData(input);
  } catch (error) {
    return {
      data: input,
      errors: [
        {
          field: String(ddtCaseCell(input, "CaseID") ?? "").trim() ? "srNum" : "CaseID",
          code: String(ddtCaseCell(input, "CaseID") ?? "").trim() ? "sr_num" : "case_id",
          message: error instanceof Error ? error.message : "DDT 用例身份字段无效。",
        },
      ],
    };
  }
  if (!template) return { data, errors: [] };
  const errors: DdtValidationIssue[] = [];
  const steps = ddtJourneySteps(data);
  for (const rule of template.rules) {
    const location = steps && ddtJourneyFieldLocation(rule.field);
    const step = location && steps[location.step];
    const current = location ? (step ? step[location.field] : undefined) : data[rule.field];
    const empty =
      current === undefined ||
      current === null ||
      (typeof current === "string" && current.trim() === "");
    if (empty && applyDefaults && Object.hasOwn(rule, "defaultValue")) {
      if (!location || step) {
        data = location
          ? updateDdtCaseField(data, location.field, rule.defaultValue ?? null, location.step)
          : { ...data, [rule.field]: rule.defaultValue ?? null };
        continue;
      }
    }
    if (empty) {
      if (rule.required) {
        errors.push({
          field: rule.field,
          code: "required",
          message: `字段“${rule.field}”不能为空。`,
        });
      }
      continue;
    }
    if (typeof current === "object") {
      errors.push({ field: rule.field, code: "type", message: `字段“${rule.field}”类型不正确。` });
      continue;
    }
    if (!ddtValueMatchesType(current, rule.type)) {
      errors.push({
        field: rule.field,
        code: "type",
        message: `字段“${rule.field}”必须是${ddtTypeLabel(rule.type)}。`,
      });
    }
    if (rule.enumValues && !rule.enumValues.some((allowed) => Object.is(allowed, current))) {
      errors.push({
        field: rule.field,
        code: "enum",
        message: `字段“${rule.field}”不在允许值中。`,
      });
    }
  }
  return { data, errors };
}

export function diffDdtCaseData(before: DdtCaseData, after: DdtCaseData): DdtHistoryChange[] {
  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...fields].flatMap((field) => {
    const beforeExists = Object.hasOwn(before, field);
    const afterExists = Object.hasOwn(after, field);
    if (
      beforeExists === afterExists &&
      JSON.stringify(before[field]) === JSON.stringify(after[field])
    ) {
      return [];
    }
    return [
      {
        field,
        beforeExists,
        afterExists,
        before: before[field],
        after: after[field],
      },
    ];
  });
}

function ddtStepNumber(value: string): number {
  return Number(/^step(\d+)$/i.exec(value)?.[1] ?? Number.MAX_SAFE_INTEGER);
}

function ddtValueMatchesType(value: DdtCellValue, type: DdtTemplateFieldType): boolean {
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "boolean") return typeof value === "boolean";
  return typeof value === "string" && value.trim() !== "" && Number.isFinite(Date.parse(value));
}

function ddtTypeLabel(type: DdtTemplateFieldType): string {
  return { string: "文本", number: "数字", boolean: "布尔值", date: "日期" }[type];
}
