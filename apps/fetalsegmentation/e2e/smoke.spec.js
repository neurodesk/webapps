// Browser end-to-end tests for SVRTK Fetal Segmentation (BOUNTI) against the built, header-served app.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));
const manifest = JSON.parse(readFileSync(new URL("../../../models/fetalsegmentation.manifest.json", import.meta.url), "utf8"));
const ortDistDir = dirname(createRequire(import.meta.url).resolve("onnxruntime-web/webgpu"));

test("app boots with shared app bar, theme switch and cross-origin isolation", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await bar.getByRole("button", { name: "About", exact: true }).click();
  const aboutDialog = page.getByRole("dialog");
  await expect(aboutDialog).toBeVisible();
  await expect(aboutDialog.getByRole("heading", { name: `About ${automation.title}`, exact: true })).toBeVisible();
  await aboutDialog.getByRole("button", { name: "Close" }).click();
  await bar.locator("[data-neurodesk-theme-toggle]").click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

test("protocol and mode controls synchronize and validate gestational age", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#modeField")).toBeVisible();
  await expect(page.locator("#gaField")).toBeVisible();
  await page.locator("#protocolSelect").selectOption("bet");
  await expect(page.locator("#modeField")).toBeHidden();
  await expect(page.locator("#gaField")).toBeHidden();
  await expect(page.locator("#modelHint")).toContainText("1 model");

  await page.locator("#protocolSelect").selectOption("bounti-early");
  await expect(page.locator("#modeField")).toBeVisible();
  await page.locator("#modeSelect").selectOption("flip-tta");
  await expect(page.locator("#modelHint")).toContainText("2 models");
  await expect(page.locator("#modelHint")).toContainText("L/R flip");
});

test("dHCP 30w fetal brain example runs BOUNTI 19-label segmentation, populates Volumes table, and downloads NIfTI + CSV + JSON", { tag: '@heavy' }, async ({ page }) => {
  test.setTimeout(480000);
  await page.goto("/");
  await selectExample(page, "dhcp-fetal-t2w-30w");
  await expect(page.locator("#fileInfo")).toContainText("dhcp-fetal-t2w-30w.nii.gz", { timeout: 120000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#gaInput")).toHaveValue("30");

  await page.locator("#advancedSettings").evaluate((section) => { section.open = true; });
  await page.locator("#backend").selectOption("wasm");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Segmentation complete", { timeout: 420000 });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  // Check Volumes report tab (19 BOUNTI structures + composite regions)
  await page.getByRole("button", { name: "Volumes", exact: true }).click();
  await expect(page.locator("#reportView")).toBeVisible();
  await expect(page.locator("#reportTable tbody tr")).toHaveCount(19);
  await expect(page.locator("#compositeTable tbody tr")).toHaveCount(13);
  await page.locator("#reportSearch").fill("thalamus");
  await expect(page.locator("#reportTable tbody tr")).toHaveCount(2);
  await page.locator("#reportSearch").fill("");

  // Download BOUNTI 19-label NIfTI and verify dimensions, uint8 datatype, and all 19 labels
  const segDownloadPromise = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle", { hasText: "BOUNTI 19-label mask" }).getByRole("button", { name: "Download", exact: true }).click();
  const segDownload = await segDownloadPromise;
  expect(segDownload.suggestedFilename()).toBe("dhcp-fetal-t2w-30w-mask-brain_bounti-19.nii.gz");
  const nifti = gunzipSync(readFileSync(await segDownload.path()));
  expect([nifti.readInt16LE(42), nifti.readInt16LE(44), nifti.readInt16LE(46)]).toEqual([180, 221, 180]);
  expect(nifti.readInt16LE(70)).toBe(2);
  const uniqueLabels = new Set(nifti.subarray(352));
  expect(uniqueLabels.size).toBe(20);

  // Download CSV volumetry report
  const csvDownloadPromise = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle", { hasText: "Volumetry report (CSV)" }).getByRole("button", { name: "Download", exact: true }).click();
  const csvDownload = await csvDownloadPromise;
  expect(csvDownload.suggestedFilename()).toBe("dhcp-fetal-t2w-30w-mask-brain_bounti-19-volumetry.csv");
  const csvText = readFileSync(await csvDownload.path(), "utf8");
  expect(csvText).toContain("Cortical GM Left");
  expect(csvText).toContain("normative_percentile");

  // Download JSON volumetry report
  const jsonDownloadPromise = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle", { hasText: "Volumetry report (JSON)" }).getByRole("button", { name: "Download", exact: true }).click();
  const jsonDownload = await jsonDownloadPromise;
  expect(jsonDownload.suggestedFilename()).toBe("dhcp-fetal-t2w-30w-mask-brain_bounti-19-volumetry.json");
  const reportJson = JSON.parse(readFileSync(await jsonDownload.path(), "utf8"));
  expect(reportJson.schema).toBe("neurodesk.fetalsegmentation.bounti.v1");
  expect(reportJson.volumetry.detectedCount).toBe(19);

  // Open mask editor toolbar, verify controls appear, then cancel
  const editButton = page.locator("#resultList .nd-volume-toggle", { hasText: "BOUNTI 19-label mask" }).getByRole("button", { name: "Edit", exact: true });
  await editButton.click();
  const editorBar = page.locator("nd-mask-editor");
  await expect(editorBar).toBeVisible();
  await expect(editButton).toBeDisabled();
  await editorBar.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(editorBar).toBeHidden();
  await expect(editButton).toBeEnabled();
  await expect(page.locator("#statusText")).toContainText("Edit discarded");
});

for (const failure of ["download", "empty image"]) {
  test(`a failed ${failure} can retry the same example`, async ({ page }) => {
    const example = examples[0];
    let attempts = 0;
    await page.route(example.files[0].url, (route) => {
      attempts++;
      if (attempts === 1) {
        return route.fulfill({ status: failure === "download" ? 503 : 200, body: "" });
      }
      return route.continue();
    });
    await page.goto("/");
    const picker = page.getByRole("combobox", { name: "Input", exact: true });
    await picker.selectOption(example.id);
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 30000 });
    await expect(page.locator("#runButton")).toBeDisabled();
    await expect(picker).toBeEnabled();
    await selectExample(page, example.id);
    await expect(page.locator("#runButton")).toBeEnabled({ timeout: 120000 });
    expect(attempts).toBe(2);
  });
}

