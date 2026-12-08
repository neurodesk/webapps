// Tissue correction through the real workflow on Osprey's Philips PRESS sub-01
// and its defaced T1: example, voxel on the T1, fractions, corrected table and
// downloads. The MindMap segmentation runs on the CPU module without a GPU
// (about two minutes on eight cores), so that test needs LCMODEL_E2E_LARGE=1;
// typed-in fractions cover the rest of the workflow on every run.
import { test, expect } from "@playwright/test";
import { forceCpu, proxyAssets, REPLACEMENT_TIMEOUT } from "./tissue-runtime.mjs";
import { readFileSync } from "node:fs";
import { syntheticNifti } from "../../../test-utils/nifti-fixture.mjs";

const EXAMPLE = "philips-press-t1";

async function loadExample(page) {
  await proxyAssets(page);
  await forceCpu(page);
  await page.goto("/");
  await page.getByRole("combobox", { name: "Input", exact: true }).selectOption(EXAMPLE);
  await expect(page.locator("#t1Info")).toContainText("256 × 256 × 204", { timeout: 300000 });
  await expect(page.locator("#t1Canvas")).toBeVisible();
  await expect(page.locator("#viewerNotice")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 300000 });
  await expect(page.locator("#tissueSection")).toHaveAttribute("open", "");
  await expect(page.locator("#measureButton")).toBeEnabled();
}

function row(page, name) {
  return page.locator("#concBody tr").filter({ has: page.locator("td:first-child", { hasText: new RegExp(`^${name.replace(/[+]/g, "\\+")}$`) }) });
}

async function download(page, label) {
  const event = page.waitForEvent("download");
  await page.locator("#resultList .nd-volume-toggle").filter({ hasText: label }).getByRole("button", { name: "Download" }).click();
  return readFileSync(await (await event).path());
}

