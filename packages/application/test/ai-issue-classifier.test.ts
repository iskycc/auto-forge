import {
  AI_ISSUE_SUBJECT_LIMIT,
  AI_SEMANTIC_CLASSIFICATION_STRATEGY,
  aiModelConfigurationSchema,
} from "@autoforge/contracts";
import { expect, it, vi } from "vitest";
import type {
  AiEvidencePort,
  AiStackScope,
  AiGroupWork,
  AiIssueBatchWork,
  AiIssueCandidate,
  AiIssueClassificationRepository,
  AiIssueSynthesis,
} from "../src";
import { AiIssueClassifier, estimateAiIssueTokens } from "../src/ai-issue-classifier";
import {
  AI_SAME_SCOPE_RECALL_BONUS,
  stackRecallFeatures,
  stackRecallText,
} from "../src/ai-stack-recall";

it("recalls failures with different inputs while keeping outcome evidence available", () => {
  const stack = (name: string, day: string) =>
    `java.lang.AssertionError: profile publication did not finish; subject="${name}", inputDay="${day}", status=504`;
  const [first, second] = [stack("许星", "2026-12-01"), stack("杜月", "2026-12-02")];
  const features = stackRecallFeatures(first!, []);
  expect(
    features.filter((feature) => stackRecallFeatures(second!, []).includes(feature)).length,
  ).toBeGreaterThanOrEqual(2);
  expect(first).toContain("status=504");
  const normalized = stackRecallText(first!, [
    { subject: "许星", inputDay: "2026-12-01", status: 504 },
  ]);
  expect(normalized).toContain("subject=<input>, inputDay=<input>, status=504");
  expect(stackRecallText(first!, [{ subject: "other" }])).toBe(first);
  expect(stackRecallFeatures("TestNG exit code:1", [])).toEqual([]);
});

function issueRepository(
  overrides: Partial<AiIssueClassificationRepository>,
): AiIssueClassificationRepository {
  return {
    semantic: { pending: vi.fn(), matches: vi.fn(), savePage: vi.fn(), fallback: vi.fn() },
    claimBatch: vi.fn(),
    advanceBatch: vi.fn(),
    stacks: vi.fn(),
    saveInitialClassification: vi.fn(),
    deferBatch: vi.fn(),
    categories: vi.fn(),
    saveRefinement: vi.fn(),
    assignCategory: vi.fn(),
    skipMember: vi.fn(),
    releaseSmallCategories: vi.fn(),
    nextSynthesis: vi.fn(),
    synthesisFindings: vi.fn(),
    saveSynthesis: vi.fn(),
    ...overrides,
  };
}

function evidenceRepository(stackLine?: string, scope?: AiStackScope): AiEvidencePort {
  return {
    collect: vi.fn(),
    read: async () => ({
      version: 1,
      executionRunId: "run",
      attemptId: "attempt",
      signature: "stack",
      stdoutComplete: true,
      limitations: [],
      parts: [{ id: "stdout-1", objectKey: "stdout", sizeBytes: 32 }],
      ...(stackLine ? { stackLine } : {}),
      ...(scope ? { stackContext: { scope, frames: [] } } : {}),
    }),
    part: async () => "待复核的业务日志",
  };
}

