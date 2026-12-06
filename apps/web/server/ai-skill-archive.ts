import { CORE_SCHEMA, load } from "js-yaml";
import { openBoundedZipArchive, ZipImportError } from "@autoforge/ddt-import/archive";
import {
  AI_SKILL_ENTRY,
  AI_SKILL_EXPANDED_BYTES,
  AI_SKILL_FILE_BYTES,
  AI_SKILL_INSTRUCTIONS_BYTES,
  AI_SKILL_MAX_FILES,
  aiSkillDescriptionSchema,
  aiSkillNameSchema,
  aiSkillPathSchema,
} from "@autoforge/contracts";
import type { UnpackedAiSkill } from "@autoforge/application";
import { DomainError } from "@autoforge/domain";

function invalidArchive(message: string, cause?: unknown) {
  return new DomainError("AI_SKILL_ARCHIVE_INVALID", message, { cause });
}
const utf8 = new TextDecoder("utf-8", { fatal: true });

function readMetadata(content: string, fallbackName: string) {
  const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u.exec(
    content,
  );
  if (!frontmatter || Buffer.byteLength(frontmatter[1]!) > 8192)
    throw invalidArchive("SKILL.md 需要以有效的 YAML 元数据开头，元数据最多 8 KiB。");
  let parsed: unknown;
  try {
    parsed = load(frontmatter[1]!, { schema: CORE_SCHEMA });
  } catch (cause) {
    throw invalidArchive("SKILL.md 的 YAML 元数据格式不正确。", cause);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw invalidArchive("SKILL.md 的 YAML 元数据须为键值对。");
  const fields = parsed as Record<string, unknown>;
  const body = content.slice(frontmatter[0].length).trim();
  if (!body) throw invalidArchive("SKILL.md 缺少技能正文。");
  const firstParagraph = body.split(/\r?\n\s*\r?\n/u).find((line) => !line.startsWith("#"));
  const name = aiSkillNameSchema.safeParse(fields.name ?? fallbackName);
  const description = aiSkillDescriptionSchema.safeParse(
    fields.description ?? (firstParagraph ?? "").replace(/\s+/gu, " ").slice(0, 1024),
  );
  if (
    !name.success ||
    !description.success ||
    /[\p{Cc}\p{Cf}]/u.test(description.data.replace(/[\n\r\t]/gu, ""))
  )
    throw invalidArchive("技能名称或描述不符合要求，名称最多 64 字符，描述最多 1024 字符。");
  return { name: name.data, description: description.data.replace(/\s+/gu, " ") };
}

function textContent(content: Uint8Array): string | undefined {
  try {
    const text = utf8.decode(content);
    return text.includes("\0") ? undefined : text;
  } catch (cause) {
    if (cause instanceof TypeError) return undefined;
    throw cause;
  }
}

export async function readAiSkillArchive(
  upload: {
    fileName: string;
    content: Uint8Array;
  },
  signal: AbortSignal,
): Promise<UnpackedAiSkill> {
  if (!/\.zip$/iu.test(upload.fileName)) throw invalidArchive("请选择 ZIP 格式的技能包。");
  try {
    const entries = openBoundedZipArchive(upload.content, {
      maximumEntries: AI_SKILL_MAX_FILES,
      maximumExpandedBytes: AI_SKILL_EXPANDED_BYTES,
      maximumFileBytes: AI_SKILL_FILE_BYTES,
    });
    const main = entries.find(({ path }) => path === AI_SKILL_ENTRY);
    const children = entries.filter(({ path }) => /^[^/]+\/SKILL\.md$/u.test(path));
    const entry = main ?? (children.length === 1 ? children[0] : undefined);
    if (!entry) throw invalidArchive("请在 ZIP 根目录或唯一的一级技能目录中放置 SKILL.md。");
    if (entry.sizeBytes > AI_SKILL_INSTRUCTIONS_BYTES)
      throw invalidArchive("SKILL.md 不能超过 64 KiB。");
    const instructions = await entry.read();
    const decoded = textContent(instructions);
    if (!decoded) throw invalidArchive("SKILL.md 需要使用 UTF-8 文本编码。");
    const prefix = entry.path.slice(0, -AI_SKILL_ENTRY.length);
    const fallbackName = prefix
      ? prefix.slice(0, -1)
      : upload.fileName.split(/[\\/]/u).at(-1)!.slice(0, -4);
    const metadata = readMetadata(decoded, fallbackName);
    const files: UnpackedAiSkill["files"] = [
      { path: AI_SKILL_ENTRY, content: instructions, text: true },
    ];
    for (const file of entries) {
      if (file === entry || !file.path.startsWith(prefix)) continue;
      signal.throwIfAborted();
      const path = aiSkillPathSchema.safeParse(file.path.slice(prefix.length));
      if (!path.success) throw invalidArchive("技能包中包含不支持的文件路径。");
      const content = await file.read();
      files.push({ path: path.data, content, text: textContent(content) !== undefined });
    }
    return { ...metadata, files };
  } catch (cause) {
    if (cause instanceof ZipImportError) throw invalidArchive(cause.message, cause);
    throw cause;
  }
}
