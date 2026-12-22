import { DomainError } from "@autoforge/domain";

const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;

export function formatAiAgentReportTime(value: Date, timeZone: string) {
  return `${localDateTime(formatterFor(timeZone), value.getTime()).replace("T", " ")}（${timeZone}）`;
}

export function firstAiAgentReportTime(
  input: { runAtLocal: string | null; intervalMinutes: number | null },
  now: Date,
  timeZone: string,
) {
  const { runAtLocal, intervalMinutes } = input;
  if ((runAtLocal === null) === (intervalMinutes === null))
    throw new DomainError("AI_AGENT_REPORT_TIME_REQUIRED", "请选择一个汇报时间或一个汇报间隔。");
  const first =
    runAtLocal === null
      ? new Date(now.getTime() + intervalMinutes! * minuteMs)
      : resolveLocalTime(runAtLocal, timeZone);
  if (first <= now)
    throw new DomainError("AI_AGENT_REPORT_TIME_PASSED", "汇报时间已过，请指定一个未来时间。");
  return first.toISOString();
}

export function nextAiAgentReportTime(scheduledFor: string, intervalMinutes: number, now: Date) {
  const scheduled = Date.parse(scheduledFor);
  const intervalMs = intervalMinutes * minuteMs;
  // Keep the original cadence and coalesce slots missed during downtime.
  const steps = Math.max(1, Math.floor((now.getTime() - scheduled) / intervalMs) + 1);
  return new Date(scheduled + steps * intervalMs).toISOString();
}

function resolveLocalTime(local: string, timeZone: string) {
  const wanted = Date.parse(`${local}:00Z`);
  if (!Number.isFinite(wanted) || new Date(wanted).toISOString().slice(0, 16) !== local)
    throw new DomainError("AI_AGENT_REPORT_TIME_INVALID", "请填写有效的汇报日期和时间。");

  const formatter = formatterFor(timeZone);
  const matches = new Set<number>();
  // Offsets on both sides of the local day account for clock changes at DST boundaries.
  for (const sample of [wanted - dayMs, wanted, wanted + dayMs]) {
    const offset = Date.parse(`${localDateTime(formatter, sample)}:00Z`) - sample;
    const candidate = wanted - offset;
    if (localDateTime(formatter, candidate) === local) matches.add(candidate);
  }
  if (matches.size !== 1)
    throw new DomainError(
      "AI_AGENT_REPORT_TIME_INVALID",
      "这个时间在平台时区下不存在或对应两个时刻，请选择另一个汇报时间。",
    );
  return new Date([...matches][0]!);
}

function formatterFor(timeZone: string) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

function localDateTime(formatter: Intl.DateTimeFormat, timestamp: number) {
  const parts = new Map(formatter.formatToParts(timestamp).map(({ type, value }) => [type, value]));
  return `${parts.get("year")}-${parts.get("month")}-${parts.get("day")}T${parts.get("hour")}:${parts.get("minute")}`;
}