it("requires concrete evidence from both sides before merging stacks from the same package", async () => {
  const work: AiIssueBatchWork = {
    jobId: "job",
    batchId: "batch",
    projectId: "project",
    requestedBy: "actor",
    leaseToken: "worker",
    phase: "classify",
    strategy: AI_SEMANTIC_CLASSIFICATION_STRATEGY,
    cursor: "",
    attempts: 0,
  };
  const save = vi.fn();
  const issues = issueRepository({
    semantic: {
      pending: async () => [{ signature: "current", memberCount: 2, evidenceKeys: ["current"] }],
      matches: async () => [{ signature: "earlier", memberCount: 3, evidenceKeys: ["earlier"] }],
      savePage: save,
      fallback: vi.fn(),
    },
  });
  const observed = "发布对象等待依赖响应超时";
  let diagnosticEvidence: { current: string; candidate: string } | null = null;
  let evidenceReferences = ["s1-1", "g2-1"];
  const classifier = new AiIssueClassifier(
    { issues, groupMembers: vi.fn() },
    evidenceRepository(observed, { kind: "package", value: "example" }),
    aiModelConfigurationSchema.parse({ baseUrl: "http://model/v1", modelId: "test" }),
    async (_messages, tool) => ({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "verdict",
          type: "function",
          function: {
            name: tool.function.name,
            arguments: JSON.stringify({
              decisions: [
                {
                  stackId: "s1",
                  decision: "same",
                  candidateId: "g1",
                  summary: "依赖等待超时",
                  evidenceReferences,
                  diagnosticEvidence,
                },
              ],
            }),
          },
        },
      ],
    }),
    () => "2026-12-02T00:00:00Z",
  );
  const signal = new AbortController().signal;
  await expect(classifier.classifySemanticStack(work, signal)).rejects.toThrow("两侧证据");
  expect(save).not.toHaveBeenCalled();
  evidenceReferences = ["s1-1", "g1-1"];
  await classifier.classifySemanticStack(work, signal);
  expect(save).toHaveBeenLastCalledWith(
    work,
    [expect.objectContaining({ signature: "current", groupSignature: "current" })],
    expect.any(String),
  );
  diagnosticEvidence = { current: observed, candidate: observed };
  await classifier.classifySemanticStack(work, signal);
  expect(save).toHaveBeenLastCalledWith(
    work,
    [
      expect.objectContaining({
        signature: "current",
        groupSignature: "earlier",
        summary: "依赖等待超时",
      }),
    ],
    expect.any(String),
  );
});

it.each(["package", "srId"] as const)(
  "prioritizes the same %s on the page and checks the quoted cross-scope evidence",
  async (kind) => {
    const samples = evidenceRepository("业务提交未收到响应后发生等待超时");
    const excerpt = "队列确认事件丢失，事务等待结束";
    const read = samples.read.bind(samples);
    const evidence = {
      ...samples,
      read: async (key: string) => ({
        ...(await read(key)),
        stackContext: {
          frames: [],
          excerpt,
          scope: { kind, value: key === "other" ? "other" : "same" } satisfies AiStackScope,
        },
      }),
    };
    const save = vi.fn();
    const issues = issueRepository({
      semantic: {
        pending: async () =>
          ["other", "first", "next"].map((signature) => ({
            signature,
            memberCount: 1,
            evidenceKeys: [signature],
          })),
        matches: async () => [],
        savePage: save,
        fallback: vi.fn(),
      },
    });
    const classifier = new AiIssueClassifier(
      { issues, groupMembers: vi.fn() },
      evidence,
      aiModelConfigurationSchema.parse({ baseUrl: "http://model/v1", modelId: "test" }),
      async (messages, tool) => {
        const payload = JSON.parse(messages.find(({ role }) => role === "tool")!.content!);
        expect(payload.comparisons).toEqual([
          { stackId: "s2", candidateIds: ["s1"] },
          { stackId: "s3", candidateIds: ["s2", "s1"] },
        ]);
        return {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "verdict",
              type: "function",
              function: {
                name: tool.function.name,
                arguments: JSON.stringify({
                  decisions: [
                    {
                      stackId: "s2",
                      decision: "same",
                      candidateId: "s1",
                      summary: "不充分",
                      evidenceReferences: ["s2-1", "s1-1"],
                      diagnosticEvidence: { current: excerpt, candidate: "未经日志证明的猜测" },
                    },
                    {
                      stackId: "s3",
                      decision: "same",
                      candidateId: "s1",
                      summary: "共同事件缺失",
                      evidenceReferences: ["s3-1", "s1-1"],
                      diagnosticEvidence: { current: excerpt, candidate: excerpt },
                    },
                  ],
                }),
              },
            },
          ],
        };
      },
      () => "2026-12-04T00:00:00Z",
    );
    await classifier.classifySemanticStack(
      {
        jobId: "job",
        batchId: "batch",
        projectId: "project",
        requestedBy: "actor",
        leaseToken: "worker",
        phase: "classify",
        cursor: "",
        attempts: 0,
      },
      new AbortController().signal,
    );
    expect(
      save.mock.calls[0]![1].map(
        ({ groupSignature }: { groupSignature: string }) => groupSignature,
      ),
    ).toEqual(["other", "first", "other"]);
  },
);

