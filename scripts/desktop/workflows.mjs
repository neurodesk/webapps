import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFile, readdir, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { verifyNiftiOffset } from './check-nifti.mjs';
import { dicomSeries } from '../../test-utils/dicom-fixture.mjs';
import { syntheticNifti } from '../../test-utils/nifti-fixture.mjs';
import { expect } from '@playwright/test';
import { verifyMuscleMapFullPipeline, createSyntheticMuscleMapNifti } from '../../test/musclemap-full-pipeline-smoke.mjs';
import { startReferenceServer } from '../../test-utils/compute-reference-server.mjs';
import { writeTutorialRoot } from '../../apps/cryo-em/e2e/fixtures.mjs';

const appRoot = fileURLToPath(new URL('../../apps/', import.meta.url));
const appWorkflows = readdirSync(appRoot).filter(id => existsSync(join(appRoot, id, 'test/offline.mjs')));

export const workflowApps = [...appWorkflows, 'nesvor', 'musclemap', 'vesselboost', 'spinalcordtoolbox', 'calmar', 'qsmbly', 'seedseg', 'dicompare', 'deface', 'easy-mp2rage', 'niimath', 'mri2vid', 'browserqc', 'surfannotate', 'zarro', 'synthsr', 'synthseg', 'syncro', 'dwi2trx', 'edgereg', 'greedy', 'ants', 'brain2print', 'topofit', 'fireants', 'brain-extraction', 'disconnectome', 'carotid-flow', 'white-matter-lesions', 'lcmodel', 'elastix', 'dicomview', 'fastprep', 'hmc', 'noddi', 'degibbs', 'n4', 'dcm2niix', 'dwidenoise', 'sdc', 'dwicorrect', 'me-ica', 'pipeline-builder', 'bison', 'cryo-em'];

/**
 * Anything a workflow needs before the desktop app starts. NeSVoR computes on a
 * remote server, so its workflow runs the protocol's reference server on
 * loopback and admits that origin through NEURODESK_COMPUTE_ORIGINS.
 */
export async function prepareWorkflow(id) {
  if (id === 'cryo-em') {
    // Cryo-EM needs a single-owner server whose `examples` data root holds the tutorial's names.
    const scratch = await mkdtemp(join(tmpdir(), 'cryo-em-workflow-'));
    const compute = await startReferenceServer({ stageDelayMs: 50, singleOwner: true, dataRoots: { examples: writeTutorialRoot(scratch) }, localProfile: { cpus: 4, gpus: 0 } });
    const close = async () => {
      await compute.close();
      await rm(scratch, { recursive: true, force: true });
    };
    return { env: { NEURODESK_COMPUTE_ORIGINS: compute.origin }, context: { compute }, close };
  }
  if (id !== 'nesvor') return null;
  const compute = await startReferenceServer({ stageDelayMs: 50 });
  return { env: { NEURODESK_COMPUTE_ORIGINS: compute.origin }, context: { compute }, close: () => compute.close() };
}

// DICOM View sends its image to White matter lesions in the same window, across the
// desktop's own origin, partition and isolation headers; the receiver loads it, uses the
// handoff up and starts no segmentation.
async function verifyLesionHandoff(page, filename) {
  await page.context().addInitScript(() => {
    if (!location.pathname.includes('/white-matter-lesions/')) return;
    const Native = window.Worker;
    window.startedWorkers = [];
    window.Worker = class extends Native {
      constructor(url, options) {
        super(url, options);
        window.startedWorkers.push(String(url));
      }
    };
  });
  const menu = page.getByRole('combobox', { name: 'Open in another webapp', exact: true });
  await expect(menu.locator('option[value="white-matter-lesions"]')).toBeEnabled({ timeout: 60000 });
  await menu.selectOption('white-matter-lesions');
  await page.waitForURL(/\/white-matter-lesions\/$/, { timeout: 60000 });
  const loaded = `Loaded ${filename} from DICOM View`;
  await expect(page.locator('#statusText')).toHaveText(loaded, { timeout: 60000 });
  await expect(page.locator('#runButton')).toBeEnabled();
  await page.waitForTimeout(1500);
  await expect(page.locator('#statusText'), 'nothing started after the load').toHaveText(loaded);
  await expect(page.locator('#cancelButton')).toBeHidden();
  const after = await page.evaluate(async () => {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open('neurodesk-handoff');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const keys = await new Promise(resolve => {
      database.transaction('entries').objectStore('entries').getAllKeys().onsuccess = ({ target }) => resolve(target.result);
    });
    database.close();
    return {
      keys,
      secrets: Object.keys(sessionStorage).filter(key => key.startsWith('neurodesk-handoff:')),
      segmentation: window.startedWorkers.filter(url => /\/worker-[^/]*\.js/.test(url)),
      isolated: window.crossOriginIsolated,
    };
  });
  assert.deepEqual(after.keys, [], 'the handoff entry is deleted');
  assert.deepEqual(after.secrets, [], 'the handoff secret is used up');
  assert.deepEqual(after.segmentation, [], 'no segmentation worker started');
  assert.equal(after.isolated, true);
  return { url: page.url(), status: loaded };
}

