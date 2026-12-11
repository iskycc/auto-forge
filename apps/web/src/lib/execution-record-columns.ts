import type { RunBatch } from "@autoforge/domain";

import { formatPlatformDateTime } from "./platform-date-time";
import { formatBatchDuration, formatExecutionPercent } from "./run-batch-presentation";
import { columnCharacterWidthAtCoverage } from "./table-column-width";

export type ExecutionRecordRow = {
  statisticsPending?: boolean;
  id: string;
  analysisScope?: { projectId: string; projectVersionId: string; batchId: string };
  sequenceNumber: number;
  suiteName: string;
  suiteVersion: number;
  environmentAddresses: readonly string[];
  status: RunBatch["status"];
  totalRuns: number;
  succeededRuns: number;
  failedRuns: number;
  timedOutRuns: number;
  retryMode: "immediate" | "round";
  currentRound: number;
  selectedRunnerCount: number;
  scheduledFor: string;
  createdAt: string;
  updatedAt: string;
  observedAt: string;
  terminationRequestedAt?: string;
  pauseRequestedAt?: string;
};

export type ExecutionRecordColumnKey =
  | "id"
  | "suite"
  | "environmentAddresses"
  | "status"
  | "total"
  | "passRate"
  | "passed"
  | "failed"
  | "round"
  | "retryMode"
  | "runners"
  | "createdAt"
  | "duration"
  | "actions";

export type ExecutionRecordColumnDefinition = {
  key: ExecutionRecordColumnKey;
  label: string;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  text: (row: ExecutionRecordRow) => string;
};

export const EXECUTION_RECORD_COLUMNS: readonly ExecutionRecordColumnDefinition[] = [
  {
    key: "id",
    label: "批次编号",
    defaultWidth: 96,
    // 表头四字标签加左右内边距约需 80px，低于该值的 minWidth 会把表头硬裁成“批次编▌”。
    minWidth: 84,
    maxWidth: 140,
    text: (row) => `#${row.sequenceNumber}`,
  },
  {
    key: "suite",
    label: "任务（Suite）",
    defaultWidth: 220,
    minWidth: 120,
    maxWidth: 360,
    text: (row) => `${row.suiteName} v${row.suiteVersion}`,
  },
  {
    key: "environmentAddresses",
    label: "环境 IP",
    defaultWidth: 152,
    minWidth: 152,
    maxWidth: 220,
    text: (row) => row.environmentAddresses[0] ?? "—",
  },
  {
    key: "status",
    label: "状态",
    defaultWidth: 100,
    minWidth: 80,
    maxWidth: 140,
    text: (row) => executionRecordStatusLabel(row),
  },
  {
    key: "total",
    label: "用例总数",
    defaultWidth: 104,
    minWidth: 100,
    maxWidth: 140,
    text: (row) => String(row.totalRuns),
  },
  {
    key: "passRate",
    label: "通过率",
    defaultWidth: 90,
    // 100% 在固定表格布局下仍要为左右内边距和列宽拖拽柄留出空间，
    // 避免窄桌面视口把最常见的完整百分比渲染成 “10…”。
    minWidth: 84,
    maxWidth: 110,
    text: (row) => formatExecutionPercent(row.succeededRuns, row.totalRuns),
  },
  {
    key: "passed",
    label: "已通过",
    defaultWidth: 80,
    // 三字表头加内边距约需 68px，64px 会在窄桌面把表头裁成“已通▌”。
    minWidth: 76,
    maxWidth: 100,
    text: (row) => String(row.succeededRuns),
  },
  {
    key: "failed",
    label: "已失败",
    defaultWidth: 80,
    minWidth: 76,
    maxWidth: 100,
    text: (row) => String(row.failedRuns + row.timedOutRuns),
  },
  {
    key: "round",
    label: "当前轮次",
    defaultWidth: 110,
    minWidth: 80,
    maxWidth: 130,
    text: (row) => (row.retryMode === "round" ? `第 ${row.currentRound} 轮` : "-"),
  },
  {
    key: "retryMode",
    label: "重跑方式",
    defaultWidth: 100,
    minWidth: 80,
    maxWidth: 120,
    text: (row) => (row.retryMode === "round" ? "整轮轮次" : "立即重跑"),
  },
  {
    key: "runners",
    label: "执行机",
    defaultWidth: 80,
    minWidth: 76,
    maxWidth: 100,
    text: (row) => String(row.selectedRunnerCount),
  },
  {
    key: "createdAt",
    label: "开始时间",
    defaultWidth: 150,
    minWidth: 110,
    maxWidth: 190,
    text: (row) => formatExecutionRecordTime(row.scheduledFor),
  },
  {
    key: "duration",
    label: "耗时",
    defaultWidth: 100,
    // 单元格允许换行后，仍要保证 “1h 24m 47s” 这类最长耗时单行放下，
    // 70px 会把单位挤到第二行形成 “1h 24m / 47s” 的误读排布。
    minWidth: 100,
    maxWidth: 130,
    text: (row) => formatBatchDuration(executionRecordDurationMs(row)),
  },
  {
    key: "actions",
    label: "操作",
    defaultWidth: 270,
    minWidth: 190,
    maxWidth: 360,
    text: (row) =>
      executionRecordIsActive(row.status)
        ? "详情 分享 终止任务"
        : row.analysisScope
          ? "详情 分享 开始分析"
          : "详情 分享",
  },
];

