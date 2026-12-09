"use client";
import { EmptyState } from "@/components/ui/empty-state";

import { cn } from "@/lib/utils";

import type { Permission } from "@autoforge/domain";
import { ChevronRight, Search } from "lucide-react";
import { WorkspaceLink as Link } from "@/components/workspace-navigation";

import { ActionDialog } from "@/components/action-dialog";
import { Input } from "@/components/ui";

type ConfigurationSearchItem = {
  label: string;
  description: string;
  keywords: string;
  href: string;
  permission: Permission;
};

const CONFIGURATION_SEARCH_ITEMS: readonly ConfigurationSearchItem[] = [
  platformField("监听地址", "Web 服务绑定的主机地址", "hostname 网络 ip", "hostname"),
  platformField("HTTP 端口", "Web 服务监听端口", "port 端口", "port"),
  platformField("平台时区", "页面展示和筛选使用的 IANA 时区", "timezone 时间", "timeZone"),
  platformField(
    "外部访问地址",
    "分享链接、导出日志和 Jenkins 使用的地址",
    "public url",
    "publicBaseUrl",
  ),
  platformField(
    "内部访问地址",
    "Runner Agent 连接控制面的地址",
    "runner agent url",
    "runnerBaseUrl",
  ),
  platformField(
    "公开大盘刷新间隔",
    "公开首页统计的刷新秒数",
    "dashboard refresh",
    "publicDashboardRefreshSeconds",
  ),
  platformField("JAR 大小上限", "测试 JAR 上传容量限制", "jar mib upload", "maxJarMebibytes"),
  platformField(
    "目标 Java 版本",
    "TestNG 静态发现使用的 Java 目标版本",
    "jdk java",
    "testNgTargetJavaVersion",
  ),
  platformField(
    "Runner 领取限流",
    "单个 Runner 每分钟领取上限",
    "claim rate",
    "runnerClaimRateLimitPerMinute",
  ),
  platformField("会话有效期", "登录会话持续时间", "session ttl", "sessionTtlHours"),
  platformField(
    "登录尝试上限",
    "每 IP 登录失败窗口限制",
    "auth login",
    "authLoginAttemptsPerWindow",
  ),
  platformField(
    "用例执行超时",
    "所有用例进程统一执行期限",
    "timeout case",
    "caseExecutionTimeoutSeconds",
  ),
  platformField(
    "日志上报超时",
    "用例 stdout／stderr 静默时限",
    "log silence timeout 日志 静默",
    "caseLogSilenceTimeoutSeconds",
  ),
  platformField(
    "DDT 单次上传文件上限",
    "单次导入可上传的 Excel、CSV、ODS 或 ZIP 文件数量",
    "ddt excel csv upload 表格 文件 数量",
    "ddtImportFileLimit",
  ),
  platformField(
    "DDT 单个 ZIP 表格上限",
    "单个压缩包内可导入的表格文件数量",
    "ddt zip 压缩包 表格 数量",
    "ddtImportZipSpreadsheetLimit",
  ),
  platformField(
    "CPU 调度阈值",
    "Runner CPU 利用率调度保护",
    "scheduler cpu",
    "maximumCpuUtilizationPercent",
  ),
  platformField(
    "内存调度策略",
    "阈值与预留、仅按内存使用率或不限制内存；兼容 SLES 12",
    "scheduler memory cgroup SLES",
    "memoryAdmissionMode",
  ),
  platformField(
    "内存调度阈值",
    "Runner 内存利用率调度保护",
    "scheduler memory",
    "maximumMemoryUtilizationPercent",
  ),
  platformField("负载调度阈值", "每 CPU 核心最大系统负载", "scheduler load", "maximumLoadPerCpu"),
  platformField(
    "指标最大年龄",
    "调度允许使用的 Runner 指标新鲜度",
    "metrics age",
    "metricsMaximumAgeSeconds",
  ),
  platformField(
    "项目最大并发",
    "单项目同时执行的上限",
    "project concurrency",
    "projectMaximumConcurrency",
  ),
  platformField(
    "优先级老化间隔",
    "排队任务提升优先级的周期",
    "priority aging",
    "priorityAgingIntervalMinutes",
  ),
  platformField(
    "后台 worker 并发",
    "后台任务消费并发数",
    "worker concurrency",
    "workerConcurrency",
  ),
  platformField("worker 健康端口", "Full worker 健康检查端口", "health port", "workerHealthPort"),
  platformField(
    "worker 关闭等待",
    "后台任务优雅退出期限",
    "shutdown grace",
    "workerShutdownGraceMs",
  ),
  platformField("worker 指标", "是否暴露 worker 指标", "metrics", "workerMetricsEnabled"),
  routeItem(
    "项目成员",
    "项目、成员和项目角色绑定",
    "project member role",
    "/settings/access?section=users&scope=project",
    "project.read",
  ),
  routeItem(
    "项目设置",
    "项目负责人、版本 JDK 与依赖；新建层级在顶栏下拉中操作",
    "project jdk adapter stage",
    "/settings/projects",
    "project.read",
  ),
  routeItem(
    "用户管理",
    "本地与目录用户管理",
    "user account",
    "/settings/access?section=users#users",
    "user.read",
  ),
  routeItem(
    "角色与权限",
    "系统和项目角色权限配置",
    "role permission rbac",
    "/settings/access?section=roles#roles",
    "role.read",
  ),
  routeItem(
    "LDAP 配置",
    "目录连接、用户与群组映射",
    "ldap directory",
    "/settings/access?section=ldap#ldap",
    "ldap.read",
  ),
  routeItem(
    "服务账号与 API 令牌",
    "自动化访问凭据与作用域",
    "token api service",
    "/settings/platform?section=accounts",
    "settings.read",
  ),
  routeItem(
    "数据保留",
    "日志、产物、执行和审计清理策略",
    "retention cleanup",
    "/settings/platform?section=retention",
    "settings.read",
  ),
  routeItem(
    "系统信息",
    "运行配置、存储和依赖健康状态",
    "diagnostics health",
    "/system-info",
    "settings.read",
  ),
  routeItem(
    "存储空间",
    "数据库、日志、JDK 和依赖占用",
    "storage disk jdk dependency",
    "/objects?section=storage",
    "settings.read",
  ),
  routeItem(
    "日志配置",
    "日志数据库、按日分库、连接和容量",
    "logs postgres 日志库",
    "/logs?section=databases",
    "settings.read",
  ),
  routeItem(
    "日志归档",
    "按月压缩日志、下载离线查看并清理归档副本",
    "archive log backup 日志 压缩 归档",
    "/logs?section=archives",
    "settings.read",
  ),
  routeItem(
    "回调通知",
    "Webhook 通知端点与投递",
    "webhook callback",
    "/settings/webhooks",
    "project.read",
  ),
];

