import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
// ORT 1.29 telemetry otherwise creates a device ID/database outside result directories.
process.env.ORT_DISABLE_TELEMETRY = '1';
const ort = await import('onnxruntime-node');
import { getOrientationTransform } from '@neurodesk/webapp-components/volume';
import manifest from '../model.manifest.json' with { type: 'json' };
import assets from '../assets.lock.json' with { type: 'json' };
import packageJson from '../package.json' with { type: 'json' };
import { prepare, map, filterSummaryByMinCluster } from './pipeline.js';
import { decodeVolume, assertAtlasGrid } from './nifti.js';
import { segmentCandidate } from './segmentation.js';
import { runSynthStrip } from './brain-extraction.js';
import { prealignVolumes, registerVolumes, warpReviewedMask } from './alignment.js';
import { resampleAffine } from './resample.js';
import { orientFloat32, inverseOrient } from './volume-utils.js';
import { decodeFcPack } from './fc-weighted-sum.js';
import { writeNifti1 } from './nifti-writer.js';
import { serializeOverlapCsv } from './overlap-export.js';
import {
  CT_BRAIN_RANGE,
  CT_MODEL_WINDOW,
  ctModelInput,
  toHounsfield,
  trimBrainMaskByHounsfield,
  windowHounsfield,
} from './ct.js';

export const MODEL_ASSETS = assets;
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const buffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
export const defaultCacheDir = () =>
  process.env.NEURODESK_CALMAR_MODEL_DIR ||
  join(
    process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'neurodesk',
    'calmar',
    hash(JSON.stringify(assets)).slice(0, 16)
  );
const offlineDefault = () => process.env.NEURODESK_OFFLINE === '1';

export function validateOptions({
  atlas = 'schaefer400',
  threads = 4,
  threshold = 0.95,
  minCluster = 30,
} = {}) {
  if (!['schaefer400', 'yeo7'].includes(atlas))
    throw new Error('Atlas must be schaefer400 or yeo7.');
  if (!Number.isInteger(Number(threads)) || Number(threads) < 1)
    throw new Error('Threads must be a positive integer.');
  if (!Number.isFinite(Number(threshold)) || Number(threshold) < 0 || Number(threshold) > 1)
    throw new Error('Threshold must be a quantile between 0 and 1.');
  if (!Number.isInteger(Number(minCluster)) || Number(minCluster) < 0)
    throw new Error('Minimum cluster size must be a nonnegative integer.');
  return {
    atlas,
    threads: Number(threads),
    threshold: Number(threshold),
    minCluster: Number(minCluster),
  };
}

export async function loadAsset(
  asset,
  { cacheDir = defaultCacheDir(), offline = offlineDefault() } = {}
) {
  const path = join(cacheDir, asset.filename);
  let bytes;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!bytes) {
    if (offline)
      throw new Error(
        `Offline asset missing: ${asset.filename}. Run calmar download-models while online.`
      );
    const response = await fetch(asset.url);
    if (!response.ok) throw new Error(`Asset ${asset.filename}: HTTP ${response.status}.`);
    bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== asset.bytes || hash(bytes) !== asset.sha256)
      throw new Error(`Asset checksum failed: ${asset.filename}.`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { flag: 'wx' });
  }
  if (bytes.length !== asset.bytes || hash(bytes) !== asset.sha256)
    throw new Error(`Asset checksum failed: ${asset.filename}.`);
  return bytes;
}

export async function downloadModels(options = {}) {
  for (const asset of assets) await loadAsset(asset, options);
  return { directory: resolve(options.cacheDir || defaultCacheDir()), count: assets.length };
}

