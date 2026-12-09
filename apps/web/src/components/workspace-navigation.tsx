"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  inheritWorkspaceHref,
  isWorkspacePage,
  matchesWorkspaceScope,
  readWorkspaceScope,
  relativeLocation,
  workspaceHref,
  workspaceListPath,
  workspaceScopeKeys,
  type WorkspaceScope,
} from "@/lib/workspace-location";

const WorkspaceContext = createContext<WorkspaceScope | undefined>(undefined);

export function WorkspaceNavigation({
  children,
  scope,
  requestScope,
}: {
  children: ReactNode;
  scope: WorkspaceScope | undefined;
  requestScope: WorkspaceScope | undefined | null;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const parameters = useSearchParams();
  const requested = useMemo(() => readWorkspaceScope(parameters), [parameters]);
  const scopeKey = workspaceKey(scope);
  const requestedKey = workspaceKey(requested);
  const requestKey = workspaceKey(requestScope);
  const refreshRequested = useRef<string | undefined>(undefined);
  const staleLayout =
    requested === undefined
      ? Boolean(requestScope)
      : Boolean(
          requested &&
          (!scope ||
            !matchesWorkspaceScope(requested, scope) ||
            (requestedKey !== scopeKey && requestedKey !== requestKey)),
        );

  useEffect(() => {
    if (!isWorkspacePage(pathname) || requested === null || parameters.has("login")) return;
    if (staleLayout) {
      // App Router retains the root layout on navigation. Refresh its labels and
      // permission-derived menu once when the new page points to another scope.
      if (refreshRequested.current !== requestedKey) {
        refreshRequested.current = requestedKey;
        router.refresh();
      }
      return;
    }
    refreshRequested.current = undefined;
    if (!scope || workspaceListPath(pathname) !== pathname) return;
    const url = new URL(window.location.href);
    if (
      url.pathname !== pathname ||
      workspaceKey(readWorkspaceScope(url.searchParams)) !== requestedKey
    )
      return;
    const before = relativeLocation(url);
    const after = workspaceHref(before, scope);
    // The canonical URL and the server-rendered page must share a router entry.
    // Replacing only the browser address leaves a stale page tree on Back.
    if (before !== after) router.replace(after, { scroll: false });
  }, [parameters, pathname, requested, requestedKey, router, scope, staleLayout]);

  return (
    <WorkspaceContext.Provider value={staleLayout ? (requested ?? undefined) : scope}>
      {children}
    </WorkspaceContext.Provider>
  );
}

function workspaceKey(scope: WorkspaceScope | undefined | null): string {
  return scope ? JSON.stringify(workspaceScopeKeys.map((key) => scope[key] ?? "")) : "";
}

export function useWorkspaceScope(): WorkspaceScope | undefined {
  return useContext(WorkspaceContext);
}

export function WorkspaceLink({ href, ...props }: ComponentProps<typeof Link>) {
  const scope = useWorkspaceScope();
  return (
    <Link {...props} href={typeof href === "string" ? inheritWorkspaceHref(href, scope) : href} />
  );
}

export function WorkspaceFilterFields() {
  const scope = useWorkspaceScope();
  return scope
    ? workspaceScopeKeys.map((name) =>
        scope[name] ? <input key={name} type="hidden" name={name} value={scope[name]} /> : null,
      )
    : null;
}
