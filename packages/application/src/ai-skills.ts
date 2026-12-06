import { createHash } from "node:crypto";
import {
  AI_SKILL_ENTRY,
  type AiSkillDetail,
  type AiSkillManifest,
  type AiSkillSummary,
} from "@autoforge/contracts";
import { DomainError } from "@autoforge/domain";
import type { Clock, IdGenerator, JarObjectStorePort } from "./ports";

type StoredSkill = AiSkillSummary & { manifest: AiSkillManifest };
export interface AiSkillRepository {
  list(enabledOnly?: boolean): Promise<AiSkillSummary[]>;
  find(id: string): Promise<StoredSkill | null>;
  reserve(skill: StoredSkill, cleanupAt: string): Promise<boolean>;
  publish(id: string, now: string): Promise<boolean>;
  abandon(id: string, now: string): Promise<void>;
  setEnabled(id: string, enabled: boolean, now: string): Promise<boolean>;
  remove(id: string, now: string): Promise<boolean>;
  cleanupDue(now: string, limit: number): Promise<StoredSkill[]>;
  finishCleanup(id: string): Promise<void>;
}

export type UnpackedAiSkill = {
  name: string;
  description: string;
  files: Array<{ path: string; content: Uint8Array; text: boolean }>;
};

const objectKey = (id: string, index: number) => ["ai-skills", id, String(index)].join("/");
const digest = (content: Uint8Array) => createHash("sha256").update(content).digest("hex");

export class AiSkillLibrary {
  constructor(
    private readonly repository: AiSkillRepository,
    private readonly objects: JarObjectStorePort,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  list() {
    return this.repository.list();
  }

  async enabled() {
    return (await this.repository.list(true)).map(({ id, name, description }) => ({
      id,
      name,
      description,
    }));
  }

  async detail(id: string): Promise<AiSkillDetail> {
    const { manifest, ...summary } = await this.requireSkill(id);
    return {
      ...summary,
      files: manifest.files.map(({ path, sizeBytes, text }) => ({ path, sizeBytes, text })),
    };
  }

  async install(upload: UnpackedAiSkill, signal: AbortSignal): Promise<AiSkillSummary> {
    const id = this.ids.next();
    const uploadedAt = this.clock.now();
    const files = upload.files.map(({ path, content, text }) => ({
      path,
      sizeBytes: content.byteLength,
      sha256: digest(content),
      text,
    }));
    const skill: AiSkillSummary = {
      id,
      name: upload.name,
      description: upload.description,
      enabled: false,
      updatedAt: uploadedAt.toISOString(),
      fileCount: files.length,
      sizeBytes: files.reduce((size, file) => size + file.sizeBytes, 0),
    };
    const manifest: AiSkillManifest = { schemaVersion: 1, files };
    const deadline = new Date(uploadedAt.getTime() + 15 * 60_000).toISOString();
    if (!(await this.repository.reserve({ ...skill, manifest }, deadline))) {
      throw new DomainError("REVISION_CONFLICT", "已存在同名技能，或已达到技能数量上限。");
    }
    // A reserved manifest makes a partially uploaded package recoverable after a process restart.
    const uploadSignal = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]);
    try {
      for (const [index, file] of files.entries()) {
        uploadSignal.throwIfAborted();
        const content = upload.files[index]!.content;
        await this.objects.putObject({
          objectKey: objectKey(id, index),
          sizeBytes: file.sizeBytes,
          sha256: file.sha256,
          mediaType: "application/octet-stream",
          content: (async function* () {
            for (let offset = 0; offset < content.byteLength; offset += 64 * 1024) {
              uploadSignal.throwIfAborted();
              yield content.subarray(offset, offset + 64 * 1024);
            }
          })(),
        });
      }
      uploadSignal.throwIfAborted();
      if (!(await this.repository.publish(id, this.clock.now().toISOString())))
        throw new DomainError("REVISION_CONFLICT", "技能上传已过期，请重新上传。");
    } catch (cause) {
      try {
        await this.repository.abandon(id, this.clock.now().toISOString());
      } catch (cleanupError) {
        throw new AggregateError(
          [cause, cleanupError],
          "技能上传失败，平台会重试清理已写入的文件。",
        );
      }
      throw cause;
    }
    return skill;
  }

  async setEnabled(id: string, enabled: boolean) {
    if (!(await this.repository.setEnabled(id, enabled, this.clock.now().toISOString())))
      throw this.notFound();
    return this.detail(id);
  }

  async remove(id: string) {
    if (!(await this.repository.remove(id, this.clock.now().toISOString()))) throw this.notFound();
  }

  async cleanup(signal: AbortSignal) {
    for (const skill of await this.repository.cleanupDue(this.clock.now().toISOString(), 1)) {
      for (const index of skill.manifest.files.keys()) {
        signal.throwIfAborted();
        await this.objects.delete(objectKey(skill.id, index));
      }
      await this.repository.finishCleanup(skill.id);
    }
  }

  async attachment(id: string, path: string) {
    return this.read(await this.requireSkill(id), path);
  }

  async readEnabled(id: string, path: string) {
    const skill = await this.requireSkill(id);
    if (!skill.enabled) throw this.notFound();
    const file = skill.manifest.files.find((item) => item.path === path);
    if (!file?.text) return null;
    const content = await this.read(skill, path);
    return {
      name: skill.name,
      text: new TextDecoder("utf-8", { fatal: true }).decode(content),
      ...(path === AI_SKILL_ENTRY
        ? {
            resources: skill.manifest.files
              .filter((item) => item.path !== AI_SKILL_ENTRY && item.text)
              .map((item) => item.path),
          }
        : {}),
    };
  }

  private async requireSkill(id: string) {
    const skill = await this.repository.find(id);
    if (!skill) throw this.notFound();
    return skill;
  }

  private notFound() {
    return new DomainError("AI_SKILL_NOT_FOUND", "找不到该技能或技能已停止加载。");
  }

  private async read(skill: StoredSkill, path: string) {
    const index = skill.manifest.files.findIndex((item) => item.path === path);
    if (index < 0) throw new DomainError("AI_SKILL_FILE_NOT_FOUND", "技能包中没有该文件。");
    const file = skill.manifest.files[index]!;
    const content = await this.objects.read(objectKey(skill.id, index));
    if (content.byteLength !== file.sizeBytes || digest(content) !== file.sha256) {
      throw new DomainError("AI_SKILL_FILE_CORRUPT", "技能文件完整性校验失败，请重新上传技能。");
    }
    return content;
  }
}