test("the voxel sits on the T1 and typed fractions correct the concentrations", async ({ page }) => {
  test.setTimeout(400000);
  await loadExample(page);
  // The SPAR voxel: 30 mm cube centred at (0, -45.0, 37.7) mm RAS.
  await page.locator(".nd-view-tab", { hasText: "Voxel" }).click();
  await expect(page.locator("#plotLabel")).toContainText("Voxel 30 × 30 × 30 mm at 0.0, -45.0, 37.7 mm (RAS)", { timeout: 60000 });
  await expect(page.locator("#t1Canvas")).toBeVisible();
  // Before fitting, the T1 voxel view gets the full viewer without an empty results dock.
  await expect(page.locator("#concPanel")).toBeHidden();
  // Osprey's documented fractions for this subject (SPM12): 0.60, 0.27, 0.13.
  await page.locator("#fGm").fill("0.60");
  await page.locator("#fWm").fill("0.27");
  await page.locator("#fCsf").fill("0.13");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Fit done", { timeout: 300000 });
  await expect(page.locator("#concPanel")).toBeVisible();
  await expect(page.locator("#ratioHeader")).toBeVisible();
  await expect(page.locator("#corrHeader")).toBeVisible();
  const lcm = Number(await row(page, "NAA+NAAG").locator("td").nth(1).textContent());
  const ratio = Number(await row(page, "NAA+NAAG").locator("td").nth(3).textContent());
  const corrected = Number(await row(page, "NAA+NAAG").locator("td").nth(4).textContent());
  expect(lcm).toBeGreaterThan(3);
  expect(ratio).toBeGreaterThan(1);
  expect(corrected).toBeGreaterThan(lcm);
  // Check desktop (1440x900), tablet/stacked (1024x768), and phone (390x844, 320x568) layout:
  // zero page horizontal overflow, side-by-side at >=1100px vs stacked below, sticky table headers,
  // generous stage and table heights on phones, and reachable last row.
  for (const vp of [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 390, height: 844 }, { width: 320, height: 568 }]) {
    await page.setViewportSize(vp);
    await expect(page.locator("#plot svg")).toBeVisible();
    await expect(page.locator("#concTable")).toBeVisible();
    const layout = await page.evaluate(() => {
      const stage = document.querySelector(".nd-viewer-stage").getBoundingClientRect();
      const aside = document.getElementById("concPanel");
      const asideRect = aside.getBoundingClientRect();
      aside.scrollTop = 150;
      const thRect = aside.querySelector("thead th").getBoundingClientRect();
      const stickyOffset = Math.abs(thRect.top - asideRect.top);
      return {
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        asideOverflow: aside.scrollWidth - aside.clientWidth,
        stageWidth: stage.width,
        stageHeight: stage.height,
        stageBottom: stage.bottom,
        asideTop: asideRect.top,
        asideLeft: asideRect.left,
        stageRight: stage.right,
        asideHeight: asideRect.height,
        scrollTop: aside.scrollTop,
        stickyOffset,
      };
    });
    expect(layout.pageOverflow, `page overflow at ${vp.width}x${vp.height}`).toBeLessThanOrEqual(1);
    expect(layout.stageHeight, `stage height at ${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(140);
    expect(layout.asideHeight, `aside height at ${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(140);
    if (vp.width >= 1100) {
      expect(layout.asideOverflow, `aside horizontal overflow at ${vp.width}x${vp.height}`).toBeLessThanOrEqual(1);
      expect(layout.asideLeft, `side-by-side at ${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(layout.stageRight - 2);
    } else {
      expect(layout.asideTop, `stacked below stage at ${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(layout.stageBottom - 2);
    }
    expect(layout.scrollTop, `aside scrolls at ${vp.width}x${vp.height}`).toBeGreaterThan(0);
    expect(layout.stickyOffset, `sticky thead at ${vp.width}x${vp.height}`).toBeLessThanOrEqual(2);
    const lastRow = page.locator("#concBody tr").last();
    await lastRow.scrollIntoViewIfNeeded();
    await expect(lastRow).toBeVisible();
  }
  // Switching to Voxel keeps the docked table visible, resets its scroll position,
  // and sizes the T1 canvas cleanly alongside/above the table even on 320px phones.
  await page.locator(".nd-view-tab", { hasText: "Voxel" }).click();
  await expect(page.locator("#t1Canvas")).toBeVisible();
  await expect(page.locator("#concPanel")).toBeVisible();
  const voxelPhone = await page.evaluate(() => {
    const aside = document.getElementById("concPanel");
    const canvas = document.getElementById("t1Canvas");
    const cRect = canvas.getBoundingClientRect();
    const aRect = aside.getBoundingClientRect();
    return {
      scrollTop: aside.scrollTop,
      canvasHeight: cRect.height,
      canvasBackingW: canvas.width,
      canvasBackingH: canvas.height,
      asideTop: aRect.top,
      canvasBottom: cRect.bottom,
      asideHeight: aRect.height,
    };
  });
  expect(voxelPhone.scrollTop).toBe(0);
  expect(voxelPhone.canvasHeight).toBeGreaterThanOrEqual(140);
  expect(voxelPhone.canvasBackingW).toBeGreaterThan(0);
  expect(voxelPhone.canvasBackingH).toBeGreaterThan(0);
  expect(voxelPhone.asideTop).toBeGreaterThanOrEqual(voxelPhone.canvasBottom - 2);
  expect(voxelPhone.asideHeight).toBeGreaterThanOrEqual(140);
  // Metabolites and Preprocessing tabs keep the table docked.
  await page.locator(".nd-view-tab", { hasText: "Metabolites" }).click();
  await expect(page.locator("#concPanel")).toBeVisible();
  await page.locator(".nd-view-tab", { hasText: "Fit" }).click();
  await expect(page.locator("#concPanel")).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 720 });
  // Collapsing and reopening the section keeps the fractions.
  await page.locator("#tissueSection > summary").click();
  await page.locator("#tissueSection > summary").click();
  await expect(page.locator("#fGm")).toHaveValue("0.60");
  const csv = (await download(page, "Tissue-corrected concentrations")).toString("utf8");
  expect(csv.split("\n")[0]).toMatch(/^Metabolite,LCModel \(mM\),SD \(%\),\/Cr\+PCr,Tissue-corrected \(mmol\/kg\),fGM,fWM,fCSF,/);
  expect(csv).toContain(",0.6,0.27,0.13,");
  const report = JSON.parse((await download(page, "Tissue correction inputs")).toString("utf8"));
  // Check the full-precision download: the sidebar displays three significant figures.
  // Osprey quantTiss at TE 35 / TR 2000 ms gives tNAA 25.7583426324 for 12 mM.
  const naa = report.concentrations.find((r) => r.name === "NAA+NAAG");
  expect(naa.corrected / naa.lcmodel).toBeCloseTo(25.7583426324 / 12, 6);
  expect(corrected).toBe(Number(naa.corrected.toPrecision(3)));
  expect(lcm).toBe(Number(naa.lcmodel.toPrecision(3)));
  expect(report.fractionSource).toBe("entered");
  expect(report.voxel.sizeMm).toEqual([30, 30, 30]);
  const mask = await download(page, "Voxel mask");
  expect(mask.length).toBeGreaterThanOrEqual(352 + 256 * 256 * 204 * 4);
});

test("MindMap segments the T1 and measures the voxel", async ({ page }) => {
  test.skip(!process.env.LCMODEL_E2E_LARGE, "set LCMODEL_E2E_LARGE=1: segmentation on the CPU takes minutes");
  test.setTimeout(1200000);
  await loadExample(page);
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Fit done", { timeout: 1100000 });
  await expect(page.locator("#tissueSummary")).toContainText("MindMap");
  await expect(page.locator('.nd-view-tab[data-view="voxel"]')).toHaveClass(/active/);
  await expect(page.locator("#tissueMap")).toHaveValue("gm");
  await expect(page.locator("#t1Canvas")).toBeVisible();
  const f = await Promise.all(["#fGm", "#fWm", "#fCsf"].map(async (id) => Number(await page.locator(id).inputValue())));
  // A posterior cingulate voxel on the midline: mostly grey matter, a third
  // white matter, and sulcal and interhemispheric CSF.
  expect(f[0]).toBeGreaterThan(0.4);
  expect(f[0]).toBeLessThan(0.7);
  expect(f[1]).toBeGreaterThan(0.2);
  expect(f[2]).toBeGreaterThan(0.05);
  expect(Math.abs(f[0] + f[1] + f[2] - 1)).toBeLessThan(0.002);
  await expect(page.locator("#corrHeader")).toBeVisible();
  const report = JSON.parse((await download(page, "Tissue correction inputs")).toString("utf8"));
  expect(report.fractionSource.method).toContain("MindMap");
  expect(report.fractionSource.backend).toBe("cpu");
  // MindMap writes 8-bit maps with a scale factor.
  expect((await download(page, "Grey matter map")).length).toBeGreaterThanOrEqual(352 + 256 * 256 * 204);
  await expect(page.locator("#dataInput")).toBeEnabled();
  await page.locator("#dataInput").setInputFiles({
    name: "replacement.nii", mimeType: "application/octet-stream",
    buffer: syntheticNifti({ dims: [32, 32, 32], gzip: false }),
  });
  await expect(page.locator("#t1Info")).toContainText("replacement.nii", { timeout: REPLACEMENT_TIMEOUT });
  await expect(page.locator("#fGm")).toHaveValue("");
  await expect(page.locator("#corrHeader")).toBeHidden();
  await expect(page.locator('#resultList [data-stage="gmMap"]')).toHaveCount(0);
  await expect(page.locator("#t1Canvas")).toBeVisible();
});

test("a GPU run that fails is measured on the CPU instead", async ({ page }) => {
  test.skip(!process.env.LCMODEL_E2E_LARGE, "set LCMODEL_E2E_LARGE=1: segmentation on the CPU takes minutes");
  test.setTimeout(1200000);
  await proxyAssets(page);
  // The page and worker both see a usable WebGPU adapter, so the app picks
  // WebGPU and the worker tries to fetch MindMap's WebGPU weights even in
  // headless Chromium without a GPU. Aborting the weights request makes the
  // GPU run fail deterministically and exercise the real CPU fallback.
  let blockedGpuRequests = 0;
  await page.context().route(/(?:models\/mindmap\.bin|brainchop-mindmap-gl\.(?:js|wasm))$/, (route) => {
    blockedGpuRequests += 1;
    return route.abort();
  });
  const gpuShim = `(() => {
    const limits = { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 256 * 1024 * 1024, maxComputeWorkgroupStorageSize: 32768 };
    const device = { limits, features: new Set(), lost: new Promise(() => {}), destroy() {} };
    const adapter = { info: { isFallbackAdapter: false }, features: new Set(), limits, requestDevice: async () => device };
    Object.defineProperty(navigator, "gpu", { configurable: true, value: { requestAdapter: async () => adapter, getPreferredCanvasFormat: () => "bgra8unorm" } });
  })();\n`;
  await page.context().route(/\/tissue-worker-[^/]+\.js$/, async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      contentType: "text/javascript",
      body: gpuShim + (await response.text()),
    });
  });
  await page.addInitScript(gpuShim);
  await page.goto("/");
  await page.getByRole("combobox", { name: "Input", exact: true }).selectOption(EXAMPLE);
  await expect(page.locator("#t1Info")).toContainText("256 × 256 × 204", { timeout: 300000 });
  await expect(page.locator("#measureButton")).toBeEnabled();
  await page.locator("#measureButton").click();
  const log = page.locator("#technicalLog");
  await expect(log).toContainText("Segmenting with MindMap on webgpu");
  await expect(log).toContainText("segmenting on the CPU instead", { timeout: 120000 });
  expect(blockedGpuRequests).toBeGreaterThan(0);
  await expect(page.locator("#tissueSummary")).toContainText("MindMap", { timeout: 1100000 });
  await expect(log).toContainText("MindMap tissue maps on cpu");
});

