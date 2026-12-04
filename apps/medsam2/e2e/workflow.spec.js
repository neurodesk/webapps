// MedSAM2 browser e2e tests: PyTorch SAM2VideoPredictor reference parity (rolling 10-slice box
// + 5-slice single-point on UPENN-GBM T1c), interactive box + iterative click refinement,
// CT auto-windowing + low-confidence preview guidance, cooperative cancel, and failed example retry.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { example, exampleFile, examples, pinned, routeExample, routeModels } from "./fixtures.mjs";
import { extractLabelSlice, readNifti3D } from "../src/volume.js";
import { maskIou } from "../src/segmentation.js";
import { assertHardwareAdapter, hardwareGpu, readAdapterInfo } from "../../../test-utils/hardware-gpu.mjs";

const reference = JSON.parse(readFileSync(new URL("../validation/reference.json", import.meta.url), "utf8"));
const ctExample = examples.find((item) => item.id === "ct-abdomen");

function runsToMask(runs, size) {
  const mask = new Uint8Array(size);
  let at = 0;
  for (let i = 0; i < runs.length; i++) {
    if (i % 2 === 1) mask.fill(1, at, at + runs[i]);
    at += runs[i];
  }
  return mask;
}

function sliceToClient(canvasBox, width, height, col, row) {
  const scale = Math.min(canvasBox.width / width, canvasBox.height / height);
  const ox = canvasBox.x + (canvasBox.width - width * scale) / 2;
  const oy = canvasBox.y + (canvasBox.height - height * scale) / 2;
  return [ox + (col + 0.5) * scale, oy + (row + 0.5) * scale];
}

async function download(page, stage) {
  const pending = page.waitForEvent("download");
  await page.locator(`#resultList .nd-volume-toggle:has-text("${stage}") .nd-download-btn`).click();
  const file = await pending;
  return { name: file.suggestedFilename(), bytes: readFileSync(await file.path()) };
}

