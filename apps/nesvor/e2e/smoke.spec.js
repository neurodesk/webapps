import { createHash } from "node:crypto";
// Real browser test against the built app and the Node reference compute server
// (simulated nesvor). Proves the deployed contract: shell, isolation, local uploads,
// connection explanations, a reconstruction round trip, cancellation and failure.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { COMPUTE_PORT, COMPUTE_TOKEN } from "../playwright.config.js";
import { gpuBrowser } from "../../../test-utils/hardware-gpu.mjs";

test.use(gpuBrowser);

const examples = JSON.parse(readFileSync(new URL("../../../test/example-fixtures/nesvor.json", import.meta.url), "utf8"));
const example = examples[0];
const COMPUTE_URL = `http://127.0.0.1:${COMPUTE_PORT}`;

async function uploadStacks(page) {
  await page.goto("/");
  const files = await Promise.all(example.files.map(async file => {
    const response = await page.request.get(file.url, { timeout: 120000 });
    expect(response.ok()).toBe(true);
    const buffer = await response.body();
    expect(buffer.length).toBe(file.bytes);
    expect(createHash("sha256").update(buffer).digest("hex")).toBe(file.sha256);
    return { name: file.name, mimeType: "application/gzip", buffer };
  }));
  await page.locator("#imageInput").setInputFiles(files);
  await expect(page.locator("#stackRows [data-stack]")).toHaveCount(example.files.filter(file => file.role === "stack").length);
}

async function connect(page, { address = COMPUTE_URL, token = COMPUTE_TOKEN } = {}) {
  await page.locator("#executionMode").selectOption("remote");
  const panel = page.locator("#computeConnection");
  await panel.locator('input[type="text"]').fill(address);
  await panel.locator('input[type="password"]').fill(token);
  await panel.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(panel).not.toHaveAttribute("data-state", "connecting", { timeout: 30000 });
  return panel;
}

async function download(page, name) {
  const downloadPromise = page.waitForEvent("download");
  await page.locator(`#resultList button:has-text("Download")`).nth(name).click();
  const item = await downloadPromise;
  const stream = await item.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return { filename: item.suggestedFilename(), bytes: Buffer.concat(chunks) };
}

test("app boots with the shared bar, isolation and the compute section open", async ({ page }) => {
  const probes = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/v1/info") probes.push(request.url());
  });
  await page.goto("/");
  await expect(page.locator("#viewer")).toBeVisible();
  const bar = page.locator(".nd-app-bar:visible");
  await expect(bar).toHaveCount(1);
  await expect(page.locator("#controls > #aboutBtn")).toBeHidden();
  expect(await page.evaluate(() => self.crossOriginIsolated === true)).toBe(true);
  await expect(page.locator("#executionMode")).toHaveValue("browser-webgpu");
  await expect(page.locator("#remoteControls")).toBeHidden();
  await expect(page.locator("#computeSection")).toHaveAttribute("open", "");
  await expect(page.locator("#computeConnection")).toHaveAttribute("data-state", "idle");
  await expect(page.locator("#runButton")).toBeDisabled();
  expect(probes).toEqual([]);
  await bar.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.locator("#infoDialog")).toContainText("compute server");
  await page.locator("#infoDialog").getByRole("button", { name: "Close" }).click();
  await bar.getByRole("button", { name: "Privacy", exact: true }).click();
  await expect(page.locator("#infoDialog")).toContainText("inside your own network");
});

