import type { PublicDdtCaseContext } from "@/lib/ddt-public-api";
import { ddtPublicApiPath, ddtPublicCaseViewUrl } from "@/lib/ddt-public-url";

export async function GET(_request: Request, context: PublicDdtCaseContext) {
  const { caseId, ...scope } = await context.params;
  return new Response(null, {
    status: 307,
    headers: {
      Location: ddtPublicCaseViewUrl(ddtPublicApiPath(scope), caseId),
      "Cache-Control": "no-store",
    },
  });
}