export async function assertNewOutput(output) {
  if (!output) throw new Error('An output directory is required.');
  try {
    if ((await readdir(output)).length)
      throw new Error('Output directory is not empty. Choose a new or empty directory.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

const getAsset = (id, options) => {
  const asset = assets.find((entry) => entry.id === id);
  if (!asset) throw new Error(`Unknown asset ${id}.`);
  return loadAsset(asset, options);
};

const writeVolume = (volume, description) =>
  Buffer.from(
    writeNifti1(volume.data, {
      dims: volume.dims,
      spacing: volume.spacing,
      affine: volume.affine.flat(),
      description,
    })
  );

// A CT lesion model is a file the caller names: an ONNX export and, beside it,
// a .json with the same name that says the model reads CT and how it was
// trained. The settings a model does not state are the ones CALMaR's own
// lesion model runs with.
export async function loadCtLesionModel(path) {
  if (!path)
    throw new Error(
      'CT needs --model FILE.onnx (for example calmar-ct-lesion-aisd.onnx with its .json, non-commercial research use): no CT model comes with the command line, and its T1 model does not read CT.'
    );
  const sidecarPath = path.replace(/\.onnx$/i, '') + '.json';
  let sidecar;
  try {
    sidecar = JSON.parse(await readFile(sidecarPath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`${sidecarPath}: ${error.message}`);
    throw new Error(`${sidecarPath} is missing: a CT lesion model comes with its description.`);
  }
  if (String(sidecar.inputModality).toUpperCase() !== 'CT')
    throw new Error(`${basename(path)} is not described as a CT model.`);
  const base = manifest.modelAssets.find((asset) => asset.id === 'lnm-stroke-lesion');
  const bytes = await readFile(path);
  const sha256 = hash(bytes);
  if (sidecar.checksum) {
    const expected = String(sidecar.checksum).replace(/^sha256:/i, '').toLowerCase();
    if (expected !== sha256) {
      throw new Error(`${basename(path)} checksum mismatch: expected ${expected}, got ${sha256} (does ${basename(sidecarPath)} describe a different weights file?)`);
    }
  }
  return {
    bytes,
    sha256,
    sidecar,
    entry: {
      id: sidecar.id || basename(path).replace(/\.onnx$/i, ''),
      patchSize: sidecar.patchSize || base.patchSize,
      probabilityThreshold: sidecar.probabilityThreshold ?? base.probabilityThreshold,
      minComponentSize: sidecar.minComponentSize ?? base.minComponentSize,
      overlap: sidecar.overlap ?? base.overlap,
      testTimeAugmentation: sidecar.testTimeAugmentation ?? base.testTimeAugmentation,
      preprocessing: { ...base.preprocessing, ...(sidecar.preprocessing || {}) },
    },
  };
}

// CT before any model sees it: Hounsfield units checked, the soft-tissue window
// for brain extraction, skull and air taken out of the brain mask by their
// units, then the same rigid alignment the T1 route uses.
async function ctWorkingVolume(volume, settings, options) {
  const { hu, evidence } = toHounsfield(volume.data);
  const windowed = { ...volume, data: windowHounsfield(hu, CT_MODEL_WINDOW) };
  const stripped = await extractBrain(windowed, settings, options);
  const trim = trimBrainMaskByHounsfield(stripped, hu, volume.dims, CT_BRAIN_RANGE);
  if (!trim.after) throw new Error('No brain was found in this CT.');
  const aligned = prealignVolumes(windowed, trim.mask, await loadAtlas('lnm-mni160', options));
  return {
    windowed,
    brainMask: trim.mask,
    aligned,
    record: {
      hounsfield: evidence.kind,
      offsetRemoved: evidence.offset,
      windowHu: [CT_MODEL_WINDOW.lo, CT_MODEL_WINDOW.hi],
      brainRangeHu: [CT_BRAIN_RANGE.lo, CT_BRAIN_RANGE.hi],
      brainMaskVoxels: { extracted: trim.before, kept: trim.after },
    },
  };
}

const gzVolume = (data, grid, description) =>
  gzipSync(
    Buffer.from(
      writeNifti1(data, {
        dims: grid.dims,
        spacing: [1, 1, 1],
        affine: grid.affine.flat(),
        description,
      })
    )
  );

// One training case for a CT lesion model: the CT, its brain mask and its
// labels on the grid `prepare --modality ct` gives the model, made by the same
// steps, so a model is trained on what the app will hand it.
//
// `protect` is an optional binary volume on the CT grid, such as an earlier
// model's candidate. Where it is set and the labels say nothing, the voxel gets
// label 4 (left out of training). A dataset that outlines only one kind of
// lesion would otherwise teach a model that everything else it marks is normal.
export async function prepareCtTrainingCase({ input, labels, output, protect, ...options }) {
  const settings = validateOptions(options);
  if (!input || !labels || !output)
    throw new Error('A CT, its label volume and an output directory are required.');
  const volume = decodeVolume(await readFile(input));
  const labelVolume = decodeVolume(await readFile(labels));
  // Voxels are copied across by index, so the same dimensions are not enough:
  // a flipped axis or a shifted origin would put them on other tissue.
  const onCtGrid = (other) =>
    other.dims.every((value, axis) => value === volume.dims[axis]) &&
    other.affine.every((row, axis) =>
      row.every((value, column) => Math.abs(value - volume.affine[axis][column]) <= 1e-3)
    );
  if (!onCtGrid(labelVolume)) throw new Error('The labels are not on the CT grid.');
  let protectedVoxels = 0;
  if (protect) {
    const guard = decodeVolume(await readFile(protect));
    if (!onCtGrid(guard)) throw new Error('The protection volume is not on the CT grid.');
    labelVolume.data = Uint8Array.from(labelVolume.data);
    for (let i = 0; i < guard.data.length; i++) {
      if (guard.data[i] > 0 && labelVolume.data[i] === 0) {
        labelVolume.data[i] = 4;
        protectedVoxels++;
      }
    }
  }
  const ct = await ctWorkingVolume(volume, settings, options);
  const { aligned } = ct;
  const alignedLabels = Uint8Array.from(
    resampleAffine(
      labelVolume.data,
      volume.dims,
      volume.affine,
      aligned.dims,
      aligned.samplingAffine,
      'nearest'
    ),
    Math.round
  );
  const voxelMl = (volume.spacing[0] * volume.spacing[1] * volume.spacing[2]) / 1000;
  const count = (data) => {
    const counts = {};
    for (const value of data) if (value) counts[value] = (counts[value] || 0) + 1;
    return counts;
  };
  const ml = (counts, size) =>
    Object.fromEntries(
      Object.entries(counts).map(([label, voxels]) => [label, Number((voxels * size).toFixed(2))])
    );
  await mkdir(output, { recursive: true });
  await writeFile(
    join(output, 'ct.nii.gz'),
    gzVolume(aligned.data, aligned, 'CT, 0 to 100 HU, CALMaR prealigned')
  );
  await writeFile(
    join(output, 'brain.nii.gz'),
    gzVolume(aligned.brainMask, aligned, 'Brain mask, CALMaR prealigned')
  );
  await writeFile(
    join(output, 'labels.nii.gz'),
    gzVolume(alignedLabels, aligned, 'Labels, CALMaR prealigned')
  );
  const record = {
    tool: 'calmar',
    version: packageJson.version,
    ...ct.record,
    dims: aligned.dims,
    brainMl: Number((aligned.brainMask.reduce((sum, value) => sum + value, 0) / 1000).toFixed(1)),
    labelMl: { native: ml(count(labelVolume.data), voxelMl), aligned: ml(count(alignedLabels), 0.001) },
    ...(protect ? { protectedMl: Number((protectedVoxels * voxelMl).toFixed(2)) } : {}),
    samplingAffine: aligned.samplingAffine,
  };
  await writeFile(join(output, 'case.json'), JSON.stringify(record, null, 1) + '\n');
  return record;
}

export async function prepareLesion({ input, output, modality = 't1', model: modelPath, ...options }) {
  const settings = validateOptions(options);
  if (!['t1', 'ct'].includes(modality)) throw new Error('Modality must be t1 or ct.');
  if (modality === 't1' && modelPath) throw new Error('--model goes with --modality ct.');
  const ctModel = modality === 'ct' ? await loadCtLesionModel(modelPath) : null;
  await assertNewOutput(output);
  if (!input)
    throw new Error(ctModel ? 'A head CT is required.' : 'A structural T1 image is required.');
  const volume = decodeVolume(await readFile(input));
  const reference = await loadAtlas('lnm-mni160', options);
  let aligned;
  const entry =
    ctModel?.entry ?? manifest.modelAssets.find((asset) => asset.id === 'lnm-stroke-lesion');
  const ct = ctModel ? await ctWorkingVolume(volume, settings, options) : null;
  const model = ctModel?.bytes ?? (await getAsset(entry.id, options));
  const session = await ort.InferenceSession.create(model, {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
    intraOpNumThreads: settings.threads,
    interOpNumThreads: 1,
  });
  let result;
  try {
    result = await prepare(volume, {
      extractBrain: (image) => (ct ? ct.brainMask : extractBrain(image, settings, options)),
      prealign: async (image, brain) => {
        aligned = ct ? ct.aligned : prealignVolumes(image, brain, reference);
        return {
          ...aligned,
          // A model trained on brain-masked CT says so in its description.
          data:
            ct && entry.preprocessing?.brainMasked
              ? ctModelInput(aligned.data, aligned.brainMask)
              : aligned.data,
          spacing: [1, 1, 1],
        };
      },
      segment: (image) =>
        segmentCandidate(image, entry, async (patch, dims) => {
          const tensor = new ort.Tensor('float32', patch, [1, 1, ...dims]);
          try {
            return (await session.run({ [session.inputNames[0]]: tensor }))[session.outputNames[0]]
              .data;
          } finally {
            tensor.dispose();
          }
        }),
      projectCandidate: (candidate) => ({
        ...volume,
        data: Uint8Array.from(
          resampleAffine(
            candidate.data,
            candidate.dims,
            aligned.samplingAffine,
            volume.dims,
            volume.affine,
            'nearest'
          ),
          (value) => (value > 0.5 ? 1 : 0)
        ),
      }),
    });
  } finally {
    await session.release();
  }
  const candidate = result.candidate;
  await mkdir(output, { recursive: true });
  await writeFile(
    join(output, 'candidate-lesion.nii'),
    writeVolume(candidate, 'CALMAR candidate; human review required')
  );
  const provenance = {
    tool: 'calmar',
    version: packageJson.version,
    requiresReview: true,
    inputSha256: hash(await readFile(input)),
    modality,
    ...(ct ? { ct: ct.record } : {}),
    models: [
      {
        id: 'lnm-synthstrip',
        checksum: manifest.modelAssets.find((asset) => asset.id === 'lnm-synthstrip').checksum,
      },
      ctModel
        ? {
            id: entry.id,
            checksum: `sha256:${ctModel.sha256}`,
            licence: ctModel.sidecar.licence,
            citations: ctModel.sidecar.citations,
            training: ctModel.sidecar.training,
          }
        : { id: entry.id, checksum: entry.checksum },
    ],
    segmentation: {
      paddingMode: entry.preprocessing?.paddingMode ?? 'multiple',
      overlap: entry.overlap,
      testTimeAugmentation: entry.testTimeAugmentation,
      threshold: entry.probabilityThreshold,
      minComponentSize: entry.minComponentSize,
    },
    grid: { dims: volume.dims, affine: volume.affine },
    nextStep: ct
      ? 'Review and edit the native-space candidate. calmar map does not take a CT as --structural yet: provide a reviewed mask on the selected atlas grid.'
      : 'Review and edit the native-space candidate. Run calmar map --reviewed with --structural for a native-space mask, or provide a reviewed mask on the selected atlas grid.',
  };
  await writeFile(join(output, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n');
  return provenance;
}

const atlasOptions = {
  yeo7: {
    id: 'yeo7',
    overlapAtlasAssetId: 'yeo7-2mm',
    connectomeAssetId: 'yeo7-fc-pack',
    weightSource: 'network',
  },
  schaefer400: {
    id: 'schaefer400',
    overlapAtlasAssetId: 'schaefer400-7n-2mm',
    connectomeAssetId: 'schaefer400-fc-pack-development-n155-4mm',
    weightSource: 'parcel',
  },
};

async function loadAtlas(id, options) {
  const entry = manifest.atlasAssets.find((asset) => asset.id === id);
  return {
    ...decodeVolume(await getAsset(id, options)),
    manifestEntry: entry,
    parcelLabels: entry.parcelLabels,
    networkLabels: entry.networkLabels,
  };
}

async function extractBrain(volume, settings, options) {
  const { perm, flip } = getOrientationTransform(volume.affine);
  const ras = orientFloat32(volume.data, volume.dims, perm, flip);
  const brain = await runSynthStrip({
    rasData: ras.data,
    rasDims: ras.dims,
    rasSpacing: perm.map((axis) => volume.spacing[axis]),
    modelArrayBuffer: buffer(await getAsset('lnm-synthstrip', options)),
    ort: {
      ...ort,
      InferenceSession: {
        create: (model, sessionOptions) =>
          ort.InferenceSession.create(model, {
            ...sessionOptions,
            intraOpNumThreads: settings.threads,
            interOpNumThreads: 1,
          }),
      },
    },
    executionProviders: ['cpu'],
    fast: true,
    dilate: false,
  });
  return inverseOrient(brain.mask, ras.dims, perm, flip, volume.dims);
}

async function reviewedMaskToAtlas(lesion, structural, atlas, settings, options) {
  const nativeBrain = await extractBrain(structural, settings, options);
  const reference = await loadAtlas('lnm-mni160', options);
  const aligned = prealignVolumes(structural, nativeBrain, reference);
  const alignedMask = Uint8Array.from(
    resampleAffine(
      lesion.data,
      lesion.dims,
      lesion.affine,
      aligned.dims,
      aligned.samplingAffine,
      'nearest'
    ),
    (value) => (value > 0.5 ? 1 : 0)
  );
  const entry = manifest.modelAssets.find((asset) => asset.id === 'lnm-synthmorph-mni');
  const session = await ort.InferenceSession.create(await getAsset(entry.id, options), {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
    intraOpNumThreads: settings.threads,
    interOpNumThreads: 1,
  });
  let displacement;
  try {
    displacement = await registerVolumes(
      aligned.data,
      aligned.brainMask,
      reference,
      entry.browserRuntime.inputDims,
      async (source, target, dims) => {
        const first = new ort.Tensor('float32', source, [1, ...dims, 1]);
        const second = new ort.Tensor('float32', target, [1, ...dims, 1]);
        try {
          const output = (
            await session.run({ [session.inputNames[0]]: first, [session.inputNames[1]]: second })
          )[session.outputNames[0]];
          return { data: output.data, dims: output.dims.slice(1, 4) };
        } finally {
          first.dispose();
          second.dispose();
        }
      }
    );
  } finally {
    await session.release();
  }
  const warped = warpReviewedMask(alignedMask, aligned.dims, displacement);
  return {
    ...atlas,
    data: Uint8Array.from(
      resampleAffine(warped, reference.dims, reference.affine, atlas.dims, atlas.affine, 'nearest'),
      (value) => (value > 0.5 ? 1 : 0)
    ),
  };
}

export async function mapLesion({ input, output, structural, reviewed = false, ...options }) {
  const settings = validateOptions(options);
  if (!reviewed) throw new Error('Review the lesion mask first and pass --reviewed explicitly.');
  await assertNewOutput(output);
  if (!input) throw new Error('An atlas-space lesion mask is required.');
  let lesion = decodeVolume(await readFile(input));
  if (lesion.data.some((value) => value !== 0 && value !== 1))
    throw new Error('The reviewed lesion must be a binary mask.');
  const structuralVolume = structural ? decodeVolume(await readFile(structural)) : null;
  if (structuralVolume) {
    assertAtlasGrid(
      lesion,
      structuralVolume,
      'Reviewed native lesion mask must match the --structural T1 dimensions and affine.'
    );
  }
  const atlasOption = atlasOptions[settings.atlas];
  const atlas = await loadAtlas(atlasOption.overlapAtlasAssetId, options);
  if (structural)
    lesion = await reviewedMaskToAtlas(
      lesion,
      structuralVolume,
      atlas,
      settings,
      options
    );
  const entry = manifest.connectomeAssets.find(
    (asset) => asset.id === atlasOption.connectomeAssetId
  );
  const result = await map(
    {
      lesion,
      atlas,
      atlasOption,
      reviewed,
      threshold: {
        mode: 'percentile',
        value: settings.threshold,
        symmetric: true,
        minClusterVoxels: settings.minCluster,
      },
    },
    {
      assertAtlasGrid,
      connectome: async (requestedLabels) => {
        const index = JSON.parse(await getAsset(entry.id + '-index', options));
        let pack;
        if (!entry.sharded)
          pack = decodeFcPack(buffer(await getAsset(entry.id, options)), {
            voxelOrder: entry.voxelOrder,
            ...index,
          });
        else {
          const tMaps = [];
          const channelLabels = {};
          for (const shard of index.shards) {
            const wanted = shard.channelLabels
              .map(String)
              .filter((label) => requestedLabels.includes(label));
            if (!wanted.length) continue;
            const asset = assets.find((asset) =>
              asset.filename.endsWith('/' + shard.filename.split('/').at(-1))
            );
            const decoded = decodeFcPack(buffer(await loadAsset(asset, options)), {
              ...index,
              ...shard,
              shape: [shard.channelLabels.length, ...index.shape.slice(1)],
              channelLabels: Object.fromEntries(
                shard.channelLabels.map((label) => [label, index.channelLabels[label]])
              ),
            });
            for (const label of wanted) {
              tMaps.push(decoded.tMaps[shard.channelLabels.map(String).indexOf(label)]);
              channelLabels[label] = index.channelLabels[label];
            }
          }
          pack = { tMaps, channelLabels };
        }
        return { pack, index, reference: await loadAtlas(entry.atlasAssetId, options) };
      },
    }
  );
  await mkdir(output, { recursive: true });
  const geometry = {
    dims: result.dims,
    affine: result.reference.affine,
    spacing: result.reference.spacing,
  };
  await writeFile(
    join(output, 'reviewed-lesion-atlas.nii'),
    writeVolume(
      { ...lesion, data: Uint8Array.from(lesion.data) },
      'CALMAR reviewed lesion on selected atlas grid'
    )
  );
  await writeFile(
    join(output, 'lnm-network-map.nii'),
    writeVolume({ ...geometry, data: result.data }, 'CALMAR FC weighted sum')
  );
  await writeFile(
    join(output, 'lnm-network-map-thresh.nii'),
    writeVolume(
      { ...geometry, data: result.threshold.mask },
      'CALMAR reviewed lesion network threshold'
    )
  );
  await writeFile(
    join(output, 'lnm-overlap.csv'),
    serializeOverlapCsv(filterSummaryByMinCluster(result.summary, settings.minCluster), {
      networkSizes: result.networkSizes,
    })
  );
  const provenance = {
    tool: 'calmar',
    version: packageJson.version,
    reviewed: true,
    inputSha256: hash(await readFile(input)),
    atlas: atlasOption.id,
    threshold: settings.threshold,
    minCluster: settings.minCluster,
    weights: Array.from(result.weights),
    assets: assets.map(({ filename, sha256 }) => ({ filename, sha256 })),
  };
  await writeFile(join(output, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n');
  return provenance;
}

export async function checkInstallation() {
  const model = Buffer.from(
    'CAc6NwoQCgF4EgF5IghJZGVudGl0eRIBZ1oPCgF4EgoKCAgBEgQKAggBYg8KAXkSCgoICAESBAoCCAFCAhAN',
    'base64'
  );
  const session = await ort.InferenceSession.create(model, {
    executionProviders: ['cpu'],
    intraOpNumThreads: 1,
  });
  try {
    const output = await session.run({ x: new ort.Tensor('float32', Float32Array.of(42), [1]) });
    if (output.y.data[0] !== 42) throw new Error('CPU runtime check failed.');
  } finally {
    await session.release();
  }
  return {
    tool: 'calmar',
    version: packageJson.version,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    onnxRuntime: ort.env.versions.node,
    models: await downloadModels({ offline: true }),
  };
}
