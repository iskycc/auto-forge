import { z } from "zod";

export const AI_SKILL_ZIP_BYTES = 16 * 1024 * 1024;
export const AI_SKILL_EXPANDED_BYTES = 48 * 1024 * 1024;
export const AI_SKILL_FILE_BYTES = 16 * 1024 * 1024;
export const AI_SKILL_INSTRUCTIONS_BYTES = 64 * 1024;
export const AI_SKILL_MAX_FILES = 256;
export const AI_SKILL_MAX_COUNT = 64;
export const AI_SKILL_MAX_READS = 4;
export const AI_SKILL_ENTRY = "SKILL.md";

export const aiSkillNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\p{Cc}\p{Cf}\\/]+$/u);
export const aiSkillDescriptionSchema = z.string().trim().max(1024);

export const aiSkillPathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (path) =>
      !/^[A-Za-z]:/u.test(path) &&
      !/[\\\p{Cc}\p{Cf}]/u.test(path) &&
      path.split("/").every((part) => part && part !== "." && part !== ".."),
    "技能文件必须使用技能目录内的相对路径。",
  );

const aiSkillFileSchema = z.object({
  path: aiSkillPathSchema,
  sizeBytes: z.number().int().nonnegative().max(AI_SKILL_FILE_BYTES),
  text: z.boolean(),
});
export const aiSkillManifestSchema = z.object({
  schemaVersion: z.literal(1),
  files: z
    .array(
      aiSkillFileSchema.extend({
        sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      }),
    )
    .min(1)
    .max(AI_SKILL_MAX_FILES),
});
export type AiSkillManifest = z.infer<typeof aiSkillManifestSchema>;

export const aiSkillSummarySchema = z.object({
  id: z.uuid(),
  name: aiSkillNameSchema,
  description: aiSkillDescriptionSchema,
  enabled: z.boolean(),
  fileCount: z.number().int().min(1).max(AI_SKILL_MAX_FILES),
  sizeBytes: z.number().int().nonnegative().max(AI_SKILL_EXPANDED_BYTES),
  updatedAt: z.iso.datetime(),
});
export type AiSkillSummary = z.infer<typeof aiSkillSummarySchema>;
export type AiSkillDetail = AiSkillSummary & { files: Array<z.infer<typeof aiSkillFileSchema>> };

export const updateAiSkillSchema = z.object({ enabled: z.boolean() }).strict();
export const readAiSkillSchema = z
  .object({
    skillId: z.uuid(),
    path: aiSkillPathSchema,
    offset: z.number().int().min(0).max(AI_SKILL_FILE_BYTES).default(0),
  })
  .strict();
export type AiSkillRead = z.infer<typeof readAiSkillSchema>;
export const aiSkillReadHistorySchema = z
  .array(readAiSkillSchema.nullable())
  .max(AI_SKILL_MAX_READS);