test("automation matches PyTorch SAM2VideoPredictor for rolling box and single-point 3D propagation", async ({ page }) => {
  test.setTimeout(360000);
  await routeModels(page);
  const bytes = await pinned(exampleFile);
  await page.goto("./");
  if (hardwareGpu) {
    assertHardwareAdapter(await readAdapterInfo(page));
  }
  const parityBackend = hardwareGpu ? "webgpu" : "wasm";
  const [boxCase, pointCase] = reference.cases;
  const runPrompt = async (promptItem) => {
    await page.locator("#neurodesk-input-transfer").setInputFiles({
      name: exampleFile.name,
      mimeType: "application/gzip",
      buffer: bytes,
    });
    await page.evaluate(async ([item, backend]) => {
      await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
      await globalThis.neurodeskAutomation.dispatch("start", {
        parameters: {
          prompts: JSON.stringify([item]),
          backend,
          stopOnEmpty: false,
        },
      });
    }, [promptItem, parityBackend]);
    await expect.poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 300000 },
    ).toMatch(/succeeded|failed/);
    const snapshot = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
    expect(snapshot.error?.message ?? null).toBeNull();
    return snapshot;
  };

  // 1. Box prompt across 10 slices (8 backward steps rolling past num_maskmem=7 + 1 forward)
  const boxSnap = await runPrompt(boxCase.prompt);
  const boxObj = boxSnap.report.provenance.objects[0];
  expect(boxObj.slices).toBe(10);
  if (hardwareGpu) {
    const techLog = await page.locator("#technicalLog").textContent();
    expect(boxObj.backend, techLog ?? "").toBe("webgpu");
    expect(techLog).toContain("MedSAM2 2D ready on WebGPU");
    expect(techLog).toContain("memory attention on WebGPU");
  }

  const seg = await download(page, "3D labels");
  expect(seg.name).toBe("UPENN-GBM-00002_11_T1GD_medsam2_seg.nii");
  const segVol = await readNifti3D(seg.name, seg.bytes.buffer.slice(seg.bytes.byteOffset, seg.bytes.byteOffset + seg.bytes.byteLength));
  const [nx, ny] = segVol.dims;
  let totalInter = 0;
  let totalA = 0;
  let totalB = 0;
  for (const [zStr, refSlice] of Object.entries(boxCase.slices)) {
    const z = Number(zStr);
    const got = extractLabelSlice(segVol.data, segVol.dims, "axial", z).map((v) => (v === 1 ? 1 : 0));
    const expected = runsToMask(refSlice.runs, nx * ny);
    const iou = maskIou(got, expected);
    for (let i = 0; i < got.length; i++) {
      if (got[i] && expected[i]) totalInter++;
      if (got[i]) totalA++;
      if (expected[i]) totalB++;
    }
    expect(iou, `box slice ${z} IoU`).toBeGreaterThanOrEqual(0.985);
  }
  const dice3d = (2 * totalInter) / (totalA + totalB);
  expect(dice3d).toBeGreaterThanOrEqual(0.995);

  const table = await download(page, "Volume table");
  expect(table.name).toBe("UPENN-GBM-00002_11_T1GD_medsam2_volumes.tsv");
  const lines = table.bytes.toString("utf8").trim().split("\n");
  expect(lines[0]).toMatch(/^label\tvoxels\tvolume_mm3\tvolume_ml\tslices\tcentroid_x_vx\t/);
  expect(lines).toHaveLength(2);
  expect(Number(lines[1].split("\t")[1])).toBe(boxObj.voxels);

  // 2. Single positive point prompt across 5 slices (multimask_output=true, bidirectional)
  const ptSnap = await runPrompt(pointCase.prompt);
  const ptObj = ptSnap.report.provenance.objects[0];
  expect(ptObj.slices).toBe(5);
  const ptSeg = await download(page, "3D labels");
  const ptVol = await readNifti3D(ptSeg.name, ptSeg.bytes.buffer.slice(ptSeg.bytes.byteOffset, ptSeg.bytes.byteOffset + ptSeg.bytes.byteLength));
  let ptInter = 0;
  let ptA = 0;
  let ptB = 0;
  for (const [zStr, refSlice] of Object.entries(pointCase.slices)) {
    const z = Number(zStr);
    const got = extractLabelSlice(ptVol.data, ptVol.dims, "axial", z).map((v) => (v === 1 ? 1 : 0));
    const expected = runsToMask(refSlice.runs, nx * ny);
    expect(maskIou(got, expected), `point slice ${z} IoU`).toBeGreaterThanOrEqual(0.95);
    for (let i = 0; i < got.length; i++) {
      if (got[i] && expected[i]) ptInter++;
      if (got[i]) ptA++;
      if (expected[i]) ptB++;
    }
  }
  expect((2 * ptInter) / (ptA + ptB)).toBeGreaterThanOrEqual(0.98);
});

test("automation requires explicit selection when multiple volumes are provided", async ({ page }) => {
  const bytes = await pinned(exampleFile);
  await page.goto("./");
  await page.locator("#neurodesk-input-transfer").setInputFiles([
    { name: "series_a.nii.gz", mimeType: "application/gzip", buffer: bytes },
    { name: "series_b.nii.gz", mimeType: "application/gzip", buffer: bytes },
  ]);
  const snapshot = await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        prompts: JSON.stringify([{ axis: "axial", slice: 59, points: [[147, 123, 1]], propagate: false }]),
        backend: "wasm",
      },
    });
    for (;;) {
      const state = await globalThis.neurodeskAutomation.dispatch("snapshot");
      if (state.state !== "running") return state;
      await new Promise((r) => setTimeout(r, 100));
    }
  });
  expect(snapshot.state).toBe("failed");
  expect(snapshot.error.message).toMatch(/image|series|1|multiple|select/i);
});

