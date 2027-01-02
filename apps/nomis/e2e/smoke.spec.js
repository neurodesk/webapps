// Real browser E2E test for NOMIS webapp against the built production bundle.
import { test, expect } from "@playwright/test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadedBytes, selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots and is cross-origin isolated", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

test("shared app bar owns About, Cite, Privacy, and theme switch", async ({ page }) => {
  await page.goto("./");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await expect(
    page.locator("#infoDialog").getByRole("heading", { name: `About ${automation.title}`, exact: true }),
  ).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("FreeSurfer 6.0 ZIP example computes container-parity Z-scores, preserves search focus, marks stale settings, and downloads CSV", async ({
  page,
}) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");
  const downloaded = downloadedBytes(page, example.files[0].url);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText("24157-m204-nis19-10672", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  const inputBytes = await downloaded;
  expect(inputBytes.length).toBeGreaterThan(100000);

  // Run default DK + Full model
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Computed 502 normative Z-scores", {
    timeout: 60000,
  });
  await expect(page.locator("#report")).toBeVisible();
  await expect(page.locator("#report svg.nomis-chart")).toHaveCount(2);
  await expect(page.locator("#report")).toContainText("Computed from MGZ");

  // Switch to All measures tab and verify typing in #nomisSearch retains focus (H3 regression)
  await page.locator(".nd-view-tab", { hasText: "All measures" }).click();
  await expect(page.locator("#report table.nd-data-table tbody tr")).toHaveCount(502);
  const search = page.locator("#nomisSearch");
  await search.click();
  await search.pressSequentially("hippocampus");
  await expect(search).toHaveValue("hippocampus");
  await expect(search).toBeFocused();
  const hippoRows = await page.locator("#report table.nd-data-table tbody tr").count();
  expect(hippoRows).toBeGreaterThanOrEqual(2);
  expect(hippoRows).toBeLessThan(20);
  await search.fill("");

  await page.locator("#nomisOutliersOnly").check();
  await expect(page.locator("#nomisOutliersOnly")).toBeFocused();
  const outlierCount = await page.locator("#report table.nd-data-table tbody tr").count();
  expect(outlierCount).toBeGreaterThan(0);
  expect(outlierCount).toBeLessThan(100);

  // Hidden "Outliers only" filter must NOT filter the Overview tab (R2 Low #1 regression)
  await page.locator(".nd-view-tab", { hasText: "Overview" }).click();
  await expect(page.locator("#report .nd-report-lead").first()).toContainText("502 measures");

  // Switch to Asymmetry and Covariates & QC tabs
  await page.locator(".nd-view-tab", { hasText: "Asymmetry" }).click();
  await expect(page.locator("#report svg.nomis-chart-square")).toHaveCount(1);
  await page.locator(".nd-view-tab", { hasText: "Covariates & QC" }).click();
  await expect(page.locator("#report")).toContainText("24157-m204-nis19-10672");
  await expect(page.locator("#report")).toContainText("1.0000 (csv)");

  // Download CSV and verify container-parity values
  const downloadPromise = page.waitForEvent("download");
  await page
    .locator('#resultList .nd-volume-toggle[data-stage="zscores_csv"] .nd-download-btn')
    .click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toContain("_zscores.csv");
  const csvText = readFileSync(await download.path(), "utf8");
  const lines = csvText.trim().split(/\r?\n/);
  expect(lines.length).toBe(503);
  const hippo = lines.find((l) => l.includes(",aseg.csv,Subcortical (aseg),left-hippocampus,"));
  expect(hippo).toBeTruthy();
  expect(Math.abs(Number(hippo.split(",")[7]) - -0.034908)).toBeLessThan(1e-4);

  // Changing atlas marks report stale until recomputed (M11 regression)
  await page.locator("#atlas").selectOption("Destrieux");
  await expect(page.locator("#nomisStaleNotice")).toBeVisible();
  await page.locator("#modelVersion").selectOption("age");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Computed 822 normative Z-scores", {
    timeout: 60000,
  });
  await expect(page.locator("#nomisStaleNotice")).toHaveCount(0);
});

test("multi-subject CSV cohort example computes 1,004 Z-scores across 2 subjects", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[1];
  await page.goto("./");
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText("2 subjects", { timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Computed 1004 normative Z-scores", {
    timeout: 60000,
  });
  const subjSelect = page.locator("#nomisSubjectSelect");
  await expect(subjSelect).toBeVisible();
  await subjSelect.selectOption("1");
  await expect(page.locator("#location")).toContainText("24157-m204-nis20-10672");
});

