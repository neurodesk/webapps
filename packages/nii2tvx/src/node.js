import { mkdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { createModelCache, offlineByDefault } from '@neurodesk/node-drivers/models';
import { assertNewOutput, writeAtomically } from '@neurodesk/node-drivers/output-dir';
import manifest from '../disconnectome.manifest.json' with { type: 'json' };
import packageJson from '../package.json' with { type: 'json' };
import createModule from '../wasm/nii2tvx.mjs';
import { gridAdvice, isGridMismatch, lesionId, tableName } from './disconnectome.js';
import { gunzip, openAtlas, prepareLesionNifti, toTsv } from './index.js';

/** The query atlases, each with its pinned TVX asset, in the order the web app offers them. */
export const ATLASES = manifest.atlases.map((entry) => ({
  id: entry.id,
  label: entry.label,
  default: entry.default === true,
  asset: manifest.assets.find(({ filename }) => filename === entry.tvx),
}));

export const DEFAULT_ATLAS = ATLASES.find((atlas) => atlas.default);

const MODEL_CACHE = createModelCache({
  app: 'disconnectome',
  tool: 'disconnectome',
  envVar: 'NEURODESK_DISCONNECTOME_MODEL_DIR',
  revision: manifest.revision,
  baseUrl: manifest.base_url,
  offlineErrorMessage: (asset, cacheDir) =>
    `${asset.filename} is missing from the offline atlas directory ${cacheDir}. Run "disconnectome download-models" while online, or reinstall the complete release.`,
});

export const defaultCacheDir = () => MODEL_CACHE.defaultCacheDir();

export function findAtlas(id) {
  const atlas = ATLASES.find((entry) => entry.id === id);
  if (!atlas) throw new Error(`Unknown atlas "${id}". Choose ${ATLASES.map((entry) => entry.id).join(' or ')}.`);
  return atlas;
}

/** The atlas's TVX bytes, checked against the manifest's size and SHA-256 on every load. */
async function loadAtlasBytes(atlas, { cacheDir, offline, onProgress }) {
  return MODEL_CACHE.loadAsset(atlas.asset, {
    cacheDir,
    offline,
    onProgress,
    progressMessage: () => `Downloading the ${atlas.label} atlas…`,
  });
}

export async function downloadModels({ cacheDir = defaultCacheDir(), offline = offlineByDefault(), onProgress = () => {} } = {}) {
  for (const atlas of ATLASES) await loadAtlasBytes(atlas, { cacheDir, offline, onProgress });
  return { directory: resolve(cacheDir), count: ATLASES.length, revision: manifest.revision };
}

/** Instantiates the WebAssembly query core and, inside a portable archive, checks every atlas. */
export async function checkInstallation() {
  const module = await createModule({ printErr: () => {} });
  if (typeof module._tvx_open !== 'function') throw new Error('The nii2tvx WebAssembly module did not load.');
  const models = process.env.NEURODESK_DISCONNECTOME_MODEL_DIR ? await downloadModels({ offline: true }) : null;
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    disconnectome: packageJson.version,
    ...(models ? { models } : {}),
  };
}

/** One lesion against every bundle of an atlas. A lesion off the atlas grid is refused with the
 *  web app's advice, followed by the reason the C core gave. */
export async function scoreLesion(atlasBytes, lesion, onProgress = () => {}) {
  onProgress('Opening the tract atlas…');
  const atlas = await openAtlas(atlasBytes);
  const warnings = [];
  const notices = [];
  let thresholded = false;
  try {
    onProgress(`Scoring ${atlas.tracts.length} bundles…`);
    const fractions = await atlas.query(lesion, {
      onNotice: (info) => {
        if (info.thresholded) thresholded = true;
        for (const msg of info.warnings) {
          warnings.push(msg);
          onProgress(`Warning: ${msg}`);
        }
        for (const msg of info.notices) {
          notices.push(msg);
          onProgress(msg);
        }
      },
    });
    return { tracts: atlas.tracts, fractions, warnings, notices, thresholded };
  } catch (error) {
    if (!isGridMismatch(error)) throw error;
    throw new Error(`${gridAdvice(manifest.grid)}\n${error.message}`);
  } finally {
    atlas.close();
  }
}

/**
 * Score one lesion against every bundle of an atlas and write the web app's download: one TSV
 * row named after the lesion, in a file named after the lesion and the atlas.
 */
export async function analyze({
  input,
  output,
  atlas: atlasId = DEFAULT_ATLAS.id,
  cacheDir = defaultCacheDir(),
  offline = offlineByDefault(),
  onProgress = () => {},
} = {}) {
  if (!input || !output) throw new Error('A lesion mask and an output directory are required.');
  const atlas = findAtlas(atlasId);
  const destination = resolve(output);
  await assertNewOutput(destination);
  const lesion = await readFile(input);
  // Validate NIfTI header, dimensionality, and intensity type before downloading any atlas.
  prepareLesionNifti(await gunzip(lesion));
  const atlasBytes = await loadAtlasBytes(atlas, { cacheDir, offline, onProgress });
  const { tracts, fractions, warnings, thresholded } = await scoreLesion(atlasBytes, lesion, onProgress);
  const id = lesionId(basename(input));
  const name = tableName(id, atlas.id);
  const tsvNotes = thresholded ? warnings.filter((msg) => msg.includes('> 0.5')) : [];
  await mkdir(destination, { recursive: true });
  await writeAtomically(join(destination, name), toTsv(tracts, [{ id, fractions }], { notes: tsvNotes }));
  // As the app counts them: NaN is a bundle with no streamlines in the volume, not damage.
  const damaged = Array.from(fractions).filter((fraction) => fraction >= Number.EPSILON).length;
  return { output: destination, file: name, atlas: atlas.id, bundles: tracts.length, damaged, ...(warnings.length ? { warnings } : {}) };
}
