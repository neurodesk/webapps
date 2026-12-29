// Viewer regression tests on a SYNTHETIC result (spheres, not MRI-derived; see
// fixtures/synthetic-result.js). A substitute pipeline worker returns the result, so
// no model runs; the application's own packaging worker, result list, display
// controls and NiiVue rendering are exercised unchanged. Rendering is checked on the
// real screen (the WebGL canvas and the contour overlay above it), with colour-class pixel
// counts and coverage sums rather than exact pixels.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { CENTERS, NATIVE_TO_MNI, PIAL_RADIUS, WHITE_RADIUS, apply, syntheticResult, substitutePipelineWorker } from "./fixtures/synthetic-result.js";

const { result, nifti } = syntheticResult();
const input = { name: "synthetic-oblique-phantom.nii", mimeType: "application/octet-stream", buffer: Buffer.from(nifti) };

// Default surface colours (src/viewer/viewer.ts) and two test colours.
const WHITE = [34, 229, 255];
const PIAL = [255, 79, 216];
const GREEN = [0, 255, 0];
const BLUE = [0, 64, 255];

async function reconstruct(page, { workers, selected = input, previewUnavailable = false } = {}) {
  await page.route("**/pipeline.worker-*.js", async route => {
    if (workers) workers.count += 1;
    await route.fulfill({ response: await route.fetch(), body: substitutePipelineWorker(result, { expectedInput: previewUnavailable ? selected.buffer : undefined }) });
  });
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles(selected);
  await expect(page.locator("#statusText")).toHaveText(previewUnavailable
    ? "MRI loaded, but could not display the image preview."
    : "MRI loaded");
  if (previewUnavailable) await expect(page.locator("#emptyState")).toContainText("MRI preview unavailable");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Reconstruction ready", { timeout: 60000 });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  // Display opens beside the viewer; on a stacked phone layout it stays collapsed.
  const phone = (page.viewportSize()?.width ?? 1280) <= 780;
  if (!phone) await expect(page.locator("#displaySection")).toHaveAttribute("open", "");
  if (!phone) await expect(page.locator("#inputSection")).not.toHaveAttribute("open", "");
}

/** Hide the crosshair, so edge and colour measurements see only the MRI and the contours. */
async function hideCrosshair(page) {
  if (!await page.locator("#mriSettings").evaluate(node => node.open)) await page.locator("#mriSettings > summary").click();
  await page.locator("#crosshairToggle").uncheck();
}

/**
 * RGBA pixels of the viewer canvas once it has settled: display changes go through an
 * asynchronous queue during which the viewer region is aria-busy; then let NiiVue's
 * pending frames reach the screen.
 */
async function canvas(page) {
  await expect(page.locator("#viewer")).not.toHaveAttribute("aria-busy", "true", { timeout: 30000 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  // An element screenshot is the screen region: the WebGL canvas with the overlay on top.
  const png = await page.locator("#gl1").screenshot();
  // Keep both transfers as typed arrays so Playwright does not serialize
  // millions of individual RGBA values for each screenshot.
  return page.evaluate(async bytes => {
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const { width, height } = bitmap;
    const context = new OffscreenCanvas(width, height).getContext("2d");
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const { data } = context.getImageData(0, 0, width, height);
    return { width, height, data: new Uint8Array(data.buffer) };
  }, new Uint8Array(png));
}

function pixels(image, rgb, tolerance = 45) {
  const found = [];
  for (let i = 0; i < image.data.length; i += 4) {
    if (Math.abs(image.data[i] - rgb[0]) <= tolerance && Math.abs(image.data[i + 1] - rgb[1]) <= tolerance && Math.abs(image.data[i + 2] - rgb[2]) <= tolerance) {
      found.push([(i / 4) % image.width, Math.floor(i / 4 / image.width)]);
    }
  }
  return found;
}

const meanX = points => points.reduce((sum, [x]) => sum + x, 0) / points.length;
const meanY = points => points.reduce((sum, [, y]) => sum + y, 0) / points.length;

/**
 * Line coverage of a pure-green contour over a grey image: a pixel c·green + (1 − c)·grey has
 * G − (R + B)/2 = 255·c, so the sum is the drawn area in pixels (halo pixels add nothing).
 */
function greenInk(image) {
  let ink = 0;
  let x = 0;
  let y = 0;
  for (let i = 0; i < image.data.length; i += 4) {
    const c = Math.max(0, Math.min(1, (image.data[i + 1] - (image.data[i] + image.data[i + 2]) / 2) / 255));
    if (c < 0.05) continue;
    ink += c;
    x += c * ((i / 4) % image.width);
    y += c * Math.floor(i / 4 / image.width);
  }
  return { ink, x: x / ink, y: y / ink };
}

/** 8-connected groups of the given pixels. */
function components(points) {
  const key = ([x, y]) => `${x},${y}`;
  const left = new Set(points.map(key));
  let count = 0;
  for (const point of points) {
    if (!left.delete(key(point))) continue;
    count++;
    const stack = [point];
    while (stack.length) {
      const [x, y] = stack.pop();
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const next = `${x + dx},${y + dy}`;
        if (left.delete(next)) stack.push([x + dx, y + dy]);
      }
    }
  }
  return count;
}

/** World position of the crosshair from the location readout. */
async function crosshairMM(page) {
  const pattern = /x ([+-][\d.]+)\s+y ([+-][\d.]+)\s+z ([+-][\d.]+)/;
  // The readout follows NiiVue's location event, which can land a frame after the click.
  await expect(page.locator("#location")).toHaveText(pattern);
  return pattern.exec(await page.locator("#location").textContent()).slice(1).map(Number);
}

function changed(a, b, threshold = 24) {
  let count = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    if (Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]) > threshold) count++;
  }
  return count;
}

