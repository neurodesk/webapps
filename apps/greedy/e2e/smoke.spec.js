import { mockExampleIntegrity } from "../../../test-utils/example-fixture-catalog.mjs";
import { verifyStandaloneDialog } from '../../../test-utils/standalone-dialog.mjs';
import { affineDifference, downsampledExamplePair, ncc, readVolume, resampleToGrid } from '../../../test-utils/registration-similarity.mjs';
import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

const examples = JSON.parse(await readFile(new URL("../examples.json", import.meta.url), "utf8"));
const exampleUrls = new Set(examples.flatMap((example) => example.files.map((file) => file.url)));
const fixture = await readFile(new URL("../../../exes/synthseg/test/fixtures/small.nii.gz", import.meta.url));

async function configureExampleFixtures(page, files) {
  for (const file of examples.flatMap(example => example.files)) {
    await mockExampleIntegrity(page, [file], files ? files[file.url.split("/").pop()] : fixture);
  }
}

function serveExamples(page, bodyFor) {
  return page.context().route((url) => exampleUrls.has(url.href), (route) => route.fulfill({
    body: bodyFor(route.request().url()),
    contentType: "application/gzip",
    headers: {
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    },
  }));
}

// Interface tests only need a loadable image, so they get one small fixture for
// both roles. The alignment tests below replace this route or bypass it.
test.beforeEach(async ({ page }, testInfo) => {
  if (testInfo.title.startsWith("live data")) return;
  await serveExamples(page, () => fixture);
});

async function loadExample(page, files) {
  await page.goto("/");
  if (files) await configureExampleFixtures(page, files);
  await page.locator("[data-neurodesk-example]").selectOption("t1-mni");
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 120_000 });
  await expect(page.locator("#movingInfo")).toContainText(/t1_brain\.nii\.gz · .* · brain extracted/);
  await expect(page.locator("#fixedInfo")).toContainText(/tpl-MNI152NLin2009cAsym_res-01_desc-brain_T1w\.nii\.gz · .* · brain extracted/);
  await expect(page.locator(".nd-viewer-panel")).toHaveCount(3);
}

async function registerWith(page, method, timeout) {
  await page.locator("#method").selectOption(method);
  await expect(page.locator("#resultList")).toBeEmpty();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Registration complete", { timeout });
  await expect(page.locator("#resultList")).toContainText("Registered moving image");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#resultList").getByRole("button", { name: "Download" }).click(),
  ]);
  expect(download.suggestedFilename()).toBe("t1_brain_registered.nii.gz");
  return readVolume(await readFile(await download.path()));
}

// Alignment is judged here, not by the app: the moving image is put on the
// template grid by world coordinates alone (no registration) and compared with
// what the app returned. Measured on this pair at 2 mm: NCC 0.588 before,
// 0.939 after affine and 0.957 after affine plus nonlinear. An output that copies
// either input, or a wrong transform, stays near the "before" value.
function alignment(warped, moving, fixed) {
  const before = ncc(resampleToGrid(moving, fixed).data, fixed.data);
  const after = ncc(warped.data, fixed.data);
  test.info().annotations.push({ type: "ncc", description: `before ${before.toFixed(3)}, after ${after.toFixed(3)}` });
  expect(warped.dims).toEqual(fixed.dims);
  expect(affineDifference(warped.affine, fixed.affine)).toBeLessThan(1e-3);
  expect(before).toBeLessThan(0.7);
  return after;
}

async function expectBothMethodsAlign(page, pair, timeout, files) {
  await loadExample(page, files);
  const affine = alignment(await registerWith(page, "affine", timeout), pair.moving, pair.fixed);
  expect(affine).toBeGreaterThan(0.9);
  const deformable = alignment(await registerWith(page, "deformable", timeout), pair.moving, pair.fixed);
  expect(deformable).toBeGreaterThan(0.93);
  expect(deformable).toBeGreaterThan(affine);
}

