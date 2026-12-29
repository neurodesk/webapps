import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots and cross-origin isolation is active", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

test("shared app bar owns information actions and theme", async ({ page }) => {
  await page.goto("./");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await expect(
    page.locator("#infoDialog").getByRole("heading", { name: `About ${automation.title}`, exact: true })
  ).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

analysisBrowserTests(test, automation.app, examples[0]);

test("runs both mouse and Sunnybrook examples and verifies CSV and NIfTI exports", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("./");


  // Example 1: Preclinical 9.4 T mouse
  await selectExample(page, examples[0].id);
  await expect(page.locator("#unitScale")).toHaveValue("preclinical");
  await expect(page.locator("#heartRateBpm")).toHaveValue("");
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#report")).toBeVisible({ timeout: 60000 });
  const text1 = await page.locator("#report").innerText();
  expect(text1).toContain("74.67");
  expect(text1).toContain("69.63");
  expect(text1).toContain("114.06");
  expect(text1).toContain("49.42");
  const coRow1 = page.locator("#report tbody tr").filter({ hasText: "Cardiac Output (CO)" });
  await expect(coRow1.locator("td").nth(1)).toHaveText("—");

  const [csv1] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn').click(),
  ]);
  expect(csv1.suggestedFilename()).toBe("cardiac-cine_metrics.csv");
  const csvText1 = await readFile(await csv1.path(), "utf8");
  expect(csvText1).toContain("LV End-Diastolic Volume (EDV),74.67");
  expect(csvText1).toContain("Cardiac Output (CO),,mL/min,Unavailable (no measured HR)");
  expect(csvText1).toContain("Systolic Wall Thickening,49.42");

  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="wall_thickness_es"]')).toBeVisible();

  // Example 2: Clinical 1.5 T human Sunnybrook (ES myocardium absent -> omits wall_thickness_es)
  await selectExample(page, examples[1].id);
  await expect(page.locator("#unitScale")).toHaveValue("clinical");
  await expect(page.locator("#heartRateBpm")).toHaveValue("67");
  await page.locator("#runButton").click();
  await expect(page.locator("#report")).toBeVisible({ timeout: 60000 });
  const text2 = await page.locator("#report").innerText();
  expect(text2).toContain("112.39");
  expect(text2).toContain("61.19");
  expect(text2).toContain("4.61");
  expect(text2).toContain("90.61");
  await expect(page.locator('#resultList .nd-volume-toggle[data-stage="wall_thickness_es"]')).toHaveCount(0);
});

test("toggles custom label IDs and anatomical AHA controls, and handles clear/companion guards", async ({ page }) => {
  test.setTimeout(90000);
  await page.goto("./");

  await page.locator("#advancedSettings > summary").click();
  await expect(page.locator("#lvLabel")).toBeHidden();
  await page.locator("#labelConvention").selectOption("custom");
  await expect(page.locator("#lvLabel")).toBeVisible();
  await expect(page.locator("#septalAngleDeg")).toBeHidden();
  await page.locator("#anatomicalAha").selectOption("on");
  await expect(page.locator("#septalAngleDeg")).toBeVisible();

  await selectExample(page, examples[1].id);
  const picker = page.locator("select[data-neurodesk-example]");
  const selectedText = () => picker.evaluate((select) => select.selectedOptions[0]?.textContent ?? "");
  await expect(page.locator("#heartRateBpm")).toHaveValue("67");
  expect(await selectedText()).toBe(examples[1].label);

  // Clearing companion mask keeps primary cine and example settings, while restoring the example menu prompt
  await page.locator("#maskClear").click();
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator("#cineFiles")).toBeVisible();
  await expect(page.locator("#heartRateBpm")).toHaveValue("67");
  await expect(page.locator("#runButton")).toBeDisabled();
  expect(await selectedText()).toBe("Choose an example…");

  // Reloading and clearing primary cine clears companion mask, resets acquisition parameters, and restores the prompt
  await selectExample(page, examples[1].id);
  expect(await selectedText()).toBe(examples[1].label);
  await page.locator("#cineClear").click();
  await expect(page.locator("#cineFiles")).toBeHidden();
  await expect(page.locator("#maskFiles")).toBeHidden();
  await expect(page.locator("#heartRateBpm")).toHaveValue("");
  await expect(page.locator("#runButton")).toBeDisabled();
  expect(await selectedText()).toBe("Choose an example…");

  // Reloading, replacing via file drop, and clicking Undo keeps the menu on the normal prompt
  await selectExample(page, examples[1].id);
  expect(await selectedText()).toBe(examples[1].label);
  await page.locator("#cineInput").evaluate((input) => {
    input.dispatchEvent(new CustomEvent("nd-replace", { bubbles: true, detail: { undo: true } }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(await selectedText()).toBe("Choose an example…");
});
