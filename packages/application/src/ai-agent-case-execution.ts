import {
  AI_AGENT_TARGET_CHOICE_LIMIT,
  versionCaseEnvironmentIpSchema,
  type AiAgentCaseRequest,
} from "@autoforge/contracts";
import {
  AuthorizationDeniedError,
  projectIdsForPermission,
  type AuthenticatedIdentity,
} from "@autoforge/domain";
import { aiAgentCaseLabel, aiAgentCasePath, type AiAgentCaseReads } from "./ai-agent-case-history";
import type { AiAgentCase, AiAgentRepository, AiAgentTransition } from "./ai-agent-ports";
import { aiAgentQueryAccess, aiAgentQueryReply } from "./ai-agent-query-result";

type CaseArguments = Omit<AiAgentCaseRequest, "intent">;
const fieldLabels = {
  project: "项目名",
  version: "版本号",
  stage: "测试阶段",
  caseReference: "完整类路径或 CaseID",
  caseType: "用例类型",
  environmentIp: "有效的执行环境 IP（IPv4 或 IPv6）",
} satisfies Record<keyof CaseArguments, string>;
const caseTypes = new Map<string, AiAgentCase["kind"]>([
  ["testng", "testng"],
  ["testng用例", "testng"],
  ["普通用例", "testng"],
  ["ddt", "standard"],
  ["ddt用例", "standard"],
  ["普通ddt", "standard"],
  ["普通ddt用例", "standard"],
  ["标准ddt", "standard"],
  ["标准ddt用例", "standard"],
  ["用户旅程", "journey"],
  ["用户旅程用例", "journey"],
  ["ddt用户旅程", "journey"],
  ["ddt用户旅程用例", "journey"],
]);

export async function planAiAgentCase(
  { requests, workspaceUrl }: Pick<AiAgentCaseReads, "requests" | "workspaceUrl">,
  actor: AuthenticatedIdentity,
  input: AiAgentCaseRequest,
  content: string,
  previous?: AiAgentCaseRequest,
): Promise<AiAgentTransition> {
  const permission = input.intent === "execute" ? "run.create" : "case.read";
  const projectIds = projectIdsForPermission(actor, permission);
  if (projectIds?.length === 0) throw new AuthorizationDeniedError(actor, permission);

  const { request, unverified } = bindCaseArguments(
    input,
    content,
    previous?.intent === input.intent ? previous : undefined,
  );
  const { caseReference, version, caseType, project, stage } = request;
  const environmentIp =
    input.intent === "execute"
      ? versionCaseEnvironmentIpSchema.safeParse(request.environmentIp)
      : null;
  const kind = caseType ? caseTypes.get(caseType.replace(/\s+/gu, "").toLowerCase()) : undefined;
  if (!version) unverified.add(fieldLabels.version);
  if (!caseReference) unverified.add(fieldLabels.caseReference);
  if (environmentIp?.success === false) {
    request.environmentIp = null;
    unverified.add(fieldLabels.environmentIp);
  }
  if (caseType && !kind) {
    request.caseType = null;
    unverified.add("用例类型（普通用例、DDT 或用户旅程）");
  }
  if (!version || !caseReference || environmentIp?.success === false || unverified.size)
    return clarifyCase(request, "请提供或确认" + [...unverified].join("、") + "。");

  const limit = AI_AGENT_TARGET_CHOICE_LIMIT + 1;
  const scope = { projectIds, project, version, stage, limit, activeScopeOnly: true };
  const matches = await matchCases(requests, scope, caseReference, kind);
  const match = matches[0];
  if (!match)
    return clarifyCase(
      request,
      "在可访问的有效版本和阶段中没有找到该用例。请核对版本号、完整类路径或 CaseID。",
    );
  if (matches.length > 1) {
    const shown = matches.slice(0, AI_AGENT_TARGET_CHOICE_LIMIT);
    return clarifyCase(
      request,
      [
        "找到多个用例，请补充项目、测试阶段或用例类型。",
        ...shown.map(aiAgentCaseLabel),
        ...(matches.length > shown.length ? ["还有其他匹配项。"] : []),
      ].join("\n"),
      shown.map(({ projectId }) => ({ projectId, permission })),
    );
  }
  if (!environmentIp)
    return aiAgentQueryReply([
      {
        text: aiAgentCaseLabel(match) + "\n" + workspaceUrl(aiAgentCasePath(match)),
        access: aiAgentQueryAccess(match.projectId, permission),
      },
    ]);
  return {
    phase: "action",
    action: {
      action: "start_case",
      projectId: match.projectId,
      projectVersionId: match.projectVersionId,
      testStageId: match.testStageId,
      targetId: match.id,
      environmentIp: environmentIp.data,
      ...(match.kind === "testng" ? {} : { ddt: { caseId: match.identifier, kind: match.kind } }),
    },
  };
}

async function matchCases(
  requests: Pick<AiAgentRepository, "cases">,
  scope: Omit<Parameters<AiAgentRepository["cases"]>[0], "target">,
  reference: string,
  kind?: AiAgentCase["kind"],
) {
  const [testng, ddt] = await Promise.all([
    !kind || kind === "testng"
      ? requests.cases({ ...scope, target: { className: reference } })
      : [],
    kind !== "testng" && reference.length <= 512
      ? requests.cases({ ...scope, target: { caseId: reference, caseKind: kind ?? null } })
      : [],
  ]);
  return [...testng, ...ddt];
}

function bindCaseArguments(
  input: AiAgentCaseRequest,
  content: string,
  previous?: AiAgentCaseRequest,
) {
  const request = { intent: input.intent } as AiAgentCaseRequest;
  const unverified = new Set<string>();
  for (const field of Object.keys(fieldLabels) as (keyof CaseArguments)[]) {
    const value = input[field];
    if (value === null || value === previous?.[field]) request[field] = previous?.[field] ?? null;
    else if (containsLiteral(content, value, field === "environmentIp")) request[field] = value;
    else {
      request[field] = null;
      unverified.add(fieldLabels[field]);
    }
  }
  return { request, unverified };
}

// Only ground tool arguments after the LLM has selected the operation.
function containsLiteral(content: string, value: string, ip: boolean) {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const token = value.includes(":") && ip ? "[\\w$:-]" : "[\\w$-]";
  return new RegExp("(?<![\\w.$-])" + escaped + "(?!" + token + "|\\.[\\w$])", "u").test(content);
}

function clarifyCase(
  request: AiAgentCaseRequest,
  content: string,
  access: NonNullable<AiAgentTransition["result"]>["access"] = [],
): AiAgentTransition {
  return {
    phase: "callback",
    result: { content, access, caseClarification: request },
    errorSummary: null,
  };
}