test("live data examples download and both registration modes align the 1 mm pair", async ({ page }) => {
  test.skip(!process.env.GREEDY_LIVE_DATA, "Set GREEDY_LIVE_DATA=1 to exercise the pinned Hugging Face images.");
  test.setTimeout(900_000);
  await expectBothMethodsAlign(page, await downsampledExamplePair(examples[0], 1), 400_000);
});

// CI registers the same two example images block-averaged to 2 mm, which keeps
// both methods to seconds on a two-core runner.
test("affine and nonlinear registration align the example T1 with the MNI template on the template grid", async ({ page }) => {
  test.setTimeout(600_000);
  const pair = await downsampledExamplePair(examples[0], 2);
  await serveExamples(page, (url) => pair.files[url.split("/").pop()]);
  await expectBothMethodsAlign(page, pair, 240_000, pair.files);
});

test("nonlinear is the default and the method selector reruns affine", async ({ page }) => {
  test.setTimeout(480_000);
  await page.goto("/");
  await configureExampleFixtures(page);
  await page.locator("[data-neurodesk-example]").selectOption("t1-mni");
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 120_000 });
  await expect(page.locator("#resultList")).toBeEmpty();
  await page.locator("#runButton").click();
  await expect(page.locator("#method option")).toHaveCount(2);
  await expect(page.locator("#method")).toContainText("Affine · NMI");
  await expect(page.locator("#method")).toContainText("Affine + nonlinear · NMI");
  await expect(page.locator("#method")).toHaveValue("deformable");
  await expect(page.locator("#statusText")).toContainText("Registration complete", { timeout: 240_000 });
  const lockedWhileClearing = await page.evaluate(() => {
    const method = document.getElementById("method");
    method.value = "affine";
    method.dispatchEvent(new Event("change"));
    return document.getElementById("runButton").disabled;
  });
  expect(lockedWhileClearing).toBe(true);
  await expect(page.locator("#resultList")).toBeEmpty();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Registration complete", { timeout: 60_000 });
  await expect(page.locator("#resultList")).toContainText("Registered moving image");
});

test("custom images are flagged and can be brain extracted per image", async ({ page }) => {
  await page.goto("/");
  await configureExampleFixtures(page);
  await page.locator("[data-neurodesk-example]").selectOption("t1-mni");
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 120_000 });
  await expect(page.locator("#resultList")).toBeEmpty();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Registration complete", { timeout: 60_000 });
  await page.locator("#movingInput").setInputFiles({ name: "custom.nii.gz", mimeType: "application/gzip", buffer: fixture });
  await expect(page.locator("#movingInfo")).toContainText("not brain extracted");
  await expect(page.locator("#movingExtractButton")).toBeEnabled();
  await expect(page.locator("#fixedExtractButton")).toBeDisabled();
  await page.locator("#fixedInput").setInputFiles({ name: "template.nii.gz", mimeType: "application/gzip", buffer: fixture });
  await expect(page.locator("#fixedInfo")).toContainText("not brain extracted");
  await expect(page.locator("#fixedExtractButton")).toBeEnabled();
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("shared app bar owns information actions and theme", async ({ page }) => {
  await page.goto("/");
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await expect(page.locator("#controls > #standaloneBtn")).toBeHidden();
  await verifyStandaloneDialog(page, 'greedy');
  await bar.getByRole("button", { name: "Use light theme", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-neurodesk-theme", "light");
});

test("page is cross-origin isolated for threaded Greedy WASM", async ({ page }) => {
  await page.goto("/");
  expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);
});

test("the viewers start on WebGL2 without WebGPU", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, "gpu", { value: undefined }));
  await page.goto("/");
  await expect(page.locator("#statusText")).toHaveText("Drag and drop files", { timeout: 60_000 });
  await expect(page.locator("[data-neurodesk-example]")).toBeEnabled();
  await expect(page.locator("#viewerError")).toBeHidden();
});