test("automation opens stacks in the real viewer and replaces previous inputs", async ({ page }) => {
  const { syntheticNifti } = await import('../../../test-utils/nifti-fixture.mjs');
  const dispatch = (command, request = {}) => page.evaluate(({ command, request }) => globalThis.neurodeskAutomation.dispatch(command, request), { command, request });
  await page.goto('/');
  for (const name of ['first.nii.gz', 'second.nii.gz']) {
    await page.locator('#neurodesk-input-transfer').setInputFiles({ name, mimeType: 'application/gzip', buffer: syntheticNifti({ dims: [5, 5, 5] }) });
    await dispatch('adopt', { role: 'stacks' });
    await dispatch('start');
    await expect.poll(async () => (await dispatch('snapshot')).state, { timeout: 60000 }).toBe('succeeded');
    const { report } = await dispatch('snapshot');
    expect(report.summary.stacks).toHaveLength(1);
    expect(report.summary.stacks[0].name).toBe(name);
    await expect(page.locator('#stackRows [data-stack]')).toHaveCount(1);
    await expect(page.locator('#emptyState')).toBeHidden();
  }
  expect(await dispatch('viewers.list')).toEqual([expect.objectContaining({ id: 'main' })]);
});

test("the fixture loads every stack with its thickness and uses segmentation masks", async ({ page }) => {
  test.setTimeout(240000);
  await uploadStacks(page);
  await expect(page.locator("#fileInfo")).toContainText("6 stacks loaded");
  await expect(page.locator("#thickness-0")).toHaveValue("1.25");
  await expect(page.locator("#mask-2")).toHaveValue("");
  await expect(page.locator("#mask-0")).toHaveValue("");
  await expect(page.locator("#stackRows [data-stack]").nth(0)).toContainText("90 slices");
  await expect(page.locator("#protocol")).toHaveValue("fetal-brain");
  await expect(page.locator("#segmentation")).toBeChecked();
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#executionMode").selectOption("remote");
  await expect(page.locator("#runButton")).toBeDisabled();
  await expect(page.locator("#runButton")).toHaveAttribute("title", /Connect to a compute server/);
  await expect(page.locator("#emptyState")).toBeHidden();
});

test("connection problems are explained and the pairing code connects", async ({ page }) => {
  await page.goto("/");
  const panel = await connect(page, { address: "", token: "" });
  await expect(panel).toHaveAttribute("data-state", "error");
  await expect(panel.locator(".nd-message")).toContainText("Enter the address");
  await connect(page, { address: "http://127.0.0.1:1" });
  await expect(panel).toHaveAttribute("data-state", "error", { timeout: 30000 });
  await expect(panel.locator(".nd-message")).toContainText("Could not reach 127.0.0.1:1");
  await connect(page, { token: "wrong" });
  await expect(panel.locator(".nd-message")).toContainText("rejected the pairing code");
  await connect(page);
  await expect(panel).toHaveAttribute("data-state", "simulated");
  await expect(panel.locator(".nd-message")).toContainText("nesvor 0.5.0");
  // What the server offers stays in view after connecting.
  await expect(panel.locator(".nd-message")).toBeVisible();
  await expect(panel.getByText("Keep this tab open and save results")).toBeVisible();
  const [button, message] = await Promise.all([panel.getByRole("button", { name: "Disconnect" }), panel.locator(".nd-message")].map(part => part.boundingBox()));
  expect(message.y, "the message keeps clear of the button above it").toBeGreaterThan(button.y + button.height);
  await expect(page.locator("#computeBadge")).toHaveText("simulated");
  await page.reload();
  await expect(page.locator("#computeConnection input[type=\"text\"]")).toHaveValue(COMPUTE_URL);
});

test("an older compute server that also lists result.json still delivers the volume and the log", async ({ page }) => {
  const { syntheticNifti } = await import("../../../test-utils/nifti-fixture.mjs");
  const { startReferenceServer } = await import("../../../test-utils/compute-reference-server.mjs");
  const server = await startReferenceServer({ token: COMPUTE_TOKEN, stageDelayMs: 10 });
  const listed = JSON.stringify({ name: "result.json", bytes: 2, contentType: "application/json" });
  let edited = 0;
  try {
    // The file itself is not there, so the app must not fetch it.
    await page.route("**/api/v1/jobs/*/events", async route => {
      const response = await route.fetch();
      const body = (await response.text()).replaceAll('"outputs":[{', () => {
        edited += 1;
        return `"outputs":[${listed},{`;
      });
      await route.fulfill({ response, body });
    });
    await page.goto("/");
    await page.locator("#imageInput").setInputFiles({ name: "stack.nii.gz", mimeType: "application/gzip", buffer: syntheticNifti({ dims: [5, 5, 5] }) });
    await expect(page.locator("#stackRows [data-stack]")).toHaveCount(1);
    await connect(page, { address: server.origin });
    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toContainText("Simulated result ready", { timeout: 60000 });
    await expect(page.locator("#resultList button:has-text(\"Download\")")).toHaveCount(2);
    expect((await download(page, 0)).filename).toBe("stack_nesvor.nii.gz");
    expect((await download(page, 1)).filename).toBe("stack_nesvor.log");
    expect(edited).toBeGreaterThan(0);
  } finally {
    await server.close();
  }
});

