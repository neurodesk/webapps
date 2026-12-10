// Real browser end-to-end suite exercising built production output via `vite preview`:
// COOP/COEP isolation, shared app bar, interactive picking, spherical brush,
// screen-space lasso, reject/restore/undo/redo, TCK/TRK/TRX + history export,
// QC, tractometry, hosted example import + retry/cancellation, and WebMCP automation.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { parseTck, writeTck } from "../src/io/tck.js";
import { parseTrk } from "../src/io/trk.js";
import { parseTrx } from "../src/io/trx.js";
import { generateSyntheticTractogram } from "../src/tractogram/synthetic.js";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("app boots with cross-origin isolation and shared app bar", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);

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

test("interactive editing workflow: pick, brush, lasso, reject, undo/redo, restore, QC, quantify, and export TCK/TRK/TRX + history", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("./");

  // 1. Load built-in synthetic validation tractogram + oblique MRI volume.
  await page.locator("#loadSyntheticBtn").click();
  await expect(page.locator("#tractInfo")).toContainText("synthetic_validation.tck", { timeout: 30_000 });
  await expect(page.locator("#volumeInfo")).toContainText("synthetic_linear_field.nii");
  await expect(page.locator("#alignmentWarning")).toBeHidden();

  const origCount = await page.evaluate(() => window.__tractstudio.getState().tractogram.streamlineCount);
  expect(origCount).toBe(72); // 24 + 24 + 20 + 4 anomalies

  // Verify MRI + tractogram defaults to 3D + Slices Hero layout,
  // and exercise volume alpha translucency, camera presets, render style, and display-only crop-to-slab.
  await expect(
    page.locator(".nd-viewer-toolbar").getByRole("button", { name: "3D + Slices", exact: true }),
  ).toHaveClass(/active/);
  const heroState = await page.evaluate(() => ({
    layout: window.__tractstudio.bridge.displayOpts.layout,
    heroFraction: window.__tractstudio.bridge.viewer.heroFraction,
  }));
  expect(heroState.layout).toBe("hero3d");
  expect(heroState.heroFraction).toBeGreaterThan(0.5);

  // Exercise Volume alpha scale + 3D Volume mode (per-voxel LUT alpha penetration + crisp 2D slices).
  await page.locator("#volumeRender3D").selectOption("composite");
  await expect
    .poll(() =>
      page.evaluate(() => ({
        alpha: window.__tractstudio.bridge.displayOpts.volumeOpacity,
        meshXRay: window.__tractstudio.bridge.viewer.meshXRay,
        colormap: window.__tractstudio.bridge.viewer.volumes[0]?.colormap,
        volOpacity: window.__tractstudio.bridge.viewer.volumes[0]?.opacity,
      })),
    )
    .toMatchObject({ alpha: 0.35, colormap: "ts_vol_alpha", volOpacity: 1 });
  expect(await page.evaluate(() => window.__tractstudio.bridge.viewer.meshXRay)).toBeGreaterThan(0.5);

  await page.locator("#volumeOpacity").fill("0.2");
  await page.locator("#volumeOpacity").dispatchEvent("input");
  await expect
    .poll(() => page.evaluate(() => window.__tractstudio.bridge.displayOpts.volumeOpacity))
    .toBeCloseTo(0.2, 2);

  await page.locator("#volumeRender3D").selectOption("slices");
  await page.locator("#volumeOpacity").fill("1");
  await page.locator("#volumeOpacity").dispatchEvent("input");
  await expect
    .poll(() => page.evaluate(() => window.__tractstudio.bridge.viewer.volumes[0]?.colormap))
    .toBe("gray");

  await page.locator('button[data-camera="A"]').click();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => Math.round(window.__tractstudio.bridge.viewer.azimuth))).toBe(180);
  await page.locator("#renderStyle").selectOption("lines");
  expect(await page.evaluate(() => window.__tractstudio.bridge.viewer.meshes[0].shaderType)).toBe("flat");
  await page.locator("#renderStyle").selectOption("tubes");
  await page.locator("#slabSettings summary").click();
  await page.locator("#slabEnabled").check();
  await page.locator("#slabThickness").fill("20");
  await page.locator("#slabThickness").dispatchEvent("change");
  // Slab crop must be display-only: source streamlineCount stays 72.
  expect(await page.evaluate(() => window.__tractstudio.getState().tractogram.streamlineCount)).toBe(72);
  await page.locator("#slabEnabled").uncheck();
  await page.locator("#resetCameraBtn").click();

  // Switch to 3D render view so render tile covers the canvas for interactive picking, brush, and lasso.
  await page.locator(".nd-viewer-toolbar").getByRole("button", { name: "3D", exact: true }).click();
  await page.waitForTimeout(300);

  // 2. Individual streamline picking by clicking the projected screen position of streamline #0.
  await page.locator("#tabEdit").click();
  await page.locator('#editStrip button[data-tool="pick"]').click();
  const clickCoords = await page.evaluate(() => {
    const { bridge, getState } = window.__tractstudio;
    const t = getState().tractogram;
    const tile = bridge.getRenderTile();
    if (!tile?.mvpMatrix || !tile?.leftTopWidthHeight) return null;
    const canvas = document.getElementById("gl1");
    const rect = canvas.getBoundingClientRect();
    const dpr = canvas.width / rect.width;
    // Project midpoint of streamline 0.
    const mid = Math.floor((t.offsets[0] + t.offsets[1]) / 2) * 3;
    const x = t.vertices[mid], y = t.vertices[mid + 1], z = t.vertices[mid + 2];
    const m = tile.mvpMatrix;
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    const ltwh = tile.leftTopWidthHeight;
    const px = ltwh[0] + (cx / cw + 1) * 0.5 * ltwh[2];
    const py = ltwh[1] + (1 - cy / cw) * 0.5 * ltwh[3];
    return { clientX: rect.left + px / dpr, clientY: rect.top + py / dpr };
  });
  expect(clickCoords).not.toBeNull();
  await page.mouse.click(clickCoords.clientX, clickCoords.clientY);
  await expect(page.locator("#pickedDetails")).toBeVisible();
  await expect(page.locator("#pickedDetails")).toContainText("Streamline ID");

  // Reject picked streamline, verify count drops, then Undo and Redo.
  await page.locator("#rejectSelBtn").click();
  await expect(page.locator("#reviewSummary")).toContainText(`Retained ${origCount - 1}/${origCount}`);
  await page.locator("#undoBtn").click();
  await expect(page.locator("#reviewSummary")).toContainText(`Retained ${origCount}/${origCount}`);
  await page.locator("#redoBtn").click();
  await expect(page.locator("#reviewSummary")).toContainText(`Retained ${origCount - 1}/${origCount}`);

  // Restore all rejected streamlines.
  await page.locator("#restoreAllBtn").click();
  await expect(page.locator("#reviewSummary")).toContainText(`Retained ${origCount}/${origCount}`);

  // 2b. Select -> Invert -> Reject (keep only originally selected), plus 1-click Keep only + Undo.
  await page.evaluate(() => window.__tractstudio.applySelectionUpdate([0, 1, 2], "replace"));
  await expect(page.locator("#reviewSummary")).toContainText("Selected 3");
  await page.locator("#quickInvertBtn").click();
  await expect(page.locator("#reviewSummary")).toContainText(`Selected ${origCount - 3}`);
  await page.locator("#quickRejectBtn").click();
  await expect(page.locator("#reviewSummary")).toContainText(`Retained 3/${origCount} · Selected 0`);
  await page.locator("#quickUndoBtn").click();
  await expect(page.locator("#reviewSummary")).toContainText(`Retained ${origCount}/${origCount}`);

  await page.evaluate(() => window.__tractstudio.applySelectionUpdate([0, 1, 2, 3], "replace"));
  await page.locator("#quickKeepOnlyBtn").click();
  await expect(page.locator("#reviewSummary")).toContainText(`Retained 4/${origCount} · Selected 0`);
  await page.locator("#quickUndoBtn").click();
  await expect(page.locator("#reviewSummary")).toContainText(`Retained ${origCount}/${origCount}`);

  // 3. Spherical brush drag across the canvas center in brush mode.
  await page.locator('#editStrip button[data-tool="brush"]').click();
  await page.locator("#brushRadius").fill("25");
  await page.locator("#brushRadius").dispatchEvent("change");
  await page.locator("#brushAction").selectOption("select");
  const overlayBox = await page.locator("#interactionOverlay").boundingBox();
  await page.mouse.move(overlayBox.x + overlayBox.width * 0.45, overlayBox.y + overlayBox.height * 0.45);
  await page.mouse.down();
  await page.mouse.move(overlayBox.x + overlayBox.width * 0.55, overlayBox.y + overlayBox.height * 0.55, { steps: 6 });
  await page.mouse.up();
  const brushedCount = await page.evaluate(() => {
    const sel = window.__tractstudio.getState().tractogram.selection;
    return sel.reduce((a, b) => a + b, 0);
  });
  expect(brushedCount).toBeGreaterThan(0);

  // 4. Screen-space lasso drag enclosing the central region.
  await page.locator("#clearSelBtn").click();
  await page.locator('#editStrip button[data-tool="lasso"]').click();
  await page.locator("#lassoMode").selectOption("visible-intersect");
  await page.locator("#lassoAction").selectOption("replace");
  const x1 = overlayBox.x + overlayBox.width * 0.2;
  const y1 = overlayBox.y + overlayBox.height * 0.2;
  const x2 = overlayBox.x + overlayBox.width * 0.8;
  const y2 = overlayBox.y + overlayBox.height * 0.8;
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  await page.mouse.move(x2, y1, { steps: 4 });
  await page.mouse.move(x2, y2, { steps: 4 });
  await page.mouse.move(x1, y2, { steps: 4 });
  await page.mouse.up();
  const lassoedCount = await page.evaluate(() => {
    const sel = window.__tractstudio.getState().tractogram.selection;
    return sel.reduce((a, b) => a + b, 0);
  });
  expect(lassoedCount).toBeGreaterThan(5);

  // Reject a deterministic QC subset (loops + sharp kinks) for clean export assertions.
  await page.locator("#tabQc").click();
  await page.locator("#qcMinLen").fill("0");
  await page.locator("#qcMaxLen").fill("0");
  await page.locator("#qcMaxAngle").fill("120");
  await page.locator("#qcMaxTort").fill("0");
  await page.locator("#qcRejectFlaggedBtn").click();
  await expect(page.locator("#qcSummary")).toContainText("Rejected");

  const expectedRetained = await page.evaluate(() => {
    const st = window.__tractstudio.getState().tractogram.reviewState;
    return st.filter((v) => v !== 2).length;
  });
  expect(expectedRetained).toBeLessThan(origCount);

  // 5. Quantify workspace: verify stats & scalar sampling along tract.
  await page.locator("#tabQuantify").click();
  await expect(page.locator("#quantStatGrid")).toContainText(`${expectedRetained} / ${origCount}`);
  await page.locator("#sampleScalarBtn").click();
  await expect(page.locator("#scalarSummary")).toBeVisible();
  await expect(page.locator("#profileChartHost svg")).toBeVisible();

  // 6. Export refined TCK, TRK, TRX + editing history JSON and verify parsed outputs.
  for (const [fmt, parser] of [
    ["tck", parseTck],
    ["trk", parseTrk],
    ["trx", parseTrx],
  ]) {
    await page.locator("#exportFormat").selectOption(fmt);
    await page.locator("#runButton").click();
    const dlPromise = page.waitForEvent("download");
    await page.locator('#resultList .nd-volume-toggle[data-stage="tractogram"] .nd-download-btn').click();
    const dl = await dlPromise;
    expect(dl.suggestedFilename()).toBe(`synthetic_validation_refined.${fmt}`);
    const bytes = readFileSync(await dl.path());
    const parsed = parser(bytes);
    expect(parsed.offsets.length - 1).toBe(expectedRetained);
  }

  const histPromise = page.waitForEvent("download");
  await page.locator('#resultList .nd-volume-toggle[data-stage="history"] .nd-download-btn').click();
  const histDl = await histPromise;
  const histJson = JSON.parse(readFileSync(await histDl.path(), "utf8"));
  expect(histJson.schemaVersion).toBe("tractstudio-history/1.0");
  expect(histJson.operations.length).toBeGreaterThanOrEqual(1);
});