test("both failed segmentation attempts retain their last 40 module log lines", async ({ page }) => {
  test.setTimeout(400000);
  await proxyAssets(page);
  await page.context().route(/\/tissue-worker-[^/]+\.js$/, async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      contentType: "text/javascript",
      body: `self.onmessage = ({ data: { options } }) => {
      const backend = options.backend;
      const log = Array.from({ length: 45 }, (_, index) => backend + " module line " + index);
      self.postMessage({ error: backend + " module failed", log });
      };`,
    });
  });
  await page.addInitScript(() => {
    const adapter = { info: { isFallbackAdapter: false }, features: new Set(["shader-f16"]) };
    Object.defineProperty(navigator, "gpu", { value: { requestAdapter: async () => adapter } });
  });
  await page.goto("/");
  await page.getByRole("combobox", { name: "Input", exact: true }).selectOption(EXAMPLE);
  await expect(page.locator("#measureButton")).toBeEnabled({ timeout: 300000 });
  await page.locator("#measureButton").click();
  await expect(page.locator("#statusText")).toContainText("Segmentation failed: cpu module failed");
  const log = page.locator("#technicalLog");
  for (const backend of ["webgpu", "cpu"]) {
    await expect(log).toContainText(`MindMap: ${backend} module line 5`);
    await expect(log).toContainText(`MindMap: ${backend} module line 44`);
    await expect(log).not.toContainText(`MindMap: ${backend} module line 0`);
  }
  await expect(page.locator("#measureButton")).toBeEnabled();
  for (const id of ["#fGm", "#fWm", "#fCsf"]) await expect(page.locator(id)).toHaveValue("");
});
