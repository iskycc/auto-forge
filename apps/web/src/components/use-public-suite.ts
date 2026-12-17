"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  publicSuiteLinkParameters,
  publicSuiteViewSchema,
  type PublicSuiteView,
  type PublicSuiteEnvironmentState,
} from "@autoforge/contracts";
import { ApiClientError, throwApiErrorResponse } from "@/lib/client-api";

export function usePublicSuite(initial: PublicSuiteView) {
  const [view, setView] = useState(initial);
  const [failure, setFailure] = useState<{ message: string; linkChanged: boolean } | null>(null);
  const linkChanged = failure?.linkChanged ?? false;
  const pending = useRef<Promise<void> | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  const endpoint = `/api/v1/public/case-suites/${encodeURIComponent(initial.suiteId)}?${publicSuiteLinkParameters(initial.publisher.id, initial.alias)}`;
  const refresh = useCallback(() => {
    if (pending.current) return pending.current;
    const request = (async () => {
      try {
        const response = await fetch(endpoint, {
          cache: "no-store",
          signal: AbortSignal.any([
            lifetime.current?.signal ?? new AbortController().signal,
            AbortSignal.timeout(15000),
          ]),
        });
        if (!response.ok) await throwApiErrorResponse(response, "任务状态刷新失败。");
        const next = publicSuiteViewSchema.parse(await response.json());
        if (!lifetime.current?.signal.aborted) {
          // A poll started before a save must not restore an older shared IP selection.
          setView((current) =>
            next.environment.revision < current.environment.revision
              ? { ...next, environment: current.environment }
              : next,
          );
          setFailure(null);
        }
      } catch (cause) {
        if (!lifetime.current?.signal.aborted)
          setFailure({
            message: cause instanceof Error ? cause.message : "刷新失败，请重试。",
            linkChanged:
              cause instanceof ApiClientError &&
              cause.code === "PUBLIC_SUITE_ALIAS_REVISION_CONFLICT",
          });
      } finally {
        pending.current = null;
      }
    })();
    pending.current = request;
    return request;
  }, [endpoint]);

  useEffect(() => {
    if (linkChanged) return;
    const controller = new AbortController();
    lifetime.current = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (document.visibilityState !== "hidden") await refresh();
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 5000);
    }
    const visible = () => {
      if (document.visibilityState !== "hidden") void refresh();
    };
    timer = setTimeout(() => void poll(), 5000);
    document.addEventListener("visibilitychange", visible);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [linkChanged, refresh]);
  const applyEnvironment = useCallback((environment: PublicSuiteEnvironmentState) => {
    setView((current) =>
      environment.revision >= current.environment.revision ? { ...current, environment } : current,
    );
  }, []);
  return { view, error: failure?.message ?? "", linkChanged, refresh, applyEnvironment };
}
