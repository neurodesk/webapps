// Real browser smoke test. Proves the deployed contract that Node tests cannot:
// cross-origin isolation, worker loading, and app boot. Runs against `vite preview`
// (see playwright.config.js) so it exercises the built, header-served output.
import { test, expect } from "@playwright/test";
import { readFile } from 'node:fs/promises';
import { decodeCompactShareState } from "../src/compact_share_state.ts";

async function openTools(page) {
  if (!await page.locator("#toolsPanel").evaluate(panel => panel.open)) {
    await page.locator("#toolsPanel > summary").click();
  }
}

async function expectCanvasResolution(canvas, hiddenProxy = false) {
  await expect.poll(() => canvas.evaluate((element, hidden) => {
    const ratio = hidden ? 0.25 : window.devicePixelRatio;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 &&
      Math.abs(element.width - rect.width * ratio) <= 2 &&
      Math.abs(element.height - rect.height * ratio) <= 2;
  }, hiddenProxy)).toBe(true);
}

test('slice crosshairs have only one renderer after panning and layout changes', async ({ page }, testInfo) => {
  await page.context().route('**/crosshair-fixture/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const metadata = path.endsWith('/.zgroup')
      ? { zarr_format: 2 }
      : path.endsWith('/.zarray')
        ? {
            zarr_format: 2,
            shape: [16, 16, 16],
            chunks: [16, 16, 16],
            dtype: '|u1',
            compressor: null,
            fill_value: 0,
            order: 'C',
            filters: null,
          }
        : path.endsWith('/.zattrs') && !path.endsWith('/0/.zattrs')
          ? {
              multiscales: [{
                version: '0.4',
                axes: ['z', 'y', 'x'].map(name => ({ name, type: 'space', unit: 'millimeter' })),
                datasets: [{
                  path: '0',
                  coordinateTransformations: [{ type: 'scale', scale: [1, 1, 1] }],
                }],
              }],
            }
          : path.endsWith('/.zattrs') ? {} : null;
    await route.fulfill(metadata
      ? { contentType: 'application/json', body: JSON.stringify(metadata) }
      : { contentType: 'application/octet-stream', body: Buffer.alloc(16 ** 3, 100) });
  });
  await page.goto('/?source=custom&layout=30');
  await page.getByLabel('OME-Zarr store URL 1').fill('http://localhost:4173/crosshair-fixture/');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect(page.locator('#crosshairOverlay')).toBeVisible();
  await expect(page.locator('#crosshairLines')).toHaveAttribute('d', /^M/);
  await openTools(page);
  await page.locator('#layout').selectOption('34');
  await expect(page.locator('#nvslideView')).toBeVisible();
  await expect(page.locator('.nvslide-crosshair:visible')).toHaveCount(3);
  await expect(page.locator('#crosshairOverlay')).toBeHidden();
  await page.locator('#showCrosshair').uncheck();
  await expect(page.locator('.nvslide-crosshair:visible')).toHaveCount(0);
  await page.locator('#showCrosshair').check();
  await expect(page.locator('.nvslide-crosshair:visible')).toHaveCount(3);
  await expect(page.locator('#crosshairOverlay')).toBeHidden();
  const axialCanvas = page.locator('[data-plane="axial"] canvas');
  await axialCanvas.click({ position: { x: 50, y: 50 } });
  await expect(page.locator('#crosshairOverlay')).toBeHidden();
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await expect(page.locator('.nvslide-crosshair:visible')).toHaveCount(3);
    await expect(page.locator('#crosshairOverlay')).toBeHidden();
    await page.locator('#nvslideView').scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`crosshair-${viewport.width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const layout of ['30', '31', '33', '0']) {
    await page.locator('#layout').selectOption(layout);
    const box = await page.locator('#nv-canvas').boundingBox();
    await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.25);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3, { steps: 5 });
    await page.mouse.up();
    await expect(page.locator('#crosshairOverlay')).toBeVisible();
    await expect(page.locator('#nvslideView')).toBeHidden();
  }
});

async function createShareUrl(page) {
  await openTools(page);
  await page.getByRole("button", { name: "Create share link" }).click();
  await expect(page.locator("#shareLink")).toBeVisible();
  await expect(page.locator("#technicalLogOutput")).toContainText("Share link ready");
  return page.locator("#shareLink").inputValue();
}

async function decodedShareParams(url) {
  const state = new URL(url).searchParams.get("state");
  const params = await decodeCompactShareState(state);
  expect(params).not.toBeNull();
  return params;
}

async function readDownload(download) {
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test('hosted cell microscopy example persists across reload and exports image values', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('./');
  await page.locator('[data-neurodesk-example]').selectOption('microscopy-stack');
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', { timeout: 120_000 });
  await openTools(page);
  await expect(page.locator('#downloadNifti')).toBeEnabled();
  const pending = page.waitForEvent('download');
  await page.locator('#downloadNifti').click();
  const download = await pending;
  expect(download.suggestedFilename()).toMatch(/\.nii$/);
  const bytes = await readDownload(download);
  const header = parseNiftiHeader(bytes);
  expect(header.shape[2]).toBe(3);
  const values = new Uint16Array(bytes.buffer, bytes.byteOffset + header.voxelOffset, (bytes.byteLength - header.voxelOffset) / 2);
  expect(values.some(value => value > 0)).toBe(true);
  expect(values.some(value => value !== values[0])).toBe(true);
  const examples = JSON.parse(await readFile(new URL('../examples.json', import.meta.url), 'utf8'));
  const declaredUrls = new Set(examples.flatMap(example => example.files.map(file => file.url)));
  const repeatedRequests = [];
  const declaredAsset = url => declaredUrls.has(url.href);
  const blockDeclaredAsset = async route => {
    repeatedRequests.push(route.request().url());
    return route.abort('internetdisconnected');
  };
  await page.context().route(declaredAsset, blockDeclaredAsset);
  try {
    await page.reload();
    await page.locator('[data-neurodesk-example]').selectOption('microscopy-stack');
    await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', { timeout: 120_000 });
    expect(repeatedRequests).toEqual([]);
  } finally {
    await page.context().unroute(declaredAsset, blockDeclaredAsset);
  }
});

test('a rate-limited example host is retried instead of failing the example', async ({ page }) => {
  test.setTimeout(180_000);
  let limited = 0;
  await page.context().route('**/examples/zarro/microscopy-stack/**', async (route) => {
    if (limited < 3) {
      limited++;
      return route.fulfill({ status: 429, headers: { 'Retry-After': '1' }, body: 'Too Many Requests' });
    }
    return route.continue();
  });
  await page.goto('./');
  await page.locator('[data-neurodesk-example]').selectOption('microscopy-stack');
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', { timeout: 120_000 });
  expect(limited).toBe(3);
});

function parseNiftiHeader(buffer) {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const headerSize = view.getInt32(0, true);
  if (headerSize === 348) {
    return {
      version: 1,
      shape: [42, 44, 46].map((offset) => view.getInt16(offset, true)),
      datatypeCode: view.getInt16(70, true),
      bitpix: view.getInt16(72, true),
      voxelOffset: view.getFloat32(108, true),
      sclSlope: view.getFloat32(112, true),
      sclInter: view.getFloat32(116, true),
      calMax: view.getFloat32(124, true),
      calMin: view.getFloat32(128, true),
    };
  }
  if (headerSize === 540) {
    return {
      version: 2,
      shape: [24, 32, 40].map((offset) =>
        Number(view.getBigInt64(offset, true)),
      ),
      datatypeCode: view.getInt16(12, true),
      bitpix: view.getInt16(14, true),
      voxelOffset: Number(view.getBigInt64(168, true)),
      sclSlope: view.getFloat64(176, true),
      sclInter: view.getFloat64(184, true),
      calMax: view.getFloat64(192, true),
      calMin: view.getFloat64(200, true),
    };
  }
  throw new Error(`Unexpected NIfTI header size ${headerSize}`);
}

async function niftiEstimate(page) {
  await openTools(page);
  return page.locator("#niftiEstimate").evaluate((output) => ({
    level: Number(output.dataset.level),
    shape: (output.dataset.shape ?? "").split(",").map(Number),
    bytes: Number(output.dataset.bytes),
    version: Number(output.dataset.version),
  }));
}

async function downloadAndVerifyNifti(page, expectedFilename) {
  const estimate = await niftiEstimate(page);
  const downloadPromise = page.waitForEvent("download");
  await openTools(page);
  await page.locator("#downloadNifti").click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe(expectedFilename);
  const bytes = await readDownload(download);
  const header = parseNiftiHeader(bytes);
  expect(bytes.byteLength).toBe(estimate.bytes);
  expect(header.version).toBe(estimate.version);
  expect(header.shape).toEqual(estimate.shape);
  expect(header.voxelOffset).toBe(estimate.version === 1 ? 352 : 544);
  await expect(page.locator("#cancelButton")).toBeHidden();
  return { estimate, bytes, header };
}

// Auto contrast sets the window controls synchronously, then redraws behind an
// unawaited setVolume(). The window min and max already match before that
// redraw lands, so wait on this counter to know it happened.
async function windowCommitCount(page) {
  const commits = await page.locator("#nv-canvas").getAttribute("data-window-commits");
  return Number(commits ?? 0);
}

// Canvas capture is not synchronized with NiiVue's redraw, so one sample can
// catch an unsettled frame. Poll instead: only a canvas that never settles back
// to `anchor` fails.
async function expectCanvasUnchanged(locator, anchor) {
  await expect
    .poll(async () => (await locator.screenshot()).equals(anchor), { timeout: 10_000 })
    .toBe(true);
}

// `data-loading` reaches 0 once uploads finish, but bricks can still be
// cross-fading in. A reference captured mid-fade never recurs, so wait for two
// identical consecutive frames before using one.
async function settledCanvasScreenshot(locator) {
  let previous = await locator.screenshot();
  await expect
    .poll(async () => {
      const next = await locator.screenshot();
      const settled = next.equals(previous);
      previous = next;
      return settled;
    }, { timeout: 10_000 })
    .toBe(true);
  return previous;
}

async function clickKnownCanvasPointUntilLocationChanges(
  page,
  points,
  previousCount,
) {
  for (const point of points) {
    await page.mouse.click(point.x, point.y);
    const currentCount = await page.evaluate(() => window.__locationChangeCount);
    if (currentCount > previousCount) return point;
  }
  throw new Error("Canvas clicks did not change the crosshair location");
}

async function findInteractiveCanvasPoints(page, canvasBox, count = 4) {
  let previousCount = await page.evaluate(() => window.__locationChangeCount);
  const points = [];
  // NiiVue letterboxes slice tiles according to volume aspect ratio, so a
  // fixed canvas percentage is not guaranteed to contain image data. Probe a
  // compact CSS-pixel grid and retain proven points that map to distinct voxels.
  for (let yFraction = 0.1; yFraction < 0.95; yFraction += 0.05) {
    for (let xFraction = 0.1; xFraction < 0.95; xFraction += 0.05) {
      const x = canvasBox.x + canvasBox.width * xFraction;
      const y = canvasBox.y + canvasBox.height * yFraction;
      await page.mouse.click(x, y);
      const currentCount = await page.evaluate(() => window.__locationChangeCount);
      if (currentCount > previousCount) {
        points.push({ x, y });
        if (points.length === count) return points;
      }
      previousCount = currentCount;
    }
  }
  throw new Error(`Only ${points.length} interactive canvas points were found`);
}

test("app boots", async ({ page }) => {
  await page.goto("/?source=custom");
  await expect(page.locator(".nd-imaging-workspace")).toBeVisible();
  await expect(page.locator("#nv-canvas")).toBeVisible();
  await expect(page.locator("#source")).toHaveValue("custom");
  await expect(page.locator("#source option")).toHaveText([
    "DANDI Archive",
    "NextBrain human hemisphere",
    "OME-Zarr URL",
    "Local folder (OME-Zarr)",
    "Local files (EM, TIFF, DICOM, FITS)",
  ]);
  await expect(page.getByText("DANDI LEC SPIM example", { exact: true })).toHaveCount(0);
  await expect(page.locator("#dandiArchiveControl")).toBeHidden();
  await expect(page.locator("#zarrUrlControl")).toBeVisible();
  await page.getByLabel("OME-Zarr store URL 1").fill("https://example.org/test.ome.zarr");
  await expect(page.getByRole("button", { name: "Remove OME-Zarr store 1" })).toBeEnabled();
  await page.getByRole("button", { name: "Remove OME-Zarr store 1" }).click();
  await expect(page.getByLabel("OME-Zarr store URL 1")).toHaveValue("");
  await expect(page).not.toHaveURL(/url=/);
  await expect(page.locator("#applyZoom")).toBeDisabled();
  await expect(page.locator("#scrollZoomSpeed")).toHaveValue("5");
  await expect(page.locator("#scrollZoomSpeed")).toHaveAttribute("max", "10");
  await expect(page.locator("#detailBudget")).toHaveValue("8");
  await expect(page.locator("#scrollZoomSpeed")).toBeHidden();
  await expect(page.locator("#detailBudget")).toBeHidden();
  await expect(page.locator("#showStats")).toBeHidden();
  await expect(page.getByText("Advanced", { exact: true })).toBeVisible();
  await expect(page.locator("#panX")).toBeHidden();
  await expect(page.locator("#panY")).toBeHidden();
  await expect(page.locator("#panZ")).toBeHidden();
  await expect(page.getByText("Pan Z", { exact: true })).toHaveCount(0);
  await expect(page.locator("#axialSlice")).toBeHidden();
  await page.locator("#navigationPanel > summary").click();
  await expect(page.locator("#axialSlice")).toBeVisible();
  const topBar = page.locator(".nd-app-bar:visible");
  await expect(topBar).toHaveCount(1);
  await expect(topBar.locator(".nd-app-bar__identity")).toContainText("ZARRo");
  await expect(topBar.locator(".nd-app-bar__version")).toHaveText(/^v\d+\.\d+/);
  for (const name of ["About", "Cite", "Standalone", "Privacy", "Support", "More Apps", "GitHub"]) {
    await expect(topBar.getByRole(["Support", "More Apps", "GitHub"].includes(name) ? "link" : "button", { name })).toBeVisible();
  }
  await expect(topBar.getByRole("link", { name: "Support" })).toHaveAttribute("href", /github\.com\/neurodesk\/webapps\/issues\/new\?/);
  await expect(topBar.locator("[data-neurodesk-theme-toggle]")).toBeVisible();
  await expect(page.getByText("Export area", { exact: true })).toHaveCount(0);
  await expect(page.locator("#exportMode")).toHaveCount(0);
  await expect(page.getByText("Browser streamed", { exact: true })).toHaveCount(0);
  await expect(page.locator(".viewer-badge")).toHaveCount(0);
  await expect(page.getByText("Only visible chunks are fetched from the source.")).toHaveCount(0);
  await expect(page.getByText("Volume data stays in this browser tab.")).toHaveCount(0);
  await expect(page.getByText("Chunk spacing", { exact: true })).toHaveCount(0);
  await expect(page.locator("#status")).toBeVisible();
  await expect(page.getByText("Active detail", { exact: true })).toHaveCount(0);
  await expect(page.locator("#niftiLevel")).toBeDisabled();
  await expect(page.locator("#niftiEstimate")).toHaveText(
    "Load a volume to estimate the export.",
  );
  await expect(page.locator("#cancelButton")).toBeHidden();
});

test("page is cross-origin isolated (COOP/COEP active)", async ({ page }) => {
  await page.goto("/?source=custom");
  // Threaded ONNX Runtime needs this; asserts _headers (or the COI service worker) worked.
  const isolated = await page.evaluate(() => self.crossOriginIsolated === true);
  expect(isolated).toBe(true);
});

test("large NIfTI export reports progress and can be cancelled", async ({ page }) => {
  await page.addInitScript(() => {
    window.__niftiWriterAborted = false;
    window.__niftiWriterWrites = 0;
    window.showSaveFilePicker = async () => ({
      createWritable: async () => ({
        truncate: async () => {},
        write: async () => {
          window.__niftiWriterWrites++;
        },
        close: async () => {},
        abort: async () => {
          window.__niftiWriterAborted = true;
        },
      }),
    });
  });

  // Tile chunks are held until the test has pressed cancel, so a slow runner cannot finish
  // tile 1 first; the only write must then be the header.
  let releaseTiles;
  const tilesReleased = new Promise((resolve) => {
    releaseTiles = resolve;
  });
  const rootAttributes = {
    multiscales: [{
      axes: [
        { name: "z", unit: "millimeter" },
        { name: "y", unit: "millimeter" },
        { name: "x", unit: "millimeter" },
      ],
      datasets: [
        { path: "0", coordinateTransformations: [{ type: "scale", scale: [1, 1, 1] }] },
        { path: "1", coordinateTransformations: [{ type: "scale", scale: [1, 1024, 1024] }] },
      ],
    }],
  };
  await page.context().route("**/large-export/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/.zmetadata")) {
      await route.fulfill({ status: 404, body: "not consolidated" });
    } else if (path.endsWith("/.zgroup")) {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ zarr_format: 2 }),
      });
    } else if (path.endsWith("/.zattrs") && !/\/\d+\/\.zattrs$/.test(path)) {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(rootAttributes),
      });
    } else if (path.endsWith("/0/.zarray")) {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          zarr_format: 2,
          shape: [1, 8192, 16385],
          chunks: [1, 128, 128],
          dtype: "<u2",
          compressor: null,
          fill_value: 0,
          order: "C",
          filters: null,
        }),
      });
    } else if (path.endsWith("/1/.zarray")) {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          zarr_format: 2,
          shape: [1, 8, 17],
          chunks: [1, 8, 17],
          dtype: "<u2",
          compressor: null,
          fill_value: 0,
          order: "C",
          filters: null,
        }),
      });
    } else if (/\/\d+\/\.zattrs$/.test(path)) {
      await route.fulfill({ contentType: "application/json", body: "{}" });
    } else if (path.endsWith("/1/0.0.0")) {
      await route.fulfill({
        contentType: "application/octet-stream",
        body: Buffer.alloc(1 * 8 * 17 * 2, 1),
      });
    } else if (/\/0\/0\.\d+\.\d+$/.test(path)) {
      await tilesReleased;
      try {
        await route.fulfill({
          contentType: "application/octet-stream",
          body: Buffer.alloc(1 * 128 * 128 * 2, 2),
        });
      } catch {
        // The cancel button intentionally aborts this in-flight request.
      }
    } else {
      await route.fulfill({ status: 404, body: "not found" });
    }
  });

  await page.goto("/?source=custom&level=1&zarrLevel=1");
  await page.getByLabel("OME-Zarr store URL 1").fill(
    "http://localhost:4173/large-export/store",
  );
  await page.getByRole("button", { name: "Load volume" }).click();
  await expect(page.locator("#activeLevel")).toHaveText("L1", {
    timeout: 15_000,
  });
  await openTools(page);
  await page.locator("#niftiLevel").selectOption("0");
  expect(Number(await page.locator("#niftiEstimate").getAttribute("data-bytes")))
    .toBeGreaterThan(256 * 1024 * 1024);

  await openTools(page);
  await page.locator("#downloadNifti").click();
  await expect(page.locator("#statusText")).toContainText("Fetching tile 1 of");
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#technicalLogOutput")).toContainText(
    "Download cancelled",
  );
  releaseTiles();
  await expect(page.locator("#cancelButton")).toBeHidden();
  expect(await page.evaluate(() => window.__niftiWriterAborted)).toBe(true);
  expect(await page.evaluate(() => window.__niftiWriterWrites)).toBe(1);
});

test("translated OME-Zarr URLs load as one composite volume", async ({ page }) => {
  // This exercises the complete translated-mosaic interaction surface. GitHub's
  // shared runners can take more than a minute even though every request is
  // locally mocked, so leave enough headroom for the browser assertions.
  test.setTimeout(600_000);
  const cancelledChunkErrors = [];
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      message.text().includes("chunk upload failed AbortError")
    ) {
      cancelledChunkErrors.push(message.text());
    }
  });
  await page.addInitScript(() => {
    window.__locationChangeCount = 0;
    const dispatchEvent = EventTarget.prototype.dispatchEvent;
    EventTarget.prototype.dispatchEvent = function (event) {
      if (event.type === "locationChange") {
        window.__locationChangeCount++;
      }
      return dispatchEvent.call(this, event);
    };
  });

  let leftChunkRequests = 0;
  let rightChunkRequests = 0;
  const chunkRequestsByLevel = new Map();
  let delayLevelOneChunks = false;
  let delayedLevelOneChunkRequests = 0;
  let delayDapiMetadata = false;
  let delayDapiChunks = false;
  let dapiRootMetadataRequests = 0;
  let gateDualLayerLod = false;
  let gatedLodLevel = 1;
  let gatedDapiLodRequests = 0;
  const group = JSON.stringify({ zarr_format: 2 });
  await page.context().route("**/test-mosaic/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const isDapi = path.includes("/dapi/");
    const isRight = path.includes("/right/") || isDapi;
    const rootAttributes = {
      multiscales: [{
        axes: [
          { name: "z", unit: "millimeter" },
          { name: "y", unit: "millimeter" },
          { name: "x", unit: "millimeter" },
        ],
        datasets: [0, 1, 2, 3].map((level) => ({
          path: String(level),
          coordinateTransformations: [
            { type: "scale", scale: [0.001, 0.001, 0.001].map((value) => value * 2 ** level) },
            // Deliberately fractional and overlapping at every level.
            { type: "translation", translation: [0, 0, isRight && !isDapi ? 0.0135 : 0] },
          ],
        })),
      }],
    };
    const arrayMetadata = (level) => {
      const size = 16 / 2 ** level;
      return {
        zarr_format: 2,
        shape: [size, size, size],
        chunks: [size, size, size],
        dtype: isDapi ? "<u2" : "|u1",
        compressor: null,
        fill_value: 0,
        order: "C",
        filters: null,
      };
    };
    if (isDapi && path.endsWith("/.zattrs")) dapiRootMetadataRequests++;
    if (delayDapiMetadata && isDapi && /\.(?:zattrs|zarray)$/.test(path)) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    if (path.endsWith("/.zmetadata") && !isDapi) {
      const metadata = {
        ".zgroup": { zarr_format: 2 },
        ".zattrs": rootAttributes,
      };
      for (let level = 0; level < 4; level++) {
        metadata[`${level}/.zarray`] = arrayMetadata(level);
        metadata[`${level}/.zattrs`] = {};
      }
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ zarr_consolidated_format: 1, metadata }),
      });
    } else if (path.endsWith("/.zgroup")) {
      await route.fulfill({ contentType: "application/json", body: group });
    } else if (path.endsWith("/.zattrs") && !/\/\d+\/\.zattrs$/.test(path)) {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(rootAttributes),
      });
    } else if (/\/\d+\/\.zarray$/.test(path)) {
      const level = Number(path.match(/\/(\d+)\/\.zarray$/)?.[1] ?? 0);
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(arrayMetadata(level)),
      });
    } else if (/\/\d+\/\.zattrs$/.test(path)) {
      await route.fulfill({ contentType: "application/json", body: "{}" });
    } else if (/\/\d+\/0\.0\.0$/.test(path)) {
      const level = Number(path.match(/\/(\d+)\/0\.0\.0$/)?.[1] ?? 0);
      const size = 16 / 2 ** level;
      if (delayLevelOneChunks && level === 1) {
        delayedLevelOneChunkRequests++;
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
      if (delayDapiChunks && isDapi) {
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
      if (
        gateDualLayerLod &&
        level === gatedLodLevel &&
        isDapi
      ) {
        gatedDapiLodRequests++;
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      chunkRequestsByLevel.set(
        level,
        (chunkRequestsByLevel.get(level) ?? 0) + 1,
      );
      if (isRight) rightChunkRequests++;
      else leftChunkRequests++;
      const body = isDapi
        ? Buffer.from(new Uint16Array(size ** 3).fill(610).buffer)
        : Buffer.alloc(size ** 3, isRight ? 180 : 60);
      await route.fulfill({
        contentType: "application/octet-stream",
        body,
      });
    } else {
      await route.fulfill({ status: 404, body: "not found" });
    }
  });

  await page.goto("/?source=custom&level=0&zarrLevel=0&stats=1&layout=30");
  await page.getByLabel("OME-Zarr store URL 1").fill("http://localhost:4173/test-mosaic/left");
  await page.getByRole("button", { name: "Add another URL" }).click();
  await page.getByLabel("OME-Zarr store URL 2").fill("http://localhost:4173/test-mosaic/right");
  await page.getByRole("button", { name: "Load volume" }).click();

  await expect(page.locator("#activeLevel")).toHaveAttribute(
    "data-fov-levels",
    "0",
    { timeout: 15_000 },
  );
  await expect(page.locator("#activeLevel")).toHaveText("L0");
  await expect(page.locator("#niftiLevel")).toBeEnabled();
  await expect(page.locator("#niftiLevel option")).toHaveText([
    "Current displayed level",
    "L0 — finest",
    "L1",
    "L2",
    "L3 — overview",
  ]);
  await expect(page.locator("#axialSlice")).toHaveAttribute("min", "0");
  await expect(page.locator("#axialSlice")).toHaveAttribute("max", "15");
  await expect(page.locator("#nv-canvas")).toHaveAttribute(
    "data-streaming-screen-layout",
    /^0:/,
  );
  const axialTile = await page.locator("#nv-canvas").evaluate((canvas) => {
    const tile = (canvas.dataset.streamingScreenLayout ?? "")
      .split(";")
      .find((entry) => entry.startsWith("0:"));
    const values = tile?.slice(2).split(",").map(Number) ?? [];
    return {
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
      left: values[0],
      top: values[1],
      width: values[2],
      height: values[3],
    };
  });
  const hoverCanvasBox = await page.locator("#nv-canvas").boundingBox();
  expect(hoverCanvasBox).not.toBeNull();
  const cursorX = hoverCanvasBox.x +
    ((axialTile.left + axialTile.width * 0.75) / axialTile.canvasWidth) * hoverCanvasBox.width;
  const cursorY = hoverCanvasBox.y +
    ((axialTile.top + axialTile.height * 0.5) / axialTile.canvasHeight) * hoverCanvasBox.height;
  await page.locator("#nv-canvas").dispatchEvent("wheel", {
    clientX: cursorX,
    clientY: cursorY,
    deltaY: -120,
    deltaMode: 0,
  });
  await expect(page.locator("#panX")).not.toHaveValue("0");
  await expect(page.locator("#panY")).toHaveValue("0");
  await page.locator("#nv-canvas").dispatchEvent("wheel", {
    clientX: cursorX,
    clientY: cursorY,
    deltaY: 120,
    deltaMode: 0,
  });
  await expect(page.locator("#panX")).toHaveValue("0");
  for (let index = 0; index < 4; index++) {
    await page.locator("#nv-canvas").dispatchEvent("wheel", {
      deltaY: -120,
      deltaMode: 0,
    });
  }
  await page.locator("#axialSlice").fill("4");
  await expect(page.locator("#axialSliceValue")).toHaveText("5 / 16");
  await expect(page.locator("#panZ")).not.toHaveValue("0");
  await page.waitForTimeout(250);
  await expect.poll(async () => {
    const path = await page.locator("#crosshairLines").getAttribute("d");
    return path?.match(/M/g)?.length ?? 0;
  }).toBe(12);
  for (let index = 0; index < 4; index++) {
    await page.locator("#nv-canvas").dispatchEvent("wheel", {
      deltaY: 120,
      deltaMode: 0,
    });
  }
  await page.locator("#zoom").fill("0");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.locator("#activeLevel")).toHaveAttribute(
    "data-fov-levels",
    "0",
  );
  await page.locator("#nv-canvas").focus();
  await expect(page.locator("#nv-canvas")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#axialSlice")).toHaveValue("5");
  await expect(page.locator("#axialSliceValue")).toHaveText("6 / 16");
  await page.locator("#layout").selectOption("1");
  await expect(page.locator("#axialSlice")).toBeEnabled();
  await page.locator("#layout").selectOption("2");
  await expect(page.locator("#axialSlice")).toBeEnabled();
  await page.locator("#layout").selectOption("33");
  await expect.poll(async () => page.locator("#nv-canvas").evaluate((canvas) => {
    const tiles = (canvas.dataset.streamingScreenLayout ?? "")
      .split(";")
      .filter(Boolean)
      .map((tile) => {
        const [axis, coords] = tile.split(":");
        const values = coords?.split(",").map(Number) ?? [];
        return { axis: Number(axis), width: values[2], height: values[3] };
      })
      .filter((tile) => Number.isFinite(tile.width) && Number.isFinite(tile.height));
    if (tiles.length !== 3) return Infinity;
    const heights = tiles.map((tile) => tile.height);
    const axial = tiles.find((tile) => tile.axis === 0);
    const coronal = tiles.find((tile) => tile.axis === 1);
    const sagittal = tiles.find((tile) => tile.axis === 2);
    if (!axial || !coronal || !sagittal) return Infinity;
    // At zoom > 1, NiiVue expands each column tile horizontally into its slot up
    // to that plane's zoomed physical width (30 mm X for axial/coronal vs 16 mm
    // Y for sagittal) while keeping all three row heights and scales identical.
    if (sagittal.width < sagittal.height - 1 || sagittal.width > axial.width + 1) {
      return Infinity;
    }
    return Math.max(
      Math.max(...heights) - Math.min(...heights),
      Math.abs(axial.width - coronal.width),
    );
  })).toBeLessThanOrEqual(1);
  await expect.poll(async () => page.locator("#nv-canvas").evaluate((canvas) => {
    const slabPairs = (canvas.dataset.streamingSlabSpans ?? "")
      .split(";")
      .filter(Boolean)
      .map((slab) => slab.split("x").map(Number).filter((span) => span > 0.001).sort((a, b) => a - b))
      .filter((spans) => spans.length === 2);
    if (slabPairs.length !== 3) return Infinity;
    const minors = slabPairs.map((pair) => pair[0]);
    return Math.max(...minors) - Math.min(...minors);
  })).toBeLessThanOrEqual(0.001);
  await expect.poll(async () => {
    const path = await page.locator("#crosshairLines").getAttribute("d");
    return path?.match(/M/g)?.length ?? 0;
  }).toBe(12);
  const verticalCanvasBox = await page.locator("#nv-canvas").boundingBox();
  expect(verticalCanvasBox).not.toBeNull();
  const verticalAxialTile = await page.locator("#nv-canvas").evaluate((canvas) => {
    const tile = (canvas.dataset.streamingScreenLayout ?? "")
      .split(";")
      .find((entry) => entry.startsWith("0:"));
    const values = tile?.slice(2).split(",").map(Number) ?? [];
    return {
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
      left: values[0],
      top: values[1],
      width: values[2],
      height: values[3],
    };
  });
  const verticalCursorX = verticalCanvasBox.x +
    ((verticalAxialTile.left + verticalAxialTile.width * 0.75) /
      verticalAxialTile.canvasWidth) * verticalCanvasBox.width;
  const verticalCursorY = verticalCanvasBox.y +
    ((verticalAxialTile.top + verticalAxialTile.height * 0.5) /
      verticalAxialTile.canvasHeight) * verticalCanvasBox.height;
  for (let index = 0; index < 5; index++) {
    await page.locator("#nv-canvas").dispatchEvent("wheel", {
      clientX: verticalCursorX,
      clientY: verticalCursorY,
      deltaY: -120,
      deltaMode: 0,
    });
  }
  await expect.poll(async () => {
    const path = await page.locator("#crosshairLines").getAttribute("d");
    return path?.match(/M/g)?.length ?? 0;
  }).toBe(12);
  for (let index = 0; index < 5; index++) {
    await page.locator("#nv-canvas").dispatchEvent("wheel", {
      clientX: verticalCursorX,
      clientY: verticalCursorY,
      deltaY: 120,
      deltaMode: 0,
    });
  }
  await page.locator("#layout").selectOption("31");
  await expect(page.locator("#nv-canvas")).toHaveAttribute(
    "data-crosshair-visible",
    "1",
  );
  await expect(page.locator("#crosshairOverlay")).toBeVisible();
  await expect(page.locator("#crosshairLines")).toHaveAttribute("d", /^M/);
  await page.locator("#showCrosshair").uncheck();
  await expect(page.locator("#crosshairOverlay")).toBeHidden();
  await page.locator("#showCrosshair").check();
  await expect(page.locator("#crosshairOverlay")).toBeVisible();
  expect(await page.locator("#activeLevel").evaluate(
    (output) => output.scrollWidth <= output.clientWidth,
  )).toBe(true);
  await expect(page.locator("#activeLevel")).toHaveAttribute(
    "title",
    /Composite of 2 translated stores/,
  );
  await expect(page.locator("#statusText")).not.toHaveClass(/error/);
  await expect(page).toHaveURL(/url=.*test-mosaic%2Fleft.*url=.*test-mosaic%2Fright/);
  await expect(page.locator("#downloadNifti")).toBeEnabled();
  await expect.poll(() => leftChunkRequests).toBeGreaterThan(0);
  await expect.poll(() => rightChunkRequests).toBeGreaterThan(0);
  await expect.poll(async () => {
    const details = await page.locator("#hud").innerText();
    return Number(details.match(/resident\s+(\d+) resident/)?.[1] ?? 0);
  }).toBeGreaterThan(0);
  const boundedPlanSize = Number(
    (await page.locator("#hud").innerText()).match(/requested\s+\d+\s*\/\s*(\d+)/)?.[1] ?? 0,
  );
  expect(boundedPlanSize).toBeGreaterThan(0);
  expect(boundedPlanSize).toBeLessThanOrEqual(1024);

  const fullResolution = await downloadAndVerifyNifti(
    page,
    "left-L0-fov.nii",
  );
  await expect(page.locator("#technicalLogOutput")).toContainText(
    "Download started: left-L0-fov.nii",
  );

  await openTools(page);
  await page.locator("#niftiLevel").selectOption("2");
  await expect(page.locator("#activeLevel")).toHaveText("L0");
  await expect(page.locator("#niftiEstimate")).toContainText("NIfTI-1");
  const coarseResolution = await downloadAndVerifyNifti(
    page,
    "left-L2-fov.nii",
  );
  expect(coarseResolution.estimate.level).toBe(2);
  expect(coarseResolution.estimate.bytes).toBeLessThan(
    fullResolution.estimate.bytes,
  );

  await openTools(page);
  await page.locator("#niftiLevel").selectOption("0");
  const uncroppedBytes = (await niftiEstimate(page)).bytes;
  for (let index = 0; index < 4; index++) {
    await page.locator("#nv-canvas").dispatchEvent("wheel", {
      deltaY: -120,
      deltaMode: 0,
    });
  }
  await expect.poll(async () => (await niftiEstimate(page)).bytes).toBeLessThan(
    uncroppedBytes,
  );
  const croppedResolution = await downloadAndVerifyNifti(
    page,
    "left-L0-fov.nii",
  );
  expect(croppedResolution.estimate.shape).not.toEqual(
    fullResolution.estimate.shape,
  );
  for (let index = 0; index < 4; index++) {
    await page.locator("#nv-canvas").dispatchEvent("wheel", {
      deltaY: 120,
      deltaMode: 0,
    });
  }
  await openTools(page);
  await page.locator("#niftiLevel").selectOption("current");

  const canvasBox = await page.locator("#nv-canvas").boundingBox();
  expect(canvasBox).not.toBeNull();
  const interactivePoints = await findInteractiveCanvasPoints(page, canvasBox);
  const interactivePoint = interactivePoints[0];
  const startX = interactivePoint.x;
  const startY = interactivePoint.y;
  const dragX = startX < canvasBox.x + canvasBox.width * 0.5 ? 40 : -40;
  const dragY = startY < canvasBox.y + canvasBox.height * 0.5 ? 20 : -20;
  const panFields = ["#panX", "#panY", "#panZ"];
  const panBefore = await Promise.all(
    panFields.map((selector) => page.locator(selector).inputValue()),
  );
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + dragX, startY + dragY, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => {
    const panAfter = await Promise.all(
      panFields.map((selector) => page.locator(selector).inputValue()),
    );
    return panAfter.some((value, index) => value !== panBefore[index]);
  }).toBe(true);

  const panBeforeClick = await Promise.all(
    panFields.map((selector) => page.locator(selector).inputValue()),
  );
  const locationChangesBefore = await page.evaluate(
    () => window.__locationChangeCount,
  );
  await clickKnownCanvasPointUntilLocationChanges(
    page,
    interactivePoints,
    locationChangesBefore,
  );
  await expect.poll(async () => Promise.all(
    panFields.map((selector) => page.locator(selector).inputValue()),
  )).toEqual(panBeforeClick);

  const chunkRequestsBeforeWindowing = leftChunkRequests + rightChunkRequests;
  await page.locator("#windowLevel").evaluate((input) => {
    input.value = "60";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.locator("#windowWidth").evaluate((input) => {
    input.value = "20";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(page.locator("#windowLevel")).toHaveValue("60");
  await expect(page.locator("#windowWidth")).toHaveValue("20");
  expect(leftChunkRequests + rightChunkRequests).toBe(chunkRequestsBeforeWindowing);
  await expect(page.locator("#windowMin")).toHaveValue("50");
  await expect(page.locator("#windowMax")).toHaveValue("70");
  await expect(page.locator("#nv-canvas")).toHaveAttribute("data-window-min", "50");
  await expect(page.locator("#nv-canvas")).toHaveAttribute("data-window-max", "70");

  await page.locator("#windowLevel").evaluate((input) => {
    input.value = "10";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.locator("#windowWidth").evaluate((input) => {
    input.value = "100";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(page.locator("#windowMin")).toHaveValue("-40");
  await expect(page.locator("#windowMax")).toHaveValue("60");

  await page.locator("#windowLevel").evaluate((input) => {
    input.value = "60";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.locator("#windowWidth").evaluate((input) => {
    input.value = "20";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(page.locator("#windowRangeValue")).toHaveText("50–70");

  await page.locator("#windowMin").fill("40");
  await page.locator("#windowMax").fill("100");
  await expect(page.locator("#windowLevel")).toHaveValue("70");
  await expect(page.locator("#windowWidth")).toHaveValue("60");

  await page.locator("#windowLevel").evaluate((input) => {
    input.value = "60";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.locator("#windowWidth").evaluate((input) => {
    input.value = "20";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(page.locator("#windowMin")).toHaveValue("50");
  await expect(page.locator("#windowMax")).toHaveValue("70");

  await openTools(page);
  const measureButton = page.getByRole("button", { name: "Measure distance" });
  await expect(measureButton).toHaveAttribute("aria-pressed", "false");
  await measureButton.click();
  await expect(measureButton).toHaveAttribute("aria-pressed", "true");
  const measureEndX = startX + dragX * 0.8;
  const measureEndY = startY + dragY * 0.8;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(measureEndX, measureEndY, { steps: 8 });
  await page.mouse.up();
  await expect(page.locator("#measurementStatus")).toContainText(/µm|nm/);
  await expect(page.locator("#measurementStatus")).toContainText("right-click to remove");
  await page.mouse.click(
    (startX + measureEndX) * 0.5,
    (startY + measureEndY) * 0.5,
    { button: "right" },
  );
  await expect(page.locator("#clearMeasurements")).toBeDisabled();
  await expect(page.locator("#measurementStatus")).toHaveText("drag across a structure");
  await measureButton.click();
  await expect(measureButton).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("#measurementStatus")).toHaveText("crosshair movement active");
  const locationChangesAfterMeasurement = await page.evaluate(
    () => window.__locationChangeCount,
  );
  await clickKnownCanvasPointUntilLocationChanges(
    page,
    interactivePoints,
    locationChangesAfterMeasurement,
  );

  await page.getByText("Advanced", { exact: true }).click();
  await expect(page.getByLabel("Stream details")).toBeVisible();
  await page.locator("#scrollZoomSpeed").fill("3");
  await expect(page.locator("#scrollZoomSpeedValue")).toHaveText("3×");
  await page.locator("#detailBudget").fill("8");
  await expect(page.locator("#detailBudgetValue")).toHaveText("8 GiB");
  await expect(page).toHaveURL(/detailBudget=8/);
  await page.locator("#zoom").fill("2");
  await expect(page.locator("#zoomValue")).toHaveText("L2 · pending");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.locator("#zoomValue")).toHaveText("L2");
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-fov-levels", "2");
  await page.locator("#showScaleBar").uncheck();
  await expect(page.locator("#visibleLevel")).toBeHidden();
  await expect(page.locator("#scaleIndicators")).toBeHidden();
  await page.locator("#showScaleBar").check();
  await expect(page.locator("#visibleLevel")).toBeVisible();
  await expect(page.locator("#status")).toBeVisible();
  await expect(page.locator("#status")).toHaveAttribute("data-tiles-loading", /\d+/);
  await expect(page.locator("#nv-canvas")).toHaveAttribute(
    "data-crosshair-width",
    "2",
  );
  await expect(page.locator("#nv-canvas")).toHaveAttribute(
    "data-crosshair-gap",
    "8",
  );
  const sharedPan = await Promise.all(
    panFields.map((selector) => page.locator(selector).inputValue()),
  );
  const sharedUrl = await createShareUrl(page);
  const sharedParams = await decodedShareParams(sharedUrl);
  expect(sharedParams.getAll("url")).toHaveLength(2);
  expect(sharedParams.get("layout")).toBe("31");
  expect(sharedParams.get("zoom")).toBe("2");
  expect(sharedParams.get("wl")).toBe("60");
  expect(sharedParams.get("ww")).toBe("20");
  expect(sharedParams.get("scrollZoomSpeed")).toBe("3");
  expect(sharedParams.get("detailBudget")).toBe("8");
  expect(sharedParams.get("pan")).toBeTruthy();
  expect(sharedParams.get("crosshair")).toBeTruthy();

  await page.goto(sharedUrl);
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-fov-levels", "2");
  await expect(page.locator("#windowLevel")).toHaveValue("60");
  await expect(page.locator("#windowWidth")).toHaveValue("20");
  await expect(page.locator("#scrollZoomSpeed")).toHaveValue("3");
  await expect(page.locator("#detailBudget")).toHaveValue("8");
  await expect(page.locator("#zoom")).toHaveValue("2");
  await expect.poll(async () => {
    const restoredPan = await Promise.all(
      panFields.map((selector) => page.locator(selector).inputValue()),
    );
    return Math.max(
      ...restoredPan.map((value, index) =>
        Math.abs(Number(value) - Number(sharedPan[index]))
      ),
    );
  }).toBeLessThanOrEqual(1);

  await expect(page.locator("#zoomValue")).toHaveText("L2");
  delayLevelOneChunks = true;
  await page.locator("#zoom").fill("1");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-requested-level", "1");
  await expect.poll(() => delayedLevelOneChunkRequests).toBeGreaterThan(0);
  await expect.poll(async () => Number(
    await page.locator("#status").getAttribute("data-tiles-loading"),
  )).toBeGreaterThan(0);

  // Start a newer LOD request while L1 chunks are still delayed. The latest
  // plan must win, and a crosshair click made during the swap must survive.
  await page.locator("#zoom").fill("0");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-requested-level", "0");
  const locationChangesBeforeReloadClick = await page.evaluate(
    () => window.__locationChangeCount,
  );
  await clickKnownCanvasPointUntilLocationChanges(
    page,
    interactivePoints,
    locationChangesBeforeReloadClick,
  );
  const clickedCrosshair = (await decodedShareParams(
    await createShareUrl(page),
  )).get("crosshair");

  await expect(page.locator("#activeLevel")).toHaveAttribute("data-requested-level", "0");
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-delivered-level", "0");
  await page.waitForTimeout(900);
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-fov-levels", "0");
  expect(cancelledChunkErrors).toEqual([]);
  await expect(page.locator("#visibleLevel")).toHaveText("L0");
  await page.getByText("Advanced", { exact: true }).click();
  await page.getByLabel("Stream details").check();
  await expect(page.locator("#hud")).toContainText("30 x 16 x 16 uint8");
  expect(chunkRequestsByLevel.get(0)).toBeGreaterThan(0);
  const settledCrosshair = (await decodedShareParams(
    await createShareUrl(page),
  )).get("crosshair");
  expect(settledCrosshair).toBe(clickedCrosshair);

  await page.getByRole("button", { name: "Remove OME-Zarr store 2" }).click();
  await expect(page.getByLabel("OME-Zarr store URL 2")).toHaveCount(0);
  await expect(page).not.toHaveURL(/test-mosaic%2Fright/);
  await expect(page).toHaveURL(/test-mosaic%2Fleft/);
  await expect(page.locator("#activeLevel")).not.toContainText("2 translated stores");

  await page.getByRole("button", { name: "New stain layer" }).click();
  await page.getByLabel("Stain name").fill("DAPI");
  await page.getByLabel("OME-Zarr store URL 1").fill("http://localhost:4173/test-mosaic/dapi");
  await page.getByRole("button", { name: "Load volume" }).click();
  await expect(page.getByRole("button", { name: "Show DAPI stain layer" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Show left stain layer" })).toHaveAttribute("aria-pressed", "false");
  await expect(page).toHaveURL(/test-mosaic%2Fdapi/);
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-requested-level", "0");
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-delivered-level", "0");
  await expect.poll(async () => (
    (await page.locator("#nv-canvas").getAttribute("data-loaded-stain-layers"))
      ?.split(",").filter(Boolean).length ?? 0
  ), { timeout: 30_000 }).toBe(2);
  const dapiLayerId = new URL(page.url()).searchParams.get("activeLayer");
  await expect(page.locator("#nv-canvas")).toHaveAttribute(
    "data-niivue-base-stain-layer",
    dapiLayerId,
  );
  await expect(page.locator("#nv-canvas")).toHaveAttribute(
    "data-niivue-volume-opacities",
    "1,0",
  );
  await expect(page.locator("#status")).toHaveAttribute(
    "data-tiles-loading",
    "0",
    { timeout: 30_000 },
  );
  await expect(page.locator("#niftiEstimate")).toContainText("DAPI");
  const dapiExport = await downloadAndVerifyNifti(
    page,
    "DAPI-L0-fov.nii",
  );
  expect(dapiExport.estimate.bytes).toBe(
    352 + dapiExport.estimate.shape.reduce((size, axis) => size * axis, 2),
  );
  await expect(page.getByLabel(/Window level/)).toHaveValue("305");
  await expect(page.getByLabel(/Window width/)).toHaveValue("610");
  await expect(page.locator("#nv-canvas")).toHaveAttribute("data-window-min", "0");
  await expect(page.locator("#nv-canvas")).toHaveAttribute("data-window-max", "610");
  const dapiBeforeAutoContrast = await settledCanvasScreenshot(page.locator("#nv-canvas"));
  const dapiCommitsBeforeAutoContrast = await windowCommitCount(page);
  await page.getByRole("button", { name: "Auto contrast" }).click();
  await expect.poll(() => windowCommitCount(page))
    .toBeGreaterThan(dapiCommitsBeforeAutoContrast);
  await expect(page.locator("#nv-canvas")).toHaveAttribute("data-window-min", "0");
  await expect(page.locator("#nv-canvas")).toHaveAttribute("data-window-max", "610");
  await expectCanvasUnchanged(page.locator("#nv-canvas"), dapiBeforeAutoContrast);
  const requestsBeforeCachedSwitch = {
    left: leftChunkRequests,
    right: rightChunkRequests,
  };

  await page.getByRole("button", { name: "Show left stain layer" }).click();
  await expect(page.getByRole("button", { name: "Show left stain layer" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Show DAPI stain layer" })).toHaveAttribute("aria-pressed", "false");
  await expect(page).toHaveURL(/test-mosaic%2Fleft/);
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-fov-levels", "0");
  await page.waitForTimeout(400);
  expect(leftChunkRequests).toBe(requestsBeforeCachedSwitch.left);
  expect(rightChunkRequests).toBe(requestsBeforeCachedSwitch.right);
  await page.getByLabel(/Window level/).fill("100");
  await page.getByLabel(/Window width/).fill("20");
  const leftAutoContrast = page.getByRole("button", { name: "Auto contrast" });
  await expect(leftAutoContrast).toBeEnabled();
  await leftAutoContrast.click();
  await expect(page.getByLabel(/Window level/)).toHaveValue("30");
  await expect(page.getByLabel(/Window width/)).toHaveValue("60");
  await expect(page.locator("#nv-canvas")).toHaveAttribute("data-window-min", "0");
  await expect(page.locator("#nv-canvas")).toHaveAttribute("data-window-max", "60");
  await expect(page.getByLabel(/opacity/i)).toHaveCount(0);
  const layeredShareUrl = await createShareUrl(page);
  const layeredShareParams = await decodedShareParams(layeredShareUrl);
  expect(layeredShareParams.get("crosshair")).toBe(clickedCrosshair);
  const sharedLayers = JSON.parse(layeredShareParams.get("layers"));
  expect(sharedLayers.every((layer) => !("opacity" in layer))).toBe(true);
  delayDapiMetadata = true;
  await page.goto(layeredShareUrl);
  await expect(page.getByRole("button", { name: "Show left stain layer" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Show DAPI stain layer" })).toBeVisible();
  await expect.poll(async () => (
    (await page.locator("#nv-canvas").getAttribute("data-loaded-stain-layers"))
      ?.split(",").filter(Boolean).length ?? 0
  )).toBe(1);
  const dapiRequestsBeforeSwitch = dapiRootMetadataRequests;
  delayDapiChunks = true;
  await page.getByRole("button", { name: "Show DAPI stain layer" }).click();
  await expect(page.getByRole("button", { name: "Show left stain layer" })).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("button", { name: "Show DAPI stain layer" })).toHaveAttribute("aria-pressed", "true");
  expect(new URL(page.url()).searchParams.get("activeLayer")).toBe(dapiLayerId);
  await expect.poll(async () => (
    (await page.locator("#nv-canvas").getAttribute("data-loaded-stain-layers"))
      ?.split(",").filter(Boolean).length ?? 0
  ), { timeout: 30_000 }).toBe(2);
  await expect(page.locator("#nv-canvas")).toHaveAttribute(
    "data-niivue-volume-opacities",
    "1,0",
  );
  await expect(page.locator("#status")).toHaveAttribute(
    "data-tiles-loading",
    "0",
    { timeout: 30_000 },
  );
  expect(dapiRootMetadataRequests - dapiRequestsBeforeSwitch).toBe(5);
  await expect(page.getByLabel(/Window level/)).toHaveValue("305");
  await expect(page.getByLabel(/Window width/)).toHaveValue("610");
  await expect(page.locator("#nv-canvas")).toHaveAttribute("data-window-min", "0");
  await expect(page.locator("#nv-canvas")).toHaveAttribute("data-window-max", "610");
  const restoredDapiBeforeAutoContrast = await settledCanvasScreenshot(page.locator("#nv-canvas"));
  const restoredCommitsBeforeAutoContrast = await windowCommitCount(page);
  await page.getByRole("button", { name: "Auto contrast" }).click();
  await expect.poll(() => windowCommitCount(page))
    .toBeGreaterThan(restoredCommitsBeforeAutoContrast);
  await expect(page.locator("#nv-canvas")).toHaveAttribute("data-window-min", "0");
  await expect(page.locator("#nv-canvas")).toHaveAttribute("data-window-max", "610");
  await expectCanvasUnchanged(
    page.locator("#nv-canvas"),
    restoredDapiBeforeAutoContrast,
  );
  await expect(page.getByLabel(/opacity/i)).toHaveCount(0);

  // Exercise the same equal-slices layout used by the live DANDI report.
  await page.locator("#layout").selectOption("30");
  await expect(page.locator("#status")).toHaveAttribute("data-tiles-loading", "0");
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-delivered-level", "0");

  gateDualLayerLod = true;
  gatedLodLevel = 2;
  gatedDapiLodRequests = 0;
  await page.locator("#showStats").evaluate((input) => {
    input.checked = false;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const dapiWindowBeforeLodSwap = await Promise.all([
    page.getByLabel(/Window level/).inputValue(),
    page.getByLabel(/Window width/).inputValue(),
  ]);
  await page.getByLabel("Zoom level", { exact: true }).fill("2");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect.poll(() => gatedDapiLodRequests).toBeGreaterThan(0);
  const dapiDuringLodSwap = await settledCanvasScreenshot(page.locator("#nv-canvas"));
  await expect(page.getByLabel(/Window level/)).toHaveValue(dapiWindowBeforeLodSwap[0]);
  await expect(page.getByLabel(/Window width/)).toHaveValue(dapiWindowBeforeLodSwap[1]);
  await expect(page.locator("#activeLevel")).toHaveAttribute(
    "data-requested-level",
    "2",
    { timeout: 30_000 },
  );
  await expect(page.locator("#activeLevel")).toHaveAttribute(
    "data-delivered-level",
    "2",
    { timeout: 30_000 },
  );
  await expect(page.locator("#status")).toHaveAttribute(
    "data-tiles-loading",
    "0",
    { timeout: 30_000 },
  );
  await expect.poll(async () => Number(
    await page.locator("#nv-canvas").getAttribute("data-stream-resident"),
  )).toBeGreaterThan(0);
  await expectCanvasUnchanged(page.locator("#nv-canvas"), dapiDuringLodSwap);

  // Supersede a pending multi-stain swap. The controllers share one NiiVue
  // upload pump, so the newer request must become the final delivered plan
  // instead of leaving the pump idle or stale. Level 3 is the coarse floor and
  // already resident, so no network gate can hold this swap in flight.
  gateDualLayerLod = false;
  await page.getByLabel("Zoom level", { exact: true }).fill("3");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.locator("#activeLevel")).toHaveAttribute(
    "data-requested-level",
    "3",
  );
  await page.getByLabel("Zoom level", { exact: true }).fill("1");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.locator("#activeLevel")).toHaveAttribute(
    "data-requested-level",
    "1",
    { timeout: 30_000 },
  );
  await expect(page.locator("#activeLevel")).toHaveAttribute(
    "data-delivered-level",
    "1",
    { timeout: 30_000 },
  );
  await expect(page.locator("#activeLevel")).toHaveAttribute(
    "data-fov-levels",
    "1",
    { timeout: 30_000 },
  );
  await expect(page.locator("#status")).toHaveAttribute(
    "data-tiles-loading",
    "0",
    { timeout: 30_000 },
  );
  await expect(page.locator("#nv-canvas")).toHaveAttribute(
    "data-stream-pending",
    "0",
  );
  await expect(page.locator("#nv-canvas")).toHaveAttribute(
    "data-stream-in-flight",
    "0",
  );
});

test("DANDI assets are grouped by stain and selectable as a chunk set", async ({ page }) => {
  const zarrIds = [
    "56509720-870c-4f43-ae41-7b75f9590722",
    "b2802fac-cb30-4c25-bd16-09666706c91a",
    "e8633ce6-0922-4de1-a453-8ffbed48f1d2",
    "27ad3056-c777-43ec-92be-c8438fc19941",
    "d2babd63-9274-4c92-85be-e2b4fca6d28f",
    "bcb68179-4c76-422d-b292-7e2a214b27ad",
  ];
  let requestedGlob = "";
  await page.context().route("https://api.dandiarchive.org/api/dandisets/000108/versions/draft/assets/**", async (route) => {
    requestedGlob = new URL(route.request().url()).searchParams.get("glob") ?? "";
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        count: 6,
        next: null,
        previous: null,
        results: [10, 2, 1, 6, 5, 4].map((chunk, index) => ({
          asset_id: `asset-${chunk}`,
          path: `sub-MITU01/ses-test/micr/sub-MITU01_ses-test_sample-127_stain-LEC_run-1_chunk-${chunk}_SPIM.ome.zarr`,
          size: 37_700_000_000,
          zarr: zarrIds[index],
        })),
      }),
    });
  });

  await page.goto("/?source=dandi");
  await expect(page.locator("#dandiArchiveControl")).toBeVisible();
  await expect(page.locator("#zarrUrlControl")).toBeHidden();
  await expect(page.getByRole("button", { name: "Clear all layers" })).toBeDisabled();
  const clearButtonBox = await page.getByRole("button", { name: "Clear all layers" }).boundingBox();
  const loadButtonBox = await page.getByRole("button", { name: "Load volume" }).boundingBox();
  expect(clearButtonBox).not.toBeNull();
  expect(loadButtonBox).not.toBeNull();
  expect(Math.abs(loadButtonBox.y - clearButtonBox.y)).toBeLessThan(2);
  await page.locator("#dandiQuery").fill("sample-127 LEC");
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.locator("#technicalLogOutput")).toContainText("Showing 6 OME-Zarr stores in 1 stain group");
  expect(requestedGlob).toBe("*sample-127*LEC*.ome.zarr");
  await expect(page.getByText("Subject MITU01", { exact: true })).toBeVisible();
  await expect(page.getByText("Sample 127", { exact: true })).toBeVisible();
  await expect(page.locator(".dandi-stain-group")).toContainText("LEC");
  await page.getByText("Review 6 chunks", { exact: true }).click();
  await expect(page.locator(".dandi-result strong")).toHaveText([
    "Chunk 1",
    "Chunk 2",
    "Chunk 4",
    "Chunk 5",
    "Chunk 6",
    "Chunk 10",
  ]);
  await expect(page.getByRole("button", { name: "Add selected stores" })).toHaveCount(0);
  await expect(page.locator(".dandi-add-store")).toHaveCount(6);
  await page.getByRole("button", { name: "Add Chunk 1 store" }).click();
  await expect(page.locator("#dandiSelectedStores .selected-store-row")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Add Chunk 1 store" })).toBeDisabled();
  await page.getByRole("button", { name: "Add Chunk 2 store" }).click();
  await page.getByRole("button", { name: "Add Chunk 4 store" }).click();
  await expect(page.locator("#dandiSelectedStores .selected-store-row")).toHaveCount(3);
  await expect.poll(async () => page.locator(".selected-store-scroll").evaluate(
    (list) => list.scrollHeight <= list.clientHeight,
  )).toBe(true);
  await page.getByRole("button", { name: "Add all 6 LEC chunks from sample 127" }).click();
  await expect(page.locator("#source")).toHaveValue("dandi");
  await expect(page.locator("#dandiSelectedStores .selected-store-row")).toHaveCount(6);
  await expect.poll(async () => page.locator(".selected-store-scroll").evaluate(
    (list) => list.scrollHeight > list.clientHeight,
  )).toBe(true);
  const selectedListBox = await page.locator("#dandiSelectedStores").boundingBox();
  expect(selectedListBox).not.toBeNull();
  expect(loadButtonBox.y + loadButtonBox.height).toBeLessThanOrEqual(selectedListBox.y);
  expect(clearButtonBox.y + clearButtonBox.height).toBeLessThanOrEqual(selectedListBox.y);
  await expect(page.locator("#dandiSelectedStores")).toContainText("chunk-1_SPIM.ome.zarr");
  await expect(page.getByRole("button", { name: "Clear all layers" })).toBeEnabled();
  await expect(page).toHaveURL(new RegExp(`url=.*${zarrIds[0]}`));
  await expect(page).toHaveURL(/source=dandi/);
  await page.getByRole("button", { name: "Clear all layers" }).click();
  await expect(page.locator("#dandiSelectedStores")).toBeHidden();
  await expect(page.getByRole("button", { name: "Clear all layers" })).toBeDisabled();
  await expect(page.locator("#technicalLogOutput")).toContainText("All stain layers cleared.");
  await expect(page).not.toHaveURL(new RegExp(`url=.*${zarrIds[0]}`));
});

async function nvSlidePaneState(page) {
  return await page.locator(".nvslide-pane").evaluateAll((panes) =>
    panes.map((pane) => ({
      plane: pane.dataset.plane,
      generation: pane.dataset.generation,
      window: pane.dataset.window,
      pending: pane.dataset.pending,
      tileRequests: pane.dataset.tileRequests,
    })),
  );
}

// Mean grey of the middle of the axial pane, inside the fitted square slide.
async function axialPaneCenterLuma(page) {
  return await page.locator('[data-plane="axial"] canvas').evaluate((canvas) => {
    const width = Math.max(1, Math.round(canvas.width * 0.2));
    const height = Math.max(1, Math.round(canvas.height * 0.5));
    const copy = document.createElement("canvas");
    copy.width = width;
    copy.height = height;
    const context = copy.getContext("2d", { willReadFrequently: true });
    context.drawImage(
      canvas,
      Math.round(canvas.width * 0.4),
      Math.round(canvas.height * 0.25),
      width,
      height,
      0,
      0,
      width,
      height,
    );
    const { data } = context.getImageData(0, 0, width, height);
    let sum = 0;
    for (let index = 0; index < data.length; index += 4) {
      sum += (data[index] + data[index + 1] + data[index + 2]) / 3;
    }
    return sum / (data.length / 4);
  });
}

async function setWindowLevelWidth(page, level, width) {
  await page.locator("#windowLevel").evaluate((input, value) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, String(level));
  await page.locator("#windowWidth").evaluate((input, value) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, String(width));
}

// NVSlide tiles carry the raw uint16 voxels; the window is a channel setting
// applied on the GPU, so a window change must neither rebuild the pane nor
// refetch a tile, and the drawn pixels must follow it.
async function expectNvSlideWindowOnGpu(page) {
  await expect.poll(async () => (await nvSlidePaneState(page))
    .every((pane) => pane.generation && pane.pending === "0" && pane.window &&
      Number(pane.tileRequests) > 0))
    .toBe(true);
  const before = await nvSlidePaneState(page);
  const level = await page.locator("#windowLevel").inputValue();
  const width = await page.locator("#windowWidth").inputValue();

  // A window far below the 500-6500 signal draws it white, one far above black.
  for (const [windowLevel, windowWidth, check] of [
    [1, 2, (luma) => luma > 200],
    [65000, 100, (luma) => luma < 40],
    [level, width, (luma) => luma > 40 && luma < 200],
  ]) {
    await setWindowLevelWidth(page, windowLevel, windowWidth);
    await expect.poll(async () => {
      const canvas = page.locator("#nv-canvas");
      const expected = `${await canvas.getAttribute("data-window-min")}:` +
        `${await canvas.getAttribute("data-window-max")}`;
      return (await nvSlidePaneState(page)).map((pane) => pane.window === expected);
    }, { timeout: 15_000 }).toEqual(before.map(() => true));
    await expect.poll(async () => check(await axialPaneCenterLuma(page)), { timeout: 15_000 }).toBe(true);
  }

  const after = await nvSlidePaneState(page);
  expect(after.map((pane) => pane.generation))
    .toEqual(before.map((pane) => pane.generation));
  expect(after.map((pane) => pane.tileRequests))
    .toEqual(before.map((pane) => pane.tileRequests));
  expect(after.every((pane) => pane.pending === "0")).toBe(true);
}

test("generic uint16 share contrast is replaced from streamed signal", async ({ page }) => {
  test.setTimeout(120_000);
  const group = JSON.stringify({ zarr_format: 2 });
  const values = Buffer.alloc(32 * 32 * 32 * 2);
  for (let index = 64; index < 32 * 32 * 32; index++) {
    values.writeUInt16LE(500 + ((index * 37) % 6001), index * 2);
  }
  await page.context().route("**/test-auto-window/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/.zgroup")) {
      await route.fulfill({ contentType: "application/json", body: group });
    } else if (path.endsWith("/.zattrs") && !path.endsWith("/0/.zattrs")) {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          multiscales: [{
            axes: [
              { name: "z", unit: "millimeter" },
              { name: "y", unit: "millimeter" },
              { name: "x", unit: "millimeter" },
            ],
            datasets: [{
              path: "0",
              coordinateTransformations: [{
                type: "scale",
                scale: [0.001, 0.001, 0.001],
              }],
            }],
          }],
        }),
      });
    } else if (path.endsWith("/0/.zarray")) {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          zarr_format: 2,
          shape: [32, 32, 32],
          chunks: [32, 32, 32],
          dtype: "<u2",
          compressor: null,
          fill_value: 0,
          order: "C",
          filters: null,
        }),
      });
    } else if (path.endsWith("/0/.zattrs")) {
      await route.fulfill({ contentType: "application/json", body: "{}" });
    } else if (path.endsWith("/0/0.0.0")) {
      await route.fulfill({
        contentType: "application/octet-stream",
        body: values,
      });
    } else {
      await route.fulfill({ status: 404, body: "not found" });
    }
  });

  const storeUrl = encodeURIComponent("http://localhost:4173/test-auto-window/store");
  await page.goto(
    `/?source=custom&level=0&url=${storeUrl}&wl=32768&ww=65535`,
  );

  await expect(page.locator("#layout")).toHaveValue("34");
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-fov-levels", "0", {
    timeout: 15_000,
  });
  await expect(page.locator("#nvslideView")).toBeVisible();
  await expect(page.locator(".nvslide-canvas")).toHaveCount(3);
  await expect(page.locator(".nvslide-pane-label")).toHaveCount(0);
  await expect(page.locator(".nvslide-scale-bar")).toHaveCount(3);
  await expect(page.locator(".nvslide-scale-bar").first()).toBeVisible();
  await page.locator("#showScaleBar").uncheck();
  await expect(page.locator(".nvslide-scale-bar:visible")).toHaveCount(0);
  await page.locator("#showScaleBar").evaluate((checkbox) => {
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect(page.locator(".nvslide-scale-bar").first()).toBeVisible();
  await expectNvSlideWindowOnGpu(page);
  await openTools(page);
  const nvSlideMeasureButton = page.getByRole("button", { name: "Measure distance" });
  await expect(nvSlideMeasureButton).toBeEnabled();
  await nvSlideMeasureButton.click();
  await expect(nvSlideMeasureButton).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#measurementStatus")).toHaveText("drag across a structure");
  const measurementCanvas = page.locator('[data-plane="axial"] canvas');
  const measurementBox = await measurementCanvas.boundingBox();
  expect(measurementBox).not.toBeNull();
  const measurementStart = {
    x: measurementBox.x + measurementBox.width * 0.4,
    y: measurementBox.y + measurementBox.height * 0.4,
  };
  const measurementEnd = {
    x: measurementBox.x + measurementBox.width * 0.6,
    y: measurementBox.y + measurementBox.height * 0.6,
  };
  await page.mouse.move(measurementStart.x, measurementStart.y);
  await page.mouse.down();
  await page.mouse.move(measurementEnd.x, measurementEnd.y, { steps: 8 });
  await expect(page.locator(
    ".nvslide-measurement-line.nvslide-measurement-draft",
  )).toHaveCount(1);
  await page.mouse.up();
  await expect(page.locator("#measurementStatus")).toContainText(/µm|nm/);
  await expect(page.locator(".nvslide-measurement-line")).toHaveCount(1);
  await expect(page.locator("#clearMeasurements")).toBeEnabled();
  // Right-click the line as drawn: its end is clamped to the image edge when
  // the drag runs past it, so the drag midpoint need not lie on the line.
  // The overlay redraws its SVG after the drag, so read the line once it settles.
  let drawnLine = null;
  await expect.poll(async () => {
    drawnLine = await page.locator(".nvslide-measurement-line").boundingBox().catch(() => null);
    return drawnLine !== null && drawnLine.width > 0;
  }).toBe(true);
  await page.mouse.click(
    drawnLine.x + drawnLine.width / 2,
    drawnLine.y + drawnLine.height / 2,
    { button: "right" },
  );
  await expect(page.locator(".nvslide-measurement-line")).toHaveCount(0);
  await expect(page.locator("#clearMeasurements")).toBeDisabled();
  await page.mouse.move(measurementStart.x, measurementStart.y);
  await page.mouse.down();
  await page.mouse.move(measurementEnd.x, measurementEnd.y, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator(".nvslide-measurement-line")).toHaveCount(1);
  await page.locator("#clearMeasurements").click();
  await expect(page.locator(".nvslide-measurement-line")).toHaveCount(0);
  await expect(page.locator("#clearMeasurements")).toBeDisabled();
  await nvSlideMeasureButton.click();
  await expect(nvSlideMeasureButton).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("#measurementStatus")).toHaveText("crosshair movement active");
  await expect(page.locator(".nvslide-pane-loading")).toHaveCount(3);
  await expect(page.locator("#nv-canvas")).toHaveAttribute("aria-hidden", "true");
  await expect.poll(async () => Number(await page.locator("#windowWidth").inputValue()))
    .toBeLessThan(10_000);
  await expect.poll(async () => Number(await page.locator("#windowLevel").inputValue()))
    .toBeLessThan(5_000);
  await expect.poll(async () => {
    const canvas = page.locator("#nv-canvas");
    const min = await canvas.getAttribute("data-window-min");
    const max = await canvas.getAttribute("data-window-max");
    if (min === null || max === null) return false;
    return await page.locator(".nvslide-pane").evaluateAll(
      (panes, window) => panes.every((pane) => pane.dataset.window === window),
      `${min}:${max}`,
    );
  }).toBe(true);
  await expect(page.locator("#statusText")).not.toHaveClass(/error/);

  const initialExport = await niftiEstimate(page);
  expect(initialExport.shape).toEqual([32, 32, 32]);
  const axialCanvas = page.locator('[data-plane="axial"] canvas');
  const axialScaleBefore = await page.locator('[data-plane="axial"] .nvslide-scale-bar')
    .evaluate((bar) => ({ width: bar.firstElementChild?.style.width, text: bar.textContent }));
  const sagittalScaleBefore = await page.locator('[data-plane="sagittal"] .nvslide-scale-bar')
    .evaluate((bar) => ({ width: bar.firstElementChild?.style.width, text: bar.textContent }));
  const axialBox = await axialCanvas.boundingBox();
  expect(axialBox).not.toBeNull();
  await page.mouse.move(
    axialBox.x + axialBox.width / 2,
    axialBox.y + axialBox.height / 2,
  );
  await page.mouse.wheel(0, -700);
  await expect(page.locator('[data-plane="axial"]')).toHaveAttribute("data-active", "true");
  await expect.poll(async () => (await niftiEstimate(page)).shape)
    .not.toEqual(initialExport.shape);
  const zoomedExport = await niftiEstimate(page);
  expect(zoomedExport.shape.every((size, axis) => size < initialExport.shape[axis]))
    .toBe(true);
  const axialScaleAfter = await page.locator('[data-plane="axial"] .nvslide-scale-bar')
    .evaluate((bar) => ({ width: bar.firstElementChild?.style.width, text: bar.textContent }));
  const sagittalScaleAfter = await page.locator('[data-plane="sagittal"] .nvslide-scale-bar')
    .evaluate((bar) => ({ width: bar.firstElementChild?.style.width, text: bar.textContent }));
  expect(axialScaleAfter).not.toEqual(axialScaleBefore);
  expect(sagittalScaleAfter).toEqual(sagittalScaleBefore);

  const downloadPromise = page.waitForEvent("download");
  await openTools(page);
  await page.locator("#downloadNifti").click();
  const download = await downloadPromise;
  const downloadedHeader = parseNiftiHeader(await readDownload(download));
  expect(downloadedHeader.shape).toEqual(zoomedExport.shape);
  await expect(page.locator("#cancelButton")).toBeHidden();

  for (const plane of ["sagittal", "coronal"]) {
    const canvas = page.locator(`[data-plane="${plane}"] canvas`);
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -700);
  }
  const paneScalesBeforeCrosshairChange = await page
    .locator(".nvslide-pane")
    .evaluateAll((panes) => panes.map((pane) => {
      const bar = pane.querySelector(".nvslide-scale-bar");
      return {
        plane: pane.dataset.plane,
        width: bar?.firstElementChild?.style.width,
        text: bar?.textContent,
      };
    }));
  const recenterBox = await axialCanvas.boundingBox();
  expect(recenterBox).not.toBeNull();
  await axialCanvas.click({
    position: {
      x: recenterBox.width * 0.7,
      y: recenterBox.height * 0.3,
    },
  });
  await expect.poll(async () => page.locator(".nvslide-pane").evaluateAll((panes) =>
    panes.every((pane) => {
      const canvas = pane.querySelector("canvas");
      const crosshair = pane.querySelector(".nvslide-crosshair");
      if (!(canvas instanceof HTMLCanvasElement) || !(crosshair instanceof HTMLElement)) {
        return false;
      }
      const style = getComputedStyle(crosshair);
      const x = Number.parseFloat(style.getPropertyValue("--crosshair-x"));
      const y = Number.parseFloat(style.getPropertyValue("--crosshair-y"));
      return Math.abs(x - canvas.clientWidth / 2) < 2
        && Math.abs(y - canvas.clientHeight / 2) < 2;
    }),
  )).toBe(true);
  const paneScalesAfterCrosshairChange = await page
    .locator(".nvslide-pane")
    .evaluateAll((panes) => panes.map((pane) => {
      const bar = pane.querySelector(".nvslide-scale-bar");
      return {
        plane: pane.dataset.plane,
        width: bar?.firstElementChild?.style.width,
        text: bar?.textContent,
      };
    }));
  expect(paneScalesAfterCrosshairChange).toEqual(paneScalesBeforeCrosshairChange);

  const axialSliceBefore = await page.locator('[data-plane="axial"]').getAttribute("data-slice");
  await page.locator('[data-plane="sagittal"] canvas').click({ position: { x: 12, y: 12 } });
  await expect.poll(async () =>
    page.locator('[data-plane="axial"]').getAttribute("data-slice")
  ).not.toBe(axialSliceBefore);

  await page.locator("#layout").selectOption("30");
  await expect(page.locator("#nvslideView")).toBeHidden();
  await expect(page.locator("#nv-canvas")).toHaveAttribute("aria-hidden", "false");
  await page.locator("#layout").selectOption("34");
  await expect(page.locator("#nvslideView")).toBeVisible();
  await expect.poll(async () =>
    page.locator('[data-plane="axial"]').getAttribute("data-level")
  ).toBe("0");

  await page.goto(
    `/?source=custom&level=0&url=${storeUrl}&wl=1000&ww=500&layout=34`,
  );
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-fov-levels", "0");
  await page.waitForTimeout(500);
  await expect(page.locator("#windowLevel")).toHaveValue("1000");
  await expect(page.locator("#windowWidth")).toHaveValue("500");

  const canvasBeforeAutoContrast = await page
    .locator('[data-plane="axial"] canvas')
    .screenshot();
  const autoContrast = page.getByRole("button", { name: "Auto contrast" });
  await expect(autoContrast).toBeEnabled();
  await autoContrast.click();
  await expect.poll(async () => Number(await page.locator("#windowWidth").inputValue()))
    .toBeLessThan(10_000);
  await expect.poll(async () => Number(await page.locator("#windowLevel").inputValue()))
    .toBeGreaterThan(2_000);
  await expect.poll(async () => {
    const canvas = page.locator("#nv-canvas");
    const min = await canvas.getAttribute("data-window-min");
    const max = await canvas.getAttribute("data-window-max");
    if (min === null || max === null) return false;
    return await page.locator(".nvslide-pane").evaluateAll(
      (panes, window) => panes.every((pane) => pane.dataset.window === window),
      `${min}:${max}`,
    );
  }).toBe(true);
  await expect.poll(async () => {
    const canvasAfterAutoContrast = await page
      .locator('[data-plane="axial"] canvas')
      .screenshot();
    return canvasAfterAutoContrast.equals(canvasBeforeAutoContrast);
  }).toBe(false);

  const stainSwitchCanvas = page.locator('[data-plane="axial"] canvas');
  const stainSwitchBox = await stainSwitchCanvas.boundingBox();
  expect(stainSwitchBox).not.toBeNull();
  await page.mouse.move(
    stainSwitchBox.x + stainSwitchBox.width / 2,
    stainSwitchBox.y + stainSwitchBox.height / 2,
  );
  await page.mouse.wheel(0, -700);
  await page.mouse.move(
    stainSwitchBox.x + stainSwitchBox.width * 0.45,
    stainSwitchBox.y + stainSwitchBox.height * 0.55,
  );
  await page.mouse.down();
  await page.mouse.move(
    stainSwitchBox.x + stainSwitchBox.width * 0.55,
    stainSwitchBox.y + stainSwitchBox.height * 0.45,
    { steps: 5 },
  );
  await page.mouse.up();
  await expect.poll(async () => (await niftiEstimate(page)).shape)
    .not.toEqual([32, 32, 32]);
  const paneFraming = await page.locator('.nvslide-pane').evaluateAll(
    (panes) => panes.map((pane) => pane.dataset.framing),
  );
  expect(paneFraming.every(Boolean)).toBe(true);

  await page.locator('[data-plane="coronal"] canvas').focus();
  await expect(page.locator('[data-plane="coronal"]')).toHaveAttribute(
    "data-active",
    "true",
  );
  const sharedExport = await niftiEstimate(page);
  await openTools(page);
  await page.locator("#createShareLink").click();
  await expect.poll(() => new URL(page.url()).searchParams.get("state"))
    .toMatch(/^gz\./);
  const sharedUrl = page.url();
  await expect(page.locator("#shareLink")).toBeVisible();
  await expect(page.locator("#shareLink")).toHaveValue(sharedUrl);
  await expect(page.locator("#shareLink")).toBeFocused();
  expect(await page.locator("#shareLink").evaluate((input) => ({
    start: input.selectionStart,
    end: input.selectionEnd,
    length: input.value.length,
  }))).toEqual({ start: 0, end: sharedUrl.length, length: sharedUrl.length });
  await page.goto(sharedUrl);
  await expect.poll(async () => page.locator('.nvslide-pane').evaluateAll(
    (panes) => panes.map((pane) => pane.dataset.framing),
  )).toEqual(paneFraming);
  await expect(page.locator('[data-plane="coronal"]')).toHaveAttribute(
    "data-active",
    "true",
  );
  await expect.poll(async () => (await niftiEstimate(page)).shape)
    .toEqual(sharedExport.shape);

  await page.getByRole("button", { name: "New stain layer" }).click();
  await page.getByLabel("Stain name").fill("Second");
  await page.getByLabel("OME-Zarr store URL 1").fill(
    "http://localhost:4173/test-auto-window/second",
  );
  await page.getByRole("button", { name: "Load volume" }).click();
  await expect.poll(async () => (
    (await page.locator("#nv-canvas").getAttribute("data-loaded-stain-layers"))
      ?.split(",").filter(Boolean).length ?? 0
  ), { timeout: 30_000 }).toBe(2);
  await expect.poll(async () => (await niftiEstimate(page)).shape)
    .toEqual(sharedExport.shape);
  await expect.poll(async () => page.locator('.nvslide-pane').evaluateAll(
    (panes) => panes.map((pane) => pane.dataset.framing),
  )).toEqual(paneFraming);
  await expect(page.locator("#niftiEstimate")).toContainText("Second");

  const firstStain = page.locator(".stain-layer-select").first();
  await firstStain.click();
  await expect(firstStain).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await niftiEstimate(page)).shape)
    .toEqual(sharedExport.shape);
  await expect.poll(async () => page.locator('.nvslide-pane').evaluateAll(
    (panes) => panes.map((pane) => pane.dataset.framing),
  )).toEqual(paneFraming);
});

test("zoom control represents OME-Zarr levels directly", async ({ page }) => {
  const shapes = [
    [1, 1, 2048, 2048, 13125],
    [1, 1, 1024, 1024, 6563],
    [1, 1, 512, 512, 3282],
    [1, 1, 256, 256, 1641],
    [1, 1, 128, 128, 821],
    [1, 1, 64, 64, 411],
    [1, 1, 32, 32, 206],
  ];
  await page.context().route("**/test-pyramid/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/.zgroup")) {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ zarr_format: 2 }),
      });
      return;
    }
    if (path.endsWith("/.zattrs") && !/\/\d+\/\.zattrs$/.test(path)) {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          multiscales: [{
            axes: [
              { name: "t" },
              { name: "c" },
              { name: "z", unit: "millimeter" },
              { name: "y", unit: "millimeter" },
              { name: "x", unit: "millimeter" },
            ],
            datasets: shapes.map((_, level) => ({
              path: String(level),
              coordinateTransformations: [{
                type: "scale",
                scale: [1, 1, 2 ** level, 2 ** level, 2 ** level],
              }],
            })),
          }],
        }),
      });
      return;
    }
    const arrayMatch = path.match(/\/(\d+)\/\.zarray$/);
    if (arrayMatch) {
      const level = Number(arrayMatch[1]);
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          zarr_format: 2,
          shape: shapes[level],
          chunks: [1, 1, 128, 128, 128],
          dtype: "|u1",
          compressor: null,
          fill_value: 0,
          order: "C",
          filters: null,
        }),
      });
      return;
    }
    if (/\/\d+\/\.zattrs$/.test(path)) {
      await route.fulfill({ contentType: "application/json", body: "{}" });
      return;
    }
    await route.fulfill({ status: 404, body: "missing chunk" });
  });

  await page.goto("/?source=custom");
  await page.getByLabel("OME-Zarr store URL 1").fill("http://localhost:4173/test-pyramid/store");
  await page.getByRole("button", { name: "Load volume" }).click();
  await expect(page.locator("#zoom")).toHaveValue("6");
  await expect(page.locator("#zoomValue")).toHaveText("L6 · overview");
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-fov-levels", "6");
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-requested-level", "6");
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-delivered-level", "6");
  await expect(page.locator("#axialSlice")).toHaveAttribute("max", "31");
  await expect(page.locator("#axialSliceValue")).toHaveText("17 / 32");
  await page.locator("#axialSlice").fill("10");
  await expect(page.locator("#axialSliceValue")).toHaveText("11 / 32");
  await page.locator("#zoom").fill("4");
  await expect(page.locator("#zoomValue")).toHaveText("L4 · pending");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-fov-levels", "4");
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-requested-level", "4");
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-delivered-level", "4");
  await expect(page.locator("#axialSlice")).toHaveAttribute("max", "127");
  await expect(page.locator("#axialSlice")).toHaveValue("41");
  await expect(page.locator("#axialSliceValue")).toHaveText("42 / 128");
  await expect(page.locator("#visibleLevel")).toHaveText("L4");
  await expect(page.locator("#zoomValue")).toHaveText("L4");
  const levelFourUrl = await createShareUrl(page);
  await page.goto(levelFourUrl);
  await expect(page.locator("#zoom")).toHaveValue("4");
  await expect(page.locator("#zoomValue")).toHaveText("L4");
  await expect(page.locator("#activeLevel")).toHaveAttribute("data-fov-levels", "4");
  await expect(page.locator("#visibleLevel")).toHaveText("L4");
  await page.locator("#zoom").fill("5");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.locator("#activeLevel")).toHaveAttribute(
    "data-fov-levels",
    "5",
    { timeout: 10_000 },
  );
  await expect(page.locator("#activeLevel")).toHaveText("L5");
  await expect(page.locator("#visibleLevel")).toHaveText("L5");
  await expect(page.locator("#zoomValue")).toHaveText("L5");
});

async function readAxialRgbPixelStats(page) {
  return page.locator('[data-plane="axial"] canvas').evaluate((canvas) => {
    const gl = canvas.getContext('webgl2');
    if (!gl) return { colored: 0, nonZero: 0 };
    const w = canvas.width;
    const h = canvas.height;
    const pixels = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    let colored = 0;
    let nonZero = 0;
    for (let i = 0; i < pixels.length; i += 16) {
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      if (r > 30 || g > 30 || b > 30) nonZero++;
      if (Math.abs(r - g) > 20 || Math.abs(r - b) > 20) colored++;
    }
    return { colored, nonZero };
  });
}

test('NextBrain ~8 um hippocampus and 0.2 mm H&E ROI examples render true RGB in NVSlide, enter 3D render, and export RGB24 NIfTI', async ({ page }) => {
  test.setTimeout(180_000);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto('./');
  await page.locator('[data-neurodesk-example]').selectOption('nextbrain-hippocampus-8um');
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', { timeout: 120_000 });
  await expect(page.locator('#nvslideView')).toBeVisible();
  const axialPane = page.locator('[data-plane="axial"]');
  await expect(axialPane).toHaveAttribute('data-color-model', 'rgb');
  await expect(axialPane).toHaveAttribute('data-pending', '0', { timeout: 30_000 });
  await expect(page.locator('#colormap')).toBeDisabled();
  await expect(page.locator('#windowLevel')).toBeDisabled();
  await expect(page.locator('#windowWidth')).toBeDisabled();

  // Sample rendered pixels from the axial NVSlide WebGL canvas and verify true colour (R != G or R != B)
  await expect.poll(async () => {
    const s = await readAxialRgbPixelStats(page);
    return s.colored > 20 && s.nonZero > 20;
  }, { timeout: 30_000 }).toBe(true);

  await openTools(page);
  await expect(page.locator('#downloadNifti')).toBeEnabled();
  const pending = page.waitForEvent('download');
  await page.locator('#downloadNifti').click();
  const download = await pending;
  expect(download.suggestedFilename()).toMatch(/\.nii$/);
  const bytes = await readDownload(download);
  const header = parseNiftiHeader(bytes);
  expect(header.datatypeCode).toBe(128);
  expect(header.bitpix).toBe(24);
  const voxelCount = header.shape[0] * header.shape[1] * header.shape[2];
  expect(bytes.byteLength - header.voxelOffset).toBe(voxelCount * 3);
  let hasColoredVoxel = false;
  for (let i = header.voxelOffset; i + 2 < bytes.byteLength; i += 3) {
    if (Math.abs(bytes[i] - bytes[i + 1]) > 20 || Math.abs(bytes[i] - bytes[i + 2]) > 20) {
      hasColoredVoxel = true;
      break;
    }
  }
  expect(hasColoredVoxel).toBe(true);

  // Verify the crisp 0.2 mm H&E 3D ROI example also loads cleanly in true RGB with 3 levels
  await page.locator('[data-neurodesk-example]').selectOption('nextbrain-he-roi-02mm');
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', { timeout: 120_000 });
  await expect(axialPane).toHaveAttribute('data-color-model', 'rgb');
  await expect(axialPane).toHaveAttribute('data-pending', '0', { timeout: 30_000 });
  await expect.poll(async () => {
    const s = await readAxialRgbPixelStats(page);
    return s.colored > 20 && s.nonZero > 20;
  }, { timeout: 30_000 }).toBe(true);

  // Switch loaded RGB volume to 3D Render and verify crop bricks stream with a live read session
  if (!await page.locator('#navigationPanel').evaluate((panel) => panel.open)) {
    await page.locator('#navigationPanel > summary').click();
  }
  await page.locator('#layout').selectOption('4');
  await expect(page.locator('#nvslideView')).toBeHidden();
  await expect(page.locator('#nv-canvas')).toBeVisible();
  await expectCanvasResolution(page.locator('#nv-canvas'));
  await expect.poll(async () => {
    const val = await page.locator('#nv-canvas').getAttribute('data-stream-resident');
    return Number(val ?? '0');
  }, { timeout: 30_000 }).toBeGreaterThan(0);
  expect(pageErrors).toEqual([]);
});

test('NextBrain source loads live ~8 um blocks, 3D atlas, and 0.2 mm hemisphere with LUT labels, calibrated PD export, and share link', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('./?source=nextbrain');
  await expect(page.locator('#nextbrainControl')).toBeVisible();
  await expect(page.locator('#nextbrainCollection option')).toHaveCount(6);
  await expect(page.locator('#nextbrainCollection')).toHaveValue('featured');
  await expect(page.locator('#nextbrainSubject option')).toHaveCount(7);
  // Default selection is Case 1 Block 33 (~8 um microscopic Hippocampus & Thalamus)
  await expect(page.locator('#nextbrainSubject')).toHaveValue('sub-01-block-33');
  await page.getByRole('button', { name: 'Load volume' }).click();

  await expect(page.locator('#stainLayers .stain-layer-row')).toHaveCount(4, { timeout: 60_000 });
  const axialPane = page.locator('[data-plane="axial"]');
  await expect(axialPane).toHaveAttribute('data-color-model', 'rgb', { timeout: 60_000 });
  await expect(axialPane).toHaveAttribute('data-pending', '0', { timeout: 60_000 });
  await expect(page.locator('#colormap')).toBeDisabled();

  // Switch to Block 33 Anatomical labels (NGFF 0.5 labels/aparc) and verify LUT colour rendering
  await page.getByRole('button', { name: /Show Block 33 \(~8 µm\) — Anatomical labels stain layer/ }).click();
  await expect(axialPane).toHaveAttribute('data-color-model', 'label', { timeout: 60_000 });
  await expect(axialPane).toHaveAttribute('data-pending', '0', { timeout: 60_000 });
  await expect(page.locator('#windowLevel')).toBeDisabled();
  await expect.poll(async () => {
    const s = await readAxialRgbPixelStats(page);
    return s.colored > 20 && s.nonZero > 20;
  }, { timeout: 30_000 }).toBe(true);

  // Switch to 3D Probabilistic Atlas (2 layers: argmax labels + probability RGB)
  await page.locator('#nextbrainSubject').selectOption('atlas-3d');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect(page.locator('#stainLayers .stain-layer-row')).toHaveCount(2, { timeout: 60_000 });
  await expect(axialPane).toHaveAttribute('data-color-model', 'rgb', { timeout: 60_000 });
  await expect(axialPane).toHaveAttribute('data-pending', '0', { timeout: 60_000 });

  // Switch Collection to Case 4 and verify grouped optgroups + loading a newly converted ~8 um block
  await page.locator('#nextbrainCollection').selectOption('sub-04');
  await expect(page.locator('#nextbrainSubject optgroup')).toHaveCount(3);
  await page.locator('#nextbrainSubject').selectOption('sub-04-block-32');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect(page.locator('#stainLayers .stain-layer-row')).toHaveCount(4, { timeout: 60_000 });
  await expect(page.locator('#stainLayers')).toContainText('Case 4 Block 32', { timeout: 60_000 });
  await expect(axialPane).toHaveAttribute('data-color-model', 'rgb', { timeout: 60_000 });
  await expect(axialPane).toHaveAttribute('data-pending', '0', { timeout: 60_000 });

  // Switch back to Featured -> Case 1 whole hemisphere (0.2 mm) and verify PD MRI calibrated export + share link
  await page.locator('#nextbrainCollection').selectOption('featured');
  await page.locator('#nextbrainSubject').selectOption('sub-01');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect(page.locator('#stainLayers')).toContainText('Case 1 — H&E histology', { timeout: 60_000 });
  await expect(axialPane).toHaveAttribute('data-color-model', 'rgb', { timeout: 60_000 });

  await page.getByRole('button', { name: /Show Case 1 — Ex vivo PD MRI stain layer/ }).click();
  await expect(axialPane).toHaveAttribute('data-color-model', 'gray', { timeout: 60_000 });
  await expect(axialPane).toHaveAttribute('data-pending', '0', { timeout: 60_000 });
  await expect(page.locator('#windowLevel')).toBeEnabled();
  await expect(page.locator('#windowWidth')).toBeEnabled();

  // Export PD MRI at coarsest overview level and verify scaled cal_min/cal_max match scl_slope
  await openTools(page);
  const pdLevelOptions = await page.locator('#niftiLevel option').all();
  const coarsestVal = await pdLevelOptions.at(-1).getAttribute('value');
  await page.locator('#niftiLevel').selectOption(coarsestVal);
  const pdDownloadPromise = page.waitForEvent('download');
  await page.locator('#downloadNifti').click();
  const pdDownload = await pdDownloadPromise;
  const pdBytes = await readDownload(pdDownload);
  const pdHeader = parseNiftiHeader(pdBytes);
  expect(pdHeader.sclSlope).toBeGreaterThan(0);
  expect(pdHeader.sclSlope).toBeLessThan(0.05);
  expect(pdHeader.calMax).toBeGreaterThan(0);
  expect(pdHeader.calMax).toBeLessThan(500);

  // Changing the pending donor selector without clicking Load must NOT corrupt the share link
  await page.locator('#nextbrainSubject').selectOption('sub-02');
  const shareUrl = await createShareUrl(page);
  const params = await decodedShareParams(shareUrl);
  expect(params.get('source')).toBe('nextbrain');
  expect(params.get('nextbrainSubject')).toBe('sub-01');
  expect(params.get('layers')).toContain('sub-01_stain-HE.ome.zarr/labels/aparc');

  // Reopen the share link and verify Case 1 and active PD layer are restored
  await page.goto(shareUrl);
  await expect(page.locator('#nextbrainSubject')).toHaveValue('sub-01', { timeout: 60_000 });
  await expect(page.locator('#stainLayers .stain-layer-row')).toHaveCount(4, { timeout: 60_000 });
  await expect(page.getByRole('button', { name: /Show Case 1 — Ex vivo PD MRI stain layer/ })).toHaveAttribute('aria-pressed', 'true');
});

test('NextBrain rapid donor switch disposes superseded donor and RGB mosaics are rejected', async ({ page }) => {
  test.setTimeout(120_000);
  let releaseSub01;
  const sub01Held = new Promise((resolve) => {
    releaseSub01 = resolve;
  });
  let sub01Intercepted = false;

  const sub01MetaMatcher = (url) =>
    url.href.includes('sub-01_stain-HE.ome.zarr') &&
    url.pathname.endsWith('/zarr.json');
  await page.context().route(sub01MetaMatcher, async (route) => {
    sub01Intercepted = true;
    await sub01Held;
    await route.continue().catch(() => {});
  });

  await page.goto('./?source=nextbrain');
  await page.locator('#nextbrainSubject').selectOption('sub-01');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect.poll(() => sub01Intercepted, { timeout: 15_000 }).toBe(true);

  // Switch to Case 2 while Case 1 metadata is still pending
  await page.locator('#nextbrainSubject').selectOption('sub-02');
  await page.getByRole('button', { name: 'Load volume' }).click();

  const axialPane = page.locator('[data-plane="axial"]');
  await expect(axialPane).toHaveAttribute('data-color-model', 'rgb', { timeout: 60_000 });
  await expect(axialPane).toHaveAttribute('data-pending', '0', { timeout: 60_000 });

  // Now release the superseded Case 1 request and wait briefly
  releaseSub01();
  await page.waitForTimeout(1000);

  await expect(page.locator('#stainLayers .stain-layer-row')).toHaveCount(4);
  await expect(page.locator('#stainLayers')).toContainText('Case 2 — H&E histology');
  await expect(page.locator('#stainLayers')).not.toContainText('Case 1');
  // Verify NiiVue holds only a single volume at opacity 1 (no orphan superseded donor)
  await expect(page.locator('#nv-canvas')).toHaveAttribute('data-niivue-volume-opacities', '1');
  const loadedLayers = await page.locator('#nv-canvas').getAttribute('data-loaded-stain-layers');
  expect((loadedLayers ?? '').split(',').filter(Boolean)).toHaveLength(1);
  await expect(page.locator('#status')).toContainText('Case 2');

  // Verify two translated RGB stores in one custom layer are rejected cleanly rather than downloading broken NIfTI
  await page.context().unroute(sub01MetaMatcher);
  const rgbUrlA = 'https://huggingface.co/datasets/neurodeskorg/webapps/resolve/02790bc8ae9fdef04d7f30777bf1f9835fdac6ef/examples/zarro/nextbrain-he-roi-02mm/';
  const rgbUrlB = 'https://huggingface.co/datasets/neurodeskorg/nextbrain-omezarr/resolve/d215c7a613efa333516f432de5ebffe4d2bffafd/sub-01/sub-01_stain-HE.ome.zarr/';
  await page.locator('#source').selectOption('custom');
  await page.locator('#zarrUrl').fill(rgbUrlA);
  await page.locator('#addZarrUrl').click();
  await page.locator('#zarrUrls input[type="url"]').nth(1).fill(rgbUrlB);
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect(page.locator('#status')).toContainText(/grayscale OME-Zarr stores only/i, { timeout: 30_000 });
});

function buildTinyMrcBuffer(nx, ny, nz) {
  const header = new ArrayBuffer(1024);
  const view = new DataView(header);
  // nx, ny, nz, mode=0 (int8/uint8) -> mode=6 (uint16) or mode=2 (float32)
  view.setInt32(0, nx, true);
  view.setInt32(4, ny, true);
  view.setInt32(8, nz, true);
  view.setInt32(12, 2, true); // float32
  // mx, my, mz
  view.setInt32(28, nx, true);
  view.setInt32(32, ny, true);
  view.setInt32(36, nz, true);
  // cella in Angstroms: 100 Å = 10 nm per axis -> total 10 nm (< 2 µm -> nm calibration)
  view.setFloat32(40, 100, true);
  view.setFloat32(44, 100, true);
  view.setFloat32(48, 100, true);
  view.setFloat32(52, 90, true);
  view.setFloat32(56, 90, true);
  view.setFloat32(60, 90, true);
  // mapc=1, mapr=2, maps=3
  view.setInt32(64, 1, true);
  view.setInt32(68, 2, true);
  view.setInt32(72, 3, true);
  // dmin, dmax, dmean
  view.setFloat32(76, 0, true);
  view.setFloat32(80, 1, true);
  view.setFloat32(84, 0.25, true);
  // MAP magic at 208
  const bytes = new Uint8Array(header);
  bytes.set([0x4d, 0x41, 0x50, 0x20], 208);
  // Little-endian machine stamp at 212
  bytes.set([0x44, 0x41, 0x00, 0x00], 212);

  const voxels = new Float32Array(nx * ny * nz);
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const dx = x - nx / 2;
        const dy = y - ny / 2;
        const dz = z - nz / 2;
        voxels[(z * ny + y) * nx + x] = dx * dx + dy * dy + dz * dz < (nx / 3) ** 2 ? 1 : 0;
      }
    }
  }
  const combined = new Uint8Array(1024 + voxels.byteLength);
  combined.set(bytes, 0);
  combined.set(new Uint8Array(voxels.buffer), 1024);
  return Buffer.from(combined);
}

test('budget plan upgrades tiled OME-Zarr to slices floor for cinematic 3D rendering', async ({ page }) => {
  const shape = [8, 16, 16]; // z, y, x
  const chunk = new Uint8Array(shape[0] * shape[1] * shape[2]);
  for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 19) % 240;

  await page.context().route('**/test-cinematic/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/.zgroup')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ zarr_format: 2 }) });
    }
    if (path.endsWith('/.zattrs') && !/\/\d+\/\.zattrs$/.test(path)) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          multiscales: [{
            version: '0.4',
            axes: [
              { name: 'z', type: 'space', unit: 'micrometer' },
              { name: 'y', type: 'space', unit: 'micrometer' },
              { name: 'x', type: 'space', unit: 'micrometer' },
            ],
            datasets: [{
              path: '0',
              coordinateTransformations: [{ type: 'scale', scale: [10, 10, 10] }],
            }],
          }],
        }),
      });
    }
    if (/\/\d+\/\.zattrs$/.test(path)) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    if (path.endsWith('/0/.zarray')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          zarr_format: 2,
          shape,
          chunks: shape,
          dtype: '|u1',
          compressor: null,
          fill_value: 0,
          order: 'C',
          filters: null,
        }),
      });
    }
    if (path.endsWith('/0/0.0.0')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.from(chunk) });
    }
    return route.fulfill({ status: 404, body: 'not found' });
  });

  await page.goto('/?source=custom');
  await page.getByLabel('OME-Zarr store URL 1').fill('http://localhost:4173/test-cinematic/store');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect(page.locator('#status')).toContainText(/loaded/i, { timeout: 30_000 });

  await page.locator('#layout').selectOption('32'); // Equal slices + 3D
  await page.locator('#renderMode').selectOption('cinematic-faster');
  await expect(page.locator('#nv-canvas')).toHaveAttribute('data-render-mode', 'cinematic-faster');
  await expect(page.locator('#nv-canvas')).toHaveAttribute('data-budget-plan', 'slices-384');
  await expect(page.locator('#budgetPlan')).toHaveValue('slices-384');

  await page.locator('#renderMode').selectOption('cinematic-better');
  await expect(page.locator('#nv-canvas')).toHaveAttribute('data-render-mode', 'cinematic-better');
});

test('loads local electron microscopy MRC volume and remote Neuroglancer Precomputed and IIIF sources', async ({ page }) => {
  // 1. Local EM MRC file upload
  await page.goto('/?source=files');
  await page.locator('#localImageFiles').setInputFiles({
    name: 'nanoparticle.mrc',
    mimeType: 'application/octet-stream',
    buffer: buildTinyMrcBuffer(16, 16, 16),
  });
  await expect(page.locator('#status')).toContainText(/EM volume loaded · nanoparticle\.mrc · 16 × 16 × 16/, { timeout: 30_000 });
  await expect(page.locator('#renderMode option[value="cinematic-faster"]')).toBeEnabled();

  // 2. Neuroglancer Precomputed 3D volume via precomputed:// URL
  const preChunk = new Uint8Array(8 * 8 * 8);
  preChunk.fill(180);
  await page.context().route('**/test-precomputed/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/info')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          type: 'image',
          data_type: 'uint8',
          num_channels: 1,
          scales: [{
            key: '8nm',
            size: [8, 8, 8],
            resolution: [8, 8, 8],
            chunk_sizes: [[8, 8, 8]],
            encoding: 'raw',
          }],
        }),
      });
    }
    if (path.endsWith('/8nm/0-8_0-8_0-8')) {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.from(preChunk) });
    }
    return route.fulfill({ status: 404, body: 'not found' });
  });

  await page.locator('#source').selectOption('custom');
  await page.getByLabel('OME-Zarr store URL 1').fill('precomputed://http://localhost:4173/test-precomputed/em');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect(page.locator('#status')).toContainText(/loaded · 8 × 8 × 8 uint8/i, { timeout: 30_000 });

  // 3. IIIF Image API 2D slide via @niivue/nv-ext-tile/open
  // Minimal 1x1 PNG tile for IIIF image requests
  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  await page.context().route('**/test-iiif/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/info.json')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          '@context': 'http://iiif.io/api/image/3/context.json',
          id: 'http://localhost:4173/test-iiif/museum-plate',
          type: 'ImageService3',
          protocol: 'http://iiif.io/api/image',
          profile: 'level1',
          width: 256,
          height: 256,
          tiles: [{ width: 256, scaleFactors: [1] }],
        }),
      });
    }
    return route.fulfill({ status: 200, contentType: 'image/png', body: tinyPng });
  });

  await page.getByLabel('OME-Zarr store URL 1').fill('http://localhost:4173/test-iiif/museum-plate/info.json');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect(page.locator('#externalSlideCanvas')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#status')).toContainText(/IIIF Image loaded.*256 × 256/i, { timeout: 30_000 });
});

test('NVSlide layout does not stream hidden 3D bricks or duplicate concurrent chunk reads, and lazily mounts 3D on layout switch', async ({ page }) => {
  const shape = [32, 32, 32]; // z, y, x
  const chunks = [16, 16, 16]; // 2x2x2 = 8 chunks; middle axial/sagittal/coronal panes touch only the slices intersecting them
  const chunkBytes = Buffer.alloc(16 * 16 * 16, 120);
  const chunkHits = new Map();

  await page.context().route('**/test-nvslide-culling/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/.zgroup')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ zarr_format: 2 }) });
    }
    if (path.endsWith('/.zattrs') && !/\/\d+\/\.zattrs$/.test(path)) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          multiscales: [{
            version: '0.4',
            axes: [
              { name: 'z', type: 'space', unit: 'micrometer' },
              { name: 'y', type: 'space', unit: 'micrometer' },
              { name: 'x', type: 'space', unit: 'micrometer' },
            ],
            datasets: [{
              path: '0',
              coordinateTransformations: [{ type: 'scale', scale: [10, 10, 10] }],
            }],
          }],
        }),
      });
    }
    if (/\/\d+\/\.zattrs$/.test(path)) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    if (path.endsWith('/0/.zarray')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          zarr_format: 2,
          shape,
          chunks,
          dtype: '|u1',
          compressor: null,
          fill_value: 0,
          order: 'C',
          filters: null,
        }),
      });
    }
    const chunkMatch = path.match(/\/0\/(\d+\.\d+\.\d+)$/);
    if (chunkMatch) {
      const key = chunkMatch[1];
      chunkHits.set(key, (chunkHits.get(key) ?? 0) + 1);
      // Small delay forces concurrent axial/sagittal/coronal tile reads to overlap in flight.
      await new Promise((resolve) => setTimeout(resolve, 40));
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: chunkBytes });
    }
    return route.fulfill({ status: 404, body: 'not found' });
  });

  await page.goto('/?source=custom&layout=34');
  await page.getByLabel('OME-Zarr store URL 1').fill('http://localhost:4173/test-nvslide-culling/store');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect(page.locator('#nvslideView')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-plane="axial"]')).toHaveAttribute('data-pending', '0', { timeout: 30_000 });
  await expect(page.locator('[data-plane="sagittal"]')).toHaveAttribute('data-pending', '0', { timeout: 30_000 });
  await expect(page.locator('[data-plane="coronal"]')).toHaveAttribute('data-pending', '0', { timeout: 30_000 });
  await page.waitForTimeout(300);

  // Hidden #nv-canvas must not stream 3D octree bricks while NVSlide is active.
  await expect(page.locator('#nv-canvas')).toHaveAttribute('data-stream-resident', '0');
  await expectCanvasResolution(page.locator('#nv-canvas'), true);
  for (const plane of ['axial', 'sagittal', 'coronal']) {
    await expectCanvasResolution(page.locator(`[data-plane="${plane}"] canvas`));
  }
  // Every chunk requested across the three concurrent NVSlide panes must be fetched at most once.
  expect(chunkHits.size).toBeGreaterThan(0);
  for (const [key, count] of chunkHits) {
    expect(count, `chunk ${key} should be deduplicated across concurrent tile reads`).toBe(1);
  }

  // Switching to Equal slices + 3D lazily mounts the NiiVue 3D streamer.
  await page.locator('#layout').selectOption('32');
  await expect(page.locator('#nvslideView')).toBeHidden();
  await expectCanvasResolution(page.locator('#nv-canvas'));
  await expect.poll(async () => Number(await page.locator('#nv-canvas').getAttribute('data-stream-resident') ?? '0'), {
    timeout: 30_000,
  }).toBeGreaterThan(0);

  // Switching back to NVSlide unmounts the hidden 3D streamer again.
  await page.locator('#layout').selectOption('34');
  await expect(page.locator('#nvslideView')).toBeVisible();
  await expect(page.locator('#nv-canvas')).toHaveAttribute('data-stream-resident', '0');
  await expectCanvasResolution(page.locator('#nv-canvas'), true);
  await page.setViewportSize({ width: 1100, height: 745 });
  await expectCanvasResolution(page.locator('#nv-canvas'), true);
  await expectCanvasResolution(page.locator('[data-plane="axial"] canvas'));
});

test('a failed example switch restores the previously loaded stain layer instead of leaving an empty viewer', async ({ page }) => {
  await page.context().route('**/rollback-fixture/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/.zgroup')) {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ zarr_format: 2 }) });
    }
    if (path.endsWith('/.zattrs') && !path.endsWith('/0/.zattrs')) {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          multiscales: [{
            version: '0.4',
            axes: ['z', 'y', 'x'].map((name) => ({ name, type: 'space', unit: 'millimeter' })),
            datasets: [{ path: '0', coordinateTransformations: [{ type: 'scale', scale: [1, 1, 1] }] }],
          }],
        }),
      });
    }
    if (path.endsWith('/0/.zarray')) {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          zarr_format: 2,
          shape: [8, 8, 8],
          chunks: [8, 8, 8],
          dtype: '|u1',
          compressor: null,
          fill_value: 0,
          order: 'C',
          filters: null,
        }),
      });
    }
    if (path.endsWith('/.zattrs')) {
      return route.fulfill({ contentType: 'application/json', body: '{}' });
    }
    return route.fulfill({ contentType: 'application/octet-stream', body: Buffer.alloc(8 ** 3, 120) });
  });
  await page.context().route('**/examples/zarro/nextbrain-he-roi-02mm/**', (route) =>
    route.fulfill({ status: 404, body: 'Not Found' }),
  );

  await page.goto('/?source=custom&layout=30');
  await page.getByLabel('OME-Zarr store URL 1').fill('http://localhost:4173/rollback-fixture/');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect(page.locator('#emptyState')).toBeHidden({ timeout: 15_000 });
  await expect(page.locator('#stainLayers')).toContainText('rollback-fixture');

  await page.locator('[data-neurodesk-example]').selectOption('nextbrain-he-roi-02mm');
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'error', { timeout: 30_000 });
  await expect(page.locator('#stainLayers')).toContainText('rollback-fixture');
  await expect(page.locator('#stainLayers')).not.toContainText('NextBrain Case 1 H&E ROI');
  await expect(page.locator('#emptyState')).toBeHidden();
});

test('adding a second stain layer keeps the first layer streaming on zoom, and interrupting an example leaves no orphan volume', async ({ page }) => {
  const storeAHighResHits = [];
  let releaseExampleChunk = null;

  const fulfillTwoLevelStore = async (route, { onLevel0, delayChunk = false } = {}) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/.zgroup')) {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ zarr_format: 2 }) });
    }
    if (path.endsWith('/.zattrs') && !/\/[01]\/\.zattrs$/.test(path)) {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          multiscales: [{
            version: '0.4',
            axes: ['z', 'y', 'x'].map((name) => ({ name, type: 'space', unit: 'millimeter' })),
            datasets: [
              { path: '0', coordinateTransformations: [{ type: 'scale', scale: [1, 1, 1] }] },
              { path: '1', coordinateTransformations: [{ type: 'scale', scale: [2, 2, 2] }] },
            ],
          }],
        }),
      });
    }
    if (path.endsWith('/0/.zarray')) {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          zarr_format: 2, shape: [16, 16, 16], chunks: [16, 16, 16],
          dtype: '|u1', compressor: null, fill_value: 0, order: 'C', filters: null,
        }),
      });
    }
    if (path.endsWith('/1/.zarray')) {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          zarr_format: 2, shape: [8, 8, 8], chunks: [8, 8, 8],
          dtype: '|u1', compressor: null, fill_value: 0, order: 'C', filters: null,
        }),
      });
    }
    if (path.endsWith('/.zattrs')) {
      return route.fulfill({ contentType: 'application/json', body: '{}' });
    }
    const isChunk = /\/[01]\/\d+\.\d+\.\d+$/.test(path);
    if (delayChunk && isChunk && !releaseExampleChunk) {
      await new Promise((resolve) => {
        releaseExampleChunk = resolve;
      });
    }
    if (/\/0\/\d+\.\d+\.\d+$/.test(path)) {
      onLevel0?.(path);
      return route.fulfill({ contentType: 'application/octet-stream', body: Buffer.alloc(16 ** 3, 180) });
    }
    if (/\/1\/\d+\.\d+\.\d+$/.test(path)) {
      return route.fulfill({ contentType: 'application/octet-stream', body: Buffer.alloc(8 ** 3, 120) });
    }
    return route.fulfill({ status: 404, body: 'not found' });
  };

  await page.context().route('**/multi-store-a/**', (route) =>
    fulfillTwoLevelStore(route, { onLevel0: (p) => storeAHighResHits.push(p) }),
  );
  await page.context().route('**/multi-store-b/**', (route) => fulfillTwoLevelStore(route));
  await page.context().route('**/examples/zarro/microscopy-stack/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (/\/\d+\/\d+(?:\.\d+)+$/.test(path) && !releaseExampleChunk) {
      await new Promise((resolve) => {
        releaseExampleChunk = resolve;
      });
    }
    await route.continue();
  });

  // 1. Load Store A, click New stain layer, load Store B, return to Store A, and zoom to L0
  await page.goto('/?source=custom&layout=30');
  await page.getByLabel('OME-Zarr store URL 1').fill('http://localhost:4173/multi-store-a/');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect(page.locator('#emptyState')).toBeHidden({ timeout: 15_000 });
  await expect(page.locator('#stainLayers')).toContainText('multi-store-a');

  await page.getByRole('button', { name: '+ New stain layer' }).click();
  await page.getByLabel('OME-Zarr store URL 1').fill('http://localhost:4173/multi-store-b/');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect(page.locator('#stainLayers')).toContainText('multi-store-b', { timeout: 15_000 });

  // Return to Store A and apply higher detail level L0; Store A's read session must stay live
  await page.locator('#stainLayers button', { hasText: 'multi-store-a' }).first().click();
  const hitsBeforeZoom = storeAHighResHits.length;
  await page.locator('#zoom').fill('0');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect.poll(() => storeAHighResHits.length, { timeout: 15_000 }).toBeGreaterThan(hitsBeforeZoom);

  // 2. Start loading Zarr v2 example whose chunk upload stalls after mounting, then interrupt with Load volume
  await page.locator('[data-neurodesk-example]').selectOption('microscopy-stack');
  await expect.poll(() => Boolean(releaseExampleChunk), { timeout: 15_000 }).toBe(true);
  await page.getByRole('button', { name: 'Load volume' }).click();
  releaseExampleChunk?.();

  // Store A & B remain intact (not overwritten) and exactly 1 mounted volume renders (no orphan "1,1" opacities)
  await expect(page.locator('#stainLayers')).toContainText('multi-store-a', { timeout: 15_000 });
  await expect(page.locator('#stainLayers')).toContainText('multi-store-b');
  await expect.poll(async () => {
    const attr = await page.locator('#nv-canvas').getAttribute('data-loaded-stain-layers');
    return (attr || '').split(',').filter(Boolean).length;
  }, { timeout: 30_000 }).toBe(1);
  await expect(page.locator('#nv-canvas')).toHaveAttribute('data-niivue-volume-opacities', '1', { timeout: 15_000 });
  // Confirm Store A's original URL was preserved (not overwritten by the interrupted example URL)
  await page.locator('#stainLayers button', { hasText: 'multi-store-a' }).first().click();
  await expect(page.getByLabel('OME-Zarr store URL 1')).toHaveValue('http://localhost:4173/multi-store-a/');
});

test('delayed OME-Zarr metadata does not overwrite a newer EM volume, and failed example rollback restores the EM volume', async ({ page }) => {
  let releaseDelayedMetadata = null;
  let delayedMetadataRequested = false;
  let delayedZarrChunkRequests = 0;

  await page.context().route('**/delayed-zarr/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/.zgroup')) {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ zarr_format: 2 }) });
    }
    if (path.endsWith('/.zattrs') && !path.endsWith('/0/.zattrs')) {
      delayedMetadataRequested = true;
      await new Promise((resolve) => {
        releaseDelayedMetadata = resolve;
      });
      try {
        return await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            multiscales: [{
              version: '0.4',
              axes: ['z', 'y', 'x'].map((name) => ({ name, type: 'space', unit: 'millimeter' })),
              datasets: [{ path: '0', coordinateTransformations: [{ type: 'scale', scale: [1, 1, 1] }] }],
            }],
          }),
        });
      } catch {
        // Expected when the browser aborts the superseded metadata request.
        return;
      }
    }
    if (path.endsWith('/0/.zarray')) {
      try {
        return await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            zarr_format: 2, shape: [8, 8, 8], chunks: [8, 8, 8],
            dtype: '|u1', compressor: null, fill_value: 0, order: 'C', filters: null,
          }),
        });
      } catch {
        return;
      }
    }
    if (path.endsWith('/.zattrs')) {
      try {
        return await route.fulfill({ contentType: 'application/json', body: '{}' });
      } catch {
        return;
      }
    }
    if (/\/0\/\d+\.\d+\.\d+$/.test(path)) {
      delayedZarrChunkRequests += 1;
      try {
        return await route.fulfill({ contentType: 'application/octet-stream', body: Buffer.alloc(8 ** 3, 210) });
      } catch {
        return;
      }
    }
    try {
      return await route.fulfill({ status: 404, body: 'not found' });
    } catch {
      return;
    }
  });
  await page.context().route('**/examples/zarro/nextbrain-he-roi-02mm/**', (route) =>
    route.fulfill({ status: 404, body: 'Not Found' }),
  );

  // 1. Start loading a slow custom OME-Zarr whose .zattrs request hangs.
  await page.goto('/?source=custom&layout=30');
  await page.getByLabel('OME-Zarr store URL 1').fill('http://localhost:4173/delayed-zarr/');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect.poll(() => delayedMetadataRequested, { timeout: 15_000 }).toBe(true);

  // 2. Replace the scene with a local EM volume while the OME-Zarr metadata is still pending.
  await page.locator('#localImageFiles').setInputFiles({
    name: 'latest.mrc',
    mimeType: 'application/octet-stream',
    buffer: buildTinyMrcBuffer(16, 16, 16),
  });
  await expect(page.locator('#status')).toContainText(/EM volume loaded · latest\.mrc · 16 × 16 × 16/, { timeout: 30_000 });
  await expect(page.locator('#renderMode option[value="cinematic-faster"]')).toBeEnabled();
  await expect(page.locator('#emptyState')).toBeHidden();

  // 3. Release the delayed Zarr metadata response and verify it does NOT overwrite latest.mrc.
  releaseDelayedMetadata?.();
  await page.waitForTimeout(400);
  await expect(page.locator('#status')).toContainText(/EM volume loaded · latest\.mrc · 16 × 16 × 16/);
  await expect(page.locator('#renderMode option[value="cinematic-faster"]')).toBeEnabled();
  await expect(page.locator('#emptyState')).toBeHidden();
  expect(delayedZarrChunkRequests).toBe(0);

  // 4. Trigger a failing example switch while the stale Zarr descriptor still sits in #stainLayers;
  // rollback must restore latest.mrc instead of the unloaded stain descriptor or an empty viewer.
  await page.locator('[data-neurodesk-example]').selectOption('nextbrain-he-roi-02mm');
  await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'error', { timeout: 30_000 });
  await expect(page.locator('#emptyState')).toBeHidden();
  await expect(page.locator('#source')).toHaveValue('files');
  await expect(page.locator('#renderMode option[value="cinematic-faster"]')).toBeEnabled();
  await expect.poll(async () => {
    const text = await page.locator('#technicalLogOutput').textContent();
    return (text?.match(/EM volume loaded · latest\.mrc · 16 × 16 × 16/g) ?? []).length;
  }).toBeGreaterThanOrEqual(2);
});

test('stalled remote EM download and superseded automation open-url do not block or overwrite a newer EM volume', async ({ page }) => {
  let slowMrcRequested = false;
  let releaseSlowMrc = null;
  let delayedAutoRequested = false;
  let releaseDelayedAuto = null;
  let delayedUploadChunkRequested = false;
  let releaseDelayedUploadChunk = null;
  let hangPriorStainChunk = false;
  let priorStainChunkHeld = false;
  let countRetryChunks = false;
  let retryPriorStainChunks = 0;
  let releasePriorStainChunk = null;
  let cancelledLayerAChunkHeld = false;
  let releaseCancelledLayerAChunk = null;
  let userOwnedAttrsHeld = false;
  let releaseUserOwnedAttrs = null;

  const fulfillTinyZarr = async (route, { hangAttrs = false, hangChunk = false, onChunkHold } = {}) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/.zgroup')) {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ zarr_format: 2 }) });
    }
    if (path.endsWith('/.zattrs') && !path.endsWith('/0/.zattrs')) {
      if (hangAttrs) {
        delayedAutoRequested = true;
        await new Promise((resolve) => {
          releaseDelayedAuto = resolve;
        });
      }
      try {
        return await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            multiscales: [{
              version: '0.4',
              axes: ['z', 'y', 'x'].map((name) => ({ name, type: 'space', unit: 'millimeter' })),
              datasets: [{ path: '0', coordinateTransformations: [{ type: 'scale', scale: [1, 1, 1] }] }],
            }],
          }),
        });
      } catch {
        return;
      }
    }
    if (path.endsWith('/0/.zarray')) {
      try {
        return await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            zarr_format: 2, shape: [8, 8, 8], chunks: [8, 8, 8],
            dtype: '|u1', compressor: null, fill_value: 0, order: 'C', filters: null,
          }),
        });
      } catch {
        return;
      }
    }
    if (path.endsWith('/.zattrs')) {
      try {
        return await route.fulfill({ contentType: 'application/json', body: '{}' });
      } catch {
        return;
      }
    }
    if (/\/0\/\d+\.\d+\.\d+$/.test(path)) {
      const requestedDuringRetry = countRetryChunks && path.includes('/prior-stain/');
      if (hangChunk) {
        if (onChunkHold) {
          await onChunkHold();
        } else {
          delayedUploadChunkRequested = true;
          await new Promise((resolve) => {
            releaseDelayedUploadChunk = resolve;
          });
        }
      }
      try {
        await route.fulfill({ contentType: 'application/octet-stream', body: Buffer.alloc(8 ** 3, 140) });
        if (requestedDuringRetry) retryPriorStainChunks += 1;
        return;
      } catch {
        return;
      }
    }
    try {
      return await route.fulfill({ status: 404, body: 'not found' });
    } catch {
      return;
    }
  };

  await page.context().route('**/slow-remote-em/**', async (route) => {
    slowMrcRequested = true;
    await new Promise((resolve) => {
      releaseSlowMrc = resolve;
    });
    try {
      await route.fulfill({
        status: 200,
        contentType: 'application/octet-stream',
        body: buildTinyMrcBuffer(8, 8, 8),
      });
    } catch {
      // Expected once the aborted fetch disconnects.
    }
  });
  await page.context().route('**/prior-stain/**', (route) =>
    fulfillTinyZarr(route, {
      hangChunk: hangPriorStainChunk,
      onChunkHold: () =>
        new Promise((resolve) => {
          priorStainChunkHeld = true;
          releasePriorStainChunk = resolve;
        }),
    }),
  );
  await page.context().route('**/delayed-auto-zarr/**', (route) => fulfillTinyZarr(route, { hangAttrs: true }));
  await page.context().route('**/delayed-upload-zarr/**', (route) => fulfillTinyZarr(route, { hangChunk: true }));
  await page.context().route('**/cancelled-layer-a/**', (route) =>
    fulfillTinyZarr(route, {
      hangChunk: true,
      onChunkHold: () =>
        new Promise((resolve) => {
          cancelledLayerAChunkHeld = true;
          releaseCancelledLayerAChunk = resolve;
        }),
    }),
  );
  await page.context().route('**/fresh-layer-b/**', (route) => fulfillTinyZarr(route));
  await page.context().route('**/user-owned-zarr/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/.zattrs') && !path.endsWith('/0/.zattrs')) {
      userOwnedAttrsHeld = true;
      await new Promise((resolve) => {
        releaseUserOwnedAttrs = resolve;
      });
    }
    return fulfillTinyZarr(route);
  });

  // 1. Start a remote EM download that hangs, then immediately load a local EM volume
  // BEFORE releasing the stalled remote request.
  await page.goto('/?source=custom&layout=30');
  await page.getByLabel('OME-Zarr store URL 1').fill('http://localhost:4173/slow-remote-em/slow.mrc');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect.poll(() => slowMrcRequested, { timeout: 15_000 }).toBe(true);

  await page.locator('#localImageFiles').setInputFiles({
    name: 'latest.mrc',
    mimeType: 'application/octet-stream',
    buffer: buildTinyMrcBuffer(16, 16, 16),
  });
  await expect(page.locator('#status')).toContainText(/EM volume loaded · latest\.mrc · 16 × 16 × 16/, { timeout: 15_000 });
  releaseSlowMrc?.();
  await page.waitForTimeout(300);
  await expect(page.locator('#status')).toContainText(/EM volume loaded · latest\.mrc · 16 × 16 × 16/);

  // 2. Load a custom stain layer, start a delayed WebMCP open-url, then replace with replacement.mrc.
  // Superseded automation cleanup must NOT reselect prior-stain or leave Agent volume in the URL.
  await page.locator('#source').selectOption('custom');
  await page.getByLabel('OME-Zarr store URL 1').fill('http://localhost:4173/prior-stain/');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect(page.locator('#stainLayers')).toContainText('prior-stain', { timeout: 15_000 });
  await expect(page.locator('#status')).toContainText(/prior-stain loaded/i, { timeout: 15_000 });

  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'open-url',
      inputs: { store: { url: 'http://localhost:4173/delayed-auto-zarr/' } },
    }),
  );
  await expect.poll(() => delayedAutoRequested, { timeout: 15_000 }).toBe(true);

  await page.locator('#localImageFiles').setInputFiles({
    name: 'replacement.mrc',
    mimeType: 'application/octet-stream',
    buffer: buildTinyMrcBuffer(16, 16, 16),
  });
  await expect(page.locator('#status')).toContainText(/EM volume loaded · replacement\.mrc · 16 × 16 × 16/, { timeout: 15_000 });
  await expect.poll(
    async () => (await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('snapshot', {}))).state,
    { timeout: 15_000 },
  ).toBe('failed');
  releaseDelayedAuto?.();
  await page.waitForTimeout(300);
  await expect(page.locator('#source')).toHaveValue('files');
  await expect(page.locator('#status')).toContainText(/EM volume loaded · replacement\.mrc · 16 × 16 × 16/);
  await expect(page.locator('#stainLayers')).not.toContainText('Agent volume');
  const urlAfterMetadataSupersede = new URL(page.url());
  expect(urlAfterMetadataSupersede.searchParams.get('activeLayer')).toBeNull();
  expect(urlAfterMetadataSupersede.searchParams.getAll('url')).toEqual([]);
  expect(urlAfterMetadataSupersede.searchParams.get('layers') ?? '').not.toContain('delayed-auto-zarr');

  // 3. Start a WebMCP open-url whose metadata mounts cleanly but whose chunk upload hangs,
  // then replace with replacement2.mrc during waitForStainLayerUploads(); automation must fail
  // (never report succeeded) and clean Agent volume out of both the layer list and the URL.
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'open-url',
      inputs: { store: { url: 'http://localhost:4173/delayed-upload-zarr/' } },
    }),
  );
  await expect.poll(() => delayedUploadChunkRequested, { timeout: 15_000 }).toBe(true);

  await page.locator('#localImageFiles').setInputFiles({
    name: 'replacement2.mrc',
    mimeType: 'application/octet-stream',
    buffer: buildTinyMrcBuffer(16, 16, 16),
  });
  await expect(page.locator('#status')).toContainText(/EM volume loaded · replacement2\.mrc · 16 × 16 × 16/, { timeout: 15_000 });
  await expect.poll(
    async () => (await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('snapshot', {}))).state,
    { timeout: 15_000 },
  ).toBe('failed');
  releaseDelayedUploadChunk?.();
  await page.waitForTimeout(300);
  await expect(page.locator('#source')).toHaveValue('files');
  await expect(page.locator('#status')).toContainText(/EM volume loaded · replacement2\.mrc · 16 × 16 × 16/);
  await expect(page.locator('#stainLayers')).not.toContainText('Agent volume');
  const urlAfterUploadSupersede = new URL(page.url());
  expect(urlAfterUploadSupersede.searchParams.get('activeLayer')).toBeNull();
  expect(urlAfterUploadSupersede.searchParams.getAll('url')).toEqual([]);
  expect(urlAfterUploadSupersede.searchParams.get('layers') ?? '').not.toContain('delayed-upload-zarr');

  // 4. Re-open the existing user layer ('prior-stain') via automation while its chunk upload hangs,
  // then replace with replacement3.mrc; superseding automation must fail without deleting 'prior-stain'.
  hangPriorStainChunk = true;
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'open-url',
      inputs: { store: { url: 'http://localhost:4173/prior-stain/' } },
    }),
  );
  await expect.poll(() => priorStainChunkHeld, { timeout: 15_000 }).toBe(true);

  await page.locator('#localImageFiles').setInputFiles({
    name: 'replacement3.mrc',
    mimeType: 'application/octet-stream',
    buffer: buildTinyMrcBuffer(16, 16, 16),
  });
  await expect(page.locator('#status')).toContainText(/EM volume loaded · replacement3\.mrc · 16 × 16 × 16/, { timeout: 15_000 });
  await expect.poll(
    async () => (await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('snapshot', {}))).state,
    { timeout: 15_000 },
  ).toBe('failed');
  releasePriorStainChunk?.();
  await page.waitForTimeout(300);
  await expect(page.locator('#source')).toHaveValue('files');
  await expect(page.locator('#status')).toContainText(/EM volume loaded · replacement3\.mrc · 16 × 16 × 16/);
  await expect(page.locator('#stainLayers')).toContainText('prior-stain');
  const urlAfterExistingLayerSupersede = new URL(page.url());
  expect(urlAfterExistingLayerSupersede.searchParams.get('activeLayer')).toBeNull();
  expect(urlAfterExistingLayerSupersede.searchParams.getAll('url')).toEqual([]);
  expect(urlAfterExistingLayerSupersede.searchParams.get('layers') ?? '').toContain('prior-stain');

  // 5. Re-open unloaded 'prior-stain' via automation, cancel it mid-upload (same epoch),
  // and verify the failed runtime is disposed so a clean retry succeeds with fresh chunks.
  priorStainChunkHeld = false;
  releasePriorStainChunk = null;
  hangPriorStainChunk = true;
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'open-url',
      inputs: { store: { url: 'http://localhost:4173/prior-stain/' } },
    }),
  );
  await expect.poll(() => priorStainChunkHeld, { timeout: 15_000 }).toBe(true);
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('cancel', {}));
  await expect.poll(
    async () => (await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('snapshot', {}))).state,
    { timeout: 15_000 },
  ).toBe('cancelled');
  releasePriorStainChunk?.();
  await expect(page.locator('#stainLayers')).toContainText('prior-stain');

  // Retrying the same existing layer URL must mount a fresh read session, fetch chunks, and succeed.
  hangPriorStainChunk = false;
  priorStainChunkHeld = false;
  countRetryChunks = true;
  retryPriorStainChunks = 0;
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'open-url',
      inputs: { store: { url: 'http://localhost:4173/prior-stain/' } },
    }),
  );
  await expect.poll(
    async () => {
      const snap = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('snapshot', {}));
      return { state: snap.state, error: snap.error ?? null };
    },
    { timeout: 15_000 },
  ).toEqual({ state: 'succeeded', error: null });
  countRetryChunks = false;
  expect(retryPriorStainChunks).toBeGreaterThan(0);
  await expect(page.locator('#stainLayers')).toContainText('prior-stain');
  await expect(page.locator('#nv-canvas')).toHaveAttribute('data-niivue-volume-opacities', '1');

  // 6. Cancel a newly created automation layer (A) and immediately open a different new URL (B);
  // per-layer ownership must still clean up A from both #stainLayers and the URL while B succeeds.
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'open-url',
      inputs: { store: { url: 'http://localhost:4173/cancelled-layer-a/' } },
    }),
  );
  await expect.poll(() => cancelledLayerAChunkHeld, { timeout: 15_000 }).toBe(true);
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('cancel', {}));
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'open-url',
      inputs: { store: { url: 'http://localhost:4173/fresh-layer-b/' } },
    }),
  );
  releaseCancelledLayerAChunk?.();
  await expect.poll(
    async () => {
      const snap = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('snapshot', {}));
      return { state: snap.state, error: snap.error ?? null };
    },
    { timeout: 15_000 },
  ).toEqual({ state: 'succeeded', error: null });
  const urlAfterDifferentUrlOpen = new URL(page.url());
  expect(urlAfterDifferentUrlOpen.searchParams.get('layers') ?? '').not.toContain('cancelled-layer-a');
  expect(urlAfterDifferentUrlOpen.searchParams.get('layers') ?? '').toContain('fresh-layer-b');
  await expect(page.locator('#stainLayers')).toContainText('prior-stain');
  await expect(page.locator('#stainLayers')).toContainText('Agent volume');

  // 7. Start a user-initiated custom layer load (hung on metadata), join it via automation,
  // cancel automation before metadata settles, then release metadata: the user-owned runtime
  // must complete and stay mounted without being disposed by automation cleanup.
  await page.getByRole('button', { name: '+ New stain layer' }).click();
  await page.getByLabel('OME-Zarr store URL 1').fill('http://localhost:4173/user-owned-zarr/');
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect.poll(() => userOwnedAttrsHeld, { timeout: 15_000 }).toBe(true);

  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'open-url',
      inputs: { store: { url: 'http://localhost:4173/user-owned-zarr/' } },
    }),
  );
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('cancel', {}));
  await expect.poll(
    async () => (await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('snapshot', {}))).state,
    { timeout: 15_000 },
  ).toBe('cancelled');
  releaseUserOwnedAttrs?.();
  await expect(page.locator('#status')).toContainText(/user-owned-zarr loaded/i, { timeout: 15_000 });
  await expect(page.locator('#stainLayers')).toContainText('user-owned-zarr');
  await expect.poll(
    async () => {
      const attr = await page.locator('#nv-canvas').getAttribute('data-loaded-stain-layers');
      return (attr || '').split(',').filter(Boolean).length;
    },
    { timeout: 15_000 },
  ).toBeGreaterThanOrEqual(3);

  // Also cover reloading that already-mounted user layer (bypasses stainLayerRuntimeLoads):
  // wait until the user reload removes the old runtime and automation passes the ~400 ms idle
  // upload wait into reloadQueue before cancelling, then verify cleanup settles without
  // claiming or disposing the user's reloaded runtime.
  userOwnedAttrsHeld = false;
  releaseUserOwnedAttrs = null;
  await page.getByRole('button', { name: 'Load volume' }).click();
  await expect.poll(() => userOwnedAttrsHeld, { timeout: 15_000 }).toBe(true);
  await expect.poll(
    async () => {
      const attr = await page.locator('#nv-canvas').getAttribute('data-loaded-stain-layers');
      return (attr || '').split(',').filter(Boolean).length;
    },
    { timeout: 15_000 },
  ).toBe(2);

  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch('start', {
      operation: 'open-url',
      inputs: { store: { url: 'http://localhost:4173/user-owned-zarr/' } },
    }),
  );
  // Wait past waitForStainLayerUploads()'s 250ms + 150ms idle threshold so automation
  // has queued its reload behind the user's in-flight reload before cancelling.
  await page.waitForTimeout(600);
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('cancel', {}));
  await expect.poll(
    async () => (await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('snapshot', {}))).state,
    { timeout: 15_000 },
  ).toBe('cancelled');
  releaseUserOwnedAttrs?.();
  await expect(page.locator('#status')).toContainText(/user-owned-zarr loaded/i, { timeout: 15_000 });
  // Allow the queued cancelled automation task and its catch cleanup to drain completely.
  await page.waitForTimeout(400);
  await expect(page.locator('#stainLayers')).toContainText('user-owned-zarr');
  await expect.poll(
    async () => {
      const attr = await page.locator('#nv-canvas').getAttribute('data-loaded-stain-layers');
      return (attr || '').split(',').filter(Boolean).length;
    },
    { timeout: 15_000 },
  ).toBeGreaterThanOrEqual(3);
});