/**
 * Fraction of contour pixels that lie on an intensity edge of the MRI drawn without
 * contours: the synthetic MRI changes intensity exactly at each surface.
 */
function edgeAlignment(contours, mri, radius = 3) {
  let aligned = 0;
  for (const [x, y] of contours) {
    let low = 255;
    let high = 0;
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const i = ((y + dy) * mri.width + (x + dx)) * 4;
        const [r, g, b] = mri.data.slice(i, i + 3);
        if (r === undefined || Math.max(r, g, b) - Math.min(r, g, b) > 12) continue; // grey MRI only, not the crosshair
        low = Math.min(low, r);
        high = Math.max(high, r);
      }
    }
    if (high - low > 30) aligned++;
  }
  return aligned / contours.length;
}

async function expectContoursOnEdges(page, label) {
  const withContours = await canvas(page);
  const white = pixels(withContours, WHITE);
  const pial = pixels(withContours, PIAL);
  expect(white.length, `${label}: white contour pixels`).toBeGreaterThan(40);
  expect(pial.length, `${label}: pial contour pixels`).toBeGreaterThan(40);
  await page.locator("#contoursToggle").uncheck();
  const mri = await canvas(page);
  expect(pixels(mri, WHITE).length, `${label}: white pixels without contours`).toBeLessThan(5);
  expect(pixels(mri, PIAL).length, `${label}: pial pixels without contours`).toBeLessThan(5);
  const alignment = edgeAlignment([...white, ...pial], mri);
  if (alignment <= 0.9) {
    await page.locator("#gl1").screenshot({ path: test.info().outputPath(`${label}-mri.png`) });
    await page.locator("#contoursToggle").check();
    await page.locator("#gl1").screenshot({ path: test.info().outputPath(`${label}-contours.png`) });
  }
  expect(alignment, `${label}: contour pixels on MRI edges`).toBeGreaterThan(0.9);
  await page.locator("#contoursToggle").check();
}

/**
 * Click sampled contour pixels and read the world position NiiVue reports: each must lie
 * on its sphere (in MNI152 after the fixture's own native → MNI152 transform).
 */
async function radialErrors(page, rgb, radius, space) {
  const image = await canvas(page);
  const contour = pixels(image, rgb, 30);
  expect(contour.length).toBeGreaterThan(40);
  const box = await page.locator("#gl1").boundingBox();
  const scale = box.width / image.width;
  const errors = [];
  for (let n = 0; n < 8; n++) {
    const [x, y] = contour[Math.floor((n + 0.5) * contour.length / 8)];
    await page.mouse.click(box.x + (x + 0.5) * scale, box.y + (y + 0.5) * scale);
    const text = await page.locator("#location").textContent();
    let point = /x ([+-][\d.]+)\s+y ([+-][\d.]+)\s+z ([+-][\d.]+)/.exec(text).slice(1).map(Number);
    if (space === "native") point = apply(NATIVE_TO_MNI, point);
    const distance = Math.min(...Object.values(CENTERS).map(c => Math.hypot(point[0] - c[0], point[1] - c[1], point[2] - c[2])));
    errors.push(Math.abs(distance - radius));
  }
  return errors;
}

/** Click the centroid of the pixels of one contour colour (moves the in-plane crosshair). */
async function clickCentroid(page, rgb) {
  const image = await canvas(page);
  const points = pixels(image, rgb, 30);
  expect(points.length).toBeGreaterThan(40);
  const box = await page.locator("#gl1").boundingBox();
  const scale = box.width / image.width;
  const left = points.filter(([x]) => x < meanX(points));
  const y = left.reduce((sum, [, py]) => sum + py, 0) / left.length;
  await page.mouse.click(box.x + (meanX(left) + 0.5) * scale, box.y + (y + 0.5) * scale);
}

async function download(page, selector) {
  const pending = page.waitForEvent("download");
  await page.locator(selector).click();
  const file = await pending;
  return createHash("sha256").update(await readFile(await file.path())).digest("hex");
}

