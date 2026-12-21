// The data each app's browser suite needs to run its data-gated tests, and the
// environment that enables them. Every file is pinned: examples by the offline
// asset lock, models and goldens by their manifests. Apps whose tests need a
// hardware GPU (ci.hardware_gpu) are provisioned on the macOS runner; the rest
// on Linux. A hardware-GPU app's optional `cpu` provisioner is the subset of its
// tests that a CPU-only browser can finish; Linux runs that subset with `--cpu`.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { fetchPinnedExample } from '../desktop/scientific-evidence.mjs';
import { cropTrackingDwi } from '../../test-utils/dwi-tracking-crop.mjs';
import { fetchBytesWithRetry } from '../../packages/components/src/net/fetchWithRetry.js';

const root = fileURLToPath(new URL('../../', import.meta.url));

// Progress goes to stderr so callers can keep stdout for KEY=VALUE lines.
const run = (command, args) => execFileSync(command, args, { cwd: root, stdio: ['ignore', process.stderr, 'inherit'] });
const exampleFiles = async (cache, ...args) => (await fetchPinnedExample(...args, cache)).map(({ path }) => path);

// Downloads url to path unless a copy with this size and SHA-256 is already there.
async function fetchChecked(url, path, { bytes, sha256 }) {
  const matches = (data) => data.length === bytes && createHash('sha256').update(data).digest('hex') === sha256;
  if (matches(await readFile(path).catch(() => Buffer.alloc(0)))) return;
  console.error(`Downloading ${url}`);
  const data = Buffer.from(await fetchBytesWithRetry(url, { signal: AbortSignal.timeout(1_200_000) }, { retryTransient: true, retries: 3 }));
  if (!matches(data)) throw new Error(`${url} does not match its pinned size and SHA-256`);
  await writeFile(`${path}.partial`, data);
  await rename(`${path}.partial`, path);
}

function synthsrModels() {
  run('python3', ['exes/synthsr/scripts/fetch_model.py']);
  return join(root, 'exes/synthsr/models');
}

async function sdcExample(cache) {
  const directory = join(cache, 'sdc-example');
  await mkdir(directory, { recursive: true });
  const examples = JSON.parse(await readFile(join(root, 'apps/sdc/examples.json'), 'utf8'));
  for (const file of examples.flatMap(example => example.files)) {
    await fetchChecked(file.url, join(directory, file.name), file);
  }
  const native = JSON.parse(await readFile(join(root, 'apps/sdc/e2e/native-reference.json'), 'utf8'));
  await fetchChecked(native.url, join(directory, new URL(native.url).pathname.split('/').pop()), native);
  return { SDC_EXAMPLE_DIR: directory };
}

// Apps that fetch their own pinned data once a flag is set.
const flag = (name) => ({ env: [name], provision: async () => ({ [name]: '1' }) });