test("the uploaded fixture reconstructs on the compute server and downloads a NIfTI volume", async ({ page }) => {
  test.setTimeout(300000);
  await uploadStacks(page);
  await connect(page);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText(/Simulated result ready/, { timeout: 120000 });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#progress")).toHaveAttribute("value", "1");
  await expect(page.locator("#resultList")).toContainText("Simulated placeholder");
  const volume = await download(page, 0);
  expect(volume.filename).toMatch(/_nesvor\.nii\.gz$/);
  const raw = gunzipSync(volume.bytes);
  expect(raw.readInt32LE(0)).toBe(348);
  expect(raw.toString("latin1", 344, 347)).toBe("n+1");
  expect(raw.length).toBeGreaterThan(352);
  const logFile = await download(page, 1);
  expect(logFile.bytes.toString()).toContain("--registration svort");
  expect(logFile.bytes.toString()).toContain("--segmentation");
  await expect(page.locator("#technicalLog")).toContainText("Registration starts");
  await expect(page.locator("#runButton")).toBeEnabled();
});

test("a running reconstruction can be cancelled and then retried", async ({ page }) => {
  test.setTimeout(300000);
  await uploadStacks(page);
  await connect(page);
  await page.locator("#runButton").click();
  await expect(page.locator("#cancelButton")).toBeVisible();
  await expect(page.locator("#statusText")).toContainText(/Running|Queued|Loading stacks|Motion correction/, { timeout: 60000 });
  await page.locator("#cancelButton").click();
  await expect(page.locator("#statusText")).toHaveText("Reconstruction cancelled", { timeout: 30000 });
  await expect(page.locator("#cancelButton")).toBeHidden();
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText(/Simulated result ready/, { timeout: 120000 });
});

test("a failed job is reported with the server's reason and the app stays usable", async ({ page, request }) => {
  test.setTimeout(300000);
  await uploadStacks(page);
  await connect(page);
  await request.post(`${COMPUTE_URL}/__test/fail-next`);
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Reconstruction interrupted: nesvor exited with status 1: RuntimeError: CUDA out of memory", { timeout: 120000 });
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#technicalLog")).toContainText("CUDA out of memory");
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#resultList button:has-text(\"Download\")")).toHaveCount(0);
});

test("changing a setting switches the protocol to custom and presets restore it", async ({ page }) => {
  await page.goto("/");
  await page.locator("#advancedSettings").evaluate(element => { element.open = true; });
  await page.locator("#protocol").selectOption("neonatal-brain");
  await expect(page.locator("#registration")).toHaveValue("stack");
  await expect(page.locator("#otsuThresholding")).toBeChecked();
  await page.locator("#iterations").fill("2000");
  await page.locator("#iterations").dispatchEvent("change");
  await expect(page.locator("#protocol")).toHaveValue("custom");
  await page.locator("#protocol").selectOption("fetal-body");
  await expect(page.locator("#deformable")).toBeChecked();
  await expect(page.locator("#outputResolution")).toHaveValue("1");
});

