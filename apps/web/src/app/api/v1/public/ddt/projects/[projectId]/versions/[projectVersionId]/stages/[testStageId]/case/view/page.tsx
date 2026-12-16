import type { Metadata } from "next";
import { ZodError } from "zod";
import { isDomainError } from "@autoforge/domain";
import { PublicDdtCaseUnavailable, PublicDdtCaseView } from "@/components/public-ddt-case-view";
import { getPublicDdtCaseData, type PublicDdtScopeContext } from "@/lib/ddt-public-api";
import { ddtPublicApiPath, ddtPublicCaseUrl } from "@/lib/ddt-public-url";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "DDT 用例查看",
  robots: { index: false, follow: false },
};

export default async function DdtQueryViewPage({
  params,
  searchParams,
}: PublicDdtScopeContext & { searchParams: Promise<{ caseId?: string | string[] }> }) {
  const [scope, { caseId }] = await Promise.all([params, searchParams]);
  if (typeof caseId !== "string") return <PublicDdtCaseUnavailable />;
  const data = await getPublicDdtCaseData(scope, caseId).catch((error: unknown) => {
    if (
      error instanceof ZodError ||
      (isDomainError(error) && error.code === "DDT_CASE_NOT_FOUND")
    ) {
      return undefined;
    }
    throw error;
  });
  if (!data) return <PublicDdtCaseUnavailable />;
  return (
    <PublicDdtCaseView
      key={caseId}
      caseId={caseId.trim()}
      data={data}
      jsonUrl={ddtPublicCaseUrl(ddtPublicApiPath(scope), caseId)}
    />
  );
}
