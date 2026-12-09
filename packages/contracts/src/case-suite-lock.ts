import { z } from "zod";

export const CASE_SUITE_LOCK_EDITOR_LIMIT = 100;

const userId = z.string().min(1).max(128);
const editorIds = z
  .array(userId)
  .max(CASE_SUITE_LOCK_EDITOR_LIMIT)
  .refine((ids) => new Set(ids).size === ids.length, "可编辑人不能重复。");

export const caseSuiteLockEditorsStorageSchema = z.object({
  schemaVersion: z.literal(1),
  userIds: editorIds,
});

export const caseSuiteLockEditorAccountSchema = z.object({
  id: userId,
  username: z.string(),
  displayName: z.string(),
  status: z.enum(["active", "disabled"]),
});

export const caseSuiteLockEditorListSchema = z.object({
  revision: z.number().int().positive(),
  items: z.array(caseSuiteLockEditorAccountSchema).max(CASE_SUITE_LOCK_EDITOR_LIMIT),
});

export const caseSuiteLockEditorSearchSchema = z.object({
  query: z.string().trim().min(1).max(120),
});

export const caseSuiteLockEditorSearchResultSchema = z.object({
  items: z.array(caseSuiteLockEditorAccountSchema),
  hasMore: z.boolean(),
});

export const setCaseSuiteLockEditorsInputSchema = z
  .object({ expectedRevision: z.number().int().positive(), userIds: editorIds })
  .strict();

export type CaseSuiteLockEditorAccount = z.infer<typeof caseSuiteLockEditorAccountSchema>;
export type SetCaseSuiteLockEditorsInput = z.infer<typeof setCaseSuiteLockEditorsInputSchema>;
