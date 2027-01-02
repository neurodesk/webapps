// Real browser smoke test against `vite preview` (see playwright.config.js): app boot, the shared
// app bar and cross-origin isolation, which threaded ONNX Runtime needs.
import { test, expect } from "@playwright/test";

test("app boots on the workspace with prompting disabled", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#embedButton")).toBeDisabled();
  await expect(page.locator("#positiveTool")).toBeDisabled();
  await expect(page.locator("#technicalLog")).toHaveClass(/collapsed/);
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
});

test("the build ships the licence notices", async ({ request }) => {
  const notice = await request.get("NOTICE");
  expect(notice.ok()).toBe(true);
  const text = await notice.text();
  for (const name of ["micro-sam (MIT)", "Pillow (MIT-CMU)", "CC BY 4.0", "Apache License, Version 2.0"]) expect(text).toContain(name);
  expect((await request.get("LICENSE")).ok()).toBe(true);
  const apache = await request.get("LICENSE-APACHE-2.0");
  expect(apache.ok()).toBe(true);
  for (const line of ["Apache License", "Version 2.0, January 2004", "END OF TERMS AND CONDITIONS"]) expect(await apache.text()).toContain(line);
});