test("WebMCP automation operation refines a tractogram with QC filter and exports TCK + history", async ({ page }) => {
  const synth = generateSyntheticTractogram({ callosalCount: 4, cstCount: 4, arcuateCount: 4, includeAnomalies: true });
  const tckBytes = Buffer.from(writeTck({ vertices: synth.vertices, offsets: synth.offsets }));

  await page.goto("./");
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "synth.tck",
    mimeType: "application/octet-stream",
    buffer: tckBytes,
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "tractogram" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: { removeLoops: true, maxTurningAngleDeg: 120, exportFormat: "tck" },
    });
  });
  await expect
    .poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state))
    .toBe("succeeded");
  const report = await page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).report);
  expect(report.measurements.streamlinesOriginal).toBe(16);
  expect(report.measurements.streamlinesRejected).toBe(2); // loop + sharp kink
  expect(report.measurements.streamlinesRetained).toBe(14);

  const download = page.waitForEvent("download");
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("download", { artifactId: "tractogram" }));
  const exportedBytes = readFileSync(await (await download).path());
  const parsed = parseTck(exportedBytes);
  expect(parsed.offsets.length - 1).toBe(14);
});

for (const example of examples) {
  test(`example ${example.id} loads hosted tractogram + MRI and exports refined TCK`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("./");
    await page.locator("select[data-neurodesk-example]").selectOption(example.id);
    await expect(page.locator("#tractInfo")).toContainText(example.files[0].name, { timeout: 120_000 });
    await expect(page.locator("#volumeInfo")).toContainText(example.files[1].name, { timeout: 120_000 });
    await expect(page.locator("#runButton")).toBeEnabled();

    await page.locator("#exportFormat").selectOption("tck");
    await page.locator("#runButton").click();
    const downloadPromise = page.waitForEvent("download");
    await page.locator('#resultList .nd-volume-toggle[data-stage="tractogram"] .nd-download-btn').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toContain("_refined.tck");
    const parsed = parseTck(readFileSync(await download.path()));
    expect(parsed.offsets.length - 1).toBeGreaterThan(100);
  });
}

