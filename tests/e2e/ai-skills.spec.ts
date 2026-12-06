import { expect, test } from "@playwright/test";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { strToU8, zipSync } from "fflate";
import type { AiSkillSummary } from "@autoforge/contracts";
import { DEFAULT_PROJECT_ID } from "@autoforge/domain";
import { insertStackContextFixture } from "./support/ai-stack-context-fixture";
import { openE2eObjectStore } from "./support/platform-object-store";
import { browserJson, ensureAdministrator, uniqueName } from "./support/session";
import { expectUiIntegrity } from "./support/ui-guard";

test("uploads and loads AI Skills with ZIP resources in Lite and Full", async ({
  page,
}, testInfo) => {
  const name = uniqueName("case-diagnostics");
  const reference = "references/guide/execution.md";
  const skillBody = "Read " + reference + " when summarizing a failed execution.";
  const referenceBody = "Diagnostic reference loaded from object storage.";
  const zip = zipSync({
    "diagnostics/SKILL.md": strToU8(
      "---\nname: " +
        name +
        "\ndescription: Diagnose recorded execution failures.\n---\n" +
        skillBody,
    ),
    ["diagnostics/" + reference]: strToU8(referenceBody),
    "diagnostics/scripts/diagnose.sh": strToU8("exit 0"),
    "diagnostics/assets/fixture.bin": new Uint8Array([0, 255, 14]),
  });
  let skillId = "";
  let reads = 0;
  let usedReferences = 0;
  const fixtureErrors: unknown[] = [];
  const model = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const text = JSON.stringify(payload.messages);
      const skillTool = payload.tools.some(
        (item: { function: { name: string } }) => item.function.name === "read_ai_skill",
      );
      const evidence = payload.messages
        .filter(({ role }: { role: string }) => role === "tool")
        .map(({ content }: { content: string }) => JSON.parse(content))
        .find(({ evidenceId }: { evidenceId?: string }) => evidenceId);
      let action = "submit_ai_conclusion";
      let args: object = {
        recommendation: "rerun_likely",
        reason: "依赖响应超时。",
        evidence: "日志记录连接重置。",
        evidenceReferences: [evidence.evidenceId],
      };
      if (skillTool && (!text.includes(skillBody) || !text.includes(referenceBody))) {
        const main = !text.includes(skillBody);
        if (main) {
          expect(text).toContain("Diagnose recorded execution failures.");
          expect(text).not.toContain(referenceBody);
        }
        action = "read_ai_skill";
        args = { skillId, path: main ? "SKILL.md" : reference, offset: 0 };
        reads++;
      } else if (text.includes(referenceBody)) {
        usedReferences++;
      }
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id: randomUUID(),
                    type: "function",
                    function: { name: action, arguments: JSON.stringify(args) },
                  },
                ],
              },
            },
          ],
        }),
      );
    } catch (cause) {
      fixtureErrors.push(cause);
      response.writeHead(500).end();
    }
  });
  await new Promise<void>((listen) => model.listen(0, "127.0.0.1", listen));
  try {
    const address = model.address();
    if (!address || typeof address === "string") throw new Error("Model fixture did not listen.");
    await ensureAdministrator(page);
    const { body: version } = await browserJson<{ id: string }>(
      page,
      "/api/v1/projects/" + DEFAULT_PROJECT_ID + "/versions",
      { method: "POST", body: { name: uniqueName("技能验收") } },
    );
    const { body: current } = await browserJson<{ revision: number }>(
      page,
      "/api/v1/ai-analysis/configuration",
    );
    const updated = await browserJson(page, "/api/v1/ai-analysis/configuration", {
      method: "PUT",
      body: {
        revision: current.revision,
        configuration: {
          enabled: true,
          baseUrl: "http://127.0.0.1:" + address.port + "/v1",
          modelId: "skill-fixture",
          requestsPerMinute: 600,
          tokensPerMinute: 2_000_000,
        },
      },
    });
    expect(updated.status).toBe(200);
    await page.goto("/settings/platform?section=ai");
    await page.getByRole("button", { name: /技能管理$/u }).click();
    const dialog = page.getByRole("dialog", { name: "AI 分析技能", exact: true });
    await dialog.locator("input[type=file]").setInputFiles({
      name: "diagnostics.zip",
      mimeType: "application/zip",
      buffer: Buffer.from(zip),
    });
    const toggle = dialog.getByRole("checkbox", { name: "加载 " + name, exact: true });
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();
    const { body: skills } = await browserJson<AiSkillSummary[]>(
      page,
      "/api/v1/ai-analysis/skills",
    );
    const skill = skills.find(({ name: skillName }) => skillName === name)!;
    expect(skill).toMatchObject({ enabled: false, fileCount: 4 });
    skillId = skill.id;
    const objects = await openE2eObjectStore();
    expect((await objects.list({ prefix: "ai-skills/" + skillId, limit: 16 })).items).toHaveLength(
      4,
    );
    expect(objects.storageKind).toBe(process.env.AUTOFORGE_E2E_POSTGRES_URL ? "minio" : "local");
    const capture = async (label: string) => {
      for (const viewport of [
        { width: 1024, height: 768 },
        { width: 1536, height: 960 },
      ]) {
        await page.setViewportSize(viewport);
        await expectUiIntegrity(page);
        await page.screenshot({
          path: testInfo.outputPath(label + "-" + viewport.width + ".png"),
          animations: "disabled",
        });
      }
    };
    await capture("skills");

    const skillRow = dialog.getByRole("row").filter({ has: page.getByText(name, { exact: true }) });
    await skillRow.getByRole("button", { name: "查看文件", exact: true }).click();
    const details = page.getByRole("dialog", { name: name + " · 文件清单", exact: true });
    await expect(details.getByText(reference, { exact: true })).toBeVisible();
    await expect(details.getByText("assets/fixture.bin", { exact: true })).toBeVisible();
    const binary = await page.request.get(
      "/api/v1/ai-analysis/skills/" + skillId + "?path=assets%2Ffixture.bin",
    );
    expect(await binary.body()).toEqual(Buffer.from([0, 255, 14]));
    await capture("skill-files");
    await details.getByRole("button", { name: "返回技能列表", exact: true }).click();
    await toggle.click();
    await expect(toggle).toBeChecked();

    const batchId = await insertStackContextFixture(version.id, [
      {
        stack: "java.lang.IllegalStateException: connection reset",
        cause: "发布依赖连接中断",
        classPath: "example.DiagnosticTest",
        inputs: {},
      },
    ]);
    const run = async () => {
      const submitted = await browserJson<{ id: string }>(page, "/api/v1/ai-analysis", {
        method: "POST",
        body: { batchId, attemptId: batchId + "-case-00-attempt", requestKey: randomUUID() },
      });
      expect(submitted.status).toBe(202);
      await expect
        .poll(
          async () => {
            expect(fixtureErrors).toEqual([]);
            const status = await browserJson<{ job: { status: string } }>(
              page,
              "/api/v1/ai-analysis?batchId=" + batchId + "&jobId=" + submitted.body.id,
            );
            return status.body?.job.status;
          },
          { timeout: 90_000 },
        )
        .toBe("completed");
    };
    await run();
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(usedReferences).toBeGreaterThanOrEqual(1);
    const enabledCalls = [reads, usedReferences];
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await run();
    expect([reads, usedReferences]).toEqual(enabledCalls);

    await skillRow.getByRole("button", { name: "删除", exact: true }).click();
    await page
      .getByRole("dialog", { name: "删除技能", exact: true })
      .getByRole("button", { name: "删除", exact: true })
      .click();
    await expect(toggle).toHaveCount(0);
  } finally {
    await new Promise<void>((close) => model.close(() => close()));
  }
});
