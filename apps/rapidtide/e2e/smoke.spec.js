// Real browser smoke and scientific workflow tests for Rapidtide.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { downloadedBytes, selectExample } from "../../../test-utils/load-example.mjs";
import {
  createNiftiHeaderFromVolume,
  createUint8Nifti,
  parseNiftiHeader,
  readNiftiFrames,
} from "../../../packages/components/src/file-io/NiftiUtils.js";
import { makeSyntheticBoldNifti } from "../test/offline.mjs";

function listZipEntries(buf) {
  // Parse ZIP central directory headers (signature 0x02014b50) without external packages
  const names = [];
  let offset = 0;
  while (offset + 46 <= buf.length) {
    const idx = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), offset);
    if (idx < 0 || idx + 46 > buf.length) break;
    const nameLen = buf.readUInt16LE(idx + 28);
    const extraLen = buf.readUInt16LE(idx + 30);
    const commentLen = buf.readUInt16LE(idx + 32);
    names.push(buf.subarray(idx + 46, idx + 46 + nameLen).toString("utf8"));
    offset = idx + 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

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
  await expect(page.locator("#controls > #privacyBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  const about = page.locator('dialog[data-dialog="about"]');
  await expect(about).toBeVisible();
  await expect(
    about.getByRole("heading", { name: `About ${automation.title}`, exact: true }),
  ).toBeVisible();
  await about.getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("./");
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

test("WebMCP automation preserves non-2s header TR, isolates runs, and exports NIfTI + TSV artifacts", async ({
  page,
}) => {
  test.setTimeout(90000);
  const bytes = makeSyntheticBoldNifti({ nx: 12, ny: 12, nz: 10, nt: 36, trSec: 1.5 });
  await page.goto("./");
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "synth_tr15.nii",
    mimeType: "application/octet-stream",
    buffer: bytes,
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    // Omit trSec so automation must use the header's 1.5 s TR instead of overriding with 2 s
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: { passes: 2, despecklePasses: 0, doDenoise: true },
    });
  });
  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state), {
      timeout: 60000,
    })
    .toBe("succeeded");

  const snapshot = await page.evaluate(async () => globalThis.neurodeskAutomation.dispatch("snapshot"));
  expect(snapshot.report.provenance.method).toBe("rapidtide-3.2-port");
  expect(snapshot.report.provenance.summary.trSec).toBeCloseTo(1.5, 4);
  expect(snapshot.report.artifacts.maxtime).toBeTruthy();
  expect(snapshot.report.artifacts.maxcorr).toBeTruthy();
  expect(snapshot.report.artifacts.r2).toBeTruthy();
  expect(snapshot.report.artifacts.denoised_bold).toBeTruthy();
  expect(snapshot.report.artifacts.regressors).toBeTruthy();

  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    page.evaluate(() => globalThis.neurodeskAutomation.dispatch("download", { artifactId: "maxtime" })),
  ]);
  const niiBuf = gunzipSync(readFileSync(await dl.path()));
  const hdr = parseNiftiHeader(niiBuf);
  expect(hdr.dims.slice(1, 4)).toEqual([12, 12, 10]);
  const { data } = readNiftiFrames(niiBuf, Float32Array);
  expect(data.some((v) => Math.abs(v) > 0.5)).toBe(true);
});

test("optional mask and regressor pickers accept valid files and reject mismatched mask geometry", async ({ page }) => {
  test.setTimeout(90000);
  const boldBytes = makeSyntheticBoldNifti({ nx: 10, ny: 10, nz: 8, nt: 32, trSec: 2.0 });
  const shiftedMaskHdr = createNiftiHeaderFromVolume({
    dims: [10, 10, 8],
    pixDims: [1, 3, 3, 3],
    hdr: {
      affine: [
        [3, 0, 0, 18],
        [0, 3, 0, 0],
        [0, 0, 3, 0],
        [0, 0, 0, 1],
      ],
    },
  });
  const shiftedMask = Buffer.from(createUint8Nifti(new Uint8Array(10 * 10 * 8).fill(1), shiftedMaskHdr, [10, 10, 8]));
  const regText = ["probe", ...Array.from({ length: 32 }, (_, t) => Math.sin(2 * Math.PI * 0.05 * t * 2).toFixed(5))].join("\n");

  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: "synth_bold.nii",
    mimeType: "application/octet-stream",
    buffer: boldBytes,
  });
  await expect(page.locator("#fileInfo")).toContainText("synth_bold.nii", { timeout: 30000 });

  // Open optional inputs disclosure and exercise both createFileField pickers
  await page.locator("#optionalInputs > summary").click();
  await page.locator("#maskInput").setInputFiles({
    name: "shifted_mask.nii",
    mimeType: "application/octet-stream",
    buffer: shiftedMask,
  });
  await expect(page.locator("#maskInfo")).toContainText("shifted_mask.nii");

  await page.locator("#regressorInput").setInputFiles({
    name: "probe.tsv",
    mimeType: "text/tab-separated-values",
    buffer: Buffer.from(regText, "utf8"),
  });
  await expect(page.locator("#regressorInfo")).toContainText("probe.tsv (32 samples)");

  // Running with the translated mask must fail cleanly with a grid mismatch error
  await page.locator("#passes").fill("1");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText(/grid|orientation|affine/i, { timeout: 30000 });

  // Remove the mismatched mask and re-run with the external probe regressor
  await page.locator("#clearMask").click();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Rapidtide complete", { timeout: 60000 });
  await page.locator('.nd-view-tab[data-view="diagnostics"]').click();
  await expect(page.locator("#diagnosticsSummary")).toContainText("external probe");
});

