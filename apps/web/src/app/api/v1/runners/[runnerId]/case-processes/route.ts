import { NextResponse } from "next/server";
import { authorizeRunnerRead, authorizedProjectScope, requestId } from "@/lib/auth";
import { apiErrorResponse } from "@/lib/api-response";
import { getPlatformServices } from "@/lib/services";

export async function GET(request: Request, context: { params: Promise<{ runnerId: string }> }) {
  const currentRequestId = requestId(request);
  try {
    const identity = await authorizeRunnerRead(request);
    const projectId = new URL(request.url).searchParams.get("projectId") ?? undefined;
    const runners = authorizedProjectScope(identity, "runner.read", projectId);
    const executions = authorizedProjectScope(identity, "run.read", projectId);
    const visibleProjects =
      runners && executions
        ? executions.filter((id) => runners.includes(id))
        : (runners ?? executions);
    const { runnerId } = await context.params;
    const services = await getPlatformServices();
    const runner = await services.runnerControl.get(runnerId);
    return NextResponse.json(await services.runnerCaseProcesses.read(runner, visibleProjects), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return apiErrorResponse(error, currentRequestId);
  }
}
