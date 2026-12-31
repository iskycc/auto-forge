import { z } from "zod";

const identifierSchema = z.string().trim().min(1).max(128);
const nameSchema = z.string().trim().min(1).max(128);
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const archiveFormatSchema = z.enum(["zip", "tar.gz"]);

export const createProjectVersionInputSchema = z.object({ name: nameSchema });

export const createTestStageInputSchema = z.object({
  name: nameSchema,
  description: z.string().trim().max(2_000).default(""),
});

export const deleteProjectStructureInputSchema = z.strictObject({
  expectedRevision: z.int32().positive(),
});

export const renameTestStageInputSchema = deleteProjectStructureInputSchema.extend({
  name: nameSchema,
});

export const runtimeAssetKindSchema = z.enum(["jdk", "jar-bundle"]);

const runtimeAssetFileFields = {
  url: z
    .url()
    .max(2_048)
    .refine(
      (value) => {
        const url = new URL(value);
        return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
      },
      { message: "运行时资源链接必须使用 HTTP 或 HTTPS，且不能包含凭据。" },
    ),
  fileName: z.string().trim().min(1).max(255),
  sha256: sha256Schema,
  sizeBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  archiveFormat: archiveFormatSchema,
} as const;

function validateArchiveFileName(
  input: { fileName: string; archiveFormat: "zip" | "tar.gz" },
  context: z.RefinementCtx,
): void {
  const fileName = input.fileName.toLowerCase();
  const matches =
    input.archiveFormat === "zip"
      ? fileName.endsWith(".zip")
      : fileName.endsWith(".tar.gz") || fileName.endsWith(".tgz");
  if (!matches) {
    context.addIssue({
      code: "custom",
      path: ["fileName"],
      message: "文件名扩展名必须与压缩格式一致。",
    });
  }
}

export const runtimeAssetUrlInputSchema = z
  .object({
    kind: runtimeAssetKindSchema,
    ...runtimeAssetFileFields,
  })
  .superRefine(validateArchiveFileName);

export const projectAdapterConfigurationInputSchema = z.object({
  jdkAssetId: identifierSchema.optional(),
  jarBundleAssetId: identifierSchema.optional(),
  expectedRevision: z.number().int().nonnegative(),
});

export const runtimeAssetUploadMetadataSchema = z.object({
  kind: runtimeAssetKindSchema,
  archiveFormat: archiveFormatSchema,
});

export const versionRuntimeUploadQuerySchema = runtimeAssetUploadMetadataSchema.extend({
  expectedRevision: z
    .string()
    .regex(/^\d{1,10}$/u)
    .transform(Number)
    .pipe(z.int32().nonnegative()),
});

export const VERSION_RUNTIME_EDITOR_LIMIT = 100;
const versionRuntimeEditorIdsSchema = z
  .array(identifierSchema)
  .max(VERSION_RUNTIME_EDITOR_LIMIT)
  .refine((ids) => new Set(ids).size === ids.length, "白名单中不能重复选择同一账号。");

export const storedVersionRuntimeEditorsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  userIds: versionRuntimeEditorIdsSchema,
});

export const updateVersionRuntimeEditorsSchema = z.strictObject({
  expectedRevision: z.int32().nonnegative(),
  userIds: versionRuntimeEditorIdsSchema,
});

const versionRuntimeEditorAccountSchema = z.object({
  id: identifierSchema,
  username: z.string(),
  displayName: z.string(),
  status: z.enum(["active", "disabled"]),
});

export const versionRuntimeEditorsViewSchema = z.object({
  revision: z.int32().nonnegative(),
  items: z.array(versionRuntimeEditorAccountSchema).max(VERSION_RUNTIME_EDITOR_LIMIT),
});

export const versionRuntimeEditorSearchQuerySchema = z.object({
  query: z.string().trim().min(1).max(120).optional(),
});

export const versionRuntimeEditorSearchResultSchema = z.object({
  items: z.array(versionRuntimeEditorAccountSchema).max(20),
});

export type VersionRuntimeEditorAccount = z.infer<typeof versionRuntimeEditorAccountSchema>;

export const jenkinsDependencyPublicationInputSchema = z.object({
  projectId: identifierSchema,
  version: nameSchema,
  dependencyArchive: z.object(runtimeAssetFileFields).superRefine(validateArchiveFileName),
});

export const jenkinsDependencyUploadTargetSchema = z
  .object({
    projectId: identifierSchema,
    version: nameSchema,
    archiveFormat: archiveFormatSchema.default("zip"),
    sha256: runtimeAssetFileFields.sha256,
  })
  .strict();

export const jenkinsDependencyUploadInputSchema = jenkinsDependencyUploadTargetSchema
  .extend({
    fileName: runtimeAssetFileFields.fileName,
    sizeBytes: runtimeAssetFileFields.sizeBytes,
  })
  .superRefine(validateArchiveFileName);

export type CreateProjectVersionInput = z.infer<typeof createProjectVersionInputSchema>;
export type CreateTestStageInput = z.infer<typeof createTestStageInputSchema>;
export type DeleteProjectStructureInput = z.infer<typeof deleteProjectStructureInputSchema>;
export type RenameTestStageInput = z.infer<typeof renameTestStageInputSchema>;
export type RuntimeAssetUrlInput = z.infer<typeof runtimeAssetUrlInputSchema>;
export type ProjectAdapterConfigurationInput = z.infer<
  typeof projectAdapterConfigurationInputSchema
>;
export type JenkinsDependencyPublicationInput = z.infer<
  typeof jenkinsDependencyPublicationInputSchema
>;
