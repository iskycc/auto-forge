import { createHash } from "node:crypto";

import { AI_STACK_LINE_SIGNATURE_PREFIX, type AiStackScope } from "./ai-analysis-ports";

export const AI_SAME_SCOPE_RECALL_BONUS = 2;

export function caseStackScope(
  caseType: unknown,
  classPath: unknown,
  srId: unknown,
): AiStackScope | undefined {
  if (caseType === "ddt") {
    const value = typeof srId === "string" || typeof srId === "number" ? String(srId).trim() : "";
    if (value && value.length <= 512) return { kind: "srId", value };
  }
  if (caseType === "testng" && typeof classPath === "string" && classPath.trim()) {
    const name = classPath.trim();
    return { kind: "package", value: name.slice(0, Math.max(0, name.lastIndexOf("."))) };
  }
  return undefined;
}

export function stackScopeKey(scope: AiStackScope | undefined): string | undefined {
  return (
    scope &&
    createHash("sha256")
      .update(JSON.stringify([scope.kind, scope.value]))
      .digest("hex")
  );
}

// Unscoped manifests from earlier Workers only have a stack digest after the prefix.
export function scopedStackSignature(digest: string, scope?: AiStackScope) {
  const key = stackScopeKey(scope);
  return AI_STACK_LINE_SIGNATURE_PREFIX + (key ? `${key}:${digest}` : digest);
}

export function signatureScopeKey(signature: unknown): string | undefined {
  if (typeof signature !== "string" || !signature.startsWith(AI_STACK_LINE_SIGNATURE_PREFIX))
    return undefined;
  const [key, digest] = signature.slice(AI_STACK_LINE_SIGNATURE_PREFIX.length).split(":");
  return digest ? key : undefined;
}

const MAX_FEATURES = 20;
const MAX_TEXT_LENGTH = 2000;
const INPUT_FIELD_LIMIT = 64;

/** Fold a logged field only when its value can be tied to a frozen execution input. */
export function stackRecallText(stack: string, inputs: readonly unknown[]): string {
  const values = new Map<string, string>();
  let remaining = INPUT_FIELD_LIMIT;
  for (const input of inputs) {
    if (!input || typeof input !== "object" || Array.isArray(input)) continue;
    for (const field in input) {
      if (!remaining--) break;
      if (!Object.hasOwn(input, field)) continue;
      const value = (input as Record<string, unknown>)[field];
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
        values.set(field, String(value));
    }
    if (remaining <= 0) break;
  }
  return stack
    .slice(0, MAX_TEXT_LENGTH)
    .replace(
      /([\p{L}\p{N}_.-]+)["']?\s*[:=]\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s,;)}\]]+))/gu,
      (
        original: string,
        field: string,
        double: string | undefined,
        single: string | undefined,
        plain: string | undefined,
      ) => {
        const value = double ?? single ?? plain;
        const diagnosticField =
          /(?:status|result|code|error|expect|actual|outcome|reason|phase)/iu.test(field);
        return !diagnosticField && value !== undefined && values.get(field) === value
          ? `${field}=<input>`
          : original;
      },
    );
}

/** Recall uses shared phrases and frames. Original values remain in the model evidence. */
export function stackRecallFeatures(stack: string, frames: readonly string[]): string[] {
  if (!stack.trim() || /^\s*testng\s+exit\s+code\s*[:=]?\s*\d+\.?\s*$/iu.test(stack)) return [];
  const tokens =
    stack
      .slice(0, MAX_TEXT_LENGTH)
      .normalize("NFKC")
      .toLowerCase()
      .match(/\p{Script=Han}|[\p{L}\p{N}_$]+/gu) ?? [];
  const phrases = new Set<string>();
  const size = tokens.length < 4 ? tokens.length : 4;
  if (size >= 2) {
    for (let offset = 0; offset + size <= tokens.length; offset++) {
      const phrase = tokens.slice(offset, offset + size);
      if (!phrase.some((token) => /\p{L}/u.test(token))) continue;
      phrases.add(`text:${phrase.join(" ")}`);
    }
  }
  // Hash order gives the same phrase priority even when unrelated input values change its offset.
  const hash = (feature: string) => createHash("sha256").update(feature).digest("hex").slice(0, 24);
  const frameFeatures = [...new Set(frames)].slice(0, 4).map((frame) => hash(`frame:${frame}`));
  const phraseFeatures = [...phrases]
    .map(hash)
    .sort()
    .slice(0, MAX_FEATURES - frameFeatures.length);
  return [...frameFeatures, ...phraseFeatures];
}
