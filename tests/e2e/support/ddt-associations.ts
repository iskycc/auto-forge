import { expect, type Page } from "@playwright/test";

export async function setUnlinkedSrFilter(page: Page, onlyUnlinked: boolean): Promise<void> {
  const filter = page.getByRole("switch", { name: "仅显示未关联 SR" });
  const expectedState = String(onlyUnlinked);
  await expect(filter).toBeVisible();
  // The controlled switch follows the URL through a React transition.
  if ((await filter.getAttribute("aria-checked")) !== expectedState) await filter.click();
  await expect(filter).toHaveAttribute("aria-checked", expectedState);
}

export async function associateDdtSr(
  page: Page,
  srNum: string,
  className: string,
  caseKind: "standard" | "journey" = "standard",
): Promise<void> {
  await page.getByRole("button", { name: "SR 测试类关联", exact: true }).click();
  await expect(page.getByRole("heading", { name: "SR 测试类关联", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "配置测试类范围" }).click();
  const range = page.getByRole("dialog", { name: "测试类候选范围" });
  await range.getByLabel("搜索测试类").fill(className);
  await range.getByRole("button", { name: "搜索", exact: true }).click();
  await range.getByRole("button", { name: `加入 ${className}`, exact: true }).click();
  await expect(range.getByRole("button", { name: `移除 ${className}`, exact: true })).toBeVisible();
  await range.getByRole("button", { name: "完成", exact: true }).click();
  await page.getByRole("button", { name: "配置需求分类", exact: true }).click();
  const categories = page.getByRole("dialog", { name: "需求分类", exact: true });
  await categories.getByRole("button", { name: "新建分类", exact: true }).click();
  await categories.getByLabel("分类名称", { exact: true }).fill(`${srNum} 分类`);
  await categories.getByRole("radio", { name: className, exact: true }).check();
  await categories.getByRole("button", { name: "保存分类", exact: true }).click();
  await expect(
    categories.getByRole("button", { name: `编辑分类 ${srNum} 分类`, exact: true }),
  ).toBeVisible();
  await categories.getByRole("button", { name: "完成", exact: true }).click();
  await page.getByRole("button", { name: `设置 ${srNum} 的分类`, exact: true }).click();
  const mapping = page.getByRole("dialog", { name: `设置 SR ${srNum} 的分类`, exact: true });
  await mapping.getByRole("radio", { name: `${srNum} 分类`, exact: true }).check();
  await mapping.getByRole("button", { name: "保存 SR 分类", exact: true }).click();
  await expect(mapping).toHaveCount(0);
  await setUnlinkedSrFilter(page, false);
  await expect(
    page.locator(".ddt-sr-row").filter({ has: page.getByText(srNum, { exact: true }) }),
  ).toContainText(className);
  await page
    .getByRole("link", {
      name: caseKind === "journey" ? "返回用户旅程用例" : "返回 DDT 用例",
      exact: true,
    })
    .click();
}