test.describe("SimCortex viewer (synthetic result)", () => {
  // Software (SwiftShader) WebGL makes every redraw slow; the contour test clicks often.
  test.describe.configure({ timeout: 300000 });

  test("contours follow the exact surface intersections in native and MNI152 slices", { tag: '@heavy' }, async ({ page }) => {
    test.setTimeout(600_000);
    await reconstruct(page);
    await expect(page.locator("#spaceSelect")).toHaveValue("native");
    await expect(page.locator("#spaceSelect")).toBeVisible();
    await expect(page.locator(".nd-view-tab[data-view=all]")).toHaveAttribute("aria-pressed", "true");
    await hideCrosshair(page);
    // Oblique native acquisition with native-space surfaces.
    await expectContoursOnEdges(page, "native 3-plane");

    // One surface at a time: hiding both white surfaces removes every white contour.
    await page.locator("#surface-lh_white").uncheck();
    await page.locator("#surface-rh_white").uncheck();
    expect(pixels(await canvas(page), WHITE).length).toBeLessThan(5);
    expect(pixels(await canvas(page), PIAL).length).toBeGreaterThan(40);
    await page.locator("#surface-lh_white").check();
    await page.locator("#surface-rh_white").check();

    // Left on the left (neurological), left on the right (radiological).
    await page.locator("#color-lh_pial").fill("#00ff00");
    await page.locator("#color-rh_pial").fill("#0040ff");
    let image = await canvas(page);
    expect(meanX(pixels(image, GREEN))).toBeLessThan(meanX(pixels(image, BLUE)));
    await page.locator("#conventionSelect").selectOption("radiological");
    image = await canvas(page);
    expect(meanX(pixels(image, GREEN))).toBeGreaterThan(meanX(pixels(image, BLUE)));
    await page.locator("#conventionSelect").selectOption("neurological");
    await page.locator("#resetSurfaces").click();
    await expect(page.locator("#color-lh_pial")).toHaveValue("#ff4fd8");

    // Geometry: contour pixels are on the surfaces (within a display pixel, ~0.6 mm) in the
    // oblique native space, which NiiVue shows resampled onto an axis-aligned grid.
    await page.locator(".nd-view-tab[data-view=axial]").click();
    for (const [rgb, radius] of [[WHITE, WHITE_RADIUS], [PIAL, PIAL_RADIUS]]) {
      expect(Math.max(...await radialErrors(page, rgb, radius, "native"))).toBeLessThan(0.6);
    }
    await expect(page.locator("#location")).toContainText("scanner RAS");
    // The probes leave the crosshair on a pial contour; re-centre it inside a hemisphere so
    // the coronal plane below cuts both spheres.
    await clickCentroid(page, WHITE);

    // Single planes, then MNI152 space with its own MRI and surfaces.
    await expectContoursOnEdges(page, "native axial");
    // The coronal plane now cuts the left sphere through its centre, where the surfaces are
    // perpendicular to the slice (where NiiVue's Crosscut drew hairlines); check its geometry.
    await page.locator(".nd-view-tab[data-view=coronal]").click();
    await expect(page.locator(".nd-view-tab[data-view=coronal]")).toHaveAttribute("aria-pressed", "true");
    expect(Math.max(...await radialErrors(page, PIAL, PIAL_RADIUS, "native"))).toBeLessThan(0.6);
    await page.locator(".nd-view-tab[data-view=all]").click();
    await page.locator("#spaceSelect").selectOption("MNI152");
    await expectContoursOnEdges(page, "MNI152 3-plane");
    await page.locator(".nd-view-tab[data-view=coronal]").click();
    expect(Math.max(...await radialErrors(page, PIAL, PIAL_RADIUS, "MNI152"))).toBeLessThan(0.6);

    // Sagittal through the left hemisphere: click its contour centre in the axial plane first.
    await page.locator(".nd-view-tab[data-view=axial]").click();
    await page.locator("#color-lh_pial").fill("#00ff00");
    const green = pixels(await canvas(page), GREEN);
    const box = await page.locator("#gl1").boundingBox();
    const scale = box.width / (await canvas(page)).width;
    await page.mouse.click(box.x + meanX(green) * scale, box.y + green.reduce((s, [, y]) => s + y, 0) / green.length * scale);
    await expect(page.locator("#location")).toContainText("MNI152");
    await page.locator(".nd-view-tab[data-view=sagittal]").click();
    image = await canvas(page);
    // A plane through the sphere centre cuts the surface perpendicularly. The contour is one
    // closed, unbroken line there (NiiVue's Crosscut drew a dotted hairline), and the right
    // pial surface is absent.
    const sagittal = pixels(image, GREEN);
    expect(sagittal.length).toBeGreaterThan(150);
    expect(components(sagittal)).toBe(1);
    expect(pixels(image, PIAL).length).toBeLessThan(5);
  });

  test("segmentation and intensity controls change the display only; the ribbon map is download-only", { tag: '@heavy' }, async ({ page }) => {
    const workers = { count: 0 };
    await reconstruct(page, { workers });
    await page.locator("#outputFiles > summary").click();
    const before = {
      archive: await download(page, "#downloadAll"),
      seg9: await download(page, '#resultList [data-stage="seg9"] .nd-download-btn'),
      t1: await download(page, '#resultList [data-stage="t1w_mni"] .nd-download-btn'),
      surface: await download(page, '#resultList [data-stage="lh_pial_native"] .nd-download-btn'),
      ribbon: await download(page, '#resultList [data-stage="ribbon_prob"] .nd-download-btn'),
    };

    // The ribbon_prob map is a soft mask of the initial surfaces, not a probability: it is offered
    // as a download with an explanation, never as a viewer layer, View action or legend.
    await expect(page.locator("#ribbonToggle, #ribbonThreshold, #ribbonLegend")).toHaveCount(0);
    const ribbonRow = page.locator('#resultList [data-stage="ribbon_prob"]');
    // The shared result list keeps the View column; a row that cannot be viewed has it disabled.
    await expect(ribbonRow.locator(".nd-view-btn")).toBeDisabled();
    await expect(ribbonRow.locator(".nd-stage-label")).toHaveText("Soft ribbon map (deformation input)");
    await expect(ribbonRow.getByRole("button", { name: "Download Soft ribbon map (deformation input)" })).toBeEnabled();
    const explanation = ribbonRow.locator(".nd-info-icon");
    await explanation.focus();
    await expect(ribbonRow.getByRole("tooltip")).toContainText(/neither a calibrated probability/);
    await explanation.press("Escape");
    await expect(ribbonRow.getByRole("tooltip")).toBeHidden();
    await expect(page.locator('#resultList [data-stage="seg9"] .nd-view-btn')).toBeEnabled();

    // Segmentation exists in MNI152 only: in native space the section offers the switch.
    await page.locator("#segSettings > summary").click();
    await expect(page.locator("#segToggle")).toBeHidden();
    await expect(page.locator("#segNative")).toContainText("MNI152");
    await page.locator("#segSwitchSpace").click();
    await expect(page.locator("#spaceSelect")).toHaveValue("MNI152");
    await expect(page.locator("#segToggle")).toBeVisible();
    await expect(page.locator("#segToggle")).toBeFocused();
    await expect(page.locator("#segNative")).toBeHidden();
    await expect(page.locator("#segOpacityValue")).toHaveText("35%");
    await page.locator("#contoursToggle").uncheck();
    await hideCrosshair(page);
    const plain = await canvas(page);

    await page.locator("#segToggle").check();
    // The class legend opens with the first segmentation shown.
    await expect(page.locator("#segClasses")).toHaveAttribute("open", "");
    const filled = await canvas(page);
    expect(changed(plain, filled)).toBeGreaterThan(200);
    await page.locator("#segOpacity").fill("0");
    await expect(page.locator("#segOpacity")).toHaveAccessibleName("Opacity");
    await expect(page.locator("#segOpacity")).toHaveAttribute("aria-valuetext", "0%");
    expect(changed(plain, await canvas(page))).toBeLessThan(50);
    await page.locator("#segOpacity").fill("10");
    const lowFill = await canvas(page);
    expect(changed(plain, lowFill, 3)).toBeGreaterThan(100);
    expect(changed(filled, lowFill)).toBeGreaterThan(100);
    await page.locator("#segOpacity").fill("100");
    const opaque = await canvas(page);
    expect(changed(filled, opaque)).toBeGreaterThan(100);
    await page.locator("#segStyle").selectOption("outline");
    const outline = await canvas(page);
    expect(changed(opaque, outline)).toBeGreaterThan(100);
    await page.locator("#segOpacity").fill("0");
    expect(changed(plain, await canvas(page))).toBeLessThan(50);
    await page.locator("#segOpacity").fill("10");
    const lowOutline = await canvas(page);
    expect(changed(plain, lowOutline, 3)).toBeGreaterThan(100);
    await page.locator("#segOpacity").fill("35");
    const defaultOutline = await canvas(page);
    expect(changed(lowOutline, defaultOutline, 5)).toBeGreaterThan(100);
    expect(changed(defaultOutline, outline)).toBeGreaterThan(100);
    await expect(page.locator("#segLegend input")).toHaveCount(8);
    await page.locator("#segHideAll").click();
    await expect(page.locator("#segLegend input:checked")).toHaveCount(0);
    expect(changed(plain, await canvas(page))).toBeLessThan(50);
    await page.locator("#segShowAll").click();
    // Reset returns the appearance to the defaults and keeps the layer shown.
    await page.locator("#resetSeg").click();
    await expect(page.locator("#segOpacityValue")).toHaveText("35%");
    await expect(page.locator("#segStyle")).toHaveValue("filled");
    await expect(page.locator("#segToggle")).toBeChecked();
    expect(changed(filled, await canvas(page))).toBeLessThan(50);
    await page.locator("#segToggle").uncheck();
    expect(changed(plain, await canvas(page))).toBeLessThan(50);

    // Intensity window through the shared contrast control, then its Reset. The open
    // control takes a row above the canvas, so compare against a frame with it open.
    await page.locator(".nd-contrast-trigger").click();
    const contrast = page.locator("nd-contrast-control");
    await expect(contrast).toBeVisible();
    const unwindowed = await canvas(page);
    const max = contrast.getByLabel("Contrast maximum", { exact: true });
    await max.fill("60");
    await max.press("Enter");
    // The shared control applies windows asynchronously, outside the app's display queue.
    await expect.poll(async () => changed(unwindowed, await canvas(page)), { timeout: 20000 }).toBeGreaterThan(200);
    await contrast.getByRole("button", { name: "Reset", exact: true }).click();
    await expect.poll(async () => changed(unwindowed, await canvas(page)), { timeout: 20000 }).toBeLessThan(50);
    await page.locator(".nd-contrast-trigger").click();
    await expect.poll(async () => changed(plain, await canvas(page)), { timeout: 20000 }).toBeLessThan(50);

    // Left-right display lives in View options. The phantom MRI is symmetric, but the left and right
    // segmentation classes have different colours, so mirroring shows with the segmentation on.
    await page.locator("#segToggle").check();
    await page.locator("#segOpacity").fill("100");
    const neurological = await canvas(page);
    await page.locator("#conventionSelect").selectOption("radiological");
    expect(changed(neurological, await canvas(page))).toBeGreaterThan(200);
    await page.locator("#conventionSelect").selectOption("neurological");
    expect(changed(neurological, await canvas(page))).toBeLessThan(50);

    // The readout names only what is displayed: the MRI and the segmentation class, never a ribbon value.
    const area = await page.locator("#gl1").boundingBox();
    await page.mouse.click(area.x + area.width / 2 + 17, area.y + area.height / 2 + 11);
    await expect(page.locator("#location")).toContainText("T1w");
    await expect(page.locator("#location")).toContainText("segmentation:");
    await expect(page.locator("#location")).not.toContainText(/ribbon/i);


    // No reconstruction was triggered and every exported byte is unchanged.
    expect(workers.count).toBe(1);
    expect({
      archive: await download(page, "#downloadAll"),
      seg9: await download(page, '#resultList [data-stage="seg9"] .nd-download-btn'),
      t1: await download(page, '#resultList [data-stage="t1w_mni"] .nd-download-btn'),
      surface: await download(page, '#resultList [data-stage="lh_pial_native"] .nd-download-btn'),
      ribbon: await download(page, '#resultList [data-stage="ribbon_prob"] .nd-download-btn'),
    }).toEqual(before);
  });

  test("an unavailable preview retains the original input for reconstruction and download", async ({ page }) => {
    // The source has a finite scanner origin in metres. Converting it to
    // millimetres exceeds the float32 range of the normalized NIfTI-1 preview.
    const bytes = Buffer.from(nifti);
    bytes[123] = 9; // metres and seconds
    bytes.writeFloatLE(1e38, 292); // sform x translation
    const selected = { ...input, name: "synthetic-wide-origin.nii", buffer: bytes };
    await reconstruct(page, { selected, previewUnavailable: true });
    await expect(page.locator("#spaceSelect")).toHaveValue("MNI152");
    await page.locator("#outputFiles > summary").click();
    const native = page.locator('#resultList [data-stage="t1w_native"]');
    await expect(native.locator(".nd-view-btn")).toBeDisabled();
    expect(await download(page, '#resultList [data-stage="t1w_native"] .nd-download-btn'))
      .toBe(createHash("sha256").update(bytes).digest("hex"));

    // Re-running reconstruction clears outputs before refreshing the unavailable preview,
    // so the empty state shows the input-only message instead of stale MNI152/3D advice.
    // Hold the worker script response deterministically until intermediate assertions finish.
    let releaseRerun;
    const rerunGate = new Promise(resolve => { releaseRerun = resolve; });
    let rerunStarted;
    const rerunRequested = new Promise(resolve => { rerunStarted = resolve; });
    await page.unroute("**/pipeline.worker-*.js");
    await page.route("**/pipeline.worker-*.js", async route => {
      rerunStarted();
      await rerunGate;
      await route.fulfill({ response: await route.fetch(), body: substitutePipelineWorker(result, { expectedInput: bytes }) });
    });
    await page.locator("#runButton").click();
    await rerunRequested;
    await expect(page.locator("#downloadAll")).toBeDisabled();
    await expect(page.locator("#emptyState")).toContainText("The selected MRI can still be reconstructed.");
    await expect(page.locator("#emptyState")).not.toContainText("View MNI152 slices");
    releaseRerun();
    await expect(page.locator("#statusText")).toHaveText("Reconstruction ready", { timeout: 60000 });
    await expect(page.locator("#downloadAll")).toBeEnabled();
  });

  test("3D surfaces: opacity, cameras and hemisphere placement; slice contours survive", { tag: '@heavy' }, async ({ page }) => {
    await reconstruct(page);
    await page.locator(".nd-view-tab[data-view=render]").click();
    await expect(page.locator("#cameraPreset")).toBeVisible();
    await expect(page.locator("#viewHint")).toContainText("rotate");
    await expect(page.locator(".nd-contrast-trigger")).toBeDisabled();
    await page.locator("#surface-rh_white").uncheck();
    await page.locator("#surface-rh_pial").uncheck();
    await page.locator("#surface-lh_white").uncheck();
    // From the front the subject's left is on the viewer's right, and from behind on the left.
    await page.locator("#cameraPreset").selectOption("anterior");
    let image = await canvas(page);
    expect(meanX(pixels(image, PIAL, 70))).toBeGreaterThan(image.width / 2);
    await page.locator("#cameraPreset").selectOption("posterior");
    image = await canvas(page);
    expect(meanX(pixels(image, PIAL, 70))).toBeLessThan(image.width / 2);
    await expect(page.locator("#cameraPreset")).toHaveValue("");

    // MRI, segmentation and contour-style settings are not offered in the 3-D view.
    await expect(page.locator("#mriSettings")).toBeHidden();
    await expect(page.locator("#segSettings")).toBeHidden();
    await expect(page.locator("#contourStyle")).toBeHidden();
    await expect(page.locator("#contoursRow")).toBeHidden();
    await expect(page.locator("#opacity3D")).toBeVisible();

    // An opaque white surface under a translucent pial surface: the white shows through.
    await page.locator("#surface-lh_white").check();
    let inside = await canvas(page);
    expect(pixels(inside, WHITE, 70).length).toBeLessThan(20);
    await page.locator("#pialOpacity").fill("30");
    await expect(page.locator("#pialOpacityValue")).toHaveText("30%");
    inside = await canvas(page);
    expect(pixels(inside, WHITE, 90).length).toBeGreaterThan(200);
    await page.locator("#fitView").click();

    // 3-D opacity does not leak into the slice contours.
    await page.locator("#resetSurfaces").click();
    await page.locator("#pialOpacity").fill("30");
    await page.locator("#whiteOpacity").fill("30");
    await page.locator(".nd-view-tab[data-view=all]").click();
    await expect(page.locator("#cameraPreset")).toBeHidden();
    await expect(page.locator("#opacity3D")).toBeHidden();
    await expect(page.locator("#mriSettings")).toBeVisible();
    await hideCrosshair(page);
    image = await canvas(page);
    expect(pixels(image, WHITE).length).toBeGreaterThan(40);
    expect(pixels(image, PIAL).length).toBeGreaterThan(40);
  });

  test("result rows open their layer, and a new MRI clears results and display availability", async ({ page }) => {
    await reconstruct(page);
    await page.locator("#outputFiles > summary").click();
    const groups = page.locator("#resultList [role=group]");
    await expect(groups).toHaveCount(3);
    await expect(groups.nth(0)).toHaveAttribute("aria-label", /Native/);
    await expect(page.locator('#resultList [data-stage="archive"]')).toHaveCount(0);
    await expect(page.locator("#resultList .nd-download-btn")).toHaveCount(19);
    await expect(page.locator("#downloadAll")).toContainText("ZIP");
    const ribbonInfoBox = await page.locator('#resultList [data-stage="ribbon_prob"] button.nd-info-icon').boundingBox();
    expect(Math.abs(ribbonInfoBox.width - 14)).toBeLessThanOrEqual(1);
    expect(Math.abs(ribbonInfoBox.height - 14)).toBeLessThanOrEqual(1);

    await page.locator('#resultList [data-stage="seg9"] .nd-view-btn').click();
    await expect(page.locator("#spaceSelect")).toHaveValue("MNI152");
    await expect(page.locator("#segToggle")).toBeChecked();
    await page.locator('#resultList [data-stage="lh_white_native"] .nd-view-btn').click();
    await expect(page.locator("#spaceSelect")).toHaveValue("native");
    await expect(page.locator(".nd-view-tab[data-view=render]")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#surfaceList input[type=checkbox]:checked")).toHaveCount(1);
    await expect(page.locator("#surface-lh_white")).toBeChecked();

    await page.locator("#imageInput").setInputFiles({ ...input, name: "replacement.nii" });
    await expect(page.locator("#statusText")).toHaveText("MRI loaded");
    await expect(page.locator("#downloadAll")).toBeDisabled();
    await expect(page.locator("#resultList .nd-download-btn")).toHaveCount(0);
    await expect(page.locator(".nd-view-tab[data-view=render]")).toBeDisabled();
    await expect(page.locator(".nd-view-tab[data-view=all]")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#spaceSelect")).toBeHidden();
    await expect(page.locator("#surfaceSettings")).toBeHidden();
    await expect(page.locator("#segSettings")).toBeHidden();
    await expect(page.locator("#displayHint")).toBeVisible();
    await expect(page.locator("#conventionSelect")).toBeEnabled();
  });

  test("display controls are named, keyboard-operable and fit a phone", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await reconstruct(page);
    // Collapsed on a phone so the viewer stays close; it opens from the keyboard.
    await expect(page.locator("#displaySection")).not.toHaveAttribute("open", "");
    await page.locator("#displaySection > summary").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#displaySection")).toHaveAttribute("open", "");
    const unnamed = await page.locator("#displaySection, #outputSection").evaluateAll(roots => roots
      .flatMap(root => [...root.querySelectorAll("input, select, button")])
      .filter(control => !control.labels?.length && !control.getAttribute("aria-label") && !control.textContent.trim())
      .map(control => control.id || control.outerHTML.slice(0, 60)));
    expect(unnamed).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.locator("#contoursToggle").focus();
    await page.keyboard.press("Space");
    await expect(page.locator("#contoursToggle")).not.toBeChecked();
    await page.locator("#spaceSelect").focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.locator("#spaceSelect")).toHaveValue("MNI152");
    const swatch = await page.locator("#color-lh_white").boundingBox();
    expect(swatch.width).toBeGreaterThanOrEqual(24);
    await page.locator("#contourStyle > summary").click();
    const widthHelpBox = await page.getByRole("button", { name: "About the line width" }).boundingBox();
    expect(widthHelpBox.width).toBeGreaterThanOrEqual(44);
    expect(widthHelpBox.height).toBeGreaterThanOrEqual(44);
    expect(Math.abs(widthHelpBox.width - widthHelpBox.height)).toBeLessThanOrEqual(1);
    const widthSlider = page.locator("#contourWidth");
    await expect(widthSlider).toHaveAccessibleName("Line width");
    await expect(widthSlider).toHaveAttribute("aria-valuetext", "2.5 px");
    await widthSlider.focus();
    await page.keyboard.press("ArrowRight");
    await expect(widthSlider).toHaveAccessibleName("Line width");
    await expect(widthSlider).toHaveAttribute("aria-valuetext", "3 px");
    // Tapping a slice keeps the coordinate readout visible and non-zero width on a phone.
    await page.locator(".nd-view-tab[data-view=axial]").click();
    await expect(page.locator("#viewer")).not.toHaveAttribute("aria-busy", "true");
    const box = await page.locator("#gl1").boundingBox();
    await page.mouse.click(box.x + box.width / 2 + 11, box.y + box.height / 2 + 9);
    await expect(page.locator("#location")).toContainText("mm");
    const locBox = await page.locator("#location").boundingBox();
    expect(locBox.width).toBeGreaterThan(80);
  });

  test("slice navigation: wheel and keys step one slice within the volume; Ctrl-wheel zooms", { tag: '@heavy' }, async ({ page }) => {
    await reconstruct(page);
    await page.locator("#spaceSelect").selectOption("MNI152");
    await page.locator(".nd-view-tab[data-view=axial]").click();
    await expect(page.locator("#viewHint")).toContainText("scroll or ↑↓: slice");
    await canvas(page);
    const box = await page.locator("#gl1").boundingBox();
    // Off the centre: the crosshair starts there, and a click that does not move it reports nothing.
    const centre = [box.x + box.width / 2 + 17, box.y + box.height / 2 + 11];
    await page.mouse.click(...centre);
    const clicked = await crosshairMM(page);
    // The first slice step moves only along the slice normal, keeping in-plane coordinates intact.
    await page.mouse.move(...centre);
    await page.mouse.wheel(0, -100);
    await expect.poll(async () => (await crosshairMM(page))[2]).not.toBe(clicked[2]);
    const start = await crosshairMM(page);
    expect(start.slice(0, 2)).toEqual(clicked.slice(0, 2));
    // A mouse-wheel notch moves one 2 mm MNI152 slice, down: inferior; up: superior.
    await page.mouse.wheel(0, 100);
    await expect.poll(async () => (await crosshairMM(page))[2]).toBeCloseTo(start[2] - 2, 3);
    await page.mouse.wheel(0, -100);
    await expect.poll(async () => (await crosshairMM(page))[2]).toBeCloseTo(start[2], 3);
    expect((await crosshairMM(page)).slice(0, 2)).toEqual(start.slice(0, 2));
    // Small trackpad deltas add up to one slice, never more than one per event.
    for (let i = 0; i < 9; i++) await page.mouse.wheel(0, -6);
    await expect.poll(async () => (await crosshairMM(page))[2]).toBeCloseTo(start[2] + 2, 3);
    // Keys on the focused canvas: ↑/↓ and Page Up/Down.
    await page.keyboard.press("ArrowDown");
    await expect.poll(async () => (await crosshairMM(page))[2]).toBeCloseTo(start[2], 3);
    await page.keyboard.press("PageUp");
    await expect.poll(async () => (await crosshairMM(page))[2]).toBeCloseTo(start[2] + 2, 3);
    // The volume's last slice is a hard limit (MNI152 phantom: z = −39 … +39 mm).
    for (let i = 0; i < 30; i++) await page.mouse.wheel(0, -100);
    await expect.poll(async () => (await crosshairMM(page))[2]).toBeCloseTo(39, 3);
    await page.mouse.wheel(0, -100);
    await expect.poll(async () => (await crosshairMM(page))[2]).toBeCloseTo(39, 3);
    // Ctrl + wheel (and trackpad pinch) zooms; the slice stays.
    const before = await canvas(page);
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -200);
    await page.keyboard.up("Control");
    expect(changed(before, await canvas(page))).toBeGreaterThan(500);
    expect((await crosshairMM(page))[2]).toBeCloseTo(39, 3);
    // The page itself does not scroll under the viewer.
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });

  test("crosshair: hidden or fainter without moving the selected position", { tag: '@heavy' }, async ({ page }) => {
    await reconstruct(page);
    await page.locator(".nd-view-tab[data-view=axial]").click();
    await page.locator("#contoursToggle").uncheck();
    const box = await page.locator("#gl1").boundingBox();
    await page.mouse.click(box.x + box.width / 2 + 17, box.y + box.height / 2 + 11);
    const shown = await canvas(page);
    const position = await crosshairMM(page);
    await page.locator("#mriSettings > summary").click();
    await page.locator("#crosshairOpacity").fill("100");
    const strong = await canvas(page);
    expect(changed(shown, strong, 12)).toBeGreaterThan(100);
    await page.locator("#crosshairToggle").uncheck();
    const hidden = await canvas(page);
    expect(changed(shown, hidden, 12)).toBeGreaterThan(100);
    expect(await crosshairMM(page)).toEqual(position);
    // Navigation still works with the crosshair hidden.
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -100);
    await expect.poll(async () => (await crosshairMM(page))[2]).not.toBe(position[2]);

    // Screenshot exports a PNG named for the applied space and plane.
    const shotWait = page.waitForEvent("download");
    await page.getByRole("button", { name: /Save a screenshot/i }).click();
    const shot = await shotWait;
    expect(shot.suggestedFilename()).toBe("simcortex-native-axial.png");
    const pngBytes = await readFile(await shot.path());
    expect(pngBytes.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });
});