export function ConfigurationSearchDialog({
  onClose,
  onQueryChange,
  open,
  permissions,
  query,
}: {
  onClose: () => void;
  onQueryChange: (value: string) => void;
  open: boolean;
  permissions: readonly Permission[];
  query: string;
}) {
  const granted = new Set(permissions);
  const normalizedQuery = query.trim().toLocaleLowerCase("zh-CN");
  const visibleItems = CONFIGURATION_SEARCH_ITEMS.filter(
    (item) => granted.has(item.permission) && matchesConfiguration(item, normalizedQuery),
  ).slice(0, 24);
  return (
    <ActionDialog
      bodyClassName="flex flex-col overflow-hidden"
      className={cn(
        "configuration-search-dialog",
        configurationSearchStyles["configuration-search-dialog"],
      )}
      description="搜索平台、项目、访问和运行配置，点击结果直接定位。"
      onClose={onClose}
      open={open}
      title="配置搜索"
    >
      <div
        className={cn(
          "configuration-search-input",
          configurationSearchStyles["configuration-search-input"],
        )}
      >
        <Search aria-hidden="true" size={18} />
        <Input
          aria-label="搜索配置项"
          autoFocus
          onChange={(event) => onQueryChange(event.currentTarget.value)}
          placeholder="例如：内部访问地址、JDK、并发、LDAP…"
          type="search"
          value={query}
        />
      </div>
      <div
        className={cn(
          "configuration-search-results",
          configurationSearchStyles["configuration-search-results"],
        )}
      >
        {visibleItems.length === 0 ? (
          <EmptyState className={cn("popover-empty", configurationSearchStyles["popover-empty"])}>
            没有匹配的可访问配置。
          </EmptyState>
        ) : (
          visibleItems.map((item) => (
            <Link href={item.href} key={item.href} onClick={onClose}>
              <span>
                <strong>{item.label}</strong>
                <small>{item.description}</small>
              </span>
              <ChevronRight aria-hidden="true" size={17} />
            </Link>
          ))
        )}
      </div>
    </ActionDialog>
  );
}

function platformField(
  label: string,
  description: string,
  keywords: string,
  fieldName: string,
): ConfigurationSearchItem {
  return routeItem(
    label,
    description,
    keywords,
    `/settings/platform?section=configuration&focus=${encodeURIComponent(fieldName)}`,
    "settings.read",
  );
}

function routeItem(
  label: string,
  description: string,
  keywords: string,
  href: string,
  permission: Permission,
): ConfigurationSearchItem {
  return { label, description, keywords, href, permission };
}

function matchesConfiguration(item: ConfigurationSearchItem, query: string): boolean {
  if (!query) return true;
  return `${item.label} ${item.description} ${item.keywords}`
    .toLocaleLowerCase("zh-CN")
    .includes(query);
}

const configurationSearchStyles = {
  "configuration-search-dialog":
    "w-[min(720px,_calc(100vw_-_64px))] max-h-[min(760px,_calc(100vh_-_64px))]",
  "configuration-search-input":
    "flex shrink-0 items-center gap-3 py-0 px-3 border border-solid border-border rounded-lg bg-card text-muted-foreground [&:focus-within]:border-info [&:focus-within]:shadow-xs [&_input]:min-h-11.5 [&_input]:border-0 [&_input]:[outline:0] [&_input]:bg-transparent",
  "configuration-search-results":
    "grid min-h-0 max-h-[52vh] mt-3 overflow-auto overscroll-contain border border-solid border-border rounded-lg [&_>_a]:flex [&_>_a]:items-center [&_>_a]:justify-between [&_>_a]:gap-4 [&_>_a]:min-h-15.5 [&_>_a]:py-3 [&_>_a]:px-4 [&_>_a]:border-b [&_>_a]:border-solid [&_>_a]:border-border [&_>_a]:text-foreground [&_>_a]:[text-decoration:none] [&_>_a:last-child]:border-b-0 [&_>_a:hover]:bg-muted [&_>_a:focus-visible]:bg-muted [&_>_a_>_span]:grid [&_>_a_>_span]:min-w-0 [&_>_a_>_span]:gap-[3px] [&_small]:text-muted-foreground",
  "popover-empty": "m-0 py-6 px-3 text-muted-foreground text-center",
} as const;
