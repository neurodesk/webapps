// Real browser E2E suite for HippUnfold v2.4.1.
// Runs against `vite preview` (see playwright.config.js) so the built bundle,
// COOP/COEP headers, Web Workers, WASM kernels, ONNX inference, and NiiVue
// volume/surface rendering are all exercised end-to-end.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots into workspace with expected default controls", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files");
  await expect(page.locator("#model")).toHaveValue("t1w");
  await expect(page.locator("#hemispheres")).toHaveValue("both");
  await expect(page.locator("#templateContrastField")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
});

test("model selector shows template contrast only for contrast-agnostic SynthSeg", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#templateContrastField")).toBeHidden();
  await page.locator("#model").selectOption("synthseg");
  await expect(page.locator("#templateContrastField")).toBeVisible();
  await page.locator("#model").selectOption("t2w");
  await expect(page.locator("#templateContrastField")).toBeHidden();
});

test("shared app bar owns information actions and theme", async ({ page }) => {
  await page.goto("/");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator('.nd-app-dialog[data-dialog="about"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await bar.getByRole("button", { name: "Cite", exact: true }).click();
  await expect(page.locator('.nd-app-dialog[data-dialog="cite"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await bar.getByRole("button", { name: "Privacy", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
  expect(automation.app).toBe("hippunfold");
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("/");
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

for (const failure of ["download", "empty image"]) {
  test(`a failed ${failure} can retry the same example`, async ({ page }) => {
    const example = examples[0];
    let shouldFail = true;
    await page.route(example.files[0].url, (route) =>
      shouldFail
        ? route.fulfill({ status: failure === "download" ? 500 : 200, body: "" })
        : route.continue(),
    );
    await page.goto("/");
    const picker = page.getByRole("combobox", { name: "Input", exact: true });
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 15_000 });
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(picker).toBeEnabled();
    shouldFail = false;
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 60_000 });
    await expect(page.locator("#runButton")).toBeEnabled();
  });
}

test("cancelling during image reading prevents a late commit and permits retry", async ({ page }) => {
  const example = examples[0];
  await page.goto("/");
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
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(picker).toBeEnabled();
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready");
});

test("@heavy full browser unfolding produces verified surfaces, subfields, and BIDS ZIP", async ({ page }) => {
  test.setTimeout(900_000);
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto("/");
  await page.locator("select[data-neurodesk-example]").selectOption("ds002168-t1w");
  await expect(page.locator("#fileInfo")).toContainText("sub-1425_T1w.nii.gz", { timeout: 120_000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  // Configure fast single-hemisphere browser run (exercises NiftyReg, ANTs, ONNX, Shape Injection, LayNii, Rust meshing/Laplace/sGI, 2D SyN, and GIFTI/NIfTI/ZIP outputs)
  await page.locator("#hemispheres").selectOption("R");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#density").selectOption("512");
  await page.locator("#folds").selectOption("1");
  await page.locator("#runN4").uncheck();
  await page.locator("#includeDentate").uncheck();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Complete", { timeout: 840_000 });
  await expect(page.locator("#volumeTable")).toBeVisible();
  await expect(page.locator("#volumeTable tbody tr")).toHaveCount(8);

  // Switch viewer to native midthickness surface and unfolded flatmap
  const shotDir = process.env.HIPPUNFOLD_E2E_SHOTS;
  if (shotDir) await page.screenshot({ path: `${shotDir}/01-subfields-3plane.png` });
  await page.getByRole("button", { name: "Native surf", exact: true }).click();
  await expect(page.locator("#surfaceOverlayField")).toBeVisible();
  if (shotDir) {
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${shotDir}/02-native-surf-subfields.png` });
  }
  await page.locator("#surfaceOverlay").selectOption("thickness");
  if (shotDir) {
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${shotDir}/03-native-surf-thickness.png` });
  }
  await page.getByRole("button", { name: "Flatmap", exact: true }).click();
  if (shotDir) {
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${shotDir}/04-flatmap.png` });
  }
  await page.getByRole("button", { name: "3-Plane", exact: true }).click();

  // Download and validate subfield NIfTI, native surface GIFTI, TSV table, and BIDS ZIP bundle
  const downloadStage = async (stage) => {
    const dlPromise = page.waitForEvent("download");
    await page.locator(`#resultList .nd-volume-toggle[data-stage="${stage}"] .nd-download-btn`).click();
    const dl = await dlPromise;
    return { filename: dl.suggestedFilename(), bytes: readFileSync(await dl.path()) };
  };

  const sf = await downloadStage("subfields_R");
  expect(sf.filename).toContain("hemi-R");
  const sfRaw = gunzipSync(sf.bytes);
  expect(sfRaw.readInt32LE(0)).toBe(348);

  const mid = await downloadStage("surf_mid_R");
  expect(mid.filename).toMatch(/midthickness\.surf\.gii$/);
  expect(mid.bytes.toString("utf8")).toContain("NIFTI_INTENT_POINTSET");

  const unf = await downloadStage("surf_unfold_R");
  expect(unf.filename).toMatch(/space-unfold.*midthickness\.surf\.gii$/);
  expect(unf.bytes.toString("utf8")).toContain("NIFTI_INTENT_TRIANGLE");

  const vols = await downloadStage("volumes");
  const tsv = vols.bytes.toString("utf8");
  expect(tsv).toContain("Sub");
  expect(tsv).toContain("CA1");
  expect(tsv).toContain("DG");

  const zip = await downloadStage("bundle");
  expect(zip.filename).toMatch(/\.zip$/);
  expect(zip.bytes[0]).toBe(0x50);
  expect(zip.bytes[1]).toBe(0x4b);

  expect(pageErrors).toEqual([]);
});

test("@slow 5-fold ensemble runs via automation contract", async ({ page }) => {
  test.setTimeout(1_800_000);
  await page.goto("/");
  const example = examples[0];
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 120_000 });
  await page.locator("#hemispheres").selectOption("R");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#density").selectOption("512");
  await page.locator("#folds").selectOption("5");
  await page.locator("#runN4").uncheck();
  await page.locator("#includeDentate").uncheck();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Complete", { timeout: 1_700_000 });
  const dlPromise = page.waitForEvent("download");
  await page.locator('#resultList .nd-volume-toggle[data-stage="qc"] .nd-download-btn').click();
  const qc = JSON.parse(readFileSync(await (await dlPromise).path(), "utf8"));
  expect(qc.folds).toEqual([0, 1, 2, 3, 4]);
});
