import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { DEFAULT_PROJECT_ID } from "@autoforge/domain";
import type { RunnerCaseProcess, RunnerCaseProcessesView } from "@autoforge/contracts";
import { freshRunnerBootstrapToken } from "./support/runner-bootstrap";
import { ensureAdministrator, uniqueName } from "./support/session";
import { expectReadableText, expectUiIntegrity } from "./support/ui-guard";
import { openHistoryFixtureConnection } from "./support/history-fixture-connection";

test("Runner case processes show live averages and omit completed attempts", async ({
  page,
  browser,
}, testInfo) => {
  await ensureAdministrator(page);
  const name = uniqueName("用例进程");
  const heartbeatFields = {
    schemaVersion: 1,
    agentVersion: "999.0.0",
    labels: [],
    capabilities: ["executor:testng-v1"],
    maxConcurrency: 4,
    terminalEnabled: false,
  };
  const registration = await page.request.post("/api/v1/runner-agents/register", {
    headers: { authorization: `Bearer ${freshRunnerBootstrapToken()}` },
    data: { ...heartbeatFields, name, os: "linux", architecture: "amd64", protocolVersion: 1 },
  });
  expect(registration.status()).toBe(201);
  const { runnerId, credential } = (await registration.json()) as {
    runnerId: string;
    credential: string;
  };
  const endpoint = `/api/v1/runners/${runnerId}/case-processes`;
  const anonymous = await browser.newContext();
  try {
    const url = new URL(endpoint, page.url());
    expect((await anonymous.request.get(url.href)).status()).toBe(401);
  } finally {
    await anonymous.close();
  }

  const batchId = randomUUID();
  const now = new Date().toISOString();
  const fixture = await openHistoryFixtureConnection({
    ...(process.env.AUTOFORGE_E2E_POSTGRES_URL
      ? { postgresUrl: process.env.AUTOFORGE_E2E_POSTGRES_URL }
      : { directory: process.env.AUTOFORGE_E2E_DATA_DIR }),
  });
  const heartbeat = async (caseProcesses: RunnerCaseProcess[], busySlots = 2) => {
    const response = await page.request.post(`/api/v1/runner-agents/${runnerId}/heartbeat`, {
      headers: { authorization: `Bearer ${credential}` },
      data: { ...heartbeatFields, busySlots, caseProcesses },
    });
    expect(response.status()).toBe(200);
  };
  const readProcesses = async () => {
    const response = await page.request.get(endpoint);
    expect(response.status(), await response.text()).toBe(200);
    return (await response.json()) as RunnerCaseProcessesView;
  };

  const sampled: RunnerCaseProcess = {
    state: "sampled",
    attemptId: randomUUID(),
    processId: 6012,
    averageCpuPercent: 187.5,
    averageResidentBytes: 384 * 1024 ** 2,
    sampledAt: now,
    sampleCount: 3,
  };
  const waiting: RunnerCaseProcess = { state: "waiting", attemptId: randomUUID() };
  const finished = { ...sampled, attemptId: randomUUID(), processId: 6015 };
  try {
    await fixture.execute(
      `INSERT INTO run_batches (id,project_id,suite_id,suite_name,suite_version,status,retry_limit,environment_json,total_runs,version,current_round,policy_json,created_at,updated_at,sequence_number)
       VALUES(?,?,?,'支付环境回归',1,'running',1,'[]',3,1,2,'{}',?,?,${fixture.nextBatchSequence})`,
      [batchId, DEFAULT_PROJECT_ID, randomUUID(), now, now],
    );
    for (const [report, status, caseName, kind] of [
      [sampled, "running", "WalletBalanceTest", "testng"],
      [waiting, "running", "Wallet-跨境支付-001", "ddt"],
      [finished, "succeeded", "已结束的旧用例", "testng"],
    ] as const) {
      const runId = randomUUID();
      await fixture.execute(
        `INSERT INTO execution_runs(id,batch_id,case_definition_id,case_version,display_name,class_name,case_type,status,execution_round,attempt_count,created_at,updated_at)
         VALUES(?,?,?,1,?,'example.payment.WalletBalanceTest',?,?,2,1,?,?)`,
        [runId, batchId, randomUUID(), caseName, kind, status, now, now],
      );
      await fixture.execute(
        `INSERT INTO run_attempts(id,execution_run_id,runner_id,attempt_number,execution_round,status,scheduling_score,created_at,started_at)
         VALUES(?,?,?,1,2,?,1,?,?)`,
        [report.attemptId, runId, runnerId, status, now, now],
      );
    }

    await page.goto(`/runners?query=${encodeURIComponent(name)}`);
    const entry = page.getByRole("button", { name: `查看 ${name} 的用例进程`, exact: true });
    await entry.click();
    const dialog = page.getByRole("dialog", { name: `${name} · 用例进程`, exact: true });
    await expect(dialog).toContainText("尚未收到进程指标");
    await heartbeat([sampled, waiting, finished]);
    await expect.poll(async () => (await readProcesses()).processes.length).toBe(2);

    for (const theme of ["light", "dark"]) {
      await page.context().addCookies([
        {
          name: "autoforge-color-mode",
          value: theme,
          url: new URL("/", page.url()).href,
        },
      ]);
      await page.reload();
      for (const width of [1024, 1536]) {
        await page.setViewportSize({ width, height: width === 1024 ? 768 : 960 });
        await entry.scrollIntoViewIfNeeded();
        await expectUiIntegrity(page);
        await page.screenshot({
          path: testInfo.outputPath(`runner-process-entry-${theme}-${width}.png`),
          animations: "disabled",
        });
        await entry.click();
        await expect(dialog).toContainText("187.5%");
        await expect(dialog).toContainText("384.0 MiB");
        await expect(dialog).toContainText("Wallet-跨境支付-001");
        await expect(dialog).toContainText("等待首采");
        await expect(dialog).not.toContainText("已结束的旧用例");
        await expectReadableText(dialog.getByText("2 个可见进程", { exact: true }));
        await expectUiIntegrity(page);
        await page.screenshot({
          path: testInfo.outputPath(`runner-process-dialog-${theme}-${width}.png`),
          animations: "disabled",
        });
        await dialog.getByRole("button", { name: /^关闭/ }).click();
        await expect(dialog).toBeHidden();
      }
    }

    await entry.click();
    await fixture.execute("UPDATE run_attempts SET upload_started_at=? WHERE id=?", [
      now,
      sampled.attemptId,
    ]);
    await dialog.getByRole("button", { name: "刷新进程" }).click();
    await expect(dialog).not.toContainText("187.5%");
    await expect(dialog).toContainText("Wallet-跨境支付-001");
    await heartbeat([], 0);
    await expect.poll(async () => (await readProcesses()).processes.length).toBe(0);
    await dialog.getByRole("button", { name: "刷新进程" }).click();
    await expect(dialog).toContainText("当前没有可查看的用例进程");
  } finally {
    await fixture.execute("DELETE FROM run_attempts WHERE runner_id=?", [runnerId]);
    await fixture.execute("DELETE FROM run_batches WHERE id=?", [batchId]);
    await fixture.execute("DELETE FROM runners WHERE id=?", [runnerId]);
    await fixture.close();
  }
});