export async function verifyWorkflow(id, page, { root, resources, desktop, compute }) {
  const fixture = join(root, 'exes/synthseg/test/fixtures/small.nii.gz');
  const download = async selector => {
    const count = await desktop.evaluate(() => globalThis.neurodeskOffline.downloads.length);
    await page.locator(selector).evaluate(element => {
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        if (parent.tagName === 'DETAILS') parent.open = true;
        if (parent.matches('[data-disclosure]')) {
          const toggle = parent.querySelector('[data-disclosure-toggle]');
          if (toggle?.getAttribute('aria-expanded') === 'false') toggle.click();
        }
      }
    });
    await page.locator(selector).click();
    await expect.poll(() => desktop.evaluate((_electron, count) => globalThis.neurodeskOffline.downloads[count]?.state, count), { timeout: 60000 }).toBe('completed');
    const item = await desktop.evaluate((_electron, count) => globalThis.neurodeskOffline.downloads[count], count);
    const bytes = await readFile(item.path);
    assert.ok(bytes.length > 0, 'Output must not be empty');
    return { bytes, filename: item.filename };
  };
  const nifti = data => {
    const bytes = data.bytes[0] === 31 && data.bytes[1] === 139 ? gunzipSync(data.bytes) : data.bytes;
    assert.ok([348, 540].includes(bytes.readInt32LE(0)), 'Output must have a NIfTI header');
    assert.ok(bytes.length > 352, 'Output must contain image data');
    return { filename: data.filename, bytes: data.bytes.length };
  };
  if (['deface', 'brain2print', 'dwi2trx', 'ants', 'greedy', 'edgereg', 'fireants', 'elastix', 'disconnectome', 'carotid-flow', 'white-matter-lesions', 'lcmodel', 'dicomview', 'fastprep', 'hmc', 'noddi', 'degibbs', 'n4', 'dcm2niix', 'dwidenoise', 'sdc', 'dwicorrect', 'me-ica', 'pipeline-builder', 'bison'].includes(id)) {
    const examples = JSON.parse(await readFile(join(root, 'apps', id, 'examples.json')));
    const selector = page.getByRole('combobox', { name: 'Input', exact: true });
    await expect(selector).toBeEnabled({ timeout: 120000 });
    await selector.selectOption(id === 'me-ica' ? 'motor-3echo' : examples[0].id);
    await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', { timeout: 120000 });
  }
  if (id === 'bison') {
    // A whole run takes 15 to 20 minutes. The registration starts only after every model file
    // has come from the offline bundle and passed its checksum, so stop the run there.
    await expect(page.locator('#fileInfo')).toContainText('sub-HML0541_ses-01_rec-defaced_T1w.nii.gz', { timeout: 120000 });
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toHaveText(/^Registering T1 to the template \(affine\)/, { timeout: 300000 });
    await page.locator('#cancelButton').click();
    await expect(page.locator('#statusText')).toHaveText('Segmentation cancelled');
    return { modelsVerified: true };
  }
  if (id === 'me-ica') {
    const reference = JSON.parse(await readFile(join(root, 'apps/me-ica/e2e/expected.json')));
    const { n_components: components, accepted, rejected } = reference.summary;
    await expect(page.locator('#runButton')).toBeEnabled();
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText(`${components} components, ${accepted} accepted, ${rejected} rejected`, { timeout: 300000 });
    const outputs = [];
    for (const [label, name] of [
      ['Denoised series', 'desc-denoised_bold.nii.gz'],
      ['Optimally combined series', 'desc-optcom_bold.nii.gz'],
      ['T2* map (s)', 'T2starmap.nii.gz'],
      ['Component metrics (table)', 'desc-tedana_metrics.tsv'],
    ]) {
      const result = await download(`#resultList .nd-volume-toggle:has-text("${label}") button:has-text("Download")`);
      assert.equal(result.filename, name);
      assert.equal(createHash('sha256').update(result.bytes).digest('hex'), reference.sha256[name], `${name} must equal the native ME-ICA reference`);
      outputs.push({ filename: result.filename, bytes: result.bytes.length });
    }
    const archive = await download('#zipButton');
    assert.equal(archive.filename, 'me-ica_outputs.zip');
    const { unzipSync } = createRequire(join(root, 'apps/dcm2niix/package.json'))('fflate');
    const entries = unzipSync(archive.bytes);
    for (const [name, expected] of Object.entries(reference.sha256)) {
      assert.ok(entries[name]?.length, `ME-ICA archive must include ${name}`);
      assert.equal(createHash('sha256').update(entries[name]).digest('hex'), expected, `${name} in the archive must equal the native ME-ICA reference`);
    }
    const registry = JSON.parse(Buffer.from(entries['desc-tedana_registry.json']).toString('utf8'));
    assert.ok(registry && typeof registry === 'object' && Object.keys(registry).length > 0, 'ME-ICA registry must contain output metadata');
    return { filename: archive.filename, bytes: archive.bytes.length, components, accepted, rejected, outputs };
  }
  if (id === 'dcm2niix') {
    await expect(page.locator('#seriesRows tr')).toHaveCount(4, { timeout: 120000 });
    await page.locator('#subject').fill('01');
    await page.locator('#session').fill('01');
    await page.locator('#privacy').selectOption('omit');
    const t1Row = page.locator('#seriesRows tr', { hasText: 'anat-T1w' });
    await t1Row.locator('select').selectOption('T1w');
    await t1Row.locator('input[type=checkbox]').check();
    const archive = await download('#runButton');
    const { unzipSync } = createRequire(join(root, 'apps/dcm2niix/package.json'))('fflate');
    const entries = unzipSync(archive.bytes);
    assert.ok(entries['dataset_description.json']);
    const image = entries['sub-01/ses-01/anat/sub-01_ses-01_T1w.nii.gz'];
    assert.ok(image);
    return nifti({ filename: 'sub-01_ses-01_T1w.nii.gz', bytes: image });
  }
  if (id === 'pipeline-builder') {
    // The template validates against the bundled catalog and exports unchanged.
    await expect(page.locator('#validationSummary')).toHaveText('Valid · 3 steps.', { timeout: 120000 });
    const exported = await download('#runButton');
    const workflow = JSON.parse(exported.bytes.toString('utf8'));
    const template = JSON.parse(await readFile(join(root, 'apps/pipeline-builder/src/workflows/t1-segmentation.workflow.json')));
    assert.equal(exported.filename, 't1-segmentation.workflow.json');
    assert.deepEqual(workflow, template);
    return { filename: exported.filename, steps: Object.keys(workflow.steps) };
  }
  if (id === 'nesvor') {
    assert.ok(compute, 'the nesvor workflow needs the reference compute server from prepareWorkflow');
    // Exercise local file selection with the offline reference server.
    const stacks = Array.from({ length: 6 }, (_, index) => ({
      name: `stack-${index}.nii.gz`,
      mimeType: 'application/gzip',
      buffer: syntheticNifti({ dims: [32, 32, 16], value: i => (i + index) % 256 }),
    }));
    await page.locator('#imageInput').setInputFiles(stacks);
    await expect(page.locator('#stackRows input[type=number]')).toHaveCount(stacks.length);
    await page.locator('#executionMode').selectOption('remote');
    const panel = page.locator('#computeConnection');
    await panel.locator('input[type="text"]').fill(compute.origin);
    await panel.locator('input[type="password"]').fill(compute.token);
    await panel.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(panel).toHaveAttribute('data-state', 'simulated', { timeout: 30000 });
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#runButton').click();
    const button = '#resultList button:has-text("Download") >> nth=0';
    await expect(page.locator(button)).toBeEnabled({ timeout: 300000 });
    const result = nifti(await download(button));
    const credentialPersisted = await page.evaluate(code => Object.values(localStorage).some(value => value.includes(code) || /"token"\s*:/.test(value)), compute.token);
    assert.equal(credentialPersisted, false, 'Pairing codes and client credentials must not be saved to localStorage');
    // The app collapses the compute section once a server connects.
    await page.locator('#computeSection').evaluate(section => { section.open = true; });
    await panel.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(panel).toHaveAttribute('data-state', 'idle');
    await expect(panel.locator('input[type="password"]')).toHaveValue('');
    return { ...result, simulated: true };
  }
  if (id === 'cryo-em') {
    assert.ok(compute, 'the cryo-em workflow needs the reference compute server from prepareWorkflow');
    const panel = page.locator('#computeConnection');
    await panel.locator('input[type="text"]').fill(compute.origin);
    await panel.locator('input[type="password"]').fill(compute.token);
    await panel.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(panel).toHaveAttribute('data-state', 'simulated', { timeout: 30000 });
    await page.locator('#projectName').fill('Desktop workflow');
    await page.locator('#createProject').click();
    await expect(page.locator('#projectSelect option:checked')).toHaveText('Desktop workflow');
    await page.getByRole('combobox', { name: 'Input', exact: true }).selectOption('relion-tutorial');
    await expect(page.locator('[data-neurodesk-examples]')).toHaveAttribute('data-example-state', 'ready', { timeout: 120000 });
    for (const [command, label] of [['import', 'Import movies'], ['motioncorr', 'Motion correction']]) {
      await page.locator('#stepSelect').selectOption(command);
      await page.locator('#runButton').click();
      await expect(page.locator('#statusText')).toContainText(`${label} finished`, { timeout: 120000 });
    }
    await expect(page.locator('#imageLabel')).toContainText('MotionCorr/job002/Import/job001/data/', { timeout: 60000 });
    const star = await download('#resultList [data-stage$="/corrected_micrographs.star"] .nd-download-btn');
    assert.match(star.bytes.toString('utf8'), /MotionCorr\/job002\/Import\/job001\/data\/20170629_00021_frameImage\.mrc/);
    return { filename: star.filename, bytes: star.bytes.length, simulated: true };
  }
  if (id === 'musclemap') return verifyMuscleMapFullPipeline(page, page.url());
  if (id === 'brain-extraction') {
    await page.locator('#imageInput').setInputFiles(join(root, 'apps/calmar/tests/fixtures/synthstrip-mini/T1.nii.gz'));
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#method').selectOption('bet');
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toHaveText('Brain image and mask ready', { timeout: 120000 });
    const brain = await download('#resultList .nd-volume-toggle:nth-child(2) .nd-download-btn');
    const mask = await download('#resultList .nd-volume-toggle:nth-child(3) .nd-download-btn');
    assert.equal(createHash('sha256').update(mask.bytes.subarray(352)).digest('hex'), '20112e75bdaab6c8f3d9d47469b6814554f167996f4cff61e004f00207b233ad');
    return { brain: nifti(brain), mask: nifti(mask) };
  }
  if (['vesselboost', 'spinalcordtoolbox', 'seedseg'].includes(id)) {
    await page.locator(id === 'seedseg' ? '#unifiedFiles' : '#fileInput').setInputFiles(id === 'seedseg' ? { name: 'scan_T1w.nii.gz', mimeType: 'application/gzip', buffer: await readFile(fixture) } : fixture);
    if (id === 'vesselboost') {
      for (const selector of ['#skipDownsampleBtn', '#skipN4Btn', '#skipDenoiseBtn']) {
        await expect(page.locator(selector)).toBeEnabled({ timeout: 60000 });
        await page.locator(selector).evaluate(button => button.click());
      }
    }
    await expect(page.locator('#runSegmentation')).toBeEnabled({ timeout: 60000 });
    await page.locator('#runSegmentation').click();
    const stage = id === 'seedseg' ? 'markers' : 'segmentation';
    await page.waitForFunction(stage => Boolean(window.app?.inferenceExecutor?.getResult(stage)?.file), stage, { timeout: 600000 });
    const result = await page.evaluate(async stage => {
      const file = window.app.inferenceExecutor.getResult(stage).file;
      return { bytes: file.size, filename: file.name };
    }, stage);
    assert.ok(result.bytes > 352);
    return result;
  }
  if (['ants', 'greedy', 'edgereg', 'fireants', 'elastix'].includes(id)) {
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 120000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('Registration complete', { timeout: 900000 });
    return nifti(await download('#resultList button:has-text("Download") >> nth=0'));
  }
  if (id === 'dicompare') {
    const assets = resources ? join(resources, 'site/dicompare/assets') : join(root, 'apps/dicompare/dist/assets');
    const worker = (await readdir(assets)).find(name => /^pyodide\.worker-.*\.js$/.test(name));
    assert.ok(worker, 'Compiled Python worker must be included');
    const files = dicomSeries().map(file => ({ name: file.name, bytes: [...file.buffer] }));
    const acquisitions = await page.evaluate(({ worker, files }) => new Promise((resolve, reject) => {
      const instance = new Worker(new URL(`assets/${worker}`, location.href), { type: 'module' });
      const finish = (error, result) => {
        clearTimeout(timeout);
        instance.terminate();
        if (error) reject(error);
        else resolve(result);
      };
      const timeout = setTimeout(() => finish(new Error('Offline DICOM analysis timed out')), 120000);
      instance.onerror = error => finish(new Error(error.message));
      instance.onmessage = ({ data }) => {
        if (data.type === 'error') finish(new Error(JSON.stringify(data.error)));
        if (data.id === 'offline-python' && data.type === 'success') {
          instance.postMessage({ id: 'offline-analysis', type: 'analyzeFiles', payload: {
            fileNames: files.map(file => file.name),
            fileContents: files.map(file => new Uint8Array(file.bytes).buffer),
          } });
        }
        if (data.id === 'offline-analysis' && data.type === 'success') finish(null, data.payload);
      };
      instance.postMessage({ id: 'offline-python', type: 'initialize' });
    }), { worker, files });
    assert.ok(Array.isArray(acquisitions) && acquisitions.length > 0, 'DICOM analysis must identify the synthetic acquisition');
    assert.equal(acquisitions.length, 1);
    const acquisition = acquisitions[0];
    assert.equal(acquisition.totalFiles, 4);
    assert.equal(acquisition.sliceCount, 4);
    assert.equal(acquisition.seriesDescription, 'test_scan_1');
    assert.equal(acquisition.acquisitionFields.find(field => field.keyword === 'RepetitionTime')?.value, 2000);
    return { acquisitions: acquisitions.length, files: acquisition.totalFiles, slices: acquisition.sliceCount };
  }
  if (['synthsr', 'synthseg'].includes(id)) {
    await page.locator('#imageInput').setInputFiles(fixture);
    await expect(page.locator('#processButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#processButton').click();
    const selector = id === 'synthseg' ? '#resultList button:has-text("Download") >> nth=0' : '#saveBtn';
    await expect(page.locator(selector)).toBeEnabled({ timeout: 600000 });
    return nifti(await download(selector));
  }
  if (id === 'niimath') {
    await expect(page.locator('#niftiInput')).toBeEnabled({ timeout: 60000 });
    const releaseUpload = await page.evaluateHandle(() => {
      const original = File.prototype.arrayBuffer;
      let release;
      const pending = new Promise(resolve => { release = resolve; });
      File.prototype.arrayBuffer = async function () {
        await pending;
        return original.call(this);
      };
      return () => {
        File.prototype.arrayBuffer = original;
        release();
      };
    });
    try {
      await page.locator('#niftiInput').setInputFiles(fixture);
      await expect(page.locator('#processButton')).toBeDisabled();
      await expect(page.locator('#niftiInput')).toBeDisabled();
      await expect(page.locator('#moreCommands')).toBeDisabled();
      await expect(page.locator('#saveButton')).toBeDisabled();
    } finally {
      await releaseUpload.evaluate(release => release());
      await releaseUpload.dispose();
    }
    await page.locator('#command').fill('-add 1');
    await expect(page.locator('#processButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#processButton').click();
    await expect(page.locator('#outputSection')).toHaveAttribute('open', '', { timeout: 60000 });
    await expect(page.locator('#saveButton')).toBeVisible({ timeout: 60000 });
    const result = await download('#saveButton');
    return { ...nifti(result), ...verifyNiftiOffset(await readFile(fixture), result.bytes, 1) };
  }
  if (id === 'easy-mp2rage') {
    const bytes = createSyntheticMuscleMapNifti();
    await page.locator('#taskSel').selectOption('denoise');
    await page.locator('#file').setInputFiles(['uni', 'inv1', 'inv2'].map(name => ({ name: `scan_${name}.nii`, mimeType: 'application/octet-stream', buffer: bytes })));
    await page.locator('#run').click();
    await expect(page.locator('#downloads a').first()).toBeVisible({ timeout: 60000 });
    const result = await download('#downloads a >> nth=0');
    assert.equal(result.bytes.readUInt16LE(0), 0x4b50);
    return { filename: result.filename, bytes: result.bytes.length };
  }
  if (id === 'surfannotate') {
    await page.locator('#surfaceInput').setInputFiles({ name: 'tetrahedron.obj', mimeType: 'text/plain', buffer: Buffer.from('v 0 0 0\nv 10 0 0\nv 0 10 0\nv 0 0 10\nf 1 3 2\nf 1 2 4\nf 2 3 4\nf 3 1 4\n') });
    await expect(page.locator('#overlayInput')).toBeEnabled({ timeout: 60000 });
    await expect(page.locator('#surfaceList')).toContainText('tetrahedron.obj');
    await page.evaluate(() => {
      const { session } = window.__surfannotate;
      for (const vertex of [0, 1, 2]) session.addClick(vertex);
      session.closePath();
      window.__surfannotateUi.runFill(3);
    });
    await expect(page.locator('#exportLabel')).toBeDisabled();
    await page.locator('#roiPanel').evaluate(panel => { panel.open = true; });
    await page.locator('#saveRoi').click();
    await expect(page.locator('#roiList li')).toHaveCount(1);
    const result = await download('#exportLabel');
    const lines = result.bytes.toString('utf8').trim().split('\n');
    assert.equal(Number(lines[1]), 1, 'The ROI must contain the vertex inside the boundary');
    assert.equal(Number(lines[2].trim().split(/\s+/)[0]), 3);
    return { loadedSurface: 'tetrahedron.obj', filename: result.filename, vertices: Number(lines[1]) };
  }
  if (id === 'qsmbly') {
    const fixture = value => Array.from(syntheticNifti({
      dims: [16, 16, 16],
      spacing: [1, 1, 1],
      value: () => value,
      gzip: false,
    }));
    const result = await page.evaluate(async ({ phase, magnitude, mask }) => {
      const qsm = await import(new URL('wasm/qsm_wasm.js', location.href).href);
      const { createVolumeStore, engineConfigJson, engineSidecars } = await import(new URL('js/worker/EngineRelay.js', location.href).href);
      const { PIPELINE_DEFAULTS } = await import(new URL('js/app/config.js', location.href).href);
      await qsm.default();
      const volumes = createVolumeStore();
      volumes.put('AcquiredPhase(1)', { nifti: new Uint8Array(phase) });
      volumes.put('AcquiredMagnitude(1)', { nifti: new Uint8Array(magnitude) });
      const echoes = engineSidecars([20], 3).map(sidecar => ({ sidecar }));
      const engine = new qsm.Engine(volumes, JSON.stringify({ echoes }), 'offline-swi');
      try {
        engine.supplyMask(new Uint8Array(mask), 'offline supplied mask');
        const config = engineConfigJson(PIPELINE_DEFAULTS, {
          suppliedMask: true,
          outputs: { qsm: false, swi: true },
        });
        engine.run(config, { stage() {}, progress() {}, log() {}, output() {} });
        const values = volumes.get('Swi');
        if (!(values instanceof Float32Array)) throw new Error('SWI output is missing');
        return { voxels: values.length, min: Math.min(...values), max: Math.max(...values) };
      } finally {
        engine.free();
      }
    }, { phase: fixture(0), magnitude: fixture(100), mask: fixture(1) });
    assert.equal(result.voxels, 4096);
    // Current CLEAR-SWI defaults sensitivity-correct a constant magnitude to one,
    // softplus scales it to 0.5, and zero phase gives (1 + tanh(1)) / 2.
    const expected = Math.fround(0.25 * (1 + Math.tanh(1)));
    assert.equal(result.min, expected);
    assert.equal(result.max, expected);
    return result;
  }
  if (id === 'mri2vid') {
    await page.locator('#pickFiles').setInputFiles(fixture);
    await expect(page.locator('#generate')).toBeEnabled({ timeout: 60000 });
    await page.locator('#generate').click();
    await expect(page.locator('#downloadLink')).toBeVisible({ timeout: 120000 });
    const result = await download('#downloadLink');
    assert.ok(result.bytes.length > 1000);
    return { filename: result.filename, bytes: result.bytes.length };
  }
  if (id === 'zarro') {
    const folder = await mkdtemp(join(tmpdir(), 'offline-zarr-'));
    try {
      await mkdir(join(folder, '0'));
      await writeFile(join(folder, '.zgroup'), JSON.stringify({ zarr_format: 2 }));
      await writeFile(join(folder, '.zattrs'), JSON.stringify({ multiscales: [{ version: '0.4', axes: ['z', 'y', 'x'].map(name => ({ name, type: 'space', unit: 'micrometer' })), datasets: [{ path: '0', coordinateTransformations: [{ type: 'scale', scale: [1, 1, 1] }] }] }] }));
      await writeFile(join(folder, '0/.zarray'), JSON.stringify({ zarr_format: 2, shape: [16, 16, 16], chunks: [16, 16, 16], dtype: '<u2', compressor: null, fill_value: 0, order: 'C', filters: null }));
      const bytes = Buffer.alloc(8192);
      for (let i = 0; i < 4096; i++) bytes.writeUInt16LE(i, i * 2);
      await writeFile(join(folder, '0/0.0.0'), bytes);
      const url = await desktop.evaluate(async (_electron, folder) => globalThis.neurodeskOffline.mountDirectory(folder), folder);
      await page.goto(`${new URL(page.url()).origin}/zarro/?source=custom&url=${encodeURIComponent(url)}`);
      await page.locator('#toolsPanel').evaluate(panel => { panel.open = true; });
      await expect(page.locator('#downloadNifti')).toBeEnabled({ timeout: 120000 });
      return nifti(await download('#downloadNifti'));
    } finally { await rm(folder, { recursive: true, force: true }); }
  }
  if (id === 'calmar') {
    await page.locator('#structuralFileInput').setInputFiles(fixture);
    await expect(page.locator('#runBrainExtractionButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#runBrainExtractionButton').evaluate(button => button.click());
    await expect(page.locator('#downloadBrainMaskButton')).toBeEnabled({ timeout: 600000 });
    await page.locator('#downloadBrainMaskButton').evaluate(button => { for (let parent = button.parentElement; parent; parent = parent.parentElement) if (parent.tagName === 'DETAILS') parent.open = true; });
    return nifti(await download('#downloadBrainMaskButton'));
  }
  if (id === 'deface') {
    await expect(page.locator('#applyBtn')).toBeEnabled({ timeout: 120000 });
    await page.locator('#applyBtn').click();
    await expect(page.locator('#saveBtn')).toBeEnabled({ timeout: 300000 });
    await page.locator('#outputSection').evaluate(section => { section.open = true; });
    return nifti(await download('#saveBtn'));
  }
  if (id === 'browserqc') {
    await page.locator('#niftiInput').setInputFiles(fixture);
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 120000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#saveBtn')).toBeEnabled({ timeout: 600000 });
    await page.locator('#resultsSection').evaluate(section => { section.open = true; });
    const result = await download('#saveBtn');
    assert.ok(result.bytes.length > 50);
    return { filename: result.filename, bytes: result.bytes.length };
  }
  if (id === 'brain2print') {
    await expect(page.locator('#segmentButton')).toBeEnabled({ timeout: 120000 });
    await page.locator('#segmentButton').click();
    await expect(page.locator('#meshButton')).toBeEnabled({ timeout: 600000 });
    await page.locator('#meshButton').click();
    await expect(page.locator('#statusText')).toContainText('closed manifold', { timeout: 300000 });
    const result = await download('#downloadButton');
    const triangles = result.bytes.readUInt32LE(80);
    assert.equal(result.bytes.length, 84 + 50 * triangles);
    assert.ok(triangles > 0);
    return { filename: result.filename, triangles };
  }
  if (id === 'dwi2trx') {
    await expect(page.locator('#maskFitBtn')).toBeEnabled({ timeout: 120000 });
    await page.locator('#maskFitBtn').click();
    await expect(page.locator('#saveMapsBtn')).toBeEnabled({ timeout: 600000 });
    const result = await download('#saveMapsBtn');
    await page.locator('#trackingSection').evaluate(section => { section.open = true; });
    await page.locator('#trackBtn').click();
    await expect(page.locator('#saveBtn')).toBeEnabled({ timeout: 300000 });
    const tractogram = await download('#saveBtn');
    assert.equal(tractogram.bytes.readUInt16LE(0), 0x4b50, 'TRX must be a ZIP archive');
    return { filename: result.filename, bytes: result.bytes.length, tractogram: tractogram.filename, tractogramBytes: tractogram.bytes.length };
  }
  if (id === 'syncro') {
    const manifest = JSON.parse(await readFile(join(resources, 'manifest.json')));
    const examples = JSON.parse(await readFile(join(root, 'apps/syncro/examples.json')));
    const primary = examples[0].files.find(file => file.role === 'moving');
    const asset = manifest.assets[primary.url];
    assert.ok(asset, 'The pinned SYNcro T1 example must be packaged');
    await page.locator('#movingInput').setInputFiles({ name: primary.name, mimeType: 'application/gzip', buffer: await readFile(join(resources, asset.path)) });
    await page.locator('#settingsSection').evaluate(section => { section.open = true; });
    await page.locator('#synthsrBackend').selectOption('wasm');
    await page.locator('#mindgrabBackend').selectOption('cpu');
    await page.locator('#normalization').selectOption('greedy');
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#download')).toBeEnabled({ timeout: Number(process.env.SYNCRO_AUTOMATION_TIMEOUT_MS || 1_800_000) });
    const result = await download('#download');
    assert.equal(result.bytes.readUInt16LE(0), 0x4b50);
    return { filename: result.filename, bytes: result.bytes.length };
  }
  if (id === 'topofit') {
    await page.locator('#imageInput').setInputFiles(fixture);
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#runButton').click();
    const selector = '#resultList button:has-text("Download") >> nth=0';
    await expect(page.locator(selector)).toBeEnabled({ timeout: 900000 });
    const result = await download(selector);
    return { filename: result.filename, bytes: result.bytes.length };
  }
  if (id === 'disconnectome') {
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 120000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#saveButton')).toBeEnabled({ timeout: 300000 });
    const result = await download('#saveButton');
    const [header, row] = result.bytes.toString('utf8').trim().split('\n').map(line => line.split('\t'));
    // wM2017 on the default ENIGMA atlas: 65 bundles, 31 damaged (examples.json expectedResult).
    assert.equal(header.length, 66);
    assert.equal(row.slice(1).filter(value => Number(value) > 0).length, 31);
    return { filename: result.filename, damaged: 31 };
  }
  if (id === 'dicomview') {
    await expect(page.locator('#statusText')).toHaveText('Series 5: anat-T1w · 1 image', { timeout: 120000 });
    const image = nifti(await download('#seriesList .nd-volume-toggle:has-text("5 · anat-T1w") button:has-text("Download")'));
    // dicompare runs on the bundled Pyodide and wheels, with no network.
    await page.locator('#protocolSection').evaluate(section => { section.open = true; });
    await page.locator('#protocolButton').click();
    await expect(page.locator('#statusText')).toHaveText('5 acquisitions summarised', { timeout: 600000 });
    const t1w = page.locator('#protocolSummary table', { hasText: 'acq-anat-t1w · 192 files' });
    await expect(t1w.locator('tr', { hasText: 'EchoTime' }).locator('th, td')).toHaveText(['EchoTime', '2.32']);
    // The receiving app is on the same origin only in the suite.
    return { image, handoff: resources ? await verifyLesionHandoff(page, image.filename) : null };
  }
  if (id === 'degibbs') {
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('Ringing removed', { timeout: 600000 });
    const image = nifti(await download('#resultList .nd-volume-toggle:nth-child(1) .nd-download-btn'));
    assert.equal(image.filename, 'sub-107_dir-AP_desc-degibbs_dwi.nii.gz');
    return image;
  }
  if (id === 'sdc') {
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('Field estimated', { timeout: 600000 });
    const field = nifti(await download('#resultList .nd-volume-toggle:nth-child(1) .nd-download-btn'));
    assert.equal(field.filename, 'sub-01_dir-AP_fieldmap.nii.gz');
    return field;
  }
  if (id === 'dwicorrect') {
    // One iteration keeps the 36-volume example short; the output is still the corrected series.
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 120000 });
    await page.locator('#advancedSettings').evaluate(section => { section.open = true; });
    await page.locator('#iterations').fill('1');
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('Corrected in', { timeout: 900000 });
    const image = nifti(await download('#resultList .nd-volume-toggle:has-text("Corrected series") .nd-download-btn'));
    assert.equal(image.filename, 'sub-001_ses-001_acq-S3P1_dir-AP_desc-preproc_dwi.nii.gz');
    return image;
  }
  if (id === 'n4') {
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toHaveText('Bias field corrected', { timeout: 600000 });
    const image = nifti(await download('#resultList .nd-volume-toggle:has-text("Corrected image") .nd-download-btn'));
    assert.equal(image.filename, 'dwi_desc-n4.nii.gz');
    return image;
  }
  if (id === 'dwidenoise') {
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toHaveText('Denoised 137 volumes', { timeout: 600000 });
    const image = nifti(await download('#resultList .nd-volume-toggle:nth-child(1) .nd-download-btn'));
    assert.equal(image.filename, 'sub-01_dir-AP_desc-denoised_dwi.nii.gz');
    return image;
  }
  if (id === 'hmc') {
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 120000 });
    await page.locator('#method').selectOption('trivial');
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toHaveText('Head motion corrected', { timeout: 900000 });
    const image = nifti(await download('#resultList .nd-volume-toggle:has-text("Corrected diffusion image") .nd-download-btn'));
    assert.equal(image.filename, 'sub-01_dir-AP_desc-hmc_dwi.nii.gz');
    return image;
  }
  if (id === 'noddi') {
    // The ds005134 slab fits the tensor and NODDI (11 maps); FA is the first result row.
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('· 11 maps', { timeout: 600000 });
    const fa = nifti(await download('#resultList .nd-volume-toggle:nth-child(1) .nd-download-btn'));
    assert.equal(fa.filename, 'sub-01_dir-AP_desc-slab_model-tensor_param-fa_dwimap.nii.gz');
    return fa;
  }
  if (id === 'carotid-flow') {
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#saveButton')).toBeEnabled({ timeout: 60000 });
    const result = await download('#saveButton');
    const rows = result.bytes.toString('utf8').trim().split('\n');
    // The example's 28 cardiac frames; mean flow as examples.json's expectedResult states.
    assert.equal(rows[0], 'frame,left_velocity_cm_s,left_flow_ml_min,right_velocity_cm_s,right_flow_ml_min');
    assert.equal(rows.length, 29);
    const flow = column => rows.slice(1).reduce((sum, row) => sum + Number(row.split(',')[column]), 0) / 28;
    assert.equal(Math.round(flow(2)), 231);
    assert.equal(Math.round(flow(4)), 211);
    return { filename: result.filename, frames: rows.length - 1 };
  }
  if (id === 'white-matter-lesions') {
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 60000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toHaveText(/^Segmentation complete · \d+ lesions/, { timeout: 1200000 });
    const mask = await download('#resultList .nd-volume-toggle:nth-child(2) .nd-download-btn');
    const table = await download('#resultList .nd-volume-toggle:nth-child(4) .nd-download-btn');
    const rows = table.bytes.toString('utf8').trim().split('\n');
    assert.equal(rows[0], 'lesion\tvoxels\tvolume_ml\tx_mm\ty_mm\tz_mm');
    // The MSLesSeg P57 example has dozens of periventricular and deep lesions.
    assert.ok(rows.length > 10, `expected lesions, found ${rows.length - 1}`);
    return { mask: nifti(mask), lesions: rows.length - 1 };
  }
  if (id === 'fastprep') {
    // The whole pipeline on the pinned example; the zip holds every derivative and both report pages.
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 120000 });
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('fastprep finished', { timeout: 1800000 });
    const result = await download('#resultList button:has-text("Download") >> nth=0');
    assert.equal(result.bytes.readUInt32LE(0), 0x04034b50, 'results must be a ZIP archive');
    for (const name of ['fastprep/sub-01.html', 'fastprep/sub-01_task-motor.html',
      'fastprep/sub-01/func/sub-01_task-motor_space-MNI152NLin2009cAsym_desc-preproc_bold.nii.gz']) {
      assert.ok(result.bytes.includes(name), `results lack ${name}`);
    }
    return { filename: result.filename, bytes: result.bytes.length };
  }
  if (id === 'lcmodel') {
    // Philips PRESS example: FID-A preprocessing, then LCModel with the shaped-pulse TE 35 ms basis set.
    await expect(page.locator('#runButton')).toBeEnabled({ timeout: 120000 });
    await expect(page.locator('#basisSelect')).toHaveValue('press-3t-te35-shaped');
    await page.locator('#runButton').click();
    await expect(page.locator('#statusText')).toContainText('Fit done', { timeout: 300000 });
    const result = await download('#resultList .nd-volume-toggle:first-child .nd-download-btn');
    const rows = result.bytes.toString('utf8').trim().split('\n');
    assert.equal(rows[0], 'Metabolite,Concentration,SD (%),/Cr+PCr');
    const naa = Number(rows.find(row => row.startsWith('NAA,')).split(',')[1]);
    assert.ok(naa > 5 && naa < 12, `NAA ${naa} mM`);
    return { filename: result.filename, naa };
  }
  if (appWorkflows.includes(id)) {
    const { verifyOffline } = await import(pathToFileURL(join(appRoot, id, 'test/offline.mjs')).href);
    return verifyOffline(page, { fixture, download });
  }
  throw new Error(`No offline workflow test registered for ${id}`);
}
