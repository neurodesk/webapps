// Real browser E2E smoke test for B1+ & B0 Field Mapping.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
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

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

analysisBrowserTests(test, automation.app, examples[0]);

test("AFI, DAM, and Dual-Echo B0 examples compute verified maps and downloads", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("./");

  const picker = page.locator("select[data-neurodesk-example]");
  const state = page.locator("[data-neurodesk-examples]");

  // Example 1: 3T Human Brain AFI B1+
  await picker.selectOption(examples[0].id);
  await expect(state).toHaveAttribute("data-example-state", "ready", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#report table tbody tr")).toHaveCount(1, { timeout: 60000 });

  const [afiCsvDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn').click(),
  ]);
  const afiCsv = await readFile(await afiCsvDl.path(), "utf8");
  const afiCols = afiCsv.trim().split("\n")[1].split(",");
  expect(Number(afiCols[2])).toBe(135408);
  expect(Math.abs(Number(afiCols[5]) - 0.892493)).toBeLessThan(0.002);
  expect(Math.abs(Number(afiCols[10]) - 0.905017)).toBeLessThan(0.002);

  // Verify binary usable_mask and b1_relative downloads exist
  const [b1Dl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="b1_relative"] .nd-download-btn').click(),
  ]);
  expect(b1Dl.suggestedFilename()).toBe("b1-b0-mapping_b1_relative.nii");

  // Example 2: 3T Human Brain DAM B1+
  await picker.selectOption(examples[1].id);
  await expect(state).toHaveAttribute("data-example-state", "ready", { timeout: 60000 });
  await expect(page.locator("#mode")).toHaveValue("b1_dam");
  await page.locator("#runButton").click();
  await expect(page.locator("#report table tbody tr")).toHaveCount(1, { timeout: 60000 });

  const [damCsvDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn').click(),
  ]);
  const damCsv = await readFile(await damCsvDl.path(), "utf8");
  const damCols = damCsv.trim().split("\n")[1].split(",");
  expect(Number(damCols[2])).toBe(253214);
  expect(Math.abs(Number(damCols[5]) - 0.860131)).toBeLessThan(0.002);

  // Example 3: 3T Human Brain Dual-Echo B0 (NARPS)
  await picker.selectOption(examples[2].id);
  await expect(state).toHaveAttribute("data-example-state", "ready", { timeout: 60000 });
  await expect(page.locator("#mode")).toHaveValue("b0_dual_echo");
  await page.locator("#runButton").click();
  await expect(page.locator("#report table tbody tr")).toHaveCount(1, { timeout: 60000 });

  const [b0CsvDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn').click(),
  ]);
  const b0Csv = await readFile(await b0CsvDl.path(), "utf8");
  const b0Cols = b0Csv.trim().split("\n")[1].split(",");
  expect(Number(b0Cols[2])).toBe(153098);
  expect(Math.abs(Number(b0Cols[5]) - 0.8932)).toBeLessThan(0.05);

  const [ppmDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="b0_ppm"] .nd-download-btn').click(),
  ]);
  expect(ppmDl.suggestedFilename()).toBe("b1-b0-mapping_b0_ppm.nii");
});

test.describe("example failure, cancel, retry, and primary replacement", () => {
  test.use({ serviceWorkers: "block" });

  test("handles example cancel, failure retry, and clearing stale companions on primary drop", async ({ page }) => {
    await page.goto("./");
    const glob = new URL(".", examples[0].files[0].url).href + "*";
    const picker = page.locator("select[data-neurodesk-example]");
    const state = page.locator("[data-neurodesk-examples]");

    // Cancel during in-flight fetch
    const pending = [];
    await page.route(glob, (route) => {
      pending.push(route);
    });
    await picker.selectOption(examples[0].id);
    await expect(state).toHaveAttribute("data-example-state", "loading");
    await page.getByRole("button", { name: "Cancel example download" }).click();
    await expect(state).toHaveAttribute("data-example-state", "cancelled");
    await page.unroute(glob);
    await Promise.all(pending.map((r) => r.abort().catch(() => {})));

    // Failure -> Retry succeeds
    await page.route(glob, (route) =>
      route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" } })
    );
    await picker.selectOption(examples[0].id);
    await expect(state).toHaveAttribute("data-example-state", "error");
    await page.unroute(glob);
    await picker.selectOption(examples[0].id);
    await expect(state).toHaveAttribute("data-example-state", "ready", { timeout: 60000 });
    await expect(page.locator("#primaryFiles")).toContainText("afi_human_brain_tr1.nii.gz");
    await expect(page.locator("#secondaryFiles")).toContainText("afi_human_brain_tr2.nii.gz");

    // Replacing primary via page drop clears stale secondary companion and Undo restores both
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(352)], "subject_b_tr1.nii", { type: "application/octet-stream" }));
      document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    await expect(page.locator("#primaryFiles")).toContainText("subject_b_tr1.nii");
    await expect(page.locator("#secondaryFiles")).toBeHidden();
    await page.locator(".nd-status-undo").click();
    await expect(page.locator("#primaryFiles")).toContainText("afi_human_brain_tr1.nii.gz");
    await expect(page.locator("#secondaryFiles")).toContainText("afi_human_brain_tr2.nii.gz");

    // Undo after replacing NARPS B0 example restores BOTH files AND B0 acquisition settings
    await picker.selectOption(examples[2].id);
    await expect(state).toHaveAttribute("data-example-state", "ready", { timeout: 60000 });
    await expect(page.locator("#mode")).toHaveValue("b0_dual_echo");
    await expect(page.locator("#deltaTeMs")).toHaveValue("2.46");
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(352)], "subject_c_phase.nii", { type: "application/octet-stream" }));
      document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    await expect(page.locator("#primaryFiles")).toContainText("subject_c_phase.nii");
    await expect(page.locator("#magnitudeFiles")).toBeHidden();
    await page.locator(".nd-status-undo").click();
    await expect(page.locator("#primaryFiles")).toContainText("b0_narps_sub001_phasediff.nii.gz");
    await expect(page.locator("#magnitudeFiles")).toContainText("b0_narps_sub001_magnitude1.nii.gz");
    await expect(page.locator("#mode")).toHaveValue("b0_dual_echo");
    await expect(page.locator("#deltaTeMs")).toHaveValue("2.46");
    await expect(page.locator("#smoothingFwhmMm")).toHaveValue("0");

    // Mode switching B0 (laplacian) -> Bloch-Siegert -> B0 preserves raw laplacian choice
    await page.locator("#unwrapMethod").selectOption("laplacian");
    await page.locator("#mode").selectOption("b1_bloch_siegert");
    await expect(page.locator("#unwrapMethod")).toHaveValue("none");
    await page.locator("#mode").selectOption("b0_dual_echo");
    await expect(page.locator("#unwrapMethod")).toHaveValue("laplacian");
  });
});