it("classifies 200 distinct stacks in 17 model requests with the default token budget", async () => {
  const work: AiIssueBatchWork = {
    jobId: "job",
    batchId: "batch",
    projectId: "project",
    requestedBy: "actor",
    leaseToken: "lease",
    phase: "classify",
    strategy: "stack_context_v4",
    cursor: "",
    attempts: 0,
  };
  const remaining = Array.from({ length: 200 }, (_, index) => ({
    signature: `stack-${index}`,
    memberCount: 1,
    evidenceKeys: [`case-${index}`],
  }));
  const matches: AiIssueClassificationRepository["semantic"]["matches"] = async (
    _work,
    features,
  ) => [
    {
      signature: "known",
      memberCount: 5,
      evidenceKeys: ["known"],
      score: features.length + AI_SAME_SCOPE_RECALL_BONUS,
    },
  ];
  const issues = issueRepository({
    semantic: {
      pending: async (_work, limit) => remaining.slice(0, limit),
      matches,
      savePage: async (_work, decisions) => {
        remaining.splice(0, decisions.length);
      },
      fallback: vi.fn(),
    },
  });
  const complete = vi.fn(async (messages, tool) => {
    const payload = JSON.parse(
      messages.find((message: { role: string }) => message.role === "tool").content,
    );
    const known = payload.stacks.find((stack: { stackId: string }) => stack.stackId === "g1");
    const verdict = {
      decisions: payload.comparisons.map(({ stackId }: { stackId: string }) => ({
        stackId,
        decision: "same",
        candidateId: "g1",
        summary: "依赖配置失败",
        evidenceReferences: [`${stackId}-1`, known.samples[0].evidenceId],
      })),
    };
    return {
      role: "assistant" as const,
      content: null,
      tool_calls: [
        {
          id: "reply",
          type: "function" as const,
          function: { name: tool.function.name, arguments: JSON.stringify(verdict) },
        },
      ],
    };
  });
  const classifier = new AiIssueClassifier(
    { issues, groupMembers: vi.fn() },
    evidenceRepository("依赖配置检查失败，同一组件拒绝请求", {
      kind: "package",
      value: "com.acme.payments",
    }),
    aiModelConfigurationSchema.parse({ baseUrl: "http://model/v1", modelId: "test" }),
    complete,
    () => "2026-12-03T00:00:00Z",
  );
  const signal = new AbortController().signal;
  for (let index = 0; remaining.length && index < 200; index++)
    await classifier.classifySemanticStack(work, signal);
  expect(remaining).toHaveLength(0);
  expect(complete).toHaveBeenCalledTimes(17);
});