test("primary real 4D BOLD example runs Rapidtide, displays Diagnostics, and downloads maps, TSV, and ZIP", async ({
  page,
}) => {
  test.setTimeout(180000);
  const example = examples[0];
  await page.goto("./");
  const downloaded = downloadedBytes(page, example.files[0].url);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 120000 });
  await expect(page.locator("#trSec")).toHaveValue("2");
  await expect(page.locator("#runButton")).toBeEnabled();
  const inputBytes = await downloaded;
  expect(inputBytes.length).toBeGreaterThan(1000000);

  // Use 2 passes for swift CI verification on full 32k-voxel real human 4D BOLD
  await page.locator("#passes").fill("2");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Rapidtide complete", { timeout: 120000 });

  for (const stage of ["maxtime", "maxcorr", "maxwidth", "r2", "fitmask", "denoised_bold", "summary", "regressors", "lag_histogram"]) {
    await expect(page.locator(`#resultList [data-stage="${stage}"]`)).toHaveCount(1);
  }

  // Open Diagnostics view tab and verify SVG charts + tables render
  await page.locator('.nd-view-tab[data-view="diagnostics"]').click();
  await expect(page.locator("#diagnosticsReport")).toBeVisible();
  await expect(page.locator("#diagnosticsCharts svg")).toHaveCount(3);
  await expect(page.locator("#summaryBody tr")).toHaveCount(4);
  await expect(page.locator("#passBody tr")).toHaveCount(2);

  // Download maxtime NIfTI, regressors TSV, and ZIP archive (checking distinct filenames)
  const [maxtimeDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="maxtime"] .nd-download-btn').click(),
  ]);
  expect(maxtimeDl.suggestedFilename()).toContain("_desc-maxtime_map.nii.gz");
  const maxtimeHdr = parseNiftiHeader(gunzipSync(readFileSync(await maxtimeDl.path())));
  expect(maxtimeHdr.dims.slice(1, 4)).toEqual([42, 56, 38]);

  const [regDl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('#resultList [data-stage="regressors"] .nd-download-btn').click(),
  ]);
  const tsvText = readFileSync(await regDl.path(), "utf8");
  expect(tsvText).toMatch(/^time_s\tinitial_probe\tpass1_refined/);

  const [zipDl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download results (ZIP)", exact: true }).click(),
  ]);
  expect(zipDl.suggestedFilename()).toBe("rapidtide_results.zip");
  const zipBuf = readFileSync(await zipDl.path());
  expect(zipBuf.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const zipEntries = listZipEntries(zipBuf);
  expect(zipEntries.length).toBe(9);
  expect(new Set(zipEntries).size).toBe(9);
  expect(zipEntries.some((name) => name.includes("_desc-maxtime_map.nii.gz"))).toBe(true);
  expect(zipEntries.some((name) => name.includes("_desc-summary_metrics.tsv"))).toBe(true);
});

for (const failure of ["download", "empty image"]) {
  test(`a failed ${failure} can retry the same example`, async ({ page }) => {
    test.setTimeout(150000);
    const example = examples[0];
    let attempts = 0;
    await page.route(example.files[0].url, (route) => {
      attempts += 1;
      if (attempts === 1) {
        return route.fulfill({ status: failure === "download" ? 503 : 200, body: "" });
      }
      return route.fallback();
    });
    await page.goto("./");
    const picker = page.getByRole("combobox", { name: "Input", exact: true });
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(picker).toBeEnabled();
    await selectExample(page, example.id);
    await expect(page.locator("#runButton")).toBeEnabled();
    expect(attempts).toBeGreaterThanOrEqual(2);
  });
}

test("cancelling during image reading prevents a late commit and permits retry", async ({ page }) => {
  test.setTimeout(150000);
  const example = examples[0];
  await page.goto("./");
  await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () {
      const blob = this;
      if (blob.size !== 352) return read.call(blob);
      Blob.prototype.arrayBuffer = read;
      return new Promise((resolve, reject) => {
        window.finishExampleRead = () => {
          read.call(blob).then(resolve, reject);
        };
      });
    };
  });
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await page.waitForFunction(() => typeof window.finishExampleRead === "function", null, { timeout: 120000 });
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  await page.evaluate(() => window.finishExampleRead());
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(picker).toBeEnabled();
  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled();
});
