import type { Metadata } from "next";
import { z } from "zod";
import { publicSuiteAliasSuffixSchema } from "@autoforge/contracts";
import { PublicTaskPage } from "@/components/public-task-page";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "任务公开执行",
  robots: { index: false, follow: false },
};

const targetSchema = z.object({
  projectId: z.string().min(1).max(128),
  suffix: publicSuiteAliasSuffixSchema,
});

export default async function AliasedPublicTaskPage({
  params,
}: {
  params: Promise<{ projectId: string; suffix: string }>;
}) {
  const target = targetSchema.safeParse(await params);
  return <PublicTaskPage target={target.success ? { kind: "alias", ...target.data } : null} />;
}
