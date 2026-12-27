import {
  DDT_JOURNEY_FIELD,
  ddtCaseEditableData,
  ddtJourneySteps,
  type DdtCaseData,
  type DdtCellValue,
  type DdtJourneySteps,
} from "./ddt";

/** Only scalar values are searchable; object keys are returned solely as locations. */
export function findDdtValueMatches(data: DdtCaseData, keywords: string | readonly string[]) {
  const needles = [
    ...new Set(
      (typeof keywords === "string" ? [keywords] : keywords)
        .map((keyword) => keyword.trim().toLocaleLowerCase("en-US"))
        .filter(Boolean),
    ),
  ];
  const matches: Array<{ path: string[]; value: string }> = [];
  let matchCount = 0;
  if (!needles.length) return { matches, matchCount };

  function visit(value: unknown, path: string[]) {
    if (value !== null && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) visit(child, [...path, key]);
      return;
    }
    const text = String(value);
    const normalized = text.toLocaleLowerCase("en-US");
    const needle = needles.find((candidate) => normalized.includes(candidate));
    if (!needle) return;
    matchCount += 1;
    if (matches.length === 8) return;
    const index = normalized.indexOf(needle);
    const start = Math.max(0, index - 80);
    const end = Math.min(text.length, index + needle.length + 160);
    matches.push({
      path,
      value: `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`,
    });
  }
  visit(ddtCaseEditableData(data), []);
  return { matches, matchCount };
}

export function countDdtExactValueMatches(data: DdtCaseData, originalValue: DdtCellValue): number {
  let count = 0;
  for (const { fields } of exactValueFields(data, originalValue)) count += fields.length;
  return count;
}

export function replaceDdtExactValue(
  data: DdtCaseData,
  originalValue: DdtCellValue,
  replacementValue: DdtCellValue,
): { nextData: DdtCaseData; fieldCount: number } {
  const nextData = { ...data };
  let fieldCount = 0;
  for (const { fields, stepName } of exactValueFields(data, originalValue)) {
    fieldCount += fields.length;
    if (stepName === undefined) {
      for (const field of fields) nextData[field] = replacementValue;
      continue;
    }
    const originalSteps = data[DDT_JOURNEY_FIELD] as DdtJourneySteps;
    if (nextData[DDT_JOURNEY_FIELD] === originalSteps)
      nextData[DDT_JOURNEY_FIELD] = { ...originalSteps };
    const nextSteps = nextData[DDT_JOURNEY_FIELD] as DdtJourneySteps;
    const step = { ...originalSteps[stepName] };
    for (const field of fields) step[field] = replacementValue;
    nextSteps[stepName] = step;
  }
  return { nextData, fieldCount };
}

function* exactValueFields(data: DdtCaseData, originalValue: DdtCellValue) {
  const fields = matchingFields(data, originalValue);
  if (fields.length) yield { fields, stepName: undefined };
  for (const [stepName, step] of Object.entries(ddtJourneySteps(data) ?? {})) {
    const fields = matchingFields(step, originalValue);
    if (fields.length) yield { fields, stepName };
  }
}

function matchingFields(data: DdtCaseData, originalValue: DdtCellValue): string[] {
  return Object.entries(data)
    .filter(([field, value]) => {
      if (value !== originalValue) return false;
      const normalized = field.toLocaleLowerCase("en-US");
      return normalized !== "caseid" && normalized !== "srnum";
    })
    .map(([field]) => field);
}
