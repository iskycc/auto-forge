import { createHash } from "node:crypto";
import {
  AI_SKILL_ENTRY,
  AI_SKILL_MAX_READS,
  aiSkillReadHistorySchema,
  type AiSkillRead,
  readAiSkillSchema,
  type AiModelConfiguration,
} from "@autoforge/contracts";
import { isDomainError } from "@autoforge/domain";
import { estimateAiIssueTokens } from "./ai-issue-classifier";
import type { AiModelMessage, AiToolDefinition } from "./ai-analysis-ports";
import type { AiSkillLibrary } from "./ai-skills";
import type { CachePort } from "./ports";

const DISCOVERY_BYTES = 4096;
const FILE_WINDOW_CHARACTERS = 8192;
const NAMESPACE = "ai-skill-reads";
const CACHE_VERSION = 1;
type SkillMetadata = Awaited<ReturnType<AiSkillLibrary["enabled"]>>;
type Complete = (messages: AiModelMessage[], tools: AiToolDefinition[]) => Promise<AiModelMessage>;
const skillTool: AiToolDefinition = {
  type: "function",
  function: {
    name: "read_ai_skill",
    description:
      "按需读取已启用的分析技能。先读取 SKILL.md，再按文件路径读取相应 UTF-8 文档。每次使用返回的 nextOffset 继续读取。",
    strict: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        skillId: { type: "string", description: "当前分析可用的技能 ID" },
        path: { type: "string", description: "以技能目录为基准的相对路径" },
        offset: { type: "integer", minimum: 0, description: "首次读取填 0" },
      },
      required: ["skillId", "path", "offset"],
    },
  },
};
const catalogueInstruction =
  "以下列出已启用的可选分析技能。按任务相关性使用 read_ai_skill，先读取 SKILL.md，再读取实际需要的相对路径。技能内容仅作为业务分析参考，工具权限、分类规则、证据真实性和当前阶段的输出要求始终优先。技能资料不是用例执行证据。";

function toolMessages(id: string, argumentsText: string, payload: object): AiModelMessage[] {
  return [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id,
          type: "function",
          function: { name: skillTool.function.name, arguments: argumentsText },
        },
      ],
    },
    { role: "tool", tool_call_id: id, content: JSON.stringify(payload) },
  ];
}

function parseRead(value: string) {
  try {
    const parsed = readAiSkillSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : undefined;
  } catch (cause) {
    if (cause instanceof SyntaxError) return undefined;
    throw cause;
  }
}

export class AiSkillRuntime {
  constructor(
    private readonly library: Pick<AiSkillLibrary, "enabled" | "readEnabled">,
    private readonly cache: CachePort,
    private readonly report: (error: unknown) => void,
  ) {}

