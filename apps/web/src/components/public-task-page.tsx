import { Result } from "antd";
import { isDomainError } from "@autoforge/domain";
import { currentIdentity } from "@/lib/auth";
import { getPlatformServices } from "@/lib/services";
import { ColorModeToggle } from "./color-mode-toggle";
import { PublicSuiteExecution } from "./public-suite-execution";

type PublicTaskTarget =
  | { kind: "legacy"; suiteId: string; publisherId: string }
  | { kind: "alias"; projectId: string; suffix: string };

export async function PublicTaskPage({ target }: { target: PublicTaskTarget | null }) {
  if (!target) return <InvalidLink />;
  const services = await getPlatformServices();
  const executions = services.publicSuiteExecutions;
  const requested =
    target.kind === "alias"
      ? executions.readAlias(target.projectId, target.suffix)
      : executions.read(target.suiteId, target.publisherId);
  const view = await requested.catch((cause: unknown) => {
    if (
      isDomainError(cause) &&
      (cause.code === "PUBLIC_SUITE_LINK_NOT_FOUND" ||
        cause.code === "PUBLIC_SUITE_ALIAS_REVISION_CONFLICT")
    )
      return null;
    throw cause;
  });
  if (!view) return <InvalidLink />;
  const identity = await currentIdentity();
  return (
    <PublicSuiteExecution
      key={`${view.suiteId}:${view.publisher.id}:${view.alias?.revision ?? 0}`}
      initial={view}
      currentUserId={identity?.user.id ?? null}
      baseUrl={services.configurationStore.read().web.publicBaseUrl}
    />
  );
}

function InvalidLink() {
  return (
    <main className="grid min-h-screen place-items-center bg-background p-8">
      <Result
        status="warning"
        title="公开执行链接不可用"
        subTitle="请刷新页面，或联系任务维护人确认链接的绑定和分享状态。"
        extra={<ColorModeToggle />}
      />
    </main>
  );
}
