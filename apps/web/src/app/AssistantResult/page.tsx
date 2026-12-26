import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { aiAgentIdSchema } from "@autoforge/contracts";
import { AiAgentResultPage } from "@/components/ai-agent-result-page";
import { aiAgentResultPath } from "@/lib/ai-agent-result-path";
import { currentIdentity } from "@/lib/auth";
import { passwordChangePath } from "@/lib/authentication-return-path";
import { getPlatformServices } from "@/lib/services";

export const metadata: Metadata = {
  title: "助手请求结果",
  robots: { index: false, follow: false },
};

export default async function AssistantResult({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const requestId = aiAgentIdSchema.safeParse((await searchParams).RequestId);
  if (!requestId.success) return <AiAgentResultPage initial="unavailable" />;
  const identity = await currentIdentity();
  if (!identity) return <AiAgentResultPage key="anonymous" initial="sign-in" />;
  if (identity.user.forcePasswordChange)
    redirect(passwordChangePath(aiAgentResultPath(requestId.data)));
  const services = await getPlatformServices();
  const result = await services.aiAgent.resultView(identity, requestId.data);
  const base = services.configurationStore.read().web.publicBaseUrl;
  return (
    <AiAgentResultPage
      key={identity.user.id + ":" + requestId.data}
      initial={result ?? "unavailable"}
      platformOrigin={base ? new URL(base).origin : undefined}
    />
  );
}