it("leaves a chained match pending so it is compared against the retained representative", async () => {
  const work: AiIssueBatchWork = {
    jobId: "job",
    batchId: "batch",
    projectId: "project",
    requestedBy: "actor",
    leaseToken: "lease",
    phase: "classify",
    strategy: "stack_context_v4",
    cursor: "",
    attempts: 0,
  };
  const save = vi.fn();
  const issues = issueRepository({
    semantic: {
      pending: async () =>
        ["first", "second", "third"].map((signature) => ({
          signature,
          memberCount: 1,
          evidenceKeys: [signature],
        })),
      matches: async () => [],
      savePage: save,
      fallback: vi.fn(),
    },
  });
  const classifier = new AiIssueClassifier(
    { issues, groupMembers: vi.fn() },
    evidenceRepository("依赖配置检查失败，同一组件拒绝请求"),
    aiModelConfigurationSchema.parse({ baseUrl: "http://model/v1", modelId: "test" }),
    async (_messages, tool) => ({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "reply",
          type: "function",
          function: {
            name: tool.function.name,
            arguments: JSON.stringify({
              decisions: [
                ["s2", "s1"],
                ["s3", "s2"],
              ].map(([stackId, candidateId]) => ({
                stackId,
                candidateId,
                decision: "same",
                summary: "依赖配置失败",
                evidenceReferences: [`${stackId}-1`, `${candidateId}-1`],
              })),
            }),
          },
        },
      ],
    }),
    () => "2026-12-03T00:00:00Z",
  );
  await classifier.classifySemanticStack(work, new AbortController().signal);
  expect(save).toHaveBeenCalledWith(
    work,
    [
      expect.objectContaining({ signature: "first", groupSignature: "first" }),
      expect.objectContaining({ signature: "second", groupSignature: "first" }),
    ],
    expect.any(String),
  );
});

it("carries an existing match across candidate pages and preserves its conclusion", async () => {
  const conclusion = {
    recommendation: "business_issue_likely" as const,
    reason: "已有类别的证据同时解释了所有成员。",
    evidence: "业务接口没有返回结果。",
    evidenceReferences: ["stdout-1"],
  };
  const candidates: AiIssueCandidate[] = Array.from({ length: 27 }, (_, index) => ({
    id: `cause-${String(index).padStart(2, "0")}`,
    summary: `原因 ${index}`,
    conclusion,
  }));
  const work: AiGroupWork = {
    id: "group",
    jobId: "job",
    batchId: "batch",
    projectId: "project",
    requestedBy: "actor",
    leaseToken: "worker-1",
    cursor: "",
    signature: "stack",
    conclusion: null,
    attempts: 0,
    processed: 27,
    memberCount: 28,
  };
  const issues = issueRepository({
    categories: async (_work, after, limit) =>
      candidates.filter(({ id }) => id > after).slice(0, limit),
    saveRefinement: vi.fn(async (_work, progress) => {
      work.refinement = progress.state;
    }),
  });
  const comparisons: string[][] = [];
  const classifier = new AiIssueClassifier(
    {
      issues,
      groupMembers: async () => [
        {
          id: "member",
          displayName: "用例",
          conclusion: null,
          reason: null,
          evidenceKey: "evidence",
        },
      ],
    },
    evidenceRepository(),
    aiModelConfigurationSchema.parse({ baseUrl: "http://model/v1", modelId: "test" }),
    async (messages, tool) => {
      const { existingCategories } = JSON.parse(
        messages.find(({ role }) => role === "user")!.content!,
      );
      comparisons.push(existingCategories.map(({ summary }: { summary: string }) => summary));
      return {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "verdict",
            type: "function",
            function: {
              name: tool.function.name,
              arguments: JSON.stringify({
                categoryId: "1",
                useExistingConclusion: true,
                summary: "本用例临时简述",
                conclusion: { ...conclusion, reason: "本用例临时原因" },
              }),
            },
          },
        ],
      };
    },
    () => "2026-11-25T00:00:00Z",
  );
  const signal = new AbortController().signal;
  await classifier.refineMember(work, signal);
  expect(issues.assignCategory).not.toHaveBeenCalled();
  expect(work.refinement?.afterCategory).toBe("cause-23");
  expect(work.refinement?.preferred).toEqual(candidates[0]);
  const resumedWork = { ...work, leaseToken: "worker-2" };
  await classifier.refineMember(resumedWork, signal);
  expect(comparisons).toEqual([
    candidates.slice(0, 24).map(({ summary }) => summary),
    ["原因 0", "原因 24", "原因 25", "原因 26"],
  ]);
  expect(issues.assignCategory).toHaveBeenCalledWith(
    resumedWork,
    "member",
    candidates[0],
    expect.any(String),
    expect.objectContaining({ reason: "本用例临时原因" }),
  );
});