for (const dpr of [1, 2]) {
  test.describe(`contour line style at device pixel ratio ${dpr} (synthetic result)`, () => {
    // Four times the pixels at ratio 2 in software rendering.
    test.describe.configure({ timeout: dpr === 2 ? 900000 : 300000 });
    test.use({ deviceScaleFactor: dpr });

    test("width, opacity and edge change how a contour is drawn, never where", { tag: dpr === 2 ? ['@heavy', '@slow'] : '@heavy' }, async ({ page }) => {
      await reconstruct(page);
      await page.locator("#spaceSelect").selectOption("MNI152");
      await page.locator(".nd-view-tab[data-view=axial]").click();
      await hideCrosshair(page);
      for (const sid of ["lh_white", "rh_white", "rh_pial"]) await page.locator(`#surface-${sid}`).uncheck();
      await page.locator("#color-lh_pial").fill("#00ff00");
      await page.locator("#contourStyle > summary").click();
      await page.locator("#contourHalo").uncheck();

      // One closed line: a single connected group of contour pixels.
      const image = await canvas(page);
      expect(components(pixels(image, GREEN))).toBe(1);
      const green = pixels(image, GREEN);
      const diameter = Math.max(...green.map(([x]) => x)) - Math.min(...green.map(([x]) => x));
      const perimeter = Math.PI * diameter;

      // Drawn width (coverage / length) follows the setting in CSS pixels × device pixel ratio,
      // and the centre of the line does not move.
      const style = {};
      for (const width of [1, 2, 4]) {
        await page.locator("#contourWidth").fill(String(width));
        await expect(page.locator("#contourWidthValue")).toHaveText(`${width} px`);
        style[width] = greenInk(await canvas(page));
        const drawn = style[width].ink / perimeter;
        expect(drawn, `width ${width}`).toBeGreaterThan(0.75 * width * dpr);
        expect(drawn, `width ${width}`).toBeLessThan(1.3 * width * dpr);
      }
      for (const width of [1, 4]) {
        expect(Math.abs(style[width].x - style[2].x)).toBeLessThan(0.5 * dpr);
        expect(Math.abs(style[width].y - style[2].y)).toBeLessThan(0.5 * dpr);
      }

      // Opacity halves the coverage at 50 %.
      await page.locator("#contourWidth").fill("2");
      await page.locator("#contourOpacity").fill("50");
      const half = greenInk(await canvas(page));
      expect(half.ink / style[2].ink).toBeGreaterThan(0.4);
      expect(half.ink / style[2].ink).toBeLessThan(0.6);
      await page.locator("#contourOpacity").fill("100");

      // The dark edge adds dark pixels beside the line, not over it.
      const dark = image => {
        let count = 0;
        for (let i = 0; i < image.data.length; i += 4) if (image.data[i] + image.data[i + 1] + image.data[i + 2] < 45) count++;
        return count;
      };
      const plainEdge = await canvas(page);
      await page.locator("#contourHalo").check();
      const edged = await canvas(page);
      expect(dark(edged) - dark(plainEdge)).toBeGreaterThan(0.5 * perimeter);
      expect(Math.abs(greenInk(edged).ink - style[2].ink) / style[2].ink).toBeLessThan(0.15);

      // Zoom (Ctrl + wheel): the contour grows with the image, the line width stays the same.
      await page.locator("#contourHalo").uncheck();
      const box = await page.locator("#gl1").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.keyboard.down("Control");
      await page.mouse.wheel(0, -250);
      await page.keyboard.up("Control");
      const zoomed = await canvas(page);
      const zoomedGreen = pixels(zoomed, GREEN);
      const zoomedDiameter = Math.max(...zoomedGreen.map(([x]) => x)) - Math.min(...zoomedGreen.map(([x]) => x));
      expect(zoomedDiameter / diameter).toBeGreaterThan(1.3);
      const zoomedWidth = greenInk(zoomed).ink / (Math.PI * zoomedDiameter);
      expect(zoomedWidth).toBeGreaterThan(0.75 * 2 * dpr);
      expect(zoomedWidth).toBeLessThan(1.3 * 2 * dpr);
      expect(components(zoomedGreen)).toBe(1);

      // Reset restores the default style.
      await page.locator("#resetSurfaces").click();
      await expect(page.locator("#contourWidthValue")).toHaveText("2.5 px");
      await expect(page.locator("#contourOpacityValue")).toHaveText("100%");
      await expect(page.locator("#contourHalo")).toBeChecked();
    });
  });
}