test('browser reference fits a small masked stack locally and downloads provenance', async ({ page }, testInfo) => {
  const { writeVolume, readVolume } = await import('../../../packages/synthsr/src/volume.js');
  const affine = [[1, 0, 0, 10], [0, 1, 0, 20], [0, 0, 2, 30], [0, 0, 0, 1]];
  const volume = { dims: [3, 3, 3], affine, data: Float32Array.from({ length: 27 }, (_, i) => 1 + i / 27) };
  const uploads = [];
  page.on('request', request => {
    if (request.method() === 'POST' && !new URL(request.url()).hostname.endsWith('google-analytics.com')) uploads.push(request.url());
  });
  await page.goto('/');
  await page.locator('#executionMode').selectOption('browser-reference');
  await page.locator('#imageInput').setInputFiles([
    { name: 'reference.nii', mimeType: 'application/octet-stream', buffer: Buffer.from(writeVolume(volume)) },
    { name: 'reference_mask.nii', mimeType: 'application/octet-stream', buffer: Buffer.from(writeVolume({ ...volume, data: new Uint8Array(27).fill(1) })) },
  ]);
  await expect(page.locator('#fileInfo')).toContainText('1 stack loaded');
  await expect(page.locator('#runButton')).toBeDisabled();
  await page.locator('#referenceAcknowledged').check();
  await page.locator('#outputResolution').fill('2');
  await page.locator('#runButton').click();
  await expect(page.locator('#statusText')).toContainText('Browser reference output ready', { timeout: 60000 });
  expect(uploads).toEqual([]);
  const output = await download(page, 0);
  const reconstructed = readVolume(output.bytes.buffer.slice(output.bytes.byteOffset, output.bytes.byteOffset + output.bytes.byteLength));
  expect(reconstructed.dims).toEqual([2, 2, 3]);
  expect(reconstructed.data.every(Number.isFinite)).toBe(true);
  const record = JSON.parse((await download(page, 1)).bytes.toString());
  expect(record.validated).toBe(false);
  expect(record.preset.iterations).toBe(100);
  await page.screenshot({ path: testInfo.outputPath('browser-reference-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath('browser-reference-phone.png'), fullPage: true });
});

test('a failed Apptainer check warns before upload and still allows retry', async ({ page }, testInfo) => {
  test.slow();
  await page.context().route(`${COMPUTE_URL}/api/v1/info`, async route => {
    const response = await route.fetch();
    const info = await response.json();
    if (info.tools) {
      info.simulated = false;
      info.runner = 'apptainer';
      info.cpu = true;
      info.tools.find(tool => tool.id === 'nesvor').startupWarning = 'low-space';
    }
    await route.fulfill({ response, json: info });
  });
  await page.goto('/');
  const panel = await connect(page);
  await expect(panel).toHaveAttribute('data-state', 'connected');
  await expect(page.locator('#computeBadge')).toHaveText('check server');
  const warning = panel.locator('.nd-message.warning');
  await expect(warning).toContainText('Check disk space before uploading');
  await expect(page.locator('#technicalLog')).toContainText('Check disk space before uploading');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(warning).toBeVisible();
    const messages = panel.locator('[role="status"] p:visible');
    await expect(messages).toHaveCount(2);
    for (const message of await messages.allTextContents()) {
      expect(message.length).toBeLessThanOrEqual(90);
    }
    await warning.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`apptainer-${width}.png`) });
  }
  const { syntheticNifti } = await import('../../../test-utils/nifti-fixture.mjs');
  await page.locator('#imageInput').setInputFiles({
    name: 'stack.nii.gz', mimeType: 'application/gzip', buffer: syntheticNifti({ dims: [5, 5, 5] }),
  });
  await expect(page.locator('#fileInfo')).toContainText('1 stack loaded', { timeout: 20000 });
  const submitted = page.waitForResponse(response =>
    response.url() === `${COMPUTE_URL}/api/v1/jobs` && response.request().method() === 'POST');
  await page.locator('#runButton').click();
  expect((await submitted).ok()).toBe(true);
});

