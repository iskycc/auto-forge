export const executionCaseColumnWidthsRem = {
  round: 4.875,
  duration: 4.75,
  environmentIp: 8.5,
  // Three compact actions need 263px, plus the two 9px cell insets.
  actions: 18,
} as const;

const minimumCaseNameWidthCh = 22;
const minimumFailureStatusWidthCh = 24;

/** Reserve readable fixed columns; divide the remaining space by visible text demand. */
export function executionCaseColumnLayout({
  widths,
  showRoundColumn,
}: {
  widths: { case: number; status: number; runner: number };
  showRoundColumn: boolean;
}) {
  const actionsWidthRem = executionCaseColumnWidthsRem.actions;
  const fixedWidthRem =
    executionCaseColumnWidthsRem.duration +
    executionCaseColumnWidthsRem.environmentIp +
    actionsWidthRem +
    (showRoundColumn ? executionCaseColumnWidthsRem.round : 0);
  // At the minimum desktop size, give the three truncatable columns a smaller
  // text budget so the environment IP and the complete action group remain visible.
  const minimumTableWidth = `max(760px, calc(${fixedWidthRem}rem + 39ch))`;
  // Percentages inside calc() do not size fixed-layout table columns. Resolve
  // against the scroll container instead, including its minimum table width.
  const tableWidth = `max(100cqw, ${minimumTableWidth})`;
  const textBudget = `(${tableWidth} - ${fixedWidthRem}rem)`;
  const runnerWidth = `clamp(10ch, calc(${textBudget} * 0.26), ${widths.runner}ch)`;
  const minimumNameWidth = `clamp(16ch, calc(${textBudget} * 0.42), ${minimumCaseNameWidthCh}ch)`;
  const minimumStatusWidth = `clamp(11ch, calc(${textBudget} * 0.32), ${Math.min(widths.status, minimumFailureStatusWidthCh)}ch)`;
  const availableWidth = `${textBudget} - ${runnerWidth}`;
  const caseShare = widths.case / (widths.case + widths.status);
  // Both text columns share the same budget. Capping only the case column and
  // leaving status unspecified lets even a short result absorb all spare room.
  const caseWidth = `clamp(${minimumNameWidth}, calc((${availableWidth}) * ${caseShare}), calc(${availableWidth} - ${minimumStatusWidth}))`;
  return {
    caseWidth,
    statusWidth: `calc(${availableWidth} - ${caseWidth})`,
    runnerWidth,
    actionsWidth: `${actionsWidthRem}rem`,
    minimumTableWidth,
  };
}