test("automation preserves non-1.0 voxel size and local CSV validates overrides (B1/M2 regression)", async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.goto("./");
  const csv = [
    "id,age,sex,etiv,surfaceholes,voxel,left-hippocampus,right-hippocampus",
    "local_sub,50,F,1500000,45,0.512,3900,4100",
  ].join("\n");

  // Run through WebMCP / automation without specifying voxelSize: must keep 0.512, NOT override to 1.0
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "local_subject.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv),
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "files" });
    await globalThis.neurodeskAutomation.dispatch("start", {});
  });
  await expect
    .poll(() =>
      page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
    )
    .toBe("succeeded");

  await page.locator(".nd-view-tab", { hasText: "Covariates & QC" }).click();
  await expect(page.locator("#report")).toContainText("0.5120 (csv)");

  // Negative eTIV override is rejected with field error instead of computing nonsense Z-score (M2)
  await page.locator("#advancedSettings summary").click();
  await page.locator("#etivOverride").fill("-5");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("eTIV override must be a positive number");
});

test("cancelling a replacement load preserves previous inputs for subsequent runs (H4 regression)", async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.goto("./");
  const csv = [
    "id,age,sex,etiv,surfaceholes,left-hippocampus",
    "first_sub,46,F,1500000,30,4000",
  ].join("\n");
  await page.locator("#filesInput").setInputFiles({
    name: "first.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv),
  });
  await expect(page.locator("#fileInfo")).toContainText("first_sub", { timeout: 30000 });

  // Start a replacement example load, cancel mid-read, then click Compute Z-scores: must re-hydrate and succeed!
  const example = examples[1];
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      const file = this;
      return new Promise((resolve, reject) => {
        window.finishExampleRead = () => {
          File.prototype.arrayBuffer = read;
          read.call(file).then(resolve, reject);
        };
      });
    };
  });
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await page.waitForFunction(() => typeof window.finishExampleRead === "function");
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  await page.evaluate(() => window.finishExampleRead());
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
    "data-example-state",
    "cancelled",
  );
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Computed 1 normative Z-scores", {
    timeout: 30000,
  });
});

test("failed example download recovers on retry", async ({ page }) => {
  test.setTimeout(60000);
  const example = examples[1];
  let attempts = 0;
  await page.route(example.files[0].url, (route) => {
    attempts++;
    return attempts === 1 ? route.fulfill({ status: 503, body: "" }) : route.continue();
  });
  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute(
    "data-example-state",
    "error",
  );
  await expect(page.locator("#runButton")).toBeDisabled();
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText("2 subjects", { timeout: 30000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  expect(attempts).toBe(2);
});

test("multi-subject folder drop preserves subject paths and DKT-only cohorts auto-detect DKT atlas", async ({
  page,
}) => {
  test.setTimeout(90000);
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "nomis-e2e-drop-"));
  try {
    const studyDir = join(root, "study");
    mkdirSync(join(studyDir, "sub-01", "stats"), { recursive: true });
    mkdirSync(join(studyDir, "sub-02", "stats"), { recursive: true });
    const makeAseg = (vol) =>
      `# Measure EstimatedTotalIntraCranialVol, eTIV, eTIV, 1500000, mm^3\n` +
      `# Measure SurfaceHoles, SurfaceHoles, holes, 30, unitless\n` +
      ` 1 17 ${vol} ${vol}.0 Left-Hippocampus 70 5 50 90 40\n`;
    writeFileSync(join(studyDir, "sub-01", "stats", "aseg.stats"), makeAseg(4100));
    writeFileSync(join(studyDir, "sub-02", "stats", "aseg.stats"), makeAseg(3200));
    writeFileSync(join(studyDir, "subjects.csv"), "id,age,sex\nsub-01,45,F\nsub-02,68,M\n");

    await page.goto("./");
    const cdp = await page.context().newCDPSession(page);
    const box = await page.locator("#viewer").boundingBox();
    const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const data = { items: [], files: [studyDir], dragOperationsMask: 1 };
    for (const type of ["dragEnter", "dragOver", "drop"]) {
      await cdp.send("Input.dispatchDragEvent", { type, ...at, data });
    }
    await expect(page.locator("#fileInfo")).toContainText("2 subjects", { timeout: 30000 });
    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toContainText("Computed 2 normative Z-scores", {
      timeout: 60000,
    });
    const options = await page.locator("#nomisSubjectSelect option").allTextContents();
    expect(options).toHaveLength(2);
    expect(options.join("|")).toContain("sub-01");
    expect(options.join("|")).toContain("sub-02");

    // Uploading a DKT-only multi-subject cohort must auto-select DKT atlas
    await page.locator("#filesInput").setInputFiles([
      {
        name: "lh.aparc.DKTatlas.thickness.tsv",
        mimeType: "text/tab-separated-values",
        buffer: Buffer.from(
          "lh.aparc.DKTatlas.thickness\tlh_entorhinal_thickness\tlh_cuneus_thickness\n" +
            "s1\t3.1\t1.9\n" +
            "s2\t3.2\t1.8\n",
        ),
      },
      {
        name: "aseg.tsv",
        mimeType: "text/tab-separated-values",
        buffer: Buffer.from("Measure:volume\tLeft-Hippocampus\ns1\t4000\ns2\t4100\n"),
      },
    ]);
    await expect(page.locator("#fileInfo")).toContainText("2 subjects", { timeout: 30000 });
    await expect(page.locator("#atlas")).toHaveValue("DKT");
    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toContainText("Computed 6 normative Z-scores", {
      timeout: 60000,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