export const provisioners = {
  histo2mri: {
    env: ['HISTO2MRI_CLEAN_FIXTURES', 'HISTO2MRI_GPU_FIXTURES'],
    provision: async (cache) => {
      const manifest = JSON.parse(await readFile(join(root, 'apps/histo2mri/e2e/nextbrain-reference.json'), 'utf8'));
      const directory = join(cache, 'histo2mri-nextbrain');
      const full = process.env.HISTO2MRI_FULL_WEBGPU === '1';
      const prefix = full ? '' : 'crop/';
      const names = [
        'sub-NBEX919_sample-P2306_stain-HE_desc-clean_BF.tif',
        'sub-NBEX919_sample-P2306_stain-HE_desc-tissue_mask.tif',
        ...['raw_T1w.nii.gz', 'cpu_T1w.nii.gz', 'cpu_brain_mask.nii.gz'].map(name => prefix + name),
        ...(full ? ['cpu_registration_grid.npz'] : []),
      ];
      const assets = [...names.map(name => [name, manifest.fixtures[name]]), ...manifest.cleanInputs.map(asset => [asset.name, asset])];
      await Promise.all(assets.map(async ([name, asset]) => {
        const path = join(directory, name);
        await mkdir(join(path, '..'), { recursive: true });
        await fetchChecked(asset.url, path, asset);
      }));
      return { HISTO2MRI_CLEAN_FIXTURES: directory, HISTO2MRI_GPU_FIXTURES: directory };
    },
    cpu: {
      env: ['HISTO2MRI_CLEAN_FIXTURES'],
      provision: async (cache) => {
        const manifest = JSON.parse(await readFile(join(root, 'apps/histo2mri/e2e/nextbrain-reference.json'), 'utf8'));
        const directory = join(cache, 'histo2mri-nextbrain');
        const names = [
          'sub-NBEX919_sample-P2306_stain-HE_desc-clean_BF.tif',
          'sub-NBEX919_sample-P2306_stain-HE_desc-tissue_mask.tif',
        ];
        const assets = [...names.map(name => [name, manifest.fixtures[name]]), ...manifest.cleanInputs.map(asset => [asset.name, asset])];
        await Promise.all(assets.map(async ([name, asset]) => {
          const path = join(directory, name);
          await mkdir(join(path, '..'), { recursive: true });
          await fetchChecked(asset.url, path, asset);
        }));
        return { HISTO2MRI_CLEAN_FIXTURES: directory };
      },
    },
  },
  sdc: {
    env: ['SDC_EXAMPLE_DIR', 'SDC_WEBGPU_REFERENCE_DIR'],
    provision: async (cache) => {
      const example = await sdcExample(cache);
      const manifest = JSON.parse(await readFile(join(root, 'docs/architecture/dwi-reverse-pe-options/results.manifest.json'), 'utf8'));
      const directory = join(cache, 'sdc-webgpu-reference', manifest.revision);
      for (const path of ['prep/prep.json', 'prep/ap_mean.nii.gz', 'prep/pa_mean_reg.nii.gz', 'mask/b0_mask.nii.gz', 'pyhysco/field_hz.nii.gz', 'pyhysco-gpu/field_hz.nii.gz']) {
        const relative = `ds005134-sub-01/${path}`;
        const file = manifest.files.find(entry => entry.path === relative);
        if (!file) throw new Error(`Missing SDC hardware reference pin: ${relative}`);
        const target = join(directory, relative);
        await mkdir(join(target, '..'), { recursive: true });
        await fetchChecked(manifest.base + relative, target, file);
      }
      return { ...example, SDC_WEBGPU_REFERENCE_DIR: directory };
    },
    cpu: { env: ['SDC_EXAMPLE_DIR'], provision: sdcExample },
  },
  // Public enhanced Philips DWI and native dcm2niix references, pinned by commit
  // and checksum. No image data is committed to the source repository.
  dcm2niix: {
    env: ['DCM2NIIX_DWI_DIR'],
    provision: async (cache) => {
      const directory = join(cache, 'dcm2niix-dwi');
      await mkdir(directory, { recursive: true });
      const manifest = JSON.parse(await readFile(join(root, 'apps/dcm2niix/validation/dwi.manifest.json'), 'utf8'));
      for (const file of manifest.files) await fetchChecked(file.url, join(directory, file.name), file);
      await writeFile(join(directory, 'IM_0001.dcm'), gunzipSync(await readFile(join(directory, 'IM_0001.gz'))));
      return { DCM2NIIX_DWI_DIR: directory };
    },
  },
  // The browser reference registers the 1 mm example once, about 3 min on a 4-core runner.
  ants: { env: ['ANTS_LIVE_DATA', 'ANTS_BROWSER_REFERENCE'], provision: async () => ({ ANTS_LIVE_DATA: '1', ANTS_BROWSER_REFERENCE: 'check' }) },
  // The browser verifies the public manifest pins during delivery and fetches the
  // released inputs itself. The shared @heavy tier controls full reconstruction.
  simcortex: flag('SIMCORTEX_RELEASED_ASSETS'),
  'brain-extraction': flag('BRAIN_EXTRACTION_REAL_MODELS'),
  // The browser reference runs quality control of the pinned example with each of the four models
  // on the CPU backend, about 12 min on eight cores.
  browserqc: { env: ['BROWSERQC_BROWSER_REFERENCE'], provision: async () => ({ BROWSERQC_BROWSER_REFERENCE: 'check' }) },
  brainchop: { env: [], provision: async () => ({}) },
  brain2print: { env: [], provision: async () => ({}) },
  denoise: { env: [], provision: async () => ({}) },
  // Synthetic NIfTI/DICOM fixtures are generated in the suite; the worker verifies pinned models.
  seedseg: { env: [], provision: async () => ({}) },
  calmar: { env: ['CALMAR_AUTOMATION_IMAGE'], provision: async () => ({ CALMAR_AUTOMATION_IMAGE: 'example' }) },
  disconnectome: flag('DISCONNECTOME_LIVE_DATA'),
  // The full pipeline fetches the pinned example and template itself: about 2.5 min on an M-series GPU.
  fastprep: { env: [], provision: async () => ({}) },
  // The browser reference runs MindGrab on the CPU once, about 2 min and 3 GB.
  dwi2trx: {
    env: ['DWI2TRX_FIXTURE_DIR', 'DWI2TRX_BROWSER_REFERENCE', 'DWI2TRX_REAL_DWI_DIR'],
    provision: async (cache) => {
      await exampleFiles(cache, 'dwi2trx', 'dwi-gradients', ['image', 'bval', 'bvec']);
      const vendors = JSON.parse(await readFile(join(root, 'validation/dwi-vendors/sources.json'), 'utf8'));
      const { files } = vendors.cases.find(entry => entry.id === 'philips');
      const source = join(cache, 'dwi2trx-philips-source');
      const cropped = join(cache, 'dwi2trx-philips-crop');
      await mkdir(source, { recursive: true });
      await mkdir(cropped, { recursive: true });
      for (const role of ['image', 'bval', 'bvec']) {
        const file = files[role];
        await fetchChecked(file.url, join(source, file.name), file);
      }
      const crop = await cropTrackingDwi(await readFile(join(source, files.image.name)));
      await writeFile(join(cropped, 'dwi.nii'), crop.bytes);
      for (const role of ['bval', 'bvec']) await writeFile(join(cropped, `dwi.${role}`), await readFile(join(source, files[role].name)));
      await writeFile(join(cropped, 'crop.json'), JSON.stringify({
        source: files.image, origin: crop.origin, shape: crop.shape, frames: crop.frames,
        affine: crop.affine, resampled: false, representation: 'scaled float32',
        sha256: createHash('sha256').update(crop.bytes).digest('hex'),
      }, null, 2));
      return {
        DWI2TRX_FIXTURE_DIR: join(cache, 'dwi2trx'),
        DWI2TRX_BROWSER_REFERENCE: 'check',
        DWI2TRX_REAL_DWI_DIR: cropped,
      };
    },
  },
  // The browser reference registers the 1 mm example once, about 30 s.
  edgereg: { env: ['EDGEREG_BROWSER_REFERENCE'], provision: async () => ({ EDGEREG_BROWSER_REFERENCE: 'check' }) },
  // The browser reference registers the 1 mm example with all three presets, about 4 min.
  elastix: { env: ['ELASTIX_BROWSER_REFERENCE'], provision: async () => ({ ELASTIX_BROWSER_REFERENCE: 'check' }) },
  // Both presets on the CPU, about 35 min each; the reference needs exactly 4 threads, which
  // matches GitHub's Linux runners.
  fireants: { env: ['FIREANTS_BROWSER_REFERENCE'], provision: async () => ({ FIREANTS_BROWSER_REFERENCE: 'check' }) },
  greedy: flag('GREEDY_LIVE_DATA'),
  // HippUnfold e2e tests fetch and verify pinned example, template, and ONNX fold assets from Hugging Face / offline cache.
  hippunfold: { env: [], provision: async () => ({}) },
  // The browser reference fits all 14 cases of packages/lcmodel/validation/reference.mjs, about 5 min.
  lcmodel: { env: ['LCMODEL_E2E_LARGE', 'LCMODEL_BROWSER_REFERENCE'], provision: async () => ({ LCMODEL_E2E_LARGE: '1', LCMODEL_BROWSER_REFERENCE: 'check' }) },
  // MedSAM2 e2e tests fetch and verify their own pinned example and ONNX models in apps/medsam2/e2e/fixtures.mjs;
  // the macOS hardware-GPU job runs the PyTorch parity suite on Metal WebGPU (NEURODESK_HARDWARE_GPU=1).
  medsam2: { env: [], provision: async () => ({}) },
  nesvor: {
    env: ['NESVOR_MASK_FIXTURE_DIR'],
    provision: async (cache) => {
      // The MONAIfbs export and three central slices of the first pinned fetal stack.
      const directory = join(cache, 'nesvor', 'monaifbs');
      await mkdir(directory, { recursive: true });
      const manifest = JSON.parse(await readFile(join(root, 'packages/nesvor/src/masking/manifest.json'), 'utf8'));
      await fetchChecked(manifest.base_url + manifest.file, join(directory, manifest.file), manifest);
      const [fixture] = JSON.parse(await readFile(join(root, 'test/example-fixtures/nesvor.json'), 'utf8'));
      const file = fixture.files[0];
      const stack = join(directory, file.name);
      await fetchChecked(file.url, stack, file);
      run(process.execPath, ['packages/nesvor/src/masking/verify-stack.mjs', stack, directory, '--prepare']);
      return { NESVOR_MASK_FIXTURE_DIR: directory };
    },
  },
  // The browser reference runs the app's example (the pinned ds005577 slab, downloaded and
  // checksummed by packages/degibbs/validation/reference.mjs) through its degibbs automation, about 10 s.
  degibbs: { env: ['DEGIBBS_BROWSER_REFERENCE'], provision: async () => ({ DEGIBBS_BROWSER_REFERENCE: 'check' }) },
  // The browser reference runs the app's two examples through its denoise automation, about 10 s.
  dwidenoise: { env: ['DWIDENOISE_BROWSER_REFERENCE'], provision: async () => ({ DWIDENOISE_BROWSER_REFERENCE: 'check' }) },
  // The browser reference runs the app's 14 commands on both examples, about 3 min.
  niimath: { env: ['NIIMATH_BROWSER_REFERENCE'], provision: async () => ({ NIIMATH_BROWSER_REFERENCE: 'check' }) },
  // The XA60 example's 68 files, flat: dcm2niix groups by DICOM UID, not folder.
  reproin: {
    env: ['REPROIN_E2E_DICOM_DIR'],
    provision: async (cache) => {
      const directory = join(cache, 'reproin', 'xa60');
      await mkdir(directory, { recursive: true });
      const lock = JSON.parse(await readFile(join(root, 'registry/offline-assets.lock.json'), 'utf8'));
      const examples = JSON.parse(await readFile(join(root, 'apps/reproin/examples.json'), 'utf8'));
      for (const { url, name } of examples.find(({ id }) => id === 'xa60-reproin').files) {
        await fetchChecked(url, join(directory, name), lock.assets[url]);
      }
      return { REPROIN_E2E_DICOM_DIR: directory };
    },
  },
  // The browser reference runs the app's three examples, each after the command line's CPU MindGrab, about 4 min.
  n4: { env: ['N4_BROWSER_REFERENCE'], provision: async () => ({ N4_BROWSER_REFERENCE: 'check' }) },
  // The browser reference runs MindGrab on the CPU once and fits the example and the phantom, about 1 min.
  noddi: {
    env: ['NODDI_BROWSER_REFERENCE', 'NODDI_DMIPY_REFERENCE'],
    provision: async (cache) => {
      const directory = join(cache, 'noddi-dmipy');
      const manifest = JSON.parse(await readFile(join(root, 'exes/dwi/dmipy/validation/reference.manifest.json'), 'utf8'));
      for (const file of [...manifest.files, ...manifest.inputs]) {
        const path = join(directory, file.path);
        await mkdir(join(path, '..'), { recursive: true });
        await fetchChecked(file.url ?? manifest.base + file.path, path, file);
      }
      return { NODDI_BROWSER_REFERENCE: 'check', NODDI_DMIPY_REFERENCE: directory };
    },
  },
  syncro: {
    env: ['SYNCRO_SCIENTIFIC_TESTS', 'SYNCRO_AUTOMATION_IMAGE', 'SYNTHSR_MODEL'],
    provision: async (cache) => {
      const [image] = await exampleFiles(cache, 'syncro', 'trace-t1', ['moving']);
      return { SYNCRO_SCIENTIFIC_TESTS: '1', SYNCRO_AUTOMATION_IMAGE: image, SYNTHSR_MODEL: join(synthsrModels(), 'synthsr-v2.onnx') };
    },
    // The pinned T1 through WASM SynthSR, SynthStrip and Greedy needs no GPU (issue #211).
    cpu: {
      env: ['SYNCRO_AUTOMATION_IMAGE'],
      provision: async (cache) => {
        const [image] = await exampleFiles(cache, 'syncro', 'trace-t1', ['moving']);
        return { SYNCRO_AUTOMATION_IMAGE: image };
      },
    },
  },
  synthseg: {
    env: ['SYNTHSEG_E2E_FIXTURE', 'SYNTHSEG_ASSET_DIR', 'SYNTHSEG_REFERENCE_DIR'],
    provision: async (cache) => {
      const references = join(cache, 'synthseg');
      await mkdir(references, { recursive: true });
      run('make', ['-C', 'exes/synthseg', 'check-model', 'fetch-validation', `SYNTHSEG_REFERENCE_DIR=${references}`]);
      return { SYNTHSEG_E2E_FIXTURE: '1', SYNTHSEG_ASSET_DIR: join(root, 'exes/synthseg/models'), SYNTHSEG_REFERENCE_DIR: references };
    },
  },
  synthsr: {
    env: ['SYNTHSR_ASSET_DIR', 'SYNTHSR_FULL_INPUT', 'SYNTHSR_FULL_REFERENCE'],
    provision: async (cache) => {
      // The full-volume input behind the published validation was never released, so the
      // reference is the native CLI's CPU output on the pinned T1 example.
      const models = synthsrModels();
      const [input] = await exampleFiles(cache, 'synthsr', 't1-head', ['image']);
      const reference = join(cache, 'synthsr', 'T1_head-native-cpu.nii.gz');
      run('make', ['-C', 'exes/synthsr', 'build']);
      run(join(root, 'exes/synthsr/target/release/synthsr'), [input, reference, '--device', 'cpu', '--force', '--quiet']);
      return { SYNTHSR_ASSET_DIR: models, SYNTHSR_FULL_INPUT: input, SYNTHSR_FULL_REFERENCE: reference };
    },
  },
  topofit: {
    env: ['TOPOFIT_AUTOMATION_IMAGE'],
    provision: async (cache) => {
      const [image] = await exampleFiles(cache, 'topofit', 'openneuro-t1', ['image']);
      return { TOPOFIT_AUTOMATION_IMAGE: image };
    },
  },
};

// Gates no public data can open. Each needs a reason; the test suite rejects any
// other gate that no provisioner sets.
export const unpublished = {
  SCT_E2E_LESION_MS: 'SCT tutorial MS image has no redistribution licence; use a local sct_tutorial_data copy',
  CAROTID_FLOW_EXAMPLE: "the requesting lab's export, not licensed for release",
  TOPOFIT_SURFACE_REPLAY: 'OpenRecon validation surfaces, not licensed for release',
  SDC_SYNB0_SESSION_DIR: 'browser-vs-Node Synb0-DisCo parity gate (@slow) expects a locally prepared whole-brain DWI + T1w session with its Node reference_field.nii.gz and brain_mask.nii.gz',
};

// With `cpu`, only the app's CPU subset; for an app without one, nothing.
export async function provisionTestData(app, cache, { cpu = false } = {}) {
  const provisioner = cpu ? provisioners[app]?.cpu : provisioners[app];
  if (!provisioner) return {};
  const environment = await provisioner.provision(cache);
  const keys = Object.keys(environment).sort();
  if (keys.join() !== [...provisioner.env].sort().join()) {
    throw new Error(`${app}: provisioned ${keys.join(', ')} but declares ${provisioner.env.join(', ')}`);
  }
  return environment;
}