test("interactive click refinement matches PyTorch SAM2VideoPredictor and box/undo work through the UI", async ({ page }) => {
  test.setTimeout(360000);
  await routeModels(page);
  await routeExample(page);
  await page.goto("./");
  await page.getByRole("combobox", { name: "Input", exact: true }).selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 90000 });
  await expect(page.locator("#fileInfo")).toContainText("UPENN-GBM-00002_11_T1GD.nii.gz");
  await expect(page.locator("#windowPreset")).toHaveValue("auto");
  await expect(page.locator("#sliceLabel")).toHaveText("60 / 155");

  await page.locator("#advancedSettings summary").click();
  await page.locator("#backend").selectOption("wasm");
  await page.locator("#maxRange").fill("1");

  // 1. Two sequential clicks on slice 60 exercise iterative mask_input refinement (has_mask_input=1)
  //    and 3D propagation must replay that exact prior to match PyTorch axial-click-refine-3.
  const refineCase = reference.cases.find((item) => item.id === "axial-click-refine-3");
  const canvas = page.locator("#promptCanvas");
  const box = await canvas.boundingBox();
  const [c1x, c1y] = sliceToClient(box, 240, 240, 147, 123);
  await page.mouse.click(c1x, c1y);
  await expect(page.locator("#statusText")).toContainText("Slice 60 preview ready", { timeout: 120000 });
  await expect(page.locator("#acceptButton")).toBeEnabled();

  const beforeRefine = await page.locator("#technicalLog").textContent();
  const [c2x, c2y] = sliceToClient(box, 240, 240, 135, 118);
  await page.mouse.click(c2x, c2y);
  await expect.poll(async () => {
    const text = await page.locator("#technicalLog").textContent();
    return text.slice(beforeRefine.length);
  }, { timeout: 60000 }).toMatch(/Slice decoded \(cache hit, decode .* ms, refined,/);
  await expect(page.locator("#statusText")).toContainText("Slice 60 preview ready");

  await page.locator("#propagateButton").click();
  await expect(page.locator("#statusText")).toContainText("Propagated across", { timeout: 240000 });
  await page.locator("#acceptButton").click();
  await expect(page.locator("#objectInfo")).toHaveText("1 object accepted");
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const refinedSeg = await download(page, "3D labels");
  const refinedVol = await readNifti3D(
    refinedSeg.name,
    refinedSeg.bytes.buffer.slice(refinedSeg.bytes.byteOffset, refinedSeg.bytes.byteOffset + refinedSeg.bytes.byteLength),
  );
  const [nx, ny] = refinedVol.dims;
  for (const [zStr, refSlice] of Object.entries(refineCase.slices)) {
    const z = Number(zStr);
    const got = extractLabelSlice(refinedVol.data, refinedVol.dims, "axial", z).map((v) => (v === 1 ? 1 : 0));
    const expected = runsToMask(refSlice.runs, nx * ny);
    expect(maskIou(got, expected), `refined click slice ${z} IoU`).toBeGreaterThanOrEqual(z === 59 ? 0.985 : 0.98);
  }

  // 2. Undo removes accepted object; dragging a box prompt produces a clean preview and clears cleanly
  await page.keyboard.press("Control+z");
  await expect(page.locator("#statusText")).toHaveText("Object 1 removed");
  await expect(page.locator("#objectInfo")).toHaveText("0 objects accepted");

  const [sx, sy] = sliceToClient(box, 240, 240, 123, 106);
  const [ex, ey] = sliceToClient(box, 240, 240, 171, 140);
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move((sx + ex) / 2, (sy + ey) / 2, { steps: 4 });
  await page.mouse.move(ex, ey, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator("#statusText")).toContainText("Slice 60 preview ready", { timeout: 60000 });
  await page.locator("#clearButton").click();
  await expect(page.locator("#statusText")).toContainText("Ready");
});