test('a missing GPU stays visible alongside an Apptainer warning', async ({ page }) => {
  await page.context().route(`${COMPUTE_URL}/api/v1/info`, async route => {
    const response = await route.fetch();
    const info = await response.json();
    if (info.tools) {
      info.simulated = false;
      info.runner = 'apptainer';
      info.tools.find(tool => tool.id === 'nesvor').startupWarning = 'unconfirmed';
    }
    await route.fulfill({ response, json: info });
  });
  await page.goto('/');
  const panel = await connect(page);
  await expect(page.locator('#computeBadge')).toHaveText('no GPU');
  const warnings = panel.locator('[role="status"] .nd-message.warning');
  await expect(warnings).toHaveCount(2);
  await expect(warnings).toContainText(['no GPU visible', 'Apptainer check timed out']);
});

test('a server without a GPU says so before a job is submitted', async ({ page }) => {
  // The real server's answer on a machine where nvidia-smi finds no GPU.
  await page.context().route(`${COMPUTE_URL}/api/v1/info`, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), simulated: false, runner: 'docker' } });
  });
  await page.goto('/');
  const panel = await connect(page);
  await expect(panel).toHaveAttribute('data-state', 'connected');
  await expect(panel.locator('.nd-message.warning')).toContainText('docker, no GPU visible');
  await expect(panel.locator('.nd-message.warning')).toBeVisible();
  await expect(page.locator('#computeBadge')).toHaveText('no GPU');
});

test('a server started with --cpu explains processor execution without a GPU repair warning', async ({ page }) => {
  await page.context().route(`${COMPUTE_URL}/api/v1/info`, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), simulated: false, runner: 'docker', cpu: true } });
  });
  await page.goto('/');
  const panel = await connect(page);
  await expect(panel).toHaveAttribute('data-state', 'connected');
  await expect(panel.locator('.nd-message.success')).toContainText('docker, CPU. Slower than a GPU.');
  await expect(panel.locator('.nd-message.success')).not.toContainText(/no GPU|doctor/i);
  await expect(page.locator('#computeBadge')).toHaveText('CPU');
  await page.locator('#executionMode').selectOption('browser-webgpu');
  await expect(page.locator('#computeBadge')).toBeHidden();
  await page.locator('#executionMode').selectOption('browser-reference');
  await expect(page.locator('#computeBadge')).toBeHidden();
  await page.locator('#executionMode').selectOption('remote');
  await expect(page.locator('#computeBadge')).toHaveText('CPU');
  await page.context().route(`${COMPUTE_URL}/**`, route => route.abort('connectionrefused'));
  await panel.evaluate(el => el.connect());
  await expect(panel).toHaveAttribute('data-state', 'error');
  await expect(page.locator('#computeBadge')).toHaveText('not connected');
});

test('remote run locks patient inputs and a reload can recover the owned job', async ({ page }) => {
  const { syntheticNifti } = await import('../../../test-utils/nifti-fixture.mjs');
  await page.goto('/');
  await page.locator('#imageInput').setInputFiles({ name: 'patient-a.nii.gz', mimeType: 'application/gzip', buffer: syntheticNifti({ dims: [5, 5, 5], spacing: [1.2, 1.2, 1.2] }) });
  await expect(page.locator('#fileInfo')).toContainText('1 stack loaded');
  await connect(page);
  await page.locator('#runButton').click();
  await expect(page.locator('#imageInput')).toBeDisabled();
  await expect(page.locator('#stackRows button:has-text("Remove")')).toBeDisabled();
  await expect(page.locator('#executionMode')).toBeDisabled();
  await expect(page.locator('#statusText')).toContainText(/Running|Queued|Loading stacks|Motion correction/);
  await page.reload();
  await page.locator('#executionMode').selectOption('remote');
  const panel = page.locator('#computeConnection');
  await expect(panel.locator('input[type="password"]')).toHaveValue('');
  await panel.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(panel).toHaveAttribute('data-state', 'simulated');
  await page.locator('#computeSection').evaluate(element => { element.open = true; });
  await page.locator('#previousJobs').evaluate(element => { element.open = true; });
  await expect(page.locator('#previousJob option')).toHaveCount(1);
  await page.locator('#resumeJob').click();
  // The simulated job runs its remaining stages in real time; slow runners need more than 5 s.
  await expect(page.locator('#statusText')).toContainText('Simulated result ready', { timeout: 30000 });
  expect((await download(page, 0)).filename).toMatch(/^job-[a-f0-9]+_nesvor\.nii\.gz$/);

  // Exercise the non-simulated label with the same saved NIfTI, whose spacing
  // differs from the form's default and is stored as float32.
  await page.route('**/api/v1/jobs/*/events', async route => {
    const response = await route.fetch();
    const body = (await response.text()).replaceAll('"simulated":true', '"simulated":false');
    await route.fulfill({ response, body });
  });
  await page.locator('#resumeJob').click();
  await expect(page.locator('#resultList')).toContainText('Reconstructed volume, 1.2 mm isotropic');
});

