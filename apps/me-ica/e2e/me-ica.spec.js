// Real browser tests against the built app (vite preview): cross-origin isolation, the
// WebAssembly worker (single-threaded, as @niivue/meica ships), the example through denoising, downloads and automation. Outputs must be
// byte-identical to the native me-ica CLI (e2e/expected.json, recorded from `me-ica` on the
// example). ME_ICA_EXAMPLE_DIR serves the example from a local copy instead of Hugging Face.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const expected = JSON.parse(readFileSync(new URL("./expected.json", import.meta.url), "utf8"));
const example = examples.find((e) => e.id === "motor-3echo") ?? examples[0];
const local = process.env.ME_ICA_EXAMPLE_DIR;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function exampleBytes(file) {
  if (local) return readFileSync(join(local, file.name));
  const response = await fetch(file.url);
  if (!response.ok) throw new Error(`${file.url}: ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Example files on disk (Playwright refuses in-memory uploads over 50 MB). */
async function examplePaths(role) {
  const files = example.files.filter((f) => f.role === role);
  if (local) return files.map((f) => join(local, f.name));
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "me-ica-example-"));
  return Promise.all(files.map(async (f) => {
    const path = join(dir, f.name);
    writeFileSync(path, await exampleBytes(f));
    return path;
  }));
}

async function serveExample(page) {
  if (!local) return;
  for (const file of example.files) await page.route(file.url, (route) => route.fulfill({ body: readFileSync(join(local, file.name)) }));
}

async function loadExample(page) {
  await serveExample(page);
  await page.goto("/");
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText("3 echoes", { timeout: 180000 });
  await expect(page.locator("#echoTimes")).toHaveValue("15.2 35.32 55.42");
  await expect(page.locator("#runButton")).toBeEnabled();
}

async function openLifecycleExample(page, firstResponse) {
  const bodies = new Map();
  const echoTimes = [0.0152, 0.03532, 0.05542];
  const files = example.files.map((file) => {
    const echo = Number(/echo-(\d+)/.exec(file.name)[1]) - 1;
    let body;
    if (file.role === "echo") {
      const image = syntheticEcho(file.name).buffer;
      image.write(`Lifecycle echo ${echo + 1}`, 148);
      body = gzipSync(image);
    } else {
      body = Buffer.from(JSON.stringify({ EchoTime: echoTimes[echo] }));
    }
    bodies.set(file.url, body);
    return { ...file, bytes: body.length, sha256: sha(body) };
  });
  let attempts = 0;
  for (const file of files) {
    await page.route(file.url, async (route) => {
      const response = file === files[0] ? await firstResponse(++attempts) : {};
      return route.fulfill({ body: bodies.get(file.url), ...response });
    });
  }
  await page.goto("/");
  await page.locator("[data-neurodesk-examples]").evaluate((selector, { id, files }) => {
    const base = selector.examples.find((entry) => entry.id === id) ?? selector.examples[0];
    selector.examples = [{ ...base, id, label: "Synthetic echo lifecycle fixture", files }];
  }, { id: example.id, files });
  return () => attempts;
}

async function downloaded(page, click) {
  const promise = page.waitForEvent("download");
  await click();
  const download = await promise;
  return { name: download.suggestedFilename(), bytes: readFileSync(await download.path()) };
}

test("app boots cross-origin isolated with the shared app bar", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toBeVisible();
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
});

test("the example denoises to tedana's result, byte-identical to the native CLI", async ({ page }) => {
  test.setTimeout(600000);
  await loadExample(page);
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("13 components, 7 accepted, 6 rejected", { timeout: 300000 });
  const list = page.locator("#resultList");
  for (const [label, name] of [["Denoised series", "desc-denoised_bold.nii.gz"], ["Optimally combined series", "desc-optcom_bold.nii.gz"], ["T2* map (s)", "T2starmap.nii.gz"], ["Component metrics (table)", "desc-tedana_metrics.tsv"]]) {
    const row = list.locator(".nd-volume-toggle", { hasText: label });
    const file = await downloaded(page, () => row.getByRole("button", { name: "Download", exact: true }).click());
    expect(file.name).toBe(name);
    expect(sha(file.bytes), name).toBe(expected.sha256[name]);
  }
  await page.locator('[data-view="components"]').click();
  const rows = page.locator("#componentReport tbody tr");
  await expect(rows).toHaveCount(13);
  await rows.nth(2).click();
  await expect(page.locator("#imageLabel")).toContainText("ICA_02 map", { timeout: 30000 });
  await expect(page.locator("#componentReport")).toBeHidden();
  const zip = await downloaded(page, () => page.locator("#zipButton").click());
  expect(zip.name).toBe("me-ica_outputs.zip");
  expect(zip.bytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  expect(zip.bytes.includes(Buffer.from("desc-tedana_registry.json"))).toBe(true);
});

test("the motion-corrected example with its confounds runs the motion_aroma tree as tedana does", async ({ page }) => {
  test.setTimeout(600000);
  const want = expected.motion_aroma;
  const moco = examples.find((e) => e.id === want.example);
  await page.goto("/");
  await page.locator("select[data-neurodesk-example]").selectOption(moco.id);
  await expect(page.locator("#fileInfo")).toContainText("regressors sub-01_task-motor_desc-confounds_timeseries.tsv", { timeout: 180000 });
  await page.locator("#tree").selectOption("motion_aroma");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("13 components, 1 accepted, 12 rejected", { timeout: 300000 });
  const list = page.locator("#resultList");
  for (const [label, name] of [["Denoised series", "desc-denoised_bold.nii.gz"], ["Component metrics (table)", "desc-tedana_metrics.tsv"]]) {
    const file = await downloaded(page, () => list.locator(".nd-volume-toggle", { hasText: label }).getByRole("button", { name: "Download", exact: true }).click());
    expect(sha(file.bytes), name).toBe(want.sha256[name]);
  }
});

test("raw echoes with motion correction and brain mask run niimath, MindGrab and motion_aroma end to end", async ({ page }) => {
  test.setTimeout(600000);
  await loadExample(page);
  await page.locator("#moco").check();
  await page.locator("#tree").selectOption("motion_aroma");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText(/Done: \d+ components, \d+ accepted, \d+ rejected/, { timeout: 420000 });

  const list = page.locator("#resultList");
  const denoised = await downloaded(page, () => list.locator(".nd-volume-toggle", { hasText: "Denoised series" }).getByRole("button", { name: "Download", exact: true }).click());
  const brainMask = await downloaded(page, () => list.locator(".nd-volume-toggle", { hasText: "Brain mask (MindGrab)" }).getByRole("button", { name: "Download", exact: true }).click());
  const confounds = await downloaded(page, () => list.locator(".nd-volume-toggle", { hasText: "Motion confounds (TSV)" }).getByRole("button", { name: "Download", exact: true }).click());
  const metrics = await downloaded(page, () => list.locator(".nd-volume-toggle", { hasText: "Component metrics (table)" }).getByRole("button", { name: "Download", exact: true }).click());

  expect(denoised.name).toBe("desc-denoised_bold.nii.gz");
  expect(brainMask.name).toBe("desc-brain_mask.nii.gz");
  expect(confounds.name).toBe("desc-mocoConfounds_timeseries.tsv");
  expect(metrics.name).toBe("desc-tedana_metrics.tsv");

  // Validate generated fMRIPrep motion confounds (1 header + 100 volumes with 6 rigid-body columns).
  const confLines = confounds.bytes.toString("utf8").trim().split(/\r?\n/);
  const confHeader = confLines[0].split("\t");
  for (const col of ["trans_x", "trans_y", "trans_z", "rot_x", "rot_y", "rot_z"]) {
    expect(confHeader).toContain(col);
  }
  expect(confLines.length).toBe(101);

  // Validate MindGrab brain mask NIfTI header (51x68x46) and non-empty brain voxels.
  const maskNii = gunzipSync(brainMask.bytes);
  expect(maskNii.readInt16LE(42)).toBe(51);
  expect(maskNii.readInt16LE(44)).toBe(68);
  expect(maskNii.readInt16LE(46)).toBe(46);
  const maskOffset = Math.round(maskNii.readFloatLE(108));
  let nonzeroMaskVoxels = 0;
  for (let i = maskOffset; i < maskNii.length; i++) if (maskNii[i] !== 0) nonzeroMaskVoxels++;
  expect(nonzeroMaskVoxels).toBeGreaterThan(1000);

  // Validate denoised 4D NIfTI dimensions match the echo grid and contain volumes.
  const denoisedNii = gunzipSync(denoised.bytes);
  expect(denoisedNii.readInt16LE(42)).toBe(51);
  expect(denoisedNii.readInt16LE(44)).toBe(68);
  expect(denoisedNii.readInt16LE(46)).toBe(46);
  expect(denoisedNii.readInt16LE(48)).toBeGreaterThanOrEqual(90);

  // Validate component metrics table has accepted/rejected classifications.
  const metricsLines = metrics.bytes.toString("utf8").trim().split(/\r?\n/);
  expect(metricsLines.length).toBeGreaterThan(2);
  expect(metricsLines[0]).toContain("classification");

  // Archive includes both the ME-ICA outputs and the moco artifacts.
  const zip = await downloaded(page, () => page.locator("#zipButton").click());
  expect(zip.bytes.includes(Buffer.from("desc-mocoConfounds_timeseries.tsv"))).toBe(true);
  expect(zip.bytes.includes(Buffer.from("desc-brain_mask.nii.gz"))).toBe(true);

  // Reuse the real MindGrab mask as an explicit --mask with --dummy-scans 2 (without re-running moco).
  await page.locator("#moco").uncheck();
  await page.locator("#tree").selectOption("tedana_orig");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#dummyScans").fill("2");
  await page.locator("#maskInput").setInputFiles({
    name: "custom_brain_mask.nii.gz",
    mimeType: "application/gzip",
    buffer: brainMask.bytes,
  });
  await expect(page.locator("#maskInfo")).toContainText("custom_brain_mask.nii.gz");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("2 dummy scans", { timeout: 300000 });
  const trimmed = await downloaded(page, () => list.locator(".nd-volume-toggle", { hasText: "Denoised series" }).getByRole("button", { name: "Download", exact: true }).click());
  expect(gunzipSync(trimmed.bytes).readInt16LE(48)).toBe(98);
  await expect(list.locator(".nd-volume-toggle", { hasText: "Brain mask (MindGrab)" })).toHaveCount(0);
});

test("a regressor tree without a confounds TSV explains what is missing", async ({ page }) => {
  test.setTimeout(300000);
  await loadExample(page);
  await page.locator("#tree").selectOption("motion_f");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("needs a regressors TSV");
});

test("cancelling a run stops the worker and allows a new run", async ({ page }) => {
  test.setTimeout(300000);
  await loadExample(page);
  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Cancelled");
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
});

test("a failed example download can retry", async ({ page }) => {
  const attempts = await openLifecycleExample(page, (attempt) => attempt === 1 ? { status: 503, body: "" } : {});
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error", { timeout: 180000 });
  await expect(page.locator("#runButton")).toBeDisabled();
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 180000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  expect(attempts()).toBe(2);
});

test("cancelling an example download leaves no inputs and permits retry", async ({ page }) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let held = false;
  await openLifecycleExample(page, async (attempt) => {
    if (attempt === 1) {
      held = true;
      await gate;
    }
    return {};
  });
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(example.id);
  await expect.poll(() => held).toBe(true);
  await page.getByRole("button", { name: "Cancel example download", exact: true }).click();
  release();
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "cancelled");
  await expect(page.locator("#fileInfo")).toBeHidden();
  await expect(page.locator("#runButton")).toBeDisabled();
  await picker.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 180000 });
});

test("automation denoises declared echoes and sidecars", async ({ page }) => {
  test.setTimeout(600000);
  await page.goto("/");
  for (const [role, files] of [["echoes", await examplePaths("echo")], ["sidecars", await examplePaths("metadata")]]) {
    await page.locator("#neurodesk-input-transfer").setInputFiles(files);
    await page.evaluate((r) => globalThis.neurodeskAutomation.dispatch("adopt", { role: r }), role);
  }
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("start", {}));
  await expect.poll(() => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state), { timeout: 300000 }).toBe("succeeded");
  const report = await page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).report);
  expect(report.measurements).toMatchObject(expected.summary);
  expect(report.artifacts.denoised.sha256).toBe(expected.sha256["desc-denoised_bold.nii.gz"]);
  expect(report.artifacts.metrics.sha256).toBe(expected.sha256["desc-tedana_metrics.tsv"]);
});

function syntheticEcho(name) {
  const bytes = Buffer.alloc(352 + 2 * 2 * 2 * 4 * 4);
  bytes.writeInt32LE(348, 0);
  [4, 2, 2, 2, 4, 1, 1, 1].forEach((value, i) => bytes.writeInt16LE(value, 40 + 2 * i));
  bytes.writeInt16LE(16, 70);
  bytes.writeInt16LE(32, 72);
  for (let i = 0; i < 8; i++) bytes.writeFloatLE(1, 76 + 4 * i);
  bytes.writeFloatLE(352, 108);
  bytes.writeInt16LE(1, 254);
  [0, 5, 10].forEach(i => bytes.writeFloatLE(1, 280 + 4 * i));
  bytes.write('n+1', 344);
  for (let i = 0; i < 32; i++) bytes.writeFloatLE(1 + i % 8, 352 + 4 * i);
  return { name, mimeType: 'application/octet-stream', buffer: bytes };
}
const syntheticBundle = prefix => [1, 2, 3].flatMap(i => [
  syntheticEcho(`${prefix}${i}.nii`),
  { name: `${prefix}${i}.json`, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ EchoTime: i * 0.015 })) },
]);

test('replacement echoes without sidecars require fresh echo times', async ({ page }) => {
  await page.goto('/');
  await page.locator('#imageInput').setInputFiles(syntheticBundle('first'));
  await expect(page.locator('#fileInfo')).toContainText('first1.nii');
  await expect(page.locator('#echoTimes')).toHaveValue('15 30 45');
  await page.locator('#imageInput').setInputFiles([1, 2, 3].map(i => syntheticEcho(`second${i}.nii`)));
  await expect(page.locator('#fileInfo')).toContainText('second1.nii');
  await expect(page.locator('#echoTimes')).toHaveValue('');
});

test('a delayed old import cannot replace newer echoes', async ({ page }) => {
  await page.addInitScript(() => {
    const text = File.prototype.text;
    File.prototype.text = function () {
      if (this.name === 'old1.json') {
        return new Promise(resolve => {
          globalThis.releaseOld = () => resolve('{"EchoTime":0.015}');
        });
      }
      return text.call(this);
    };
  });
  await page.goto('/');
  await page.locator('#imageInput').setInputFiles(syntheticBundle('old'));
  await expect.poll(() => page.evaluate(() => typeof globalThis.releaseOld)).toBe('function');
  await page.locator('#imageInput').setInputFiles(syntheticBundle('new'));
  await expect(page.locator('#fileInfo')).toContainText('new1.nii');
  await page.evaluate(() => globalThis.releaseOld());
  await page.waitForTimeout(500);
  await expect(page.locator('#fileInfo')).toContainText('new1.nii');
});

test('automation cancellation terminates its processing worker', async ({ page }) => {
  test.setTimeout(300000);
  await page.addInitScript(() => {
    const Native = Worker;
    globalThis.jobs = 0;
    globalThis.terminatedJobs = 0;
    globalThis.Worker = class extends Native {
      postMessage(data, ...rest) {
        if (data?.echoes) {
          this.isProcessingJob = true;
          globalThis.jobs++;
        }
        return super.postMessage(data, ...rest);
      }
      terminate() {
        if (this.isProcessingJob) globalThis.terminatedJobs++;
        return super.terminate();
      }
    };
  });
  await page.goto('/');
  for (const [role, files] of [['echoes', await examplePaths('echo')], ['sidecars', await examplePaths('metadata')]]) {
    await page.locator('#neurodesk-input-transfer').setInputFiles(files);
    await page.evaluate(r => globalThis.neurodeskAutomation.dispatch('adopt', { role: r }), role);
  }
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('start', {}));
  await expect.poll(() => page.evaluate(() => globalThis.jobs), { timeout: 60000 }).toBe(1);
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch('cancel', {}));
  await expect.poll(() => page.evaluate(() => globalThis.terminatedJobs), { timeout: 3000 }).toBe(1);
  await expect(page.locator('#runButton')).toBeEnabled();
});

test('a superseded native viewer load settles before the replacement renders', async ({ page }) => {
  await page.addInitScript(() => {
    const Native = Worker;
    const text = File.prototype.text;
    globalThis.latestNativeLoads = 0;
    File.prototype.text = function () {
      return text.call(this).then(value => {
        if (this.name === 'latest3.json') globalThis.latestPrepared = true;
        return value;
      });
    };
    globalThis.Worker = class extends Native {
      postMessage(data, ...rest) {
        if (data?.url instanceof File && data.url.name === 'slow1.nii' && !globalThis.releaseNative) {
          globalThis.releaseNative = () => super.postMessage(data, ...rest);
          return;
        }
        if (data?.url instanceof File && data.url.name === 'latest1.nii') globalThis.latestNativeLoads++;
        return super.postMessage(data, ...rest);
      }
    };
  });
  await page.goto('/');
  await page.locator('#imageInput').setInputFiles(syntheticBundle('base'));
  await expect(page.locator('#imageLabel')).toContainText('base1.nii');
  await page.locator('#imageInput').setInputFiles(syntheticBundle('slow'));
  await expect.poll(() => page.evaluate(() => typeof globalThis.releaseNative)).toBe('function');
  await page.locator('#imageInput').setInputFiles(syntheticBundle('latest'));
  await expect.poll(() => page.evaluate(() => globalThis.latestPrepared)).toBe(true);
  expect(await page.evaluate(() => globalThis.latestNativeLoads)).toBe(0);
  await page.evaluate(() => globalThis.releaseNative());
  await expect(page.locator('#fileInfo')).toContainText('latest1.nii');
  await expect(page.locator('#imageLabel')).toContainText('latest1.nii');
  expect(await page.evaluate(() => globalThis.latestNativeLoads)).toBe(1);
});

test('a failed echo preview preserves the previous inputs and display', async ({ page }) => {
  await page.goto('/');
  await page.locator('#imageInput').setInputFiles(syntheticBundle('prior'));
  await expect(page.locator('#imageLabel')).toContainText('prior1.nii');
  const invalid = syntheticBundle('broken').map(file => file.name.endsWith('.nii')
    ? { ...file, buffer: Buffer.from('not a NIfTI image') }
    : file);
  await page.locator('#imageInput').setInputFiles(invalid);
  await expect(page.locator('#statusText')).toHaveClass(/error/);
  await expect(page.locator('#runButton')).toBeEnabled();
  await expect(page.locator('#fileInfo')).toHaveText('3 echoes: prior1.nii, prior2.nii, prior3.nii');
  await expect(page.locator('#imageLabel')).toContainText('prior1.nii');
  await expect(page.locator('#echoTimes')).toHaveValue('15 30 45');
});

test('cancelling while echo bytes are read prevents a processing worker', async ({ page }) => {
  await page.addInitScript(() => {
    const read = File.prototype.arrayBuffer;
    const Native = Worker;
    globalThis.processingWorkers = 0;
    File.prototype.arrayBuffer = function () {
      if (this.name === 'read1.nii') {
        return new Promise(resolve => {
          globalThis.releaseRead = () => read.call(this).then(resolve);
        });
      }
      return read.call(this);
    };
    globalThis.Worker = class extends Native {
      postMessage(data, ...rest) {
        if (data?.echoes) globalThis.processingWorkers++;
        return super.postMessage(data, ...rest);
      }
    };
  });
  await page.goto('/');
  await page.locator('#imageInput').setInputFiles(syntheticBundle('read'));
  await expect(page.locator('#runButton')).toBeEnabled();
  await page.locator('#runButton').click();
  await expect.poll(() => page.evaluate(() => typeof globalThis.releaseRead)).toBe('function');
  await page.locator('#cancelButton').click();
  await page.evaluate(() => globalThis.releaseRead());
  await expect(page.locator('#statusText')).toHaveText('Cancelled');
  await expect(page.locator('#runButton')).toBeEnabled();
  expect(await page.evaluate(() => globalThis.processingWorkers)).toBe(0);
});
