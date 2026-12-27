import { z } from "zod";
import { ddtCaseKindSchema, ddtCellValueSchema, ddtScopeSchema } from "./ddt.ts";

export const DDT_VALUE_REPLACEMENT_BATCH_SIZE = 16;
export const DDT_VALUE_REPLACEMENT_PREVIEW_PAGE_SIZE = 256;
export const DDT_VALUE_REPLACEMENT_DEFERRED = "DDT_VALUE_REPLACEMENT_DEFERRED";

export const ddtValueReplacementScopeSchema = ddtScopeSchema
  .extend({ caseKind: ddtCaseKindSchema })
  .strict();

const replacementValues = {
  originalValue: ddtCellValueSchema,
  replacementValue: ddtCellValueSchema,
};

const caseReference = z
  .object({
    id: z.string().min(1).max(128),
    caseId: z.string().min(1).max(512),
    revision: z.number().int().positive(),
  })
  .strict();

export const ddtValueReplacementInputSchema = z
  .discriminatedUnion("operation", [
    z
      .object({
        operation: z.literal("preview"),
        ...replacementValues,
        cursor: z.string().min(1).max(1_024).optional(),
      })
      .strict(),
    z
      .object({
        operation: z.literal("apply"),
        ...replacementValues,
        cases: z.array(caseReference).min(1).max(DDT_VALUE_REPLACEMENT_BATCH_SIZE),
      })
      .strict(),
  ])
  .refine((input) => input.originalValue !== input.replacementValue, {
    path: ["replacementValue"],
    message: "新值必须与原值不同。",
  });

export const ddtValueReplacementWorkSchema = z
  .object({
    scope: ddtValueReplacementScopeSchema,
    input: ddtValueReplacementInputSchema,
    actorId: z.string().min(1).max(128).optional(),
  })
  .strict();

export const ddtValueReplacementPreviewSchema = z.object({
  matches: z
    .array(caseReference.extend({ fieldCount: z.number().int().positive() }))
    .max(DDT_VALUE_REPLACEMENT_PREVIEW_PAGE_SIZE),
  scannedCount: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).max(1_024).optional(),
});

export const ddtValueReplacementResultSchema = z.object({
  updatedCount: z.number().int().nonnegative(),
  fieldCount: z.number().int().nonnegative(),
});

export type DdtValueReplacementInput = z.infer<typeof ddtValueReplacementInputSchema>;
export type DdtValueReplacementScope = z.infer<typeof ddtValueReplacementScopeSchema>;
export type DdtValueReplacementPreview = z.infer<typeof ddtValueReplacementPreviewSchema>;
export type DdtValueReplacementResult = z.infer<typeof ddtValueReplacementResultSchema>;