test("a failed example download can retry the same example", async ({ page }) => {
  test.setTimeout(180_000);
  const example = examples[0];
  await page.goto("./");
  await page.context().route(example.files[0].url, (route) => route.fulfill({ status: 503, body: "Unavailable" }));

  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", {
    timeout: 60_000,
  });
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(picker).toBeEnabled();

  await page.context().unroute(example.files[0].url);
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 120_000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("cancelling during tractogram reading prevents a late commit and permits retry", async ({ page }) => {
  test.setTimeout(180_000);
  const example = examples[0];
  await page.goto("./");
  await page.evaluate(() => {
    const origRead = File.prototype.arrayBuffer;
    let trapped = false;
    File.prototype.arrayBuffer = function () {
      if (!trapped) {
        trapped = true;
        const file = this;
        return new Promise((resolve, reject) => {
          window.finishExampleRead = () => {
            File.prototype.arrayBuffer = origRead;
            origRead.call(file).then(resolve, reject);
          };
        });
      }
      return origRead.call(this);
    };
  });

  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await page.waitForFunction(() => typeof window.finishExampleRead === "function", null, { timeout: 120_000 });
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  await page.evaluate(() => window.finishExampleRead());
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#tractInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(picker).toBeEnabled();

  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 120_000,
  });
});
