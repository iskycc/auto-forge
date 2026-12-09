"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, type ReactNode } from "react";

const sections = [
  "members",
  "member-history",
  "settings",
  "schedule",
  "notifications",
  "access",
] as const;
type CaseSuiteSection = (typeof sections)[number];

export function CaseSuiteSectionLink({
  children,
  href,
  section,
}: {
  children: ReactNode;
  href: string;
  section: CaseSuiteSection;
}) {
  return (
    <a
      href={`${href}&section=${section}#suite-${section}`}
      onClick={(event) => {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
          return;
        event.preventDefault();
        const url = new URL(window.location.href);
        url.searchParams.set("section", section);
        url.hash = `suite-${section}`;
        if (url.href !== window.location.href) window.history.pushState(null, "", url);
        showSection(section);
      }}
    >
      {children}
    </a>
  );
}

export function CaseSuiteSectionLocation() {
  const section = useSearchParams().get("section");
  useEffect(() => {
    const target = sections.find((key) => key === (section ?? window.location.hash.slice(7)));
    if (!target) return;
    // The fragment can arrive before a streamed section is present.
    const frame = window.requestAnimationFrame(() => showSection(target));
    return () => window.cancelAnimationFrame(frame);
  }, [section]);
  return null;
}

function showSection(section: CaseSuiteSection) {
  document.getElementById(`suite-${section}`)?.scrollIntoView({ block: "start" });
}
