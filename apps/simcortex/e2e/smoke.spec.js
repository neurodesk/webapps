import { test, expect } from "@playwright/test";
import release from "../../../models/simcortex.manifest.json" with { type: "json" };
import examples from "../examples.json" with { type: "json" };
import { dicomSeries } from "../../../test-utils/dicom-fixture.mjs";
import { writeNifti } from "../src/compute/io/write.ts";

const nifti = writeNifti(Float32Array.from({ length: 8 ** 3 }, (_, i) => i % 57), [8, 8, 8],
  new Float64Array([1, 0, 0, -4, 0, 1, 0, -4, 0, 0, 1, -4, 0, 0, 0, 1]));
const synthetic = { name: "synthetic.nii", mimeType: "application/octet-stream", buffer: Buffer.from(nifti) };
const template = release.assets.find(asset => asset.filename.endsWith(".nii.gz"));
const missing = "asset unavailable (404)";

test("workspace starts isolated and opens Privacy dialog", async ({ page }) => {
  const unexpected = [];
  page.on("request", request => {
    if (!request.url().startsWith("http://127.0.0.1:") || request.method() !== "GET") {
      unexpected.push(request.url());
    }
  });
  await page.goto("./");
  await expect(page.locator("#viewer")).toBeVisible();
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
  await expect(page.locator('[data-nd-control="screenshotViewer"]')).toHaveText("Screenshot");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await bar.getByRole("button", { name: "Privacy", exact: true }).click();
  await expect(page.locator("#infoDialog")).toContainText("Medical images and results stay in this browser.");
  expect(unexpected).toEqual([]);
});

test("displays the loaded MRI volume in both dark and light themes", async ({ page }) => {
  const brightVolume = writeNifti(Float32Array.from({ length: 16 ** 3 }, (_, i) => ((i % 16) > 3 && (i % 16) < 12 ? 200 : 10)), [16, 16, 16],
    new Float64Array([1, 0, 0, -8, 0, 1, 0, -8, 0, 0, 1, -8, 0, 0, 0, 1]));
  const brightFile = { name: "bright.nii", mimeType: "application/octet-stream", buffer: Buffer.from(brightVolume) };
  for (const theme of ["dark", "light"]) {
    await page.addInitScript(value => {
      window.localStorage.setItem("neurodesk-theme", value);
    }, theme);
    await page.goto("./");
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.neurodeskTheme)).toBe(theme);
    await page.locator("#imageInput").setInputFiles(brightFile);
    await expect(page.locator("#fileInfo")).toHaveText(brightFile.name);
    await expect(page.locator("#emptyState")).toBeHidden();
    // Verify NiiVue actually rendered non-background MRI pixels onto the WebGL canvas.
    await expect.poll(async () => {
      const png = await page.locator("#gl1").screenshot();
      return page.evaluate(async bytes => {
        const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(bitmap, 0, 0);
        const { data } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
        let bright = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] > 60 && data[i + 1] > 60 && data[i + 2] > 60) bright++;
        }
        return bright;
      }, Array.from(png));
    }, { timeout: 15000 }).toBeGreaterThan(100);
  }
});

test("interface and automation validate input and fail closed when the pinned template is unavailable", async ({ page }) => {
  // Fail before any model reads or inference, even in a production build with live pins.
  await page.context().route(template.url, route => route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" } }));
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({ ...synthetic, buffer: Buffer.from("broken") });
  await expect(page.locator("#statusText")).toContainText("not a NIfTI");
  await expect(page.locator("#runButton")).toBeDisabled();
  await page.locator("#imageInput").setInputFiles(synthetic);
  await expect(page.locator("#fileInfo")).toHaveText(synthetic.name);
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText(missing);
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#resultList .nd-download-btn")).toHaveCount(0);
  await page.locator("#neurodesk-input-transfer").setInputFiles(synthetic);
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", { parameters: { forceCpu: true } });
  });
  await expect.poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).error?.message))
    .toContain(missing);
});

test("synthetic DICOM is converted locally through the production worker", async ({ page }) => {
  const requests = [];
  page.on("request", request => requests.push([request.method(), request.url()]));
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles(dicomSeries());
  await expect(page.locator("#fileInfo")).toHaveText(/\.nii(?:\.gz)?$/);
  await expect(page.locator("#runButton")).toBeEnabled();
  expect(requests.some(([, url]) => /dcm2niix.*\.wasm$/.test(url))).toBe(true);
  expect(requests.every(([method, url]) => method === "GET" && new URL(url).origin === new URL(page.url()).origin)).toBe(true);
});

