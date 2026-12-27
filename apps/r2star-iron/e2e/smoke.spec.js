// Real browser E2E smoke test for R2* & Iron.
import { dicomSeries } from "../../../test-utils/dicom-fixture.mjs";
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { analysisBrowserTests } from "../../../test-utils/analysis-workflows.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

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

test("3T abdomen mono_exp and 3T iron phantom sqexp compute verified maps and downloads", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("./");

  const picker = page.locator("select[data-neurodesk-example]");
  const state = page.locator("[data-neurodesk-examples]");

  // Example 1: 3T abdomen nominal in-phase (mono_exp)
  await selectExample(page, examples[0].id);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#report table tbody tr")).toHaveCount(1, { timeout: 60000 });

  const [abdCsvDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn').click(),
  ]);
  const abdCsv = await readFile(await abdCsvDl.path(), "utf8");
  const abdCols = abdCsv.trim().split("\n")[1].split(",");
  expect(Number(abdCols[2])).toBe(70334);
  expect(Math.abs(Number(abdCols[5]) - 52.609)).toBeLessThan(0.05);
  expect(Math.abs(Number(abdCols[7]) - 19.006)).toBeLessThan(0.05);

  const [r2sDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="r2star_s1"] .nd-download-btn').click(),
  ]);
  expect(r2sDl.suggestedFilename()).toBe("r2star-iron_r2star_s1.nii");

  // Example 2: 3T FeCl3/NiCl2 phantom (sqexp)
  await selectExample(page, examples[1].id);
  await expect(page.locator("#model")).toHaveValue("sqexp");
  await page.locator("#runButton").click();
  await expect(page.locator("#report table tbody tr")).toHaveCount(1, { timeout: 60000 });

  const [phCsvDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn').click(),
  ]);
  const phCsv = await readFile(await phCsvDl.path(), "utf8");
  const phCols = phCsv.trim().split("\n")[1].split(",");
  expect(Number(phCols[2])).toBe(8092);
  expect(Math.abs(Number(phCols[5]) - 6.324)).toBeLessThan(0.05);

  const [nfDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList .nd-volume-toggle[data-stage="noise_floor"] .nd-download-btn').click(),
  ]);
  expect(nfDl.suggestedFilename()).toBe("r2star-iron_noise_floor.nii");
});

test.describe("example failure, cancel, retry, and primary replacement with Undo", () => {
  test.use({ serviceWorkers: "block" });

  test("handles example cancel, failure retry, and Undo restoring example files and echo times", async ({ page }) => {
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

    // Failure then retry
    await page.route(glob, (route) =>
      route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" } })
    );
    await picker.selectOption(examples[0].id);
    await expect(state).toHaveAttribute("data-example-state", "error", { timeout: 15000 });
    await page.unroute(glob);
    await selectExample(page, examples[0].id);

    const origTes = await page.locator("#echoTimesMs").inputValue();
    expect(origTes).toContain("4.61");

    // Attaching an optional ROI mask preserves the loaded example's primary scan and echo times
    await page.locator("#maskInput").setInputFiles({
      name: "roi_mask.nii",
      mimeType: "application/octet-stream",
      buffer: Buffer.alloc(352),
    });
    await expect(page.locator("#imageFiles")).toBeVisible();
    await expect(page.locator("#maskFiles")).toBeVisible();
    await expect(page.locator("#echoTimesMs")).toHaveValue(origTes);
    await expect(page.locator("#runButton")).toBeEnabled();

    // Replacing primary scan via page drop clears companion mask, blanks echoTimesMs, resets LIC, and offers Undo
    await page.locator("#licCalibration").selectOption("hernando_2023_289t");
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(352)], "replacement.nii", { type: "application/octet-stream" }));
      document.body.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await expect(page.locator("#maskFiles")).toBeHidden();
    await expect(page.locator("#echoTimesMs")).toHaveValue("");
    await expect(page.locator("#licCalibration")).toHaveValue("none");
    await expect(page.locator("#runButton")).toBeDisabled();
    const undoBtn = page.locator(".nd-status-undo");
    await expect(undoBtn).toBeVisible();
    await undoBtn.click();
    await expect(page.locator("#echoTimesMs")).toHaveValue(origTes);
    await expect(page.locator("#licCalibration")).toHaveValue("hernando_2023_289t");
    await expect(page.locator("#maskFiles")).toBeVisible();
    await expect(page.locator("#runButton")).toBeEnabled();

    // Replacing primary scan via file picker ALSO clears companions/timings and offers Undo
    await page.locator("#imageInput").setInputFiles({
      name: "picker_replacement.nii",
      mimeType: "application/octet-stream",
      buffer: Buffer.alloc(352),
    });
    await expect(page.locator("#maskFiles")).toBeHidden();
    await expect(page.locator("#echoTimesMs")).toHaveValue("");
    await expect(page.locator("#licCalibration")).toHaveValue("none");
    await expect(page.locator(".nd-status-undo")).toBeVisible();
    await page.locator(".nd-status-undo").click();
    await expect(page.locator("#echoTimesMs")).toHaveValue(origTes);
    await expect(page.locator("#maskFiles")).toBeVisible();
    await expect(page.locator("#runButton")).toBeEnabled();

    // Starting analysis withdraws any pending Undo button so Undo cannot mismatch files/timings mid-run
    await page.locator("#imageInput").setInputFiles({
      name: "picker_replacement_2.nii",
      mimeType: "application/octet-stream",
      buffer: Buffer.alloc(352),
    });
    await expect(page.locator(".nd-status-undo")).toBeVisible();
    await page.locator("#echoTimesMs").fill("1, 2, 3, 4");
    await expect(page.locator("#runButton")).toBeEnabled();
    await page.locator("#runButton").click();
    await expect(page.locator(".nd-status-undo")).toHaveCount(0);
  });
});

test("automation fits split multi-echo DICOM in echo time order", async ({ page }) => {
  await page.goto("./");
  await page.waitForFunction(() => !!window.neurodeskAutomation);
  const echoTimes = ["30", "10", "20", "40"];
  const slices = 4;
  const files = dicomSeries({ slices, echoTimes }).map(({ buffer, name }, index) => {
    // The fixture ends with uncompressed 16 x 16 uint16 pixels. Simulate R2* = 50/s.
    const te = Number(echoTimes[Math.floor(index / slices)]);
    for (let offset = buffer.length - 512; offset < buffer.length; offset += 2) {
      buffer.writeUInt16LE(Math.round(1000 * Math.exp(-te / 20)), offset);
    }
    return { bytes: [...buffer], name };
  });
  const runId = await page.evaluate(async (series) => {
    const api = window.neurodeskAutomation;
    await api.adopt("image", series.map(({ bytes, name }) => new File([new Uint8Array(bytes)], name)));
    return (await api.dispatch("start", { operation: "analyze" })).runId;
  }, files);
  await page.waitForFunction(() => !window.neurodeskAutomation.running());
  const { state, error, report } = await page.evaluate(
    (id) => window.neurodeskAutomation.dispatch("snapshot", { runId: id }),
    runId
  );
  expect(state, error?.message).toBe("succeeded");
  expect(report.provenance.inputConversions.image.converter).toBe("dcm2niix");
  await expect(page.locator("#echoTimesMs")).toHaveValue("10,20,30,40");
  expect(report.provenance.echoTimesMs).toEqual([10, 20, 30, 40]);
  expect(report.provenance.wholeSummary.r2starS1.median).toBeCloseTo(50, 0);
});
