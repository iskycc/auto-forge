"use client";
import { cn } from "@/lib/utils";
import { uiPatterns } from "@/components/ui/patterns";

import { DatabaseZap, FileArchive, Import, Route } from "lucide-react";
import { LinkButton } from "@/components/ui/link-button";
import { Tabs } from "./ui/tabs";
import { TabContent } from "./ui/tab-content";
import { useState, type MouseEvent, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { inheritWorkspaceHref } from "@/lib/workspace-location";
import { useWorkspaceScope } from "./workspace-navigation";

const caseManagementTabs = [
  { key: "testng", label: "普通用例", icon: FileArchive },
  { key: "ddt", label: "DDT 用例", icon: DatabaseZap },
  { key: "ddt-journey", label: "DDT 用户旅程用例", icon: Route },
] as const;

type CaseManagementTab = (typeof caseManagementTabs)[number]["key"];

export function CaseManagementTabs({
  canImport,
  ddtContent,
  journeyContent,
  scopeContent,
  testngContent,
}: {
  canImport: boolean;
  ddtContent: ReactNode;
  journeyContent: ReactNode;
  scopeContent: ReactNode;
  testngContent: ReactNode;
}) {
  const parameters = useSearchParams();
  const scope = useWorkspaceScope();
  const activeTab =
    caseManagementTabs.find(({ key }) => key === parameters.get("tab"))?.key ?? "testng";
  const content = { testng: testngContent, ddt: ddtContent, "ddt-journey": journeyContent };
  const [visitedTabs, setVisitedTabs] = useState<Set<CaseManagementTab>>(
    () => new Set([activeTab]),
  );

  function activateTab(event: MouseEvent<HTMLAnchorElement>, tab: CaseManagementTab): void {
    event.stopPropagation();
    if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }
    event.preventDefault();
    changeTab(tab);
  }

  function changeTab(tab: CaseManagementTab): void {
    const current = new URL(window.location.href);
    if (tab === (current.searchParams.get("tab") ?? "testng")) return;
    setVisitedTabs((current) => new Set([...current, activeTab, tab]));
    // Write the scope and tab together so a delayed canonical URL replacement
    // cannot send the browser back to the previous tab.
    window.history.pushState(null, "", tabHref(tab, current.search));
  }

  function tabHref(tab: CaseManagementTab, search = parameters.toString()): string {
    const query = new URLSearchParams(search);
    const previousTab = query.get("tab");
    if (tab !== previousTab && (tab === "ddt-journey" || previousTab === "ddt-journey")) {
      for (const key of [...query.keys()]) {
        if (key.startsWith("ddt") && !key.startsWith("ddtReview")) query.delete(key);
      }
    }
    query.set("tab", tab);
    return inheritWorkspaceHref(`/cases?${query}`, scope);
  }

  return (
    <>
      <section className={cn(uiPatterns["page-hero"], "page-hero flex-nowrap")}>
        <div className="min-w-0 flex-1">
          <span className={cn("eyebrow", uiPatterns["eyebrow"])}>
            {activeTab === "testng" ? "TestNG 资产" : "数据驱动测试"}
          </span>
          <h1>用例管理</h1>
          <p>在当前项目版本与测试阶段内管理普通 TestNG 用例、DDT 用例与 DDT 用户旅程。</p>
        </div>
        {canImport ? (
          <LinkButton
            variant="primary"
            className={cn(
              "button button-primary button-large",
              uiPatterns["button"],
              uiPatterns["button-primary"],
              uiPatterns["button-large"],
              "shrink-0",
              activeTab !== "testng" && "invisible",
            )}
            href="/cases/import"
          >
            <Import size={18} aria-hidden="true" /> 导入 JAR
          </LinkButton>
        ) : null}
      </section>

      <nav className="case-kind-tabs min-w-0" aria-label="用例类型">
        <Tabs
          label="用例类型"
          value={activeTab}
          onChange={changeTab}
          items={caseManagementTabs.map(({ key, label, icon: Icon }) => ({
            key,
            label: (
              <a
                aria-current={activeTab === key ? "page" : undefined}
                className={cn("inline-flex items-center gap-2", activeTab === key && "active")}
                href={tabHref(key)}
                onClick={(event) => activateTab(event, key)}
              >
                <Icon size={17} aria-hidden="true" /> {label}
              </a>
            ),
          }))}
        />
      </nav>

      <TabContent activeKey={activeTab} className="gap-5">
        {activeTab === "testng" ? scopeContent : null}

        {caseManagementTabs.map(({ key, label }) => (
          <section key={key} aria-label={label} hidden={activeTab !== key} id={`${key}-case-panel`}>
            {visitedTabs.has(key) || activeTab === key ? content[key] : null}
          </section>
        ))}
      </TabContent>
    </>
  );
}