it("reuses a category only after verifying the current stdout and the representative quote", async () => {
  const observed = "名称校验通过后写入确认事件超时";
  const candidate = {
    id: "issue-1",
    summary: "写入确认超时",
    representativeQuote: "确认事件写入事务超出期限",
    conclusion: {
      recommendation: "rerun_likely" as const,
      reason: "写入确认事件的事务超出期限。",
      evidence: "发布未收到持久化回执。",
      evidenceReferences: ["stdout-1"],
    },
  };
  const work: AiGroupWork = {
    strategy: AI_SEMANTIC_CLASSIFICATION_STRATEGY,
    id: "group",
    jobId: "job",
    batchId: "batch",
    projectId: "project",
    requestedBy: "actor",
    leaseToken: "worker",
    cursor: "",
    signature: "shared-stack",
    conclusion: null,
    attempts: 0,
    processed: 1,
    memberCount: 3,
  };
  const issues = issueRepository({
    categories: async () => [candidate],
    saveRefinement: vi.fn(async (_work, progress) => {
      work.refinement = progress.state;
      work.partCursor = progress.partCursor;
    }),
  });
  const evidence = evidenceRepository();
  const conclusion = { ...candidate.conclusion, evidenceReferences: ["stdout-2"] };
  let decision = {
    categoryId: "1" as string | null,
    useExistingConclusion: true,
    summary: candidate.summary,
    conclusion,
    diagnosticQuote: candidate.representativeQuote,
    representativeQuote: candidate.representativeQuote as string | null,
  };
  const classifier = new AiIssueClassifier(
    {
      issues,
      groupMembers: async () => [
        { id: "member", displayName: "用例", conclusion: null, reason: null, evidenceKey: "log" },
      ],
    },
    {
      ...evidence,
      read: async (key) => ({
        ...(await evidence.read(key)),
        parts: [
          { id: "stdout-1", objectKey: "first", sizeBytes: 50 },
          { id: "stdout-2", objectKey: "last", sizeBytes: 50 },
        ],
      }),
      part: async (part) => (part.id === "stdout-1" ? observed : "断言不一致"),
    },
    aiModelConfigurationSchema.parse({ baseUrl: "http://model/v1", modelId: "test" }),
    async (messages, tool) => {
      const { stage, diagnosticQuote, existingCategories } = JSON.parse(
        messages.find(({ role }) => role === "user")!.content!,
      );
      const draft = stage === "read_issue_member";
      if (!draft) {
        expect(diagnosticQuote).toBe(observed);
        expect(existingCategories[0].representativeQuote).toBe(candidate.representativeQuote);
      }
      return {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "verdict",
            type: "function",
            function: {
              name: tool.function.name,
              arguments: JSON.stringify(
                draft
                  ? {
                      conclusion: candidate.conclusion,
                      affectedSubjects: [],
                      diagnosticQuote: observed,
                    }
                  : decision,
              ),
            },
          },
        ],
      };
    },
    () => "2026-12-06T00:00:00Z",
  );
  const signal = new AbortController().signal;
  await classifier.refineMember(work, signal);
  expect(issues.assignCategory).not.toHaveBeenCalled();
  await classifier.refineMember(work, signal);
  expect(issues.assignCategory).not.toHaveBeenCalled();
  expect(issues.skipMember).toHaveBeenCalledOnce();
  decision = { ...decision, diagnosticQuote: observed, representativeQuote: "未提供的诊断事实" };
  await classifier.refineMember(work, signal);
  expect(issues.assignCategory).not.toHaveBeenCalled();
  expect(issues.skipMember).toHaveBeenCalledTimes(2);
  decision = { ...decision, representativeQuote: candidate.representativeQuote };
  await classifier.refineMember(work, signal);
  expect(issues.assignCategory).toHaveBeenLastCalledWith(
    work,
    "member",
    candidate,
    expect.any(String),
    { ...conclusion, diagnosticQuote: observed },
  );
  decision = {
    ...decision,
    categoryId: null,
    useExistingConclusion: false,
    representativeQuote: null,
  };
  await classifier.refineMember(work, signal);
  expect(issues.assignCategory).toHaveBeenLastCalledWith(
    work,
    "member",
    expect.objectContaining({ id: "group:member" }),
    expect.any(String),
    { ...conclusion, diagnosticQuote: observed },
  );
});