test("CT abdomen auto-selects CT soft-tissue window in UI and automation, and empty clicks warn", async ({ page }) => {
  test.setTimeout(360000);
  await routeModels(page);
  await routeExample(page);
  await page.goto("./");

  // Switch to 3-Plane first so we also verify interactive example load returns to Prompt view
  await page.getByRole("button", { name: "3-Plane", exact: true }).click();
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(ctExample.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 90000 });
  await expect(page.locator("#promptCanvas")).toBeVisible();
  await expect(page.locator("#fileInfo")).toContainText("example_ct_sm.nii.gz");
  await expect(page.locator("#windowPreset")).toHaveValue("ct-soft");
  await expect(page.locator("#sliceLabel")).toHaveText("16 / 30");
  await expect(page.locator("#technicalLog")).toContainText("window ct-soft [-160.0, 240.0]");

  await page.locator("#advancedSettings summary").click();
  await page.locator("#backend").selectOption("wasm");

  // Single click inside the liver on axial slice 16 yields a clean high-IoU preview
  const canvas = page.locator("#promptCanvas");
  const box = await canvas.boundingBox();
  const [lx, ly] = sliceToClient(box, 122, 101, 81, 38);
  await page.mouse.click(lx, ly);
  await expect(page.locator("#statusText")).toContainText("Slice 16 preview ready", { timeout: 120000 });
  await expect(page.locator("#acceptButton")).toBeEnabled();

  // Switching back to the MRI example resets windowPreset from ct-soft to auto
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 90000 });
  await expect(page.locator("#fileInfo")).toContainText("UPENN-GBM-00002_11_T1GD.nii.gz");
  await expect(page.locator("#windowPreset")).toHaveValue("auto");
  await expect(page.locator("#sliceLabel")).toHaveText("60 / 155");

  // Uploading a CT file directly (without example metadata) still auto-detects ct-soft
  const ctBytes = await pinned(ctExample.files[0]);
  await page.locator("#imageInput").setInputFiles({
    name: "dropped_ct.nii.gz",
    mimeType: "application/gzip",
    buffer: ctBytes,
  });
  await expect(page.locator("#fileInfo")).toContainText("dropped_ct.nii.gz", { timeout: 30000 });
  await expect(page.locator("#windowPreset")).toHaveValue("ct-soft");
  await expect(page.locator("#statusText")).toContainText("CT soft-tissue window");

  // WebMCP automation omitting `window` on a CT scan also auto-detects ct-soft [-160, 240]
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "auto_ct.nii.gz",
    mimeType: "application/gzip",
    buffer: ctBytes,
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        prompts: JSON.stringify([{ axis: "axial", slice: 15, points: [[81, 38, 1]], propagate: false }]),
        backend: "wasm",
      },
    });
  });
  await expect.poll(
    () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
    { timeout: 120000 },
  ).toMatch(/succeeded|failed/);
  const autoCtSnap = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  expect(autoCtSnap.error?.message ?? null).toBeNull();
  expect(autoCtSnap.report.provenance.window).toEqual({ lo: -160, hi: 240 });

  // Reload MRI example, click empty background for warning, then verify Clear resets the footer status
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 90000 });
  await expect(page.locator("#windowPreset")).toHaveValue("auto");
  const box2 = await canvas.boundingBox();
  const [bx, by] = sliceToClient(box2, 240, 240, 10, 10);
  await page.mouse.click(bx, by);
  await expect(page.locator("#statusText")).toContainText("drag a tight box around the target", { timeout: 120000 });
  await page.locator("#clearButton").click();
  await expect(page.locator("#statusText")).toContainText("Ready");
});