test("the viewers initialize directly on WebGL2 without probing WebGPU", async ({ page }) => {
  const errors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  await page.addInitScript(() => {
    window.__greedyCanvasContexts = [];
    window.__greedyWebGpuAdapterCalls = 0;
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      window.__greedyCanvasContexts.push({ id: this.id, type });
      return origGetContext.call(this, type, ...rest);
    };
    if (navigator.gpu && typeof navigator.gpu.requestAdapter === "function") {
      const origRequestAdapter = navigator.gpu.requestAdapter.bind(navigator.gpu);
      navigator.gpu.requestAdapter = (...args) => {
        window.__greedyWebGpuAdapterCalls += 1;
        return origRequestAdapter(...args);
      };
    }
  });
  await page.goto("/");
  await configureExampleFixtures(page);
  await page.locator("[data-neurodesk-example]").selectOption("t1-mni");
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 120_000 });
  const { contexts, adapterCalls } = await page.evaluate(() => ({
    contexts: window.__greedyCanvasContexts,
    adapterCalls: window.__greedyWebGpuAdapterCalls,
  }));
  expect(adapterCalls).toBe(0);
  for (const id of ["glFixed", "glMoving", "glResliced"]) {
    const types = contexts.filter((entry) => entry.id === id).map((entry) => entry.type);
    expect(types).toContain("webgl2");
    expect(types).not.toContain("webgpu");
  }
  expect(errors.filter((line) => /webgpu|niivue-error/i.test(line))).toEqual([]);
});