test("example fetch failures and cancellation preserve the prior MRI and permit retry and Undo", async ({ page }) => {
  const example = examples[0];
  const asset = example.files[0];
  let requests = 0;
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  await page.route(asset.url, async route => {
    requests += 1;
    if (requests === 2) {
      await wait;
      await route.abort().catch(() => {});
      return;
    }
    await route.fulfill({ status: 404, body: "Example unavailable" });
  });
  await page.goto("./");
  const picker = page.locator("select[data-neurodesk-example]");
  const selector = page.locator("[data-neurodesk-examples]");
  const cancel = page.locator("#cancelButton");
  const status = page.locator("#statusText");
  const file = page.locator("#fileInfo");
  const run = page.locator("#runButton");
  const downloads = page.locator("#resultList .nd-download-btn");
  await page.locator("#imageInput").setInputFiles(synthetic);
  await expect(file).toHaveText(synthetic.name);
  await picker.selectOption(example.id);
  await expect(selector).toHaveAttribute("data-example-state", "error");
  await expect(status).toContainText(`Could not download ${asset.name} (HTTP 404).`);
  expect(requests).toBe(1);
  await expect(picker).toBeEnabled();
  await expect(picker).toHaveValue("");
  await expect(cancel).toBeHidden();
  await expect(run).toBeEnabled();
  await expect(file).toBeVisible();
  await expect(file).toHaveText(synthetic.name);
  await expect(downloads).toHaveCount(0);

  await picker.selectOption(example.id);
  try {
    await expect.poll(() => requests).toBe(2);
    await expect(selector).toHaveAttribute("data-example-state", "loading");
    await expect(picker).toBeDisabled();
    await cancel.click();
    await expect(selector).toHaveAttribute("data-example-state", "cancelled");
    await expect(status).toHaveText("Cancelled");
    await expect(selector).toHaveAttribute("aria-busy", "false");
    await expect(picker).toBeEnabled();
    await expect(picker).toHaveValue("");
  } finally {
    release();
  }
  await expect(cancel).toBeHidden();
  await expect(run).toBeEnabled();
  await expect(file).toBeVisible();
  await expect(file).toHaveText(synthetic.name);
  await expect(downloads).toHaveCount(0);

  await picker.selectOption(example.id);
  await expect(selector).toHaveAttribute("data-example-state", "error");
  await expect(status).toContainText("(HTTP 404)");
  expect(requests).toBe(3);

  // Verify the preserved input stays synced with pageDrop Undo even after failed/cancelled example attempts.
  await page.evaluate(bytes => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(bytes)], "dropped.nii", { type: "application/octet-stream" }));
    const dropEvent = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt });
    document.body.dispatchEvent(dropEvent);
  }, Array.from(synthetic.buffer));
  await expect(file).toHaveText("dropped.nii");
  const undo = page.locator("#status button", { hasText: "Undo" });
  await expect(undo).toBeVisible();
  await undo.click();
  await expect(file).toHaveText(synthetic.name);
  await expect(run).toBeEnabled();
  await expect(downloads).toHaveCount(0);
});

test("the production worker rejects synthetic demo requests before computation", async ({ page }) => {
  const { readdirSync } = await import("node:fs");
  const assets = readdirSync(new URL("../dist/assets/", import.meta.url));
  const pipeline = assets.find(file => file.startsWith("pipeline.worker-"));
  expect(pipeline).toBeDefined();
  expect(assets.some(file => file.startsWith("cpuPool.worker-"))).toBe(true);
  expect(assets.some(file => file.startsWith("package.worker-"))).toBe(true);
  await page.goto("./");
  const response = await page.evaluate(filename => {
    const worker = new Worker(new URL(`assets/${filename}`, location.href), { type: "module" });
    return new Promise((resolve, reject) => {
      worker.onerror = event => reject(new Error(event.message));
      worker.onmessage = ({ data }) => resolve(data);
      worker.postMessage({ type: "run", mode: "demo", forceCpu: true });
    }).finally(() => worker.terminate());
  }, pipeline);
  expect(response).toMatchObject({ type: "error", message: "This build only supports full reconstruction." });
});