test('failed imports leave the current examination unchanged', async ({ page }) => {
  const { syntheticNifti } = await import('../../../test-utils/nifti-fixture.mjs');
  await page.goto('/');
  await page.locator('#imageInput').setInputFiles({ name: 'patient-a.nii.gz', mimeType: 'application/gzip', buffer: syntheticNifti({ dims: [5, 5, 5] }) });
  await expect(page.locator('#fileInfo')).toContainText('1 stack loaded');
  await expect(page.locator('#imageInput')).toBeEnabled();
  await page.locator('#imageInput').setInputFiles([
    { name: 'patient-b.nii.gz', mimeType: 'application/gzip', buffer: syntheticNifti({ dims: [5, 5, 5] }) },
    { name: 'broken.nii', mimeType: 'application/octet-stream', buffer: Buffer.alloc(400) },
  ]);
  await expect(page.locator('#statusText')).toContainText('not a NIfTI');
  await expect(page.locator('#stackRows [data-stack]')).toHaveCount(1);
  await expect(page.locator('#stackRows')).toContainText('patient-a.nii.gz');
  await expect(page.locator('#stackRows')).not.toContainText('patient-b.nii.gz');
});

test.describe('WebGPU reconstruction', () => {
  test('fits intersecting stacks locally and downloads the supported volume', async ({ page }, testInfo) => {
    test.setTimeout(180000);
    const { writeVolume, readVolume } = await import('../../../packages/synthsr/src/volume.js');
    const dims = [8,8,8];
    const data = Float32Array.from({length:512}, (_, i) => 1+i/512);
    const affines = [[[1,0,0,10],[0,1,0,20],[0,0,3,30],[0,0,0,1]], [[0,0,3,3],[1,0,0,20],[0,1,0,37],[0,0,0,1]], [[1,0,0,10],[0,0,-3,34],[0,1,0,37],[0,0,0,1]]];
    const uploads = [];
    page.on('request', request => { if (request.method() === 'POST' && !new URL(request.url()).hostname.endsWith('google-analytics.com')) uploads.push(request.url()); });
    await page.goto('/');
    await expect(page.locator('#executionMode')).toHaveValue('browser-webgpu');
    await page.locator('#imageInput').setInputFiles(affines.map((affine,i) => ({name:`stack-${i}.nii`,mimeType:'application/octet-stream',buffer:Buffer.from(writeVolume({data,dims,affine}))})));
    await expect(page.locator('#stackRows [data-stack]')).toHaveCount(3);
    await expect(page.locator('#viewerError')).toBeHidden();
    await page.locator('#protocol').selectOption('custom');
    await page.locator('#registration').selectOption('none');
    await page.locator('#advancedSettings').evaluate(element => {element.open=true;});
    await page.locator('#segmentation').uncheck();
    await page.locator('#biasFieldCorrection').check();
    await page.locator('#deformable').check();
    await page.locator('#iterations').fill('1');
    await page.locator('#batchSize').fill('2');
    await page.locator('#log2HashmapSize').fill('3');
    await page.locator('#outputResolution').fill('3');
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('Browser WebGPU output ready',{timeout:150000});
    const output = await download(page,0);
    const volume = readVolume(output.bytes.buffer.slice(output.bytes.byteOffset,output.bytes.byteOffset+output.bytes.byteLength));
    expect(volume.data.every(Number.isFinite)).toBe(true);
    expect(volume.data.some(value=>value>0)).toBe(true);
    const provenance = JSON.parse((await download(page,1)).bytes.toString());
    expect(provenance.engine).toBe('browser-webgpu');
    const progressLog = (await download(page, 2)).bytes.toString();
    expect(progressLog).toContain('N4 bias correction');
    expect(progressLog).toContain('iteration 1/1');
    expect(progressLog).toContain('observations');
    expect(progressLog).toContain('Reconstruction complete');
    await expect(page.locator('#viewerError')).toBeHidden();
    await expect(page.locator('#gl1')).toBeVisible();
    expect(provenance.config.iterations).toBe(1);
    expect(provenance.config.deformable).toBe(true);
    expect(provenance.preprocessing.biasFieldCorrection).toBe(true);
    expect(provenance.outputSamples).toBe(512);
    expect(provenance.validated).toBe(false);
    expect(uploads).toEqual([]);
    await page.screenshot({path:testInfo.outputPath('browser-gpu-desktop.png'),fullPage:true});
    await page.setViewportSize({width:390,height:844});
    await page.screenshot({path:testInfo.outputPath('browser-gpu-phone.png'),fullPage:true});
  });
});

