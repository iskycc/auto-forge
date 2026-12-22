import { describe, expect, it } from "vitest";
import {
  firstAiAgentReportTime,
  formatAiAgentReportTime,
  nextAiAgentReportTime,
} from "../src/ai-agent-report-time";

describe("AI Agent report timing", () => {
  const now = new Date("2026-12-22T15:00:00.000Z");

  it("schedules tomorrow morning in the platform time zone rather than the Worker time zone", () => {
    const first = firstAiAgentReportTime(
      { runAtLocal: "2026-12-23T07:30", intervalMinutes: null },
      now,
      "Asia/Shanghai",
    );
    expect(first).toBe("2026-12-22T23:30:00.000Z");
    expect(formatAiAgentReportTime(new Date(first), "Asia/Shanghai")).toBe(
      "2026-12-23 07:30（Asia/Shanghai）",
    );
  });

  it("keeps a thirty-minute cadence and skips missed slots without replaying them", () => {
    const first = firstAiAgentReportTime(
      { runAtLocal: null, intervalMinutes: 30 },
      now,
      "Asia/Shanghai",
    );
    expect(first).toBe("2026-12-22T15:30:00.000Z");
    expect(nextAiAgentReportTime(first, 30, new Date("2026-12-22T17:04:00.000Z"))).toBe(
      "2026-12-22T17:30:00.000Z",
    );
  });

  it.each(["2026-03-08T02:30", "2026-11-01T01:30", "2026-11-31T10:30"])(
    "rejects nonexistent or ambiguous local time %s",
    (runAtLocal) => {
      expect(() =>
        firstAiAgentReportTime(
          { runAtLocal, intervalMinutes: null },
          new Date("2026-01-01T00:00:00Z"),
          "America/New_York",
        ),
      ).toThrow(expect.objectContaining({ code: "AI_AGENT_REPORT_TIME_INVALID" }));
    },
  );

  it("requires one future time or one interval", () => {
    expect(() =>
      firstAiAgentReportTime(
        { runAtLocal: "2026-12-22T22:30", intervalMinutes: null },
        now,
        "Asia/Shanghai",
      ),
    ).toThrow(expect.objectContaining({ code: "AI_AGENT_REPORT_TIME_PASSED" }));
    expect(() =>
      firstAiAgentReportTime(
        { runAtLocal: "2026-12-23T07:30", intervalMinutes: 30 },
        now,
        "Asia/Shanghai",
      ),
    ).toThrow(expect.objectContaining({ code: "AI_AGENT_REPORT_TIME_REQUIRED" }));
  });
});