test("cancelling or pressing Undo during preview rendering preserves the prior MRI", async ({ page }) => {
  const second = { name: "second.nii", mimeType: "application/octet-stream", buffer: synthetic.buffer };
  await page.goto("./");
  const file = page.locator("#fileInfo");
  const empty = page.locator("#emptyState");
  const status = page.locator("#statusText");
  const run = page.locator("#runButton");
  const cancel = page.locator("#cancelButton");

  await page.locator("#imageInput").setInputFiles(synthetic);
  await expect(file).toHaveText(synthetic.name);
  await expect(empty).toBeHidden();
  await expect(status).toHaveText("MRI loaded");

  // Hold the next native_preview.nii stream inside NiiVue so we can cancel / Undo mid-render.
  await page.evaluate(() => {
    const origStream = Blob.prototype.stream;
    window.__holdNextPreview = () => {
      window.__previewHeld = false;
      window.__releasePreview = null;
      Blob.prototype.stream = function () {
        if (this instanceof File && this.name === "native_preview.nii") {
          Blob.prototype.stream = origStream;
          window.__previewHeld = true;
          const self = this;
          let release;
          const gate = new Promise(resolve => { release = resolve; });
          window.__releasePreview = release;
          return new ReadableStream({
            async start(controller) {
              await gate;
              const reader = origStream.call(self).getReader();
              for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                controller.enqueue(value);
              }
              controller.close();
            },
          });
        }
        return origStream.call(this);
      };
    };
  });

  // 1. Clicking viewer toolbar controls while a new MRI is staging must not supersede
  // its preview; releasing the render lets the new MRI commit cleanly with no error.
  await page.evaluate(() => window.__holdNextPreview());
  await page.locator("#imageInput").setInputFiles(second);
  await page.waitForFunction(() => window.__previewHeld === true);
  await page.getByRole("button", { name: "Axial", exact: true }).click();
  await expect(file).toHaveText(synthetic.name);
  await page.evaluate(() => window.__releasePreview?.());
  await expect(file).toHaveText(second.name);
  await expect(status).toHaveText("MRI loaded");
  await expect(empty).toBeHidden();
  await expect(run).toBeEnabled();

  // 2. Cancel a new MRI load via footer × while its NiiVue preview is rendering.
  await page.evaluate(() => window.__holdNextPreview());
  await page.locator("#imageInput").setInputFiles(synthetic);
  await page.waitForFunction(() => window.__previewHeld === true);
  await expect(file).toHaveText(second.name);
  await cancel.click();
  await page.evaluate(() => window.__releasePreview?.());
  await expect(status).toHaveText("Cancelled");
  await expect(file).toHaveText(second.name);
  await expect(empty).toBeHidden();
  await expect(run).toBeEnabled();

  // 3. Drop C over B and click Undo while C's preview is still rendering:
  // B must be restored directly without re-running input validation, and Run must
  // stay disabled while B's viewer is restoring.
  await page.evaluate(() => {
    window.__workerStarts = 0;
    const NativeWorker = globalThis.Worker;
    window.__origWorker = NativeWorker;
    globalThis.Worker = class CountingWorker extends NativeWorker {
      constructor(url, options) {
        super(url, options);
        window.__workerStarts += 1;
      }
    };
    window.__holdNextPreview();
  });
  await page.evaluate(bytes => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(bytes)], "dropped.nii", { type: "application/octet-stream" }));
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, Array.from(synthetic.buffer));
  await page.waitForFunction(() => window.__previewHeld === true);
  const workersBeforeUndo = await page.evaluate(() => window.__workerStarts);
  expect(workersBeforeUndo).toBe(1);
  // Hold B's restore preview too so we can assert Run stays disabled throughout restoration.
  await page.evaluate(() => {
    window.__releaseC = window.__releasePreview;
    window.__holdNextPreview();
  });
  const undo = page.locator("#status button", { hasText: "Undo" });
  await expect(undo).toBeVisible();
  await undo.click();
  await page.evaluate(() => window.__releaseC?.());
  await page.waitForFunction(() => window.__previewHeld === true);
  await expect(run).toBeDisabled();
  await page.evaluate(() => window.__releasePreview?.());
  await expect(status).toHaveText("MRI loaded");
  await expect(file).toHaveText(second.name);
  await expect(empty).toBeHidden();
  await expect(run).toBeEnabled();
  expect(await page.evaluate(() => window.__workerStarts)).toBe(workersBeforeUndo);
  await page.evaluate(() => {
    globalThis.Worker = window.__origWorker;
  });
});

test("preview display errors are surfaced instead of silently reporting MRI loaded", async ({ page }) => {
  await page.addInitScript(() => {
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      if (type === "webgl2" || type === "webgl") return null;
      return orig.call(this, type, ...args);
    };
  });
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles(synthetic);
  await expect(page.locator("#fileInfo")).toHaveText(synthetic.name);
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#statusText")).toContainText("could not display");
});