it("keeps useful initial classification evidence under a smaller configured budget", async () => {
  const stack = "异常堆栈🚧".repeat(600);
  const configuration = aiModelConfigurationSchema.parse({
    baseUrl: "http://model/v1",
    modelId: "test",
    contextTokens: 8192,
    outputTokens: 512,
  });
  const issues = issueRepository({
    stacks: async () => [{ id: "stack", memberCount: 5, evidenceKey: "evidence" }],
  });
  const classifier = new AiIssueClassifier(
    { issues, groupMembers: vi.fn() },
    evidenceRepository(stack),
    configuration,
    async (messages, tool) => {
      expect(estimateAiIssueTokens(messages, configuration)).toBeLessThanOrEqual(8192);
      const payload = JSON.parse(messages.find(({ role }) => role === "tool")!.content!);
      expect(payload.stacks).toHaveLength(1);
      expect(payload.stacks[0]).toMatchObject({ count: 5, shortened: true });
      const excerpt: string = payload.stacks[0].stack;
      expect(excerpt.length).toBeGreaterThan(800);
      expect(excerpt.length).toBeLessThan(stack.length);
      expect(stack.startsWith(excerpt)).toBe(true);
      expect(Array.from(excerpt).at(-1)).not.toMatch(/[\uD800-\uDFFF]/u);
      return {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "verdict",
            type: "function",
            function: {
              name: tool.function.name,
              arguments: JSON.stringify({ categories: [{ stackId: "1", summary: "暂定异常" }] }),
            },
          },
        ],
      };
    },
    () => "2026-11-25T00:00:00Z",
  );
  const work = {
    jobId: "job",
    batchId: "batch",
    projectId: "project",
    requestedBy: "actor",
    leaseToken: "worker",
    phase: "classify" as const,
    cursor: "",
    attempts: 0,
  };
  await classifier.classifyStacks(work, new AbortController().signal);
  expect(issues.saveInitialClassification).toHaveBeenCalledWith(
    work,
    [{ id: "stack", summary: "暂定异常" }],
    expect.any(String),
  );
});

it("rejects a scope copied from another case and bounds verified scope while keeping the shared conclusion", async () => {
  const subjects = Array.from(
    { length: AI_ISSUE_SUBJECT_LIMIT },
    (_, index) => `目标队列-${index}`,
  );
  const candidate: AiIssueCandidate = {
    id: "shared-issue",
    summary: "依赖连接超时",
    conclusion: {
      recommendation: "rerun_likely",
      reason: "共享依赖连接耗时超过等待时限。",
      evidence: "日志记录 ConnectionTimeout。",
      evidenceReferences: ["stdout-1"],
    },
    scope: { subjects, hasMore: false },
  };
  const work: AiGroupWork = {
    id: "group",
    jobId: "job",
    batchId: "batch",
    projectId: "project",
    requestedBy: "actor",
    leaseToken: "worker-1",
    cursor: "",
    signature: "stack",
    conclusion: null,
    attempts: 0,
    processed: 8,
    memberCount: 9,
  };
  const issues = issueRepository({ categories: async () => [candidate] });
  let observed = subjects[0]!;
  const classifier = new AiIssueClassifier(
    {
      issues,
      groupMembers: async () => [
        { id: "member", displayName: "用例", conclusion: null, reason: null, evidenceKey: "log" },
      ],
    },
    { ...evidenceRepository(), part: async () => "NightlySync 依赖连接失败 ConnectionTimeout" },
    aiModelConfigurationSchema.parse({ baseUrl: "http://model/v1", modelId: "test" }),
    async (_messages, tool) => ({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "scope-verdict",
          type: "function",
          function: {
            name: tool.function.name,
            arguments: JSON.stringify({
              categoryId: "1",
              useExistingConclusion: true,
              summary: candidate.summary,
              conclusion: candidate.conclusion,
              affectedSubjects: [observed],
            }),
          },
        },
      ],
    }),
    () => "2026-11-25T00:00:00Z",
  );
  const signal = new AbortController().signal;
  await expect(classifier.refineMember(work, signal)).rejects.toThrow("须原样引用本用例");
  expect(issues.assignCategory).not.toHaveBeenCalled();
  observed = "NightlySync";
  await classifier.refineMember(work, signal);
  expect(issues.assignCategory).toHaveBeenCalledWith(
    work,
    "member",
    { ...candidate, scope: { subjects, hasMore: true } },
    expect.any(String),
    candidate.conclusion,
  );
});

