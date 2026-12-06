import { aiModelConfigurationSchema } from "@autoforge/contracts";
import { expect, it, vi } from "vitest";
import { AiSkillRuntime, type AiModelMessage, type AiToolDefinition } from "../src";

function cacheFixture() {
  const entries = new Map<string, string>();
  return {
    get: async (_namespace: string, _job: string, _version: number, key: string) =>
      entries.get(key) ?? null,
    set: async ({ key, value }: { key: string; value: string }) => {
      entries.set(key, value);
    },
    delete: async (_namespace: string, _job: string, _version: number, key: string) => {
      entries.delete(key);
    },
    close: async () => {
      entries.clear();
    },
  };
}

const skillId = "e1bc7d4a-319b-4028-aa78-e0b8ecbf5cb4";
const tool: AiToolDefinition = {
  type: "function",
  function: { name: "submit_ai_conclusion", description: "", parameters: {}, strict: true },
};
const input = {
  jobId: "job",
  configuration: aiModelConfigurationSchema.parse({
    baseUrl: "http://example/v1",
    modelId: "model",
  }),
  messages: [{ role: "system", content: "Use the assigned logs." }] satisfies AiModelMessage[],
  tool,
  signal: new AbortController().signal,
};
const read = (path: string): AiModelMessage => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: "read-1",
      type: "function",
      function: {
        name: "read_ai_skill",
        arguments: JSON.stringify({ skillId, path, offset: 0 }),
      },
    },
  ],
});
const verdict = { role: "assistant", content: null } satisfies AiModelMessage;

it("loads instructions and referenced files on demand and resumes after the next request is deferred", async () => {
  const library = {
    enabled: async () => [
      { id: skillId, name: "diagnostics", description: "Inspect execution outcomes" },
    ],
    readEnabled: vi.fn(async (_id, path: string) => ({
      name: "diagnostics",
      text: path === "SKILL.md" ? "SKILL-BODY" : "SUPPORTING-FILE",
      ...(path === "SKILL.md" ? { resources: ["references/details.md"] } : {}),
    })),
  };
  const cache = cacheFixture();
  const runtime = new AiSkillRuntime(library, cache, vi.fn());
  const infer = vi
    .fn()
    .mockImplementationOnce(async (messages, tools) => {
      expect(JSON.stringify(messages)).toContain("Inspect execution outcomes");
      expect(JSON.stringify(messages)).not.toContain("SKILL-BODY");
      expect(tools.map((item: AiToolDefinition) => item.function.name)).toEqual([
        "submit_ai_conclusion",
        "read_ai_skill",
      ]);
      return read("SKILL.md");
    })
    .mockRejectedValueOnce(new Error("rate limit"));
  await expect(runtime.complete(input, infer)).rejects.toThrow("rate limit");
  const resumed = new AiSkillRuntime(library, cache, vi.fn());
  await expect(
    resumed.complete(
      input,
      vi
        .fn()
        .mockImplementationOnce(async (messages) => {
          expect(JSON.stringify(messages)).toContain("SKILL-BODY");
          return read("references/details.md");
        })
        .mockImplementationOnce(async (messages) => {
          expect(JSON.stringify(messages)).toContain("SUPPORTING-FILE");
          return verdict;
        }),
    ),
  ).resolves.toEqual(verdict);
  expect(library.readEnabled.mock.calls).toEqual([
    [skillId, "SKILL.md"],
    [skillId, "SKILL.md"],
    [skillId, "references/details.md"],
  ]);
});

it("keeps disabled skills and unsanctioned paths out of the tool context", async () => {
  const readEnabled = vi.fn();
  const disabled = new AiSkillRuntime(
    { enabled: async () => [], readEnabled },
    cacheFixture(),
    vi.fn(),
  );
  const infer = vi.fn(async () => verdict);
  await disabled.complete(input, infer);
  expect(infer).toHaveBeenCalledWith(input.messages, [tool]);
  const runtime = new AiSkillRuntime(
    {
      enabled: async () => [{ id: skillId, name: "diagnostics", description: "" }],
      readEnabled,
    },
    cacheFixture(),
    vi.fn(),
  );
  const denied = vi
    .fn()
    .mockResolvedValueOnce(read("../outside"))
    .mockResolvedValueOnce(read("references/other.md"))
    .mockResolvedValueOnce(verdict);
  await runtime.complete(input, denied);
  expect(readEnabled).not.toHaveBeenCalled();
  expect(denied.mock.calls[2]?.[0].at(-1)?.content).toContain("需先读取 SKILL.md");
});
