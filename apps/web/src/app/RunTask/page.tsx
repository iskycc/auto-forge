import type { Metadata } from "next";
import { z } from "zod";
import { PublicTaskPage } from "@/components/public-task-page";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "任务公开执行",
  robots: { index: false, follow: false },
};

export default async function LegacyPublicTaskPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = z
    .object({ SuiteId: z.string().min(1).max(128), PublisherId: z.string().min(1).max(128) })
    .safeParse(await searchParams);
  return (
    <PublicTaskPage
      target={
        query.success
          ? { kind: "legacy", suiteId: query.data.SuiteId, publisherId: query.data.PublisherId }
          : null
      }
    />
  );
}
