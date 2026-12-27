import {
  DDT_VALUE_REPLACEMENT_PREVIEW_PAGE_SIZE,
  type DdtValueReplacementInput,
  type DdtValueReplacementPreview,
  type DdtValueReplacementResult,
  type DdtValueReplacementScope,
} from "@autoforge/contracts";
import {
  countDdtExactValueMatches,
  ddtCaseCell,
  DomainError,
  replaceDdtExactValue,
  validateDdtCaseAgainstTemplate,
  type DdtCaseTemplate,
} from "@autoforge/domain";
import type { Clock, DdtRepository, IdGenerator } from "./ports";

type PreviewInput = Extract<DdtValueReplacementInput, { operation: "preview" }>;
type ApplyInput = Extract<DdtValueReplacementInput, { operation: "apply" }>;

export async function previewDdtValueReplacement(
  repository: Pick<DdtRepository, "readValueSearchCandidates">,
  scope: DdtValueReplacementScope,
  input: PreviewInput,
  yieldWindow: () => Promise<"continue" | "pause">,
  signal?: AbortSignal,
): Promise<DdtValueReplacementPreview> {
  const matches: DdtValueReplacementPreview["matches"] = [];
  let cursor = input.cursor;
  let scannedCount = 0;
  for (let window = 0; window < 16; window += 1) {
    signal?.throwIfAborted();
    const cases = await repository.readValueSearchCandidates(scope, cursor);
    if (!cases.length) return { matches, scannedCount };
    for (const item of cases) {
      const fieldCount = countDdtExactValueMatches(item.data, input.originalValue);
      if (fieldCount)
        matches.push({ id: item.id, caseId: item.caseId, revision: item.revision, fieldCount });
      cursor = item.cursor;
      scannedCount += 1;
      if (matches.length >= DDT_VALUE_REPLACEMENT_PREVIEW_PAGE_SIZE)
        return { matches, scannedCount, nextCursor: cursor };
    }
    if ((await yieldWindow()) === "pause") break;
  }
  return { matches, scannedCount, ...(cursor ? { nextCursor: cursor } : {}) };
}

export async function applyDdtValueReplacement(
  repository: Pick<DdtRepository, "getCases" | "getTemplateForSrNum" | "updateCases">,
  scope: DdtValueReplacementScope,
  input: ApplyInput,
  options: { clock: Clock; ids: IdGenerator; actorId?: string | undefined; signal?: AbortSignal },
): Promise<DdtValueReplacementResult> {
  const { clock, ids, actorId, signal } = options;
  signal?.throwIfAborted();
  const currentCases = await repository.getCases(
    scope,
    input.cases.map(({ caseId }) => caseId),
  );
  const byId = new Map(currentCases.map((item) => [item.id, item]));
  const templates = new Map<string, DdtCaseTemplate | null>();
  const records: Parameters<DdtRepository["updateCases"]>[0] = [];
  let fieldCount = 0;
  const updatedAt = clock.now().toISOString();

  for (const reference of input.cases) {
    signal?.throwIfAborted();
    const current = byId.get(reference.id);
    if (!current || current.caseId !== reference.caseId || current.revision !== reference.revision)
      throw replacementConflict(reference.caseId);
    byId.delete(reference.id);

    const replacement = replaceDdtExactValue(
      current.data,
      input.originalValue,
      input.replacementValue,
    );
    if (!replacement.fieldCount) throw replacementConflict(reference.caseId);
    if (
      String(ddtCaseCell(replacement.nextData, "CaseID")) !== current.caseId ||
      String(ddtCaseCell(replacement.nextData, "srNum")) !== current.srNum
    ) {
      throw new DomainError(
        "DDT_TEMPLATE_VALIDATION_FAILED",
        `用例“${current.caseId}”的身份字段与用例记录不一致，请核对 CaseID 和 srNum。`,
      );
    }

    const templateKey = current.srNum.toLocaleLowerCase("en-US");
    if (!templates.has(templateKey))
      templates.set(templateKey, await repository.getTemplateForSrNum(scope, current.srNum));
    const { errors } = validateDdtCaseAgainstTemplate(
      replacement.nextData,
      templates.get(templateKey),
      false,
    );
    if (errors.length)
      throw new DomainError(
        "DDT_TEMPLATE_VALIDATION_FAILED",
        `用例“${current.caseId}”无法替换：${errors.map((issue) => issue.message).join("；")}`,
      );

    fieldCount += replacement.fieldCount;
    records.push({
      scope,
      caseId: current.caseId,
      expectedId: current.id,
      expectedRevision: current.revision,
      nextData: replacement.nextData,
      historyId: ids.next(),
      historyType: "bulk_edit",
      sourceName: "DDT 精确替换",
      ...(actorId ? { actorId } : {}),
      updatedAt,
    });
  }
  signal?.throwIfAborted();
  await repository.updateCases(records);
  return { updatedCount: records.length, fieldCount };
}

function replacementConflict(caseId: string): DomainError {
  return new DomainError(
    "DDT_CASE_REVISION_CONFLICT",
    `用例“${caseId}”的内容或版本已变化，请重新预览。`,
  );
}