const CHARACTER_PIXEL_WIDTH = 8;
const CELL_HORIZONTAL_PADDING = 32;

/** Share spare space between automatic data columns; preserve explicit widths and compact actions. */
export function fitExecutionRecordColumns(
  widths: Record<ExecutionRecordColumnKey, number>,
  availableWidth: number,
  resizedColumnKeys: readonly ExecutionRecordColumnKey[] = [],
): Record<ExecutionRecordColumnKey, number> {
  const total = EXECUTION_RECORD_COLUMNS.reduce((sum, column) => sum + widths[column.key], 0);
  const extra = Math.max(0, Math.floor(availableWidth) - total);
  const flexibleColumns = EXECUTION_RECORD_COLUMNS.filter(
    (column) => column.key !== "actions" && !resizedColumnKeys.includes(column.key),
  );
  const fitted = { ...widths };
  if (extra === 0 || flexibleColumns.length === 0) return fitted;
  const extraPerColumn = Math.floor(extra / flexibleColumns.length);
  const remainder = extra % flexibleColumns.length;
  flexibleColumns.forEach((column, index) => {
    fitted[column.key] += extraPerColumn + (index < remainder ? 1 : 0);
  });
  return fitted;
}

export function executionRecordColumnWidths(
  rows: readonly ExecutionRecordRow[],
): Record<ExecutionRecordColumnKey, number> {
  const widths = {} as Record<ExecutionRecordColumnKey, number>;
  for (const column of EXECUTION_RECORD_COLUMNS) {
    if (rows.length === 0) {
      widths[column.key] = column.defaultWidth;
      continue;
    }
    const characterWidth = columnCharacterWidthAtCoverage(rows.map(column.text), {
      coverage: 0.7,
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    });
    const measuredWidth = Math.ceil(
      characterWidth * CHARACTER_PIXEL_WIDTH + CELL_HORIZONTAL_PADDING,
    );
    widths[column.key] = Math.min(column.maxWidth, Math.max(column.minWidth, measuredWidth));
  }
  return widths;
}

export function executionRecordIsActive(status: RunBatch["status"]): boolean {
  return ["queued", "dispatching", "scheduled", "running"].includes(status);
}

export function executionRecordStatusLabel(
  value:
    | RunBatch["status"]
    | Pick<
        ExecutionRecordRow,
        "status" | "terminationRequestedAt" | "pauseRequestedAt" | "scheduledFor" | "observedAt"
      >,
): string {
  if (
    typeof value !== "string" &&
    value.terminationRequestedAt &&
    executionRecordIsActive(value.status)
  ) {
    return "终止中";
  }
  if (typeof value !== "string" && value.pauseRequestedAt && executionRecordIsActive(value.status))
    return value.status === "queued" ? "已暂停" : "暂停中";
  if (
    typeof value !== "string" &&
    value.status === "queued" &&
    Date.parse(value.scheduledFor) > Date.parse(value.observedAt)
  ) {
    return `倒计时 ${compactCountdown(
      Math.ceil((Date.parse(value.scheduledFor) - Date.parse(value.observedAt)) / 1_000),
    )}`;
  }
  const status = typeof value === "string" ? value : value.status;
  const labels: Record<RunBatch["status"], string> = {
    queued: "等待资源",
    dispatching: "分配中",
    scheduled: "已生成分配",
    running: "执行中",
    succeeded: "执行完成",
    failed: "执行异常",
    cancelled: "已终止",
  };
  return labels[status];
}

export function executionRecordDurationMs(
  row: Pick<ExecutionRecordRow, "scheduledFor" | "updatedAt" | "observedAt" | "status">,
): number {
  const start = Date.parse(row.scheduledFor);
  const end = Date.parse(executionRecordIsActive(row.status) ? row.observedAt : row.updatedAt);
  return Number.isNaN(start) || Number.isNaN(end) || end <= start ? 0 : end - start;
}

function compactCountdown(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = Math.max(0, totalSeconds % 60);
  return hours > 0
    ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function formatExecutionRecordTime(value: string): string {
  return formatPlatformDateTime(value, undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