it("combines every member finding across synthesis checkpoints before completing the category", async () => {
  const conclusion = {
    recommendation: "rerun_likely" as const,
    reason: "共享服务连接超时。",
    evidence: "观测到重复的连接错误。",
    evidenceReferences: ["stdout-1"],
  };
  let category: AiIssueSynthesis = {
    id: "issue",
    summary: "连接故障",
    conclusion,
    memberCount: 26,
    memberCursor: "",
  };
  const memberFindings = Array.from({ length: category.memberCount }, (_, index) => ({
    id: String(index).padStart(2, "0"),
    conclusion: index < 24 ? conclusion : { ...conclusion, evidence: "后续成员还记录重连失败。" },
  }));
  const saveSynthesis = vi.fn<AiIssueClassificationRepository["saveSynthesis"]>(
    async (_work, _now, progress) => {
      if (progress) category = { ...progress.category, memberCursor: progress.memberCursor };
    },
  );
  const issues = issueRepository({
    nextSynthesis: async () => category,
    synthesisFindings: async ({ memberCursor }, limit) =>
      memberFindings.filter(({ id }) => id > memberCursor).slice(0, limit),
    saveSynthesis,
  });
  const work: AiGroupWork = {
    id: "group",
    jobId: "job",
    batchId: "batch",
    projectId: "project",
    requestedBy: "actor",
    leaseToken: "worker-1",
    cursor: "",
    signature: "stack",
    conclusion: null,
    attempts: 0,
    processed: 26,
    memberCount: 26,
    synthesisAfter: "",
  };
  const counts: number[] = [];
  const classifier = new AiIssueClassifier(
    { issues, groupMembers: vi.fn() },
    evidenceRepository(),
    aiModelConfigurationSchema.parse({ baseUrl: "http://model/v1", modelId: "test" }),
    async (messages, tool) => {
      expect(tool.function.name).toBe("summarize_ai_issue");
      const payload = JSON.parse(messages.find(({ role }) => role === "tool")!.content!);
      counts.push(payload.findings[0].count);
      if (counts.length === 1) expect(payload.previousSynthesis).toBeNull();
      else {
        expect(payload.previousSynthesis.reason).toBe(conclusion.reason);
        expect(payload.findings[0].evidence).toBe("后续成员还记录重连失败。");
      }
      return {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "synthesis",
            type: "function",
            function: {
              name: tool.function.name,
              arguments: JSON.stringify({
                summary: category.summary,
                conclusion: {
                  ...conclusion,
                  evidenceReferences: [payload.evidenceId],
                  evidence: payload.findings[0].evidence,
                },
              }),
            },
          },
        ],
      };
    },
    () => "2026-11-25T00:00:00Z",
  );
  const signal = new AbortController().signal;
  await classifier.synthesizeCategory(work, signal);
  await classifier.synthesizeCategory({ ...work, leaseToken: "worker-2" }, signal);
  expect(counts).toEqual([24, 2]);
  expect(
    saveSynthesis.mock.calls.map(([, , progress]) => [progress?.memberCursor, progress?.complete]),
  ).toEqual([
    ["23", false],
    ["25", true],
  ]);
});