test('compute-server setup is reachable from the connection workflow', async ({ page }) => {
  await page.goto('/');
  await page.locator('#executionMode').selectOption('remote');
  await page.locator('#computeConnection').getByRole('button', { name: 'Download and set up compute server' }).click();
  const dialog = page.locator('#neurodeskStandaloneDialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('section').first()).toContainText('Compute server · Linux with NVIDIA GPU');
  await expect(dialog.locator('#compute-pull')).toHaveText('./neurodesk-compute pull --runner docker');
  await expect(dialog.locator('#compute-doctor')).toHaveText('./neurodesk-compute doctor');
  expect(await dialog.evaluate(root => Boolean(
    root.querySelector('#compute-pull').compareDocumentPosition(root.querySelector('#compute-doctor')) & Node.DOCUMENT_POSITION_FOLLOWING,
  ))).toBe(true);
  await expect(dialog).toContainText('Check that NeSVoR is reported as ready.');
  await expect(dialog).toContainText('without a GPU, see step 2');
  await expect(dialog).toContainText('add --cpu to doctor and to the start command in step 3');
  await expect(dialog).toContainText('If you started the server with --cpu, skip this check. Otherwise, check that the message names your GPU.');
  await expect(dialog.locator('#compute-start')).toContainText(`--allow-origin '${new URL(page.url()).origin}'`);
  await expect(dialog).toContainText('Pairing code');
  // The step names the option as the menu shows it.
  await expect(dialog.locator('strong', { hasText: await page.locator('#executionMode option:checked').textContent() })).toHaveCount(1);
  // On a phone the Copy button is taller than a one-line command and must stay inside its box.
  await page.setViewportSize({ width: 390, height: 844 });
  const command = dialog.locator('.nd-command', { has: page.locator('#compute-doctor') });
  const box = await command.boundingBox();
  const copy = await command.getByRole('button').boundingBox();
  expect(copy.y + copy.height).toBeLessThanOrEqual(box.y + box.height);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.locator('#computeConnection')).toBeVisible();
  // At this width the Standalone action sits in the closed Menu; closing the dialog still returns to the panel.
  const setup = page.locator('#computeConnection').getByRole('button', { name: 'Download and set up compute server' });
  await setup.press('Enter');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(setup).toBeFocused();
});

 test('help is keyboard accessible and stays inside a phone viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const icon = page.getByLabel('About browser WebGPU', { exact: true });
  await icon.focus();
  const tip = icon.getByRole('tooltip');
  await expect(tip).toBeVisible();
  const bounds = await tip.boundingBox();
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  await icon.press('Escape');
  await expect(tip).toBeHidden();
});