test.describe("Soft ribbon explanation on touch", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });

  test("opens the explanation by tapping the info icon", async ({ page }) => {
    await reconstruct(page);
    await page.locator("#outputFiles > summary").click();
    const row = page.locator('#resultList [data-stage="ribbon_prob"]');
    const icon = row.getByRole("button", { name: "About the soft ribbon map (deformation input)" });
    const iconBox = await icon.boundingBox();
    expect(iconBox.width).toBeGreaterThanOrEqual(44);
    expect(iconBox.height).toBeGreaterThanOrEqual(44);
    expect(Math.abs(iconBox.width - iconBox.height)).toBeLessThanOrEqual(1);
    const downloadButton = row.locator(".nd-download-btn");
    const downloadBox = await downloadButton.boundingBox();
    expect(iconBox.x + iconBox.width).toBeLessThanOrEqual(downloadBox.x);
    // Tap near the edge of the 44×44 touch target to confirm the full target is active.
    await icon.tap({ position: { x: 4, y: 4 } });
    await expect(row.getByRole("tooltip")).toBeVisible();
    await expect(row.getByRole("tooltip")).toContainText("deformation-network input");
    await expect(row.locator(".nd-view-btn")).toBeDisabled();
    // Second tap toggles the explanation closed while the list stays open.
    await icon.tap({ position: { x: 40, y: 40 } });
    await expect(row.getByRole("tooltip")).toBeHidden();
    // Reopen, then dismiss by tapping non-focusable copy outside the icon.
    await icon.tap();
    await expect(row.getByRole("tooltip")).toBeVisible();
    await page.locator("#viewHint").tap();
    await expect(row.getByRole("tooltip")).toBeHidden();
    await expect(page.locator("#outputFiles")).toHaveAttribute("open", "");
    // Adjacent Download button still receives its own tap cleanly.
    const downloadEvent = page.waitForEvent("download");
    await downloadButton.tap();
    expect((await downloadEvent).suggestedFilename()).toContain("desc-ribbon_prob");
  });
});
