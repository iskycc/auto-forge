"use client";

import { Pagination } from "antd";
import { useRouter } from "next/navigation";
import { useClientReadiness } from "./use-client-readiness";
import { inheritWorkspaceHref } from "@/lib/workspace-location";
import { useWorkspaceScope } from "../workspace-navigation";

/** Numbered navigation for lists with a known total; URL filters remain intact. */
export function PagePagination({
  current,
  total,
  pageSize,
  href,
  parameter = "page",
  label,
}: {
  current: number;
  total: number;
  pageSize: number;
  href: string;
  parameter?: string;
  label: string;
}) {
  const router = useRouter();
  const scope = useWorkspaceScope();
  const clientReady = useClientReadiness();
  return (
    <Pagination
      aria-label={label}
      aria-disabled={!clientReady}
      disabled={!clientReady}
      current={current}
      total={total}
      pageSize={pageSize}
      showSizeChanger={false}
      showLessItems
      showTotal={(count, range) => `共 ${count} 条 · ${range[0]}–${range[1]}`}
      onChange={(page) => {
        const url = new URL(href, window.location.origin);
        url.searchParams.set(parameter, String(page));
        router.push(inheritWorkspaceHref(url.pathname + url.search, scope));
      }}
    />
  );
}