test("2D prompting loads only 2D models and cooperative cancel preserves sessions and cache", async ({ page }) => {
  test.setTimeout(360000);
  const requested = [];
  await routeModels(page, {
    hold: (asset) => {
      requested.push(asset.filename);
    },
  });
  await routeExample(page);
  await page.goto("./");
  await page.getByRole("combobox", { name: "Input", exact: true }).selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 90000 });
  await expect(page.locator("#fileInfo")).toContainText("UPENN-GBM-00002_11_T1GD.nii.gz");

  await page.locator("#advancedSettings summary").click();
  await page.locator("#backend").selectOption("wasm");
  await page.locator("#maxRange").fill("8");

  const canvas = page.locator("#promptCanvas");
  const box = await canvas.boundingBox();
  const [px, py] = sliceToClient(box, 240, 240, 147, 123);
  await page.mouse.click(px, py);
  await expect(page.locator("#acceptButton")).toBeEnabled({ timeout: 120000 });

  // Only 2D models were fetched; 3D memory graphs stay lazy until Propagate in 3D.
  expect(requested).toContain("medsam2-image-encoder.onnx");
  expect(requested).toContain("medsam2-mask-decoder.onnx");
  expect(requested).not.toContain("medsam2-memory-encoder.onnx");
  expect(requested).not.toContain("medsam2-memory-attention.onnx");

  // Start 3D propagation and cooperatively cancel once it is actively propagating slices.
  await page.locator("#propagateButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible({ timeout: 30000 });
  await expect(page.locator("#statusText")).toHaveText(/Propagating · slice \d+/, { timeout: 120000 });
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Cancelled", { timeout: 30000 });
  await expect(page.locator("#cancelButton")).toBeHidden({ timeout: 30000 });

  // Confirm 3D models were fetched on demand, and sessions + cache survived cancellation.
  expect(requested).toContain("medsam2-memory-encoder.onnx");
  expect(requested).toContain("medsam2-memory-attention.onnx");

  // Wait for the worker to finish draining the cancelled slice before the next prompt.
  await expect(page.locator("#technicalLog")).toContainText("MedSAM2 3D propagation cancelled (sessions and cache preserved)", { timeout: 30000 });

  // A subsequent click on the same slice hits the preserved embedding cache without recreating 2D sessions.
  const beforeSecondClick = await page.locator("#technicalLog").textContent();
  expect((beforeSecondClick.match(/MedSAM2 2D ready/g) || []).length).toBe(1);
  expect((beforeSecondClick.match(/MedSAM2 3D ready/g) || []).length).toBe(1);

  const [p2x, p2y] = sliceToClient(box, 240, 240, 138, 120);
  await page.mouse.click(p2x, p2y);
  await expect(page.locator("#statusText")).toContainText("Slice 60 preview ready", { timeout: 60000 });
  await expect(page.locator("#acceptButton")).toBeEnabled();
  const afterSecondClick = await page.locator("#technicalLog").textContent();
  const addedDecodeLog = afterSecondClick.slice(beforeSecondClick.length);
  expect(addedDecodeLog).toMatch(/Slice decoded \(cache hit,/);
  expect((afterSecondClick.match(/MedSAM2 2D ready/g) || []).length).toBe(1);

  // A follow-up short 3D propagation reuses the existing 3D sessions without recreating them.
  await page.locator("#maxRange").fill("1");
  await page.locator("#propagateButton").click();
  await expect(page.locator("#statusText")).toContainText("Propagated across", { timeout: 120000 });
  const afterSecondProp = await page.locator("#technicalLog").textContent();
  expect((afterSecondProp.match(/MedSAM2 2D ready/g) || []).length).toBe(1);
  expect((afterSecondProp.match(/MedSAM2 3D ready/g) || []).length).toBe(1);
});

test("a failed example download can be retried", async ({ page }) => {
  test.setTimeout(180000);
  const body = await pinned(exampleFile);
  let attempts = 0;
  let failing = true;
  await page.route(exampleFile.url, (route) => {
    attempts++;
    return failing
      ? route.fulfill({ status: 429, headers: { "retry-after": "0" }, body: "" })
      : route.fulfill({ body, headers: { "content-type": "application/gzip", "access-control-allow-origin": "*" } });
  });
  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 120000 });
  expect(attempts).toBe(5);
  failing = false;
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 60000 });
  await expect(page.locator("#fileInfo")).toContainText(exampleFile.name);
});