test("threaded browser WASM supports affine/rigid NCC, multichannel registration, inverse warps, and B-spline/Gaussian reslicing", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const api = await import(new URL("greedy-wasm/greedy_rs_wasm.js", document.baseURI).href);
    await api.default();
    await api.initThreadPool(2);
    const N = 20;
    const makeVolume = (fn) => {
      const bytes = new Uint8Array(352 + 4 * N ** 3);
      const view = new DataView(bytes.buffer);
      view.setInt32(0, 348, true);
      for (const [i, n] of [3, N, N, N, 1, 1, 1, 1].entries()) view.setInt16(40 + 2 * i, n, true);
      view.setInt16(70, 16, true);
      view.setInt16(72, 32, true);
      for (const [i, value] of [1, 2, 2, 2, 1, 1, 1, 1].entries()) view.setFloat32(76 + 4 * i, value, true);
      view.setFloat32(108, 352, true);
      view.setFloat32(112, 1, true);
      view.setInt16(254, 1, true);
      [[2, 0, 0, -20], [0, 2, 0, -20], [0, 0, 2, -20]].forEach((row, r) => row.forEach((value, c) => view.setFloat32(280 + 16 * r + 4 * c, value, true)));
      bytes.set([0x6e, 0x2b, 0x31, 0x00], 344);
      let off = 352;
      for (let z = 0; z < N; z++) {
        for (let y = 0; y < N; y++) {
          for (let x = 0; x < N; x++) {
            view.setFloat32(off, fn(x, y, z), true);
            off += 4;
          }
        }
      }
      return bytes;
    };
    const at = (bytes, x, y, z) => new DataView(bytes.buffer, bytes.byteOffset).getFloat32(352 + 4 * (x + N * (y + N * z)), true);
    const c = N / 2;
    const fixedT1 = makeVolume((x, y, z) => {
      const r = Math.hypot((x - c) / 6, (y - c) / 5.5, (z - c) / 5);
      return 100 / (1 + Math.exp((r - 1) * 6)) + 15 * Math.sin(x * 0.5) * Math.cos(y * 0.4);
    });
    const fixedFA = makeVolume((x, y, z) => {
      const r = Math.hypot((x - c) / 4, (y - c) / 3.5, (z - c) / 3);
      return 0.8 / (1 + Math.exp((r - 1) * 8)) + 0.2 * Math.cos(z * 0.6);
    });
    const fixedMask = makeVolume((x, y, z) => (Math.hypot((x - c) / 6.5, (y - c) / 6, (z - c) / 5.5) < 1.1 ? 1 : 0));
    const shiftMat = "1 0 0 4\n0 1 0 0\n0 0 1 0\n0 0 0 1\n";
    const movingT1 = api.reslice_affine_interpolated(fixedT1, fixedT1, shiftMat, "BSPLINE 4", 0);
    const movingFA = api.reslice_affine_interpolated(fixedFA, fixedFA, shiftMat, "GAUSSIAN 1 2", 0);
    const movingMask = api.reslice_affine_interpolated(fixedMask, fixedMask, shiftMat, "NN", 0);

    // 1. Single-channel affine & rigid NCC with -gm (#1044)
    const affNcc = api.register_affine_masked_wasm(fixedT1, movingT1, fixedMask, "NCC 2x2x2", "20x10x5", false, null);
    const rigNcc = api.register_rigid_masked_wasm(fixedT1, movingT1, fixedMask, "NCC 2x2x2", "20x10x5", false, null);

    // 2. Two-channel affine + deformable SVF NCC with -gm, -mm, -wp 0, forward & inverse warps (#1041, #1042)
    const reg = new api.RegistrationChannels();
    let mcAff;
    let fwdWarp;
    let invWarp;
    try {
      reg.add_channel(1, fixedT1, movingT1);
      reg.add_channel(1, fixedFA, movingFA);
      reg.set_fixed_mask(fixedMask);
      reg.set_moving_mask(movingMask);
      mcAff = reg.register_affine(12, "NCC 2x2x2", "20x10x5", false, null);
      const svf = reg.register_svf("NCC 2x2x2", "0x0x2", mcAff, 0.0);
      try {
        fwdWarp = svf.forward;
        invWarp = svf.inverse;
      } finally {
        svf.free();
      }
    } finally {
      reg.free();
    }

    // 3. Inverse-chain reslicing (affine,-1 + inverseWarp) with BSPLINE 4 and GAUSSIAN 1 2 (#1041, #1043)
    const chain = new api.ResliceChain();
    let backT1;
    let backFA;
    try {
      chain.add_affine(mcAff, true);
      chain.add_warp(invWarp, false);
      backT1 = chain.reslice(movingT1, fixedT1, "BSPLINE 4", 0);
      backFA = chain.reslice(movingFA, fixedFA, "GAUSSIAN 1 2", 0);
    } finally {
      chain.free();
    }

    const parseTx = (mat) => Number(mat.trim().split("\n")[0].split(" ")[3]);
    return {
      affNccTx: parseTx(affNcc),
      rigNccTx: parseTx(rigNcc),
      mcAffTx: parseTx(mcAff),
      fwdBytes: fwdWarp.byteLength,
      invBytes: invWarp.byteLength,
      bsplineDiff: Math.abs(at(movingT1, 8, 10, 10) - at(fixedT1, 10, 10, 10)),
      roundTripT1Diff: Math.abs(at(backT1, 8, 10, 10) - at(movingT1, 8, 10, 10)),
      roundTripFADiff: Math.abs(at(backFA, 8, 10, 10) - at(movingFA, 8, 10, 10)),
    };
  });
  expect(Math.abs(result.affNccTx + 4)).toBeLessThan(0.8);
  expect(Math.abs(result.rigNccTx + 4)).toBeLessThan(0.8);
  expect(Math.abs(result.mcAffTx + 4)).toBeLessThan(0.8);
  expect(result.fwdBytes).toBeGreaterThan(352);
  expect(result.invBytes).toBeGreaterThan(352);
  expect(result.bsplineDiff).toBeLessThan(1e-3);
  expect(result.roundTripT1Diff).toBeLessThan(5.0);
  expect(result.roundTripFADiff).toBeLessThan(0.15);
});