test("cancelling example download aborts cleanly and allows retry", async ({ page }) => {
  const example = examples[0];
  let releaseFirst;
  let attempts = 0;
  await page.route(example.files[0].url, async (route) => {
    attempts++;
    if (attempts === 1) {
      await new Promise((resolve) => { releaseFirst = resolve; });
      return route.abort("aborted").catch(() => {});
    }
    return route.continue();
  });
  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  const cancelDownload = page.getByRole("button", { name: "Cancel example download", exact: true });
  await expect(cancelDownload).toBeVisible({ timeout: 10000 });
  await cancelDownload.click();
  releaseFirst?.();
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(picker).toBeEnabled({ timeout: 15000 });
  await selectExample(page, example.id);
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 120000 });
  expect(attempts).toBe(2);
});

test("cancelling an active segmentation run terminates the worker and re-enables controls", async ({ page }) => {
  await page.goto("/");
  await selectExample(page, "dhcp-fetal-t2w-30w");
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 120000 });
  await page.locator("#protocolSelect").selectOption("bet");
  await page.locator("#advancedSettings").evaluate((section) => { section.open = true; });
  await page.locator("#backend").selectOption("wasm");
  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible({ timeout: 10000 });
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toContainText("Cancelled", { timeout: 15000 });
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("all three pinned BOUNTI and BET ONNX models execute natively on WebGPU and match WASM logits", async ({ page }) => {
  test.setTimeout(180000);
  await page.context().route("**/__ort-test/*", (route) => {
    const name = new URL(route.request().url()).pathname.split("/__ort-test/")[1];
    const body = readFileSync(join(ortDistDir, name));
    const contentType = name.endsWith(".wasm") ? "application/wasm" : "application/javascript";
    return route.fulfill({
      status: 200,
      contentType,
      headers: { "Cross-Origin-Resource-Policy": "same-origin" },
      body,
    });
  });
  await page.goto("/");
  const results = await page.evaluate(async (assets) => {
    const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
    if (!adapter) return { skipped: true, models: [] };
    const ort = await import("/__ort-test/ort.webgpu.min.mjs");
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = {
      wasm: "/__ort-test/ort-wasm-simd-threaded.asyncify.wasm",
      mjs: "/__ort-test/ort-wasm-simd-threaded.asyncify.mjs",
    };
    const inputData = new Float32Array(16 * 16 * 16);
    for (let i = 0; i < inputData.length; i++) inputData[i] = ((i * 73) % 997) / 997;

    const models = [];
    for (const asset of assets) {
      const resp = await fetch(asset.url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${asset.filename}`);
      const bytes = new Uint8Array(await resp.arrayBuffer());
      const gpuSess = await ort.InferenceSession.create(bytes, { executionProviders: ["webgpu"] });
      const cpuSess = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] });
      try {
        const tGpu = new ort.Tensor("float32", inputData, [1, 1, 16, 16, 16]);
        const tCpu = new ort.Tensor("float32", inputData, [1, 1, 16, 16, 16]);
        const rGpu = await gpuSess.run({ [gpuSess.inputNames[0]]: tGpu });
        const rCpu = await cpuSess.run({ [cpuSess.inputNames[0]]: tCpu });
        const dGpu = await rGpu[gpuSess.outputNames[0]].getData();
        const dCpu = await rCpu[cpuSess.outputNames[0]].getData();
        let maxDiff = 0;
        for (let i = 0; i < dGpu.length; i++) {
          const d = Math.abs(dGpu[i] - dCpu[i]);
          if (d > maxDiff) maxDiff = d;
        }
        tGpu.dispose();
        tCpu.dispose();
        rGpu[gpuSess.outputNames[0]].dispose();
        rCpu[cpuSess.outputNames[0]].dispose();
        models.push({ id: asset.id, outLen: dGpu.length, maxDiff });
      } finally {
        await gpuSess.release();
        await cpuSess.release();
      }
    }
    return { skipped: false, models };
  }, manifest.assets);

  expect(results.skipped).toBe(false);
  expect(results.models).toHaveLength(3);
  for (const m of results.models) {
    expect(m.maxDiff).toBeLessThan(1e-2);
  }
});