test('inferred thickness does not require acknowledgement and remains editable', async ({ page }) => {
  const { syntheticNifti } = await import('../../../test-utils/nifti-fixture.mjs');
  await page.goto('/');
  await page.locator('#imageInput').setInputFiles({ name: 'stack.nii.gz', mimeType: 'application/gzip', buffer: syntheticNifti({ dims: [5, 5, 5] }) });
  await expect(page.locator('#runButton')).toBeEnabled();
  await expect(page.locator('#stackHint')).toBeVisible();
  await expect(page.locator('#thicknessConfirmed')).toHaveCount(0);
  await page.locator('#thickness-0').fill('0');
  await page.locator('#thickness-0').blur();
  await expect(page.locator('#runButton')).toBeDisabled();
  await expect(page.locator('#runButton')).toHaveAttribute('title', 'Enter a positive slice thickness for every stack');
  await page.locator('#thickness-0').fill('3.2');
  await page.locator('#thickness-0').blur();
  await expect(page.locator('#runButton')).toBeEnabled();
  await expect(page.locator('#stackHint')).toBeHidden();
  await page.locator('#inputSection > summary').click();
  await page.locator('#inputSection > summary').click();
  await expect(page.locator('#thickness-0')).toHaveValue('3.2');
});

for (const rawGzip of [false, true]) {
  test(`production masking initializes WebGPU and can be cancelled (${rawGzip ? 'raw gzip' : 'HTTP gzip'})`, async ({ page }) => {
    test.skip(!process.env.NESVOR_MASK_FIXTURE_DIR, 'Requires the external pinned MONAIfbs export.');
    test.setTimeout(240000);
    const { join } = await import('node:path');
    const { writeVolume } = await import('../../../packages/synthsr/src/volume.js');
    const manifest = JSON.parse(readFileSync(new URL('../../../packages/nesvor/src/masking/manifest.json', import.meta.url)));
    const { createServer } = await import('node:http');
    const { createReadStream, statSync } = await import('node:fs');
    const modelPath = join(process.env.NESVOR_MASK_FIXTURE_DIR, manifest.file);
    if (rawGzip) {
      const body = readFileSync(new URL('../dist/ort/ort-wasm-simd-threaded.asyncify.wasm.gz', import.meta.url));
      await page.context().route('**/ort/ort-wasm-simd-threaded.asyncify.wasm.gz', route => route.fulfill({ body, contentType: 'application/octet-stream' }));
    }
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': statSync(modelPath).size, 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' });
      createReadStream(modelPath).pipe(response);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      await page.context().route(new URL(manifest.file, manifest.base_url).href, route => route.fulfill({ status: 302, headers: { location: `http://127.0.0.1:${server.address().port}/model`, 'Access-Control-Allow-Origin': '*' } }));
      const fixture = JSON.parse(readFileSync(join(process.env.NESVOR_MASK_FIXTURE_DIR, 'stack.json')));
      const affine = [[fixture.resolution[0],0,0,0],[0,fixture.resolution[1],0,0],[0,0,fixture.resolution[2],0],[0,0,0,1]];
      await page.goto('/');
      await page.locator('#imageInput').setInputFiles({ name:'fetal.nii', mimeType:'application/octet-stream', buffer:Buffer.from(writeVolume({ data:Float32Array.from(fixture.data), dims:fixture.shape, affine })) });
      await page.locator('#registration').selectOption('none');
      await page.locator('#advancedSettings').evaluate(element => { element.open = true; });
      await page.locator('#biasFieldCorrection').uncheck();
      await page.locator('#runButton').click();
      await expect(page.locator('#technicalLog')).toContainText('Brain masking backend: webgpu', { timeout:180000 });
      await page.locator('#cancelButton').click();
      await expect(page.locator('#statusText')).toContainText('Browser reconstruction cancelled');
      await expect(page.locator('#runButton')).toBeEnabled();
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
}