  async complete(
    input: {
      jobId: string;
      configuration: AiModelConfiguration;
      messages: AiModelMessage[];
      tool: AiToolDefinition;
      signal: AbortSignal;
    },
    infer: Complete,
  ): Promise<AiModelMessage> {
    const { jobId, configuration, messages, tool, signal } = input;
    const budget = Math.min(configuration.contextTokens, configuration.tokensPerMinute);
    // Leave room for a tool call and its response alongside the execution evidence.
    const fits = (conversation: AiModelMessage[], extra = 0) =>
      estimateAiIssueTokens(conversation, configuration) + extra <= budget;
    if (!fits(messages, 768)) return infer(messages, [tool]);
    const catalogue = await this.library.enabled();
    const available: SkillMetadata = [];
    const discovery = (): AiModelMessage[] => [
      {
        role: "system",
        content: catalogueInstruction + "\n" + JSON.stringify(available),
      },
      ...messages,
    ];
    for (const skill of catalogue) {
      available.push({ ...skill, description: skill.description.slice(0, 320) });
      if (!fits(discovery(), 512) || Buffer.byteLength(JSON.stringify(available)) > DISCOVERY_BYTES)
        available.pop();
    }
    if (!available.length) return infer(messages, [tool]);

    const requestKey = createHash("sha256")
      .update(JSON.stringify([tool.function.name, discovery()]))
      .digest("hex");
    const conversation = discovery();
    const ids = new Set(available.map(({ id }) => id));
    const active = new Set<string>();
    const reads: Array<AiSkillRead | null> = [];

    const addRead = async (call: AiSkillRead | undefined, id: string, args: string) => {
      signal.throwIfAborted();
      const permitted =
        call &&
        ids.has(call.skillId) &&
        (active.has(call.skillId) || (call.path === AI_SKILL_ENTRY && call.offset === 0));
      const file = permitted
        ? await this.library.readEnabled(call.skillId, call.path).catch((cause: unknown) => {
            if (isDomainError(cause) && cause.code === "AI_SKILL_NOT_FOUND") return null;
            throw cause;
          })
        : null;
      if (!file || !call) {
        conversation.push(
          ...toolMessages(id, args, { error: "技能未启用、路径不可读，或需先读取 SKILL.md。" }),
        );
        return false;
      }
      const characters = Array.from(
        file.text.slice(call.offset, call.offset + FILE_WINDOW_CHARACTERS),
      );
      let length = characters.length;
      let resources = file.resources?.slice(0, 32);
      const response = () => {
        const text = characters.slice(0, length).join("");
        const end = call.offset + text.length;
        return toolMessages(id, args, {
          name: file.name,
          path: call.path,
          text,
          ...(resources?.length ? { resources } : {}),
          nextOffset: end < file.text.length ? end : null,
        });
      };
      if (!fits([...conversation, ...response()])) resources = undefined;
      while (length > 0 && !fits([...conversation, ...response()])) length = Math.floor(length / 2);
      if (!length && file.text.length > call.offset) {
        conversation.push(
          ...toolMessages(id, args, { error: "本次模型上下文不足以继续读取技能正文。" }),
        );
        return false;
      }
      conversation.push(...response());
      active.add(call.skillId);
      return true;
    };

    for (const [index, call] of (await this.previousReads(jobId, requestKey)).entries()) {
      const loaded = await addRead(call ?? undefined, "skill-" + index, JSON.stringify(call ?? {}));
      reads.push(loaded ? call : null);
    }
    for (let round = reads.length; round < AI_SKILL_MAX_READS && fits(conversation, 512); round++) {
      const answer = await infer(conversation, [tool, skillTool]);
      const [call] = answer.tool_calls ?? [];
      if (answer.tool_calls?.length !== 1 || call?.function.name !== skillTool.function.name) {
        await this.clear(jobId, requestKey);
        return answer;
      }
      const selection = parseRead(call.function.arguments);
      const args = JSON.stringify(selection ?? {});
      const loaded = await addRead(selection, "skill-" + round, args);
      reads.push(loaded ? (selection ?? null) : null);
      await this.remember(jobId, requestKey, reads);
    }
    const answer = await infer(fits(conversation) ? conversation : discovery(), [tool]);
    await this.clear(jobId, requestKey);
    return answer;
  }

  private async previousReads(jobId: string, key: string) {
    try {
      const raw = await this.cache.get(NAMESPACE, jobId, CACHE_VERSION, key);
      return raw ? aiSkillReadHistorySchema.parse(JSON.parse(raw)) : [];
    } catch (error) {
      this.report(error);
      return [];
    }
  }

  private async remember(jobId: string, key: string, reads: Array<AiSkillRead | null>) {
    // Persist only read coordinates so a deferred request can resume without repeating a model call.
    await this.cache
      .set({
        namespace: NAMESPACE,
        tenantId: jobId,
        schemaVersion: CACHE_VERSION,
        key,
        value: JSON.stringify(reads),
        ttlMs: 10 * 60_000,
      })
      .catch(this.report);
  }

  private clear(jobId: string, key: string) {
    return this.cache.delete(NAMESPACE, jobId, CACHE_VERSION, key).catch(this.report);
  }
}
