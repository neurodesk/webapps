// Shared map-set loader, vertex-wise HRF extractor, and Seed_Fine_Fit matrix builder
// for both the SamSrf web app and CLI. Imports WASM/nifti/lossless directly to avoid
// a module cycle with index.js.
import * as core from '../wasm/samsrf_wasm.js';
import { findNormalizedR2Name, findRawR2Name, hemisphereOf, isFitHrf } from './inputs.js';
import { readLossless } from './lossless.js';
import {
  decompressNifti,
  isNiftiName,
  parseNiftiHeader,
  readNiftiScalar,
  sameNiftiGrid,
  validateVolumeDescriptor,
  volumeDescriptor,
} from './nifti.js';

export const VERTEX_HRF_PARAMS = Object.freeze(['RLat', 'ULat', 'RDisp', 'UDisp', 'AmpRat']);
export const DEFAULT_HRF_SEEDS = Object.freeze([6, 16, 1, 1, 6]);

const KNOWN_SUFFIXES = [
  'noise_ceiling', 'noise ceiling',
  'suppression', 'eccentricity', 'normconst', 'exponent', 'baseline', 'surround',
  'centre', 'amprat', 'sigma1', 'sigma2', 'sigma', 'rdisp', 'udisp',
  'theta', 'kappa', 'delta', 'rlat', 'ulat', 'fwhm', 'beta',
  'nr^2', 'nr²', 'nr2', 'r^2', 'r²', 'r2',
  'pol', 'ecc', 'r/u', 'r_u', 'x0', 'y0', 'vx', 'mu',
];

const SUFFIX_TO_ROW = Object.freeze({
  pol: 'Polar',
  ecc: 'Eccentricity',
  eccentricity: 'Eccentricity',
  'r^2': 'R^2',
  'r²': 'R^2',
  r2: 'R^2',
  'nr^2': 'nR^2',
  'nr²': 'nR^2',
  nr2: 'nR^2',
  x0: 'x0',
  y0: 'y0',
  sigma: 'Sigma',
  fwhm: 'Fwhm',
  beta: 'Beta',
  baseline: 'Baseline',
  noise_ceiling: 'Noise Ceiling',
  'noise ceiling': 'Noise Ceiling',
  centre: 'Centre',
  surround: 'Surround',
  suppression: 'Suppression',
  vx: 'Vx',
  exponent: 'Exponent',
  rlat: 'RLat',
  ulat: 'ULat',
  rdisp: 'RDisp',
  udisp: 'UDisp',
  amprat: 'AmpRat',
  'r/u': 'AmpRat',
  r_u: 'AmpRat',
  sigma1: 'Sigma1',
  sigma2: 'Sigma2',
  theta: 'Theta',
  kappa: 'Kappa',
  mu: 'Mu',
  delta: 'Delta',
  normconst: 'NormConst',
});

const EXCLUDED_AUTO_SEED_ROWS = new Set([
  'r^2',
  'r²',
  'r2',
  'nr^2',
  'nr²',
  'nr2',
  'beta',
  'baseline',
  'polar',
  'eccentricity',
  'noise ceiling',
  'fwhm',
  'vx',
  'suppression',
]);

function baseName(path) {
  return String(path ?? '').split(/[\\/]/).pop();
}

function stripMapExtension(name) {
  const base = baseName(name);
  const lower = base.toLowerCase();
  if (lower.endsWith('.gii')) return base.slice(0, -4);
  if (lower.endsWith('.nii.gz')) return base.slice(0, -7);
  if (lower.endsWith('.nii')) return base.slice(0, -4);
  return null;
}

function suffixRowOf(name) {
  const stem = stripMapExtension(name)?.toLowerCase();
  if (!stem) return null;
  for (const suffix of KNOWN_SUFFIXES) {
    if (stem.endsWith(`_${suffix}`)) return SUFFIX_TO_ROW[suffix] ?? suffix;
  }
  return null;
}

function prefixOf(name) {
  const base = baseName(name);
  for (const tail of ['_lossless.bin', '_provenance.json', '_model.json']) {
    if (base.endsWith(tail)) return base.slice(0, -tail.length);
  }
  const stem = stripMapExtension(base);
  if (stem) {
    const lower = stem.toLowerCase();
    for (const suffix of KNOWN_SUFFIXES) {
      if (lower.endsWith(`_${suffix}`)) return stem.slice(0, -(suffix.length + 1));
    }
  }
  return null;
}

function bilateralStemOfPrefix(prefix) {
  const match = /^(lh|rh|bi)([._-])(.+)$/i.exec(prefix);
  if (!match) return null;
  return { side: match[1].toLowerCase(), stem: match[3] };
}

function bilateralPrefixStem(prefixes) {
  const parts = [...prefixes].map(bilateralStemOfPrefix);
  if (parts.some((part) => !part)) return null;
  const stems = new Set(parts.map((part) => part.stem.toLowerCase()));
  if (stems.size !== 1) return null;
  const sides = new Set(parts.map((part) => part.side));
  if (sides.has('lh') && sides.has('rh')) return parts[0].stem;
  if (sides.has('bi') && (sides.has('lh') || sides.has('rh'))) return parts[0].stem;
  return null;
}

function stripBilateralRowPrefix(fileName, sharedStem) {
  const base = stripMapExtension(fileName) ?? baseName(fileName).replace(/\.gii$/i, '');
  const withoutSide = base.replace(/^(?:lh|rh|bi)[._-]/i, '');
  if (sharedStem) {
    const normStem = sharedStem.replaceAll(' ', '_').toLowerCase();
    const normWithout = withoutSide.replaceAll(' ', '_').toLowerCase();
    if (normWithout.startsWith(`${normStem}_`) && withoutSide.length > sharedStem.length + 1) {
      return withoutSide.slice(sharedStem.length + 1);
    }
  }
  return withoutSide;
}

function isScalarGiftiArray(array) {
  const dims = array?.dims ?? [];
  if (array?.intent && /TIME_SERIES/i.test(String(array.intent))) return false;
  if (dims.length === 1) return true;
  if (dims.length === 2 && (dims[1] === 1 || dims[0] === 1)) return true;
  return dims.length === 0;
}

function validNvertLh(value, totalVertices = null) {
  if (!Number.isInteger(value) || value <= 0) return null;
  if (totalVertices !== null && value >= totalVertices) return null;
  return value;
}

function buildMapsView(values, vertices, data) {
  const maps = new Map();
  values.forEach((name, row) => {
    maps.set(name, data.subarray(row * vertices, (row + 1) * vertices));
  });
  return maps;
}

function lookupRow(maps, candidate) {
  if (maps.has(candidate)) return { name: candidate, data: maps.get(candidate) };
  const lower = candidate.toLowerCase();
  for (const [name, data] of maps.entries()) {
    if (name.toLowerCase() === lower) return { name, data };
  }
  return null;
}

/**
 * Reads a SamSrf map set from named byte entries (`{ name, bytes }[]`), accepting:
 * - a `_maps.zip` archive (requires `readers.unzip`),
 * - a `_lossless.bin` (with optional companion `_provenance.json` / `.gii` / `.nii`),
 * - loose scalar `.gii` maps (single hemisphere or paired bilateral `lh_*` + `rh_*`), or
 * - loose 3D `.nii` / `.nii.gz` maps.
 */
export async function readMapSet(entries, readers = {}) {
  if (!entries?.length) throw new Error('Choose a SamSrf results archive (.zip), _lossless.bin, or scalar map files (.gii / .nii).');
  const readGii = readers.readGifti ?? ((bytes) => core.readGifti(bytes));
  const readNii = readers.readNiftiScalar ?? readNiftiScalar;
  const readBin = readers.readLossless ?? readLossless;
  const decompress = readers.decompressNifti ?? decompressNifti;
  const unzip = readers.unzip ?? null;

  const expanded = [];
  const seenNames = new Set();
  const sources = entries.map((entry) => baseName(entry.name));
  const pushEntry = (name, bytes, source) => {
    const lower = name.toLowerCase();
    if (seenNames.has(lower)) {
      throw new Error(`Duplicate map file ${name}${source ? ` in ${source}` : ''}.`);
    }
    seenNames.add(lower);
    expanded.push({ name, bytes });
  };

  for (const entry of entries) {
    const base = baseName(entry.name);
    if (/\.zip$/i.test(base)) {
      if (typeof unzip !== 'function') {
        throw new Error(`${base}: reading .zip map archives requires an unzip function.`);
      }
      let archive;
      try {
        archive = unzip(entry.bytes);
      } catch (error) {
        throw new Error(`${base}: not a valid ZIP archive (${error.message}).`, { cause: error });
      }
      for (const [inner, bytes] of Object.entries(archive)) {
        if (!inner || inner.endsWith('/') || inner.startsWith('__MACOSX/') || baseName(inner).startsWith('._')) continue;
        pushEntry(baseName(inner), bytes, base);
      }
    } else {
      pushEntry(base, entry.bytes, null);
    }
  }
  if (!expanded.length) throw new Error('The map archive is empty.');

  let losslessEntry = null;
  let provenanceEntry = null;
  const giiEntries = [];
  const niiEntries = [];
  for (const entry of expanded) {
    if (entry.name.endsWith('_lossless.bin')) {
      if (losslessEntry) throw new Error(`Choose one lossless file: ${losslessEntry.name} and ${entry.name} conflict.`);
      losslessEntry = entry;
    } else if (entry.name.endsWith('_provenance.json')) {
      if (provenanceEntry) throw new Error(`Choose one provenance file: ${provenanceEntry.name} and ${entry.name} conflict.`);
      provenanceEntry = entry;
    } else if (entry.name.toLowerCase().endsWith('.gii')) {
      giiEntries.push(entry);
    } else if (isNiftiName(entry.name)) {
      niiEntries.push(entry);
    }
  }

  if (giiEntries.length && niiEntries.length) {
    throw new Error('Map set cannot mix surface GIfTI maps with volumetric NIfTI maps.');
  }
  if (!losslessEntry && !giiEntries.length && !niiEntries.length) {
    throw new Error('No SamSrf lossless file, GIfTI maps or NIfTI maps were found.');
  }

  let provenance = null;
  if (provenanceEntry) {
    try {
      provenance = JSON.parse(new TextDecoder().decode(provenanceEntry.bytes));
    } catch (error) {
      throw new Error(`${provenanceEntry.name}: not valid JSON (${error.message}).`, { cause: error });
    }
    if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) {
      throw new Error(`${provenanceEntry.name}: provenance must be a JSON object.`);
    }
  }

  let provenanceVolume = null;
  if (provenance?.volume != null) {
    provenanceVolume = validateVolumeDescriptor(provenance.volume);
  }

  const mapEntries = niiEntries.length ? niiEntries : giiEntries;
  const prefixes = new Set(
    [losslessEntry, provenanceEntry, ...mapEntries]
      .filter(Boolean)
      .map((entry) => prefixOf(entry.name))
      .filter(Boolean),
  );
  if (provenance?.prefix) prefixes.add(provenance.prefix);
  const normalizedPrefixes = new Set([...prefixes].map((p) => p.replaceAll(' ', '_')));
  const losslessSide = losslessEntry ? hemisphereOf(losslessEntry.name) : null;
  const allowBilateralPrefixes = !losslessEntry || losslessSide === 'bi' || provenance?.options?.hemisphere === 'bi';
  const bilateralStem = normalizedPrefixes.size > 1 && allowBilateralPrefixes ? bilateralPrefixStem(normalizedPrefixes) : null;
  if (normalizedPrefixes.size > 1 && !bilateralStem) {
    throw new Error(`Map set mixes multiple prefixes: ${[...prefixes].join(', ')}.`);
  }

  const label = provenance?.prefix
    ?? (losslessEntry && prefixOf(losslessEntry.name))
    ?? (bilateralStem ? `bi_${bilateralStem}` : null)
    ?? (mapEntries[0] && prefixOf(mapEntries[0].name))
    ?? stripMapExtension(sources[0])
    ?? sources[0];

  if (losslessEntry) {
    const merged = await readBin(losslessEntry.bytes);
    if (merged.volume && provenanceVolume && !sameNiftiGrid(merged.volume, provenanceVolume)) {
      throw new Error(`${losslessEntry.name}: volume grid does not match ${provenanceEntry.name}.`);
    }
    let volume = merged.volume ?? provenanceVolume;
    if (!volume && niiEntries.length) {
      const hdr = parseNiftiHeader(await decompress(niiEntries[0].bytes));
      volume = volumeDescriptor(hdr);
    }
    if (volume && volume.dims[0] * volume.dims[1] * volume.dims[2] !== merged.maps.vertices) {
      throw new Error(`Volume grid ${volume.dims.join('x')} does not match lossless voxel count (${merged.maps.vertices}).`);
    }
    let nvertLh = validNvertLh(provenance?.options?.nvertLh ?? null, merged.maps.vertices);
    if (!volume && !nvertLh && giiEntries.length) {
      const lhEntry = giiEntries.find((entry) => hemisphereOf(entry.name) === 'lh');
      const rhEntry = giiEntries.find((entry) => hemisphereOf(entry.name) === 'rh');
      if (lhEntry && rhEntry) {
        const [lhGii, rhGii] = await Promise.all([readGii(lhEntry.bytes), readGii(rhEntry.bytes)]);
        const lhCount = lhGii.arrays[0]?.data?.length ?? 0;
        const rhCount = rhGii.arrays[0]?.data?.length ?? 0;
        if (lhCount > 0 && rhCount > 0 && lhCount + rhCount === merged.maps.vertices) {
          nvertLh = lhCount;
        }
      }
    }
    const space = volume || provenance?.space === 'volume' || niiEntries.length || /^vol_/i.test(label) ? 'volume' : 'surface';
    const hemisphere = space === 'volume'
      ? 'vol'
      : (nvertLh ? 'bi' : (provenance?.options?.hemisphere ?? hemisphereOf(losslessEntry.name)));
    const values = [...merged.maps.values];
    const vertices = merged.maps.vertices;
    const data = Float64Array.from(merged.maps.data);
    const hasImaginary = Boolean(merged.imaginary && merged.imaginary.some((v) => v !== 0));
    return {
      label,
      space,
      hemisphere,
      nvertLh,
      vertices,
      values,
      data,
      maps: buildMapsView(values, vertices, data),
      volume,
      sources,
      hasImaginary,
      precision: 'float64',
    };
  }

  if (niiEntries.length) {
    const fileToRow = new Map(Object.entries(provenance?.mapFiles ?? {}).map(([row, file]) => [file, row]));
    const parsedRows = [];
    const seenRows = new Set();
    let firstHeader = null;
    let vertices = null;
    let volume = null;
    for (const entry of niiEntries) {
      const uncompressed = await decompress(entry.bytes);
      const { header, dims, data: rowData } = readNii(uncompressed);
      if (!firstHeader) {
        if (provenanceVolume && !sameNiftiGrid(header, provenanceVolume)) {
          throw new Error(`${entry.name}: volume grid (${dims.join('x')}) or affine does not match ${provenanceEntry.name}.`);
        }
        firstHeader = header;
        vertices = dims[0] * dims[1] * dims[2];
        volume = volumeDescriptor(header);
      } else if (!sameNiftiGrid(firstHeader, header)) {
        throw new Error(`${entry.name}: volume grid (${dims.join('x')}) or affine differs from ${niiEntries[0].name}.`);
      }
      const rowName = fileToRow.get(entry.name) ?? suffixRowOf(entry.name) ?? stripMapExtension(entry.name);
      if (seenRows.has(rowName.toLowerCase())) throw new Error(`Duplicate map row ${rowName} (${entry.name}).`);
      seenRows.add(rowName.toLowerCase());
      parsedRows.push({ name: rowName, data: rowData });
    }
    const values = parsedRows.map((row) => row.name);
    const data = new Float64Array(parsedRows.length * vertices);
    parsedRows.forEach((row, idx) => data.set(row.data, idx * vertices));
    return {
      label,
      space: 'volume',
      hemisphere: 'vol',
      nvertLh: null,
      vertices,
      values,
      data,
      maps: buildMapsView(values, vertices, data),
      volume,
      sources,
      hasImaginary: false,
      precision: 'float32',
    };
  }

  // Loose surface GIfTI maps: single-hemisphere or paired bilateral LH + RH.
  const fileToRow = new Map(Object.entries(provenance?.mapFiles ?? {}).map(([row, file]) => [file, row.replace(/^(?:lh|rh):/, '')]));
  const lhEntries = giiEntries.filter((entry) => hemisphereOf(entry.name) === 'lh');
  const rhEntries = giiEntries.filter((entry) => hemisphereOf(entry.name) === 'rh');
  const otherEntries = giiEntries.filter((entry) => {
    const h = hemisphereOf(entry.name);
    return h !== 'lh' && h !== 'rh';
  });

  const parsedRows = [];
  let vertices = null;
  let nvertLh = validNvertLh(provenance?.options?.nvertLh ?? null);
  let hemisphere = provenance?.options?.hemisphere ?? null;

  if (lhEntries.length && rhEntries.length) {
    if (otherEntries.length) {
      throw new Error(`Map set mixes split hemisphere GIfTIs with unsplit file ${otherEntries[0].name}.`);
    }
    const sharedStem = bilateralStem ?? label.replace(/^bi[._-]?/i, '');
    const readSide = async (sideEntries, sideLabel) => {
      const byRow = new Map();
      let sideCount = null;
      for (const entry of sideEntries) {
        const gii = await readGii(entry.bytes);
        if (gii.arrays.length !== 1 || !isScalarGiftiArray(gii.arrays[0])) {
          throw new Error(`${entry.name}: expected a single 1D scalar map array (not a multi-volume functional run).`);
        }
        const vals = gii.arrays[0].data;
        if (sideCount === null) sideCount = vals.length;
        else if (vals.length !== sideCount) throw new Error(`${entry.name}: ${sideLabel} vertex count ${vals.length} differs from ${sideCount}.`);
        const rowName = fileToRow.get(entry.name) ?? suffixRowOf(entry.name) ?? stripBilateralRowPrefix(entry.name, sharedStem);
        const key = rowName.toLowerCase();
        if (byRow.has(key)) throw new Error(`Duplicate ${sideLabel} map row ${rowName} (${entry.name}).`);
        byRow.set(key, { name: rowName, values: vals });
      }
      return { byRow, sideCount };
    };
    const lh = await readSide(lhEntries, 'LH');
    const rh = await readSide(rhEntries, 'RH');
    for (const [key, item] of lh.byRow.entries()) {
      if (!rh.byRow.has(key)) throw new Error(`Bilateral map set is missing the RH ${item.name} GIfTI map.`);
    }
    for (const [key, item] of rh.byRow.entries()) {
      if (!lh.byRow.has(key)) throw new Error(`Bilateral map set is missing the LH ${item.name} GIfTI map.`);
    }
    if (nvertLh !== null && nvertLh !== lh.sideCount) {
      throw new Error(`Provenance LH vertex count (${nvertLh}) does not match LH GIfTI vertex count (${lh.sideCount}).`);
    }
    nvertLh = lh.sideCount;
    vertices = lh.sideCount + rh.sideCount;
    hemisphere = 'bi';
    for (const [key, lhItem] of lh.byRow.entries()) {
      const rhItem = rh.byRow.get(key);
      const combined = new Float64Array(vertices);
      combined.set(lhItem.values, 0);
      combined.set(rhItem.values, lh.sideCount);
      parsedRows.push({ name: lhItem.name, data: combined });
    }
  } else {
    const seenRows = new Set();
    for (const entry of giiEntries) {
      const gii = await readGii(entry.bytes);
      if (gii.arrays.length !== 1 || !isScalarGiftiArray(gii.arrays[0])) {
        throw new Error(`${entry.name}: expected a single 1D scalar map array (not a multi-volume functional run).`);
      }
      const vals = gii.arrays[0].data;
      if (vertices === null) vertices = vals.length;
      else if (vals.length !== vertices) throw new Error(`${entry.name}: vertex count ${vals.length} differs from ${vertices}.`);
      const rowName = fileToRow.get(entry.name) ?? suffixRowOf(entry.name) ?? stripMapExtension(entry.name) ?? entry.name;
      const key = rowName.toLowerCase();
      if (seenRows.has(key)) throw new Error(`Duplicate map row ${rowName} (${entry.name}).`);
      seenRows.add(key);
      parsedRows.push({ name: rowName, data: vals });
    }
    if (!hemisphere) {
      const sides = new Set(giiEntries.map((entry) => hemisphereOf(entry.name)).filter((side) => side !== 'srf'));
      if (sides.size > 1) throw new Error('Map set mixes different hemispheres.');
      hemisphere = sides.values().next().value ?? 'srf';
    }
  }

  if (!parsedRows.length) throw new Error('Map set must include at least one scalar map.');
  const values = parsedRows.map((row) => row.name);
  const data = new Float64Array(parsedRows.length * vertices);
  parsedRows.forEach((row, idx) => data.set(row.data, idx * vertices));
  return {
    label,
    space: 'surface',
    hemisphere,
    nvertLh: validNvertLh(nvertLh, vertices),
    vertices,
    values,
    data,
    maps: buildMapsView(values, vertices, data),
    volume: null,
    sources,
    hasImaginary: false,
    precision: 'float32',
  };
}

/**
 * Reads a single scalar map (`.gii`, `.nii`, `.nii.gz`) or a paired bilateral LH+RH `.gii` pair
 * for use as an individual parameter seed map.
 */
export async function readSingleScalarMap(entriesOrEntry, readers = {}) {
  const entries = Array.isArray(entriesOrEntry) ? entriesOrEntry : [entriesOrEntry];
  const mapSet = await readMapSet(entries, readers);
  if (mapSet.values.length !== 1) {
    throw new Error(`${mapSet.label}: expected a single scalar map, found ${mapSet.values.length} rows (${mapSet.values.join(', ')}).`);
  }
  return {
    name: entries.length === 1 ? baseName(entries[0].name) : mapSet.label,
    label: mapSet.label,
    rowName: mapSet.values[0],
    space: mapSet.space,
    hemisphere: mapSet.hemisphere,
    nvertLh: mapSet.nvertLh,
    vertices: mapSet.vertices,
    data: Float64Array.from(mapSet.data),
    volume: mapSet.volume,
    sources: mapSet.sources,
  };
}

/**
 * Validates that a loaded map set (or single scalar map) matches the target run space, vertex/voxel
 * count, hemisphere, bilateral split (`nvertLh`), and volumetric NIfTI grid.
 */
export function validateMapSetGeometry(mapSet, target, label = 'Map set') {
  if (!mapSet || !target) return;
  if (target.space && mapSet.space && mapSet.space !== target.space) {
    throw new Error(`${label} is ${mapSet.space} data, but the runs are ${target.space} data.`);
  }
  if (Number.isInteger(target.vertices) && mapSet.vertices !== target.vertices) {
    const unit = target.space === 'volume' ? 'voxels' : 'vertices';
    throw new Error(`${label} has ${mapSet.vertices} ${unit}, but the runs have ${target.vertices} ${unit}.`);
  }
  if (target.space === 'volume' && target.volume) {
    if (!mapSet.volume) {
      throw new Error(`${label} is missing volumetric grid/affine metadata; provide a _maps.zip, _provenance.json, or 3D NIfTI maps.`);
    }
    if (!sameNiftiGrid(mapSet.volume, target.volume)) {
      throw new Error(`${label} volume grid (${mapSet.volume.dims.join('x')}) or affine does not match the functional runs (${target.volume.dims.join('x')}).`);
    }
  }
  if (target.space !== 'volume') {
    const tHemi = target.hemisphere;
    const mHemi = mapSet.hemisphere;
    if (tHemi && mHemi && tHemi !== 'srf' && mHemi !== 'srf' && tHemi !== mHemi) {
      throw new Error(`${label} is from hemisphere "${mHemi}", but the runs are "${tHemi}".`);
    }
    if (Number.isInteger(target.nvertLh)) {
      if (!Number.isInteger(mapSet.nvertLh)) {
        throw new Error(`${label} is missing the bilateral LH/RH vertex split; provide a _maps.zip, _provenance.json, or paired lh_*/rh_* GIfTI maps.`);
      }
      if (mapSet.nvertLh !== target.nvertLh) {
        throw new Error(`${label} bilateral LH/RH split (${mapSet.nvertLh}/${mapSet.vertices - mapSet.nvertLh}) differs from the runs (${target.nvertLh}/${target.vertices - target.nvertLh}).`);
      }
    }
  }
}

/**
 * Extracts the 5 canonical double-gamma HRF parameter rows (`RLat`, `ULat`, `RDisp`, `UDisp`, `AmpRat`,
 * accepting legacy `R/U` as an alias for `AmpRat`) from a map set, matching upstream
 * `samsrf_extract_hrf_fits` and `exes/samsrf/core/src/hrf.rs`.
 */
export function extractVertexHrfMaps(mapSet) {
  if (!mapSet?.values?.length || !(mapSet.data instanceof Float64Array)) {
    throw new Error('Vertex-wise HRF requires a loaded map set.');
  }
  const { vertices, values, data } = mapSet;
  const slots = new Array(VERTEX_HRF_PARAMS.length).fill(null);
  let foundAny = false;
  for (let row = 0; row < values.length; row += 1) {
    const lower = values[row].toLowerCase();
    let slot = -1;
    if (lower === 'rlat') slot = 0;
    else if (lower === 'ulat') slot = 1;
    else if (lower === 'rdisp') slot = 2;
    else if (lower === 'udisp') slot = 3;
    else if (lower === 'amprat' || lower === 'r/u' || lower === 'r_u') slot = 4;
    if (slot === -1) continue;
    foundAny = true;
    if (slots[slot] !== null) {
      throw new Error(`Vertex-wise HRF maps contain duplicate ${VERTEX_HRF_PARAMS[slot]} rows.`);
    }
    slots[slot] = row;
  }
  if (!foundAny) {
    throw new Error('This data file does not contain HRF fits!');
  }
  const missing = VERTEX_HRF_PARAMS.filter((_, idx) => slots[idx] === null);
  if (missing.length) {
    throw new Error(`Vertex-wise HRF maps are missing ${missing.join(', ')}.`);
  }
  const out = new Float64Array(VERTEX_HRF_PARAMS.length * vertices);
  for (let slot = 0; slot < VERTEX_HRF_PARAMS.length; slot += 1) {
    const row = slots[slot];
    out.set(data.subarray(row * vertices, (row + 1) * vertices), slot * vertices);
  }
  return {
    values: [...VERTEX_HRF_PARAMS],
    vertices,
    data: out,
    label: mapSet.label ?? 'vertex HRF',
    space: mapSet.space ?? 'surface',
    hemisphere: mapSet.hemisphere ?? 'srf',
    nvertLh: mapSet.nvertLh ?? null,
    volume: mapSet.volume ?? null,
    sources: mapSet.sources ?? [],
  };
}

/**
 * Returns the base and optional fine-fit parameter names of a SamSrf pRF model JSON object.
 */
export function fineParamNames(model) {
  const base = Array.isArray(model?.Param_Names) ? model.Param_Names.map(String) : [];
  const hasCss = Boolean(model?.Compressive_Nonlinearity);
  const hasFitHrf = isFitHrf(model?.Hrf);
  const optional = [
    ...(hasCss ? ['Exponent'] : []),
    ...(hasFitHrf ? VERTEX_HRF_PARAMS : []),
  ];
  return {
    base,
    optional,
    all: [...base, ...optional],
    hasCss,
    hasFitHrf,
  };
}

function splitTopLevelArgs(text) {
  const args = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return null;
    } else if (ch === ',' && depth === 0) {
      args.push(text.slice(start, i).replace(/\s+/g, ''));
      start = i + 1;
    }
  }
  if (depth !== 0) return null;
  args.push(text.slice(start).replace(/\s+/g, ''));
  return args;
}

function isStandardDogPrfFunction(model, base) {
  const fn = typeof model?.Prf_Function === 'string' ? model.Prf_Function.trim() : '';
  if (!fn) return false;
  const header = fn.match(/^@\s*\(\s*([A-Za-z_]\w*)\s*,\s*([A-Za-z_]\w*)(?:\s*,\s*([A-Za-z_]\w*))?\s*\)\s*(.+)$/s);
  if (!header) return false;
  const [, pVar, arg2, arg3, body] = header;
  const call = body.trim().match(/^prf_dog_rf\s*\((.*)\)\s*$/s);
  if (!call) return false;
  const args = splitTopLevelArgs(call[1]);
  const expectedDomain = arg3 ? [arg2, arg3] : [arg2];
  if (!args || args.length !== 5 + expectedDomain.length) return false;
  for (let i = 0; i < expectedDomain.length; i += 1) {
    if (args[5 + i] !== expectedDomain[i]) return false;
  }
  const indexOfParam = (target) => {
    const idx = base.findIndex((name) => name.toLowerCase() === target);
    return idx >= 0 ? idx + 1 : -1;
  };
  const centreIdx = indexOfParam('centre');
  const surroundIdx = indexOfParam('surround');
  const deltaIdx = indexOfParam('delta');
  if (centreIdx < 1 || surroundIdx < 1 || deltaIdx < 1) return false;
  return args[2] === `${pVar}(${centreIdx})`
    && args[3] === `${pVar}(${surroundIdx})`
    && args[4] === `${pVar}(${deltaIdx})`;
}

function isMatlabFlagEnabled(value) {
  if (Array.isArray(value) && value.length === 1) return isMatlabFlagEnabled(value[0]);
  if (typeof value === 'boolean') return value;
  return typeof value === 'number' && Number.isFinite(value) && value !== 0;
}

/**
 * Computes the default seed mapping from a source map set's row names to a target pRF model's
 * fine-fit parameters:
 * - exact case-insensitive matches for base params (excluding R^2, Beta, Baseline, Polar, Eccentricity, etc.),
 * - well-defined cross-model Gaussian->DoG/DN/elliptical fallbacks:
 *   - Gaussian -> standard `prf_dog_rf` DoG (`Sigma` -> `Centre * sqrt(2)`, `Surround * 2`, and `Delta = 0.5` when both `Centre` and `Surround` fall back from `Sigma` and `Prf_Function` passes `Centre`, `Surround`, and `Delta` directly to `prf_dog_rf`, matching SamSrf's `FitDoG.m` zero-DC balanced DoG triple),
 *   - Divisive normalisation (`Divisive_Normalisation: true`): `Centre = Sigma`, `Surround = Sigma * 2`, second-to-last parameter (`Delta`) = `0.25` when absent from source, and last parameter (`NormConst`) = `1000` (a high-`NormConst` heuristic starting point when the source already supplies the second-to-last parameter such as DoG `Delta`; DoG weights unnormalised Gaussians while DN normalises `E` and `N` independently by `mean(|G|)`, so copying DoG `Delta` is a heuristic seed rather than an exact DoG conversion) or `100` otherwise,
 *   - Gaussian -> elliptical (`Sigma` -> `Sigma1 * 1`, `Sigma2 * 1`),
 * - leaves genuinely new parameters (`Theta`, `Kappa`, `Mu`, or `Delta` outside standard Gaussian->DoG / DN fallback) as `{ mode: 'unset' }` so the caller supplies them explicitly,
 * - matches optional Exponent/HRF rows when present in the source, otherwise `{ mode: 'default' }`.
 */
export function autoSeedMapping(model, sourceValues = []) {
  const { base, optional } = fineParamNames(model);
  const available = Array.isArray(sourceValues) ? sourceValues : [];
  const selectable = available.filter((name) => !EXCLUDED_AUTO_SEED_ROWS.has(name.toLowerCase()));
  const findSelectable = (target) => {
    const exact = selectable.find((name) => name === target);
    if (exact) return exact;
    const lower = target.toLowerCase();
    return selectable.find((name) => name.toLowerCase() === lower) ?? null;
  };
  const sigmaSource = findSelectable('Sigma');
  const isDn = isMatlabFlagEnabled(model?.Divisive_Normalisation) && base.length >= 3;
  const dnDeltaIndex = isDn ? base.length - 2 : -1;
  const dnNormConstIndex = isDn ? base.length - 1 : -1;
  const sourceHasDnDelta = isDn && Boolean(findSelectable(base[dnDeltaIndex]));
  const dogSigmaFallback = Boolean(
    !isDn
    && sigmaSource
    && isStandardDogPrfFunction(model, base)
    && !findSelectable('Centre')
    && !findSelectable('Surround'),
  );
  const mapping = {};

  for (let index = 0; index < base.length; index += 1) {
    const param = base[index];
    const direct = findSelectable(param);
    if (direct) {
      mapping[param] = { mode: 'source', source: direct, scale: 1 };
      continue;
    }
    const lower = param.toLowerCase();
    if (isDn && index === dnDeltaIndex) {
      mapping[param] = { mode: 'constant', value: 0.25 };
    } else if (isDn && index === dnNormConstIndex) {
      mapping[param] = { mode: 'constant', value: sourceHasDnDelta ? 1000 : 100 };
    } else if (dogSigmaFallback && lower === 'centre') {
      mapping[param] = { mode: 'source', source: sigmaSource, scale: Math.SQRT2 };
    } else if (dogSigmaFallback && lower === 'surround') {
      mapping[param] = { mode: 'source', source: sigmaSource, scale: 2 };
    } else if (dogSigmaFallback && lower === 'delta') {
      mapping[param] = { mode: 'constant', value: 0.5 };
    } else if (sigmaSource && lower === 'centre') {
      mapping[param] = { mode: 'source', source: sigmaSource, scale: 1 };
    } else if (sigmaSource && lower === 'surround') {
      mapping[param] = { mode: 'source', source: sigmaSource, scale: 2 };
    } else if (sigmaSource && (lower === 'sigma1' || lower === 'sigma2')) {
      mapping[param] = { mode: 'source', source: sigmaSource, scale: 1 };
    } else {
      mapping[param] = { mode: 'unset' };
    }
  }

  for (const param of optional) {
    let direct = findSelectable(param);
    if (!direct && param === 'AmpRat') {
      direct = findSelectable('R/U') ?? findSelectable('r_u');
    }
    if (direct) {
      mapping[param] = { mode: 'source', source: direct, scale: 1 };
    } else {
      mapping[param] = { mode: 'default' };
    }
  }

  return mapping;
}

/**
 * Parses a CLI `--seed-map NAME=SPEC` expression:
 * - `default` -> `{ mode: 'default' }`
 * - finite number -> `{ mode: 'constant', value }`
 * - `@path` or `@path*factor` -> `{ mode: 'file', path, scale }`
 * - `RowName` or `RowName*factor` -> `{ mode: 'source', source, scale }`
 */
export function parseSeedMapSpec(spec) {
  const text = String(spec ?? '');
  const eq = text.indexOf('=');
  if (eq <= 0 || eq === text.length - 1) {
    throw new Error(`--seed-map ${JSON.stringify(spec)} must be NAME=SPEC (for example Surround=Sigma*2, Delta=0.5, or Delta=@lh_delta.gii).`);
  }
  const param = text.slice(0, eq).trim();
  const rhs = text.slice(eq + 1).trim();
  if (!param || !rhs) {
    throw new Error(`--seed-map ${JSON.stringify(spec)} must provide both a parameter name and a value.`);
  }
  if (/^default$/i.test(rhs)) {
    return { param, entry: { mode: 'default' } };
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(rhs)) {
    const value = Number(rhs);
    if (!Number.isFinite(value)) throw new Error(`--seed-map ${param}: constant ${JSON.stringify(rhs)} is not finite.`);
    return { param, entry: { mode: 'constant', value } };
  }
  const star = rhs.lastIndexOf('*');
  let target = rhs;
  let scale = 1;
  if (star > 0) {
    const factorText = rhs.slice(star + 1).trim();
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(factorText)) {
      scale = Number(factorText);
      if (!Number.isFinite(scale)) throw new Error(`--seed-map ${param}: scale factor ${JSON.stringify(factorText)} is not finite.`);
      target = rhs.slice(0, star).trim();
    }
  }
  if (!target) throw new Error(`--seed-map ${param}: missing source row or @file path.`);
  if (target.startsWith('@')) {
    const path = target.slice(1).trim();
    if (!path) throw new Error(`--seed-map ${param}: missing file path after "@".`);
    return { param, entry: { mode: 'file', path, scale } };
  }
  return { param, entry: { mode: 'source', source: target, scale } };
}

/**
 * Builds the `[qualityRow, param1, param2, ...]` float64 `seedFineFit` map table expected by `createJob`,
 * validating geometry, required base parameters, finite scales/constants, and CSS+Fit-HRF row rules.
 */
export function buildSeedMatrix(model, mapSet, mapping, { extraMaps = new Map(), target = null, qualityRow = 'auto' } = {}) {
  if (!['auto', 'nR^2', 'R^2'].includes(qualityRow)) {
    throw new Error(`Unknown seed qualityRow ${JSON.stringify(qualityRow)} (expected "auto", "nR^2", or "R^2").`);
  }
  const { base, optional, hasCss, hasFitHrf } = fineParamNames(model);
  if (!base.length) throw new Error('Seed_Fine_Fit requires a pRF model with Param_Names.');
  const extraLookup = extraMaps instanceof Map ? extraMaps : new Map(Object.entries(extraMaps ?? {}));

  const reference = mapSet ?? extraLookup.values().next().value ?? null;
  if (!reference) throw new Error('Seed_Fine_Fit requires at least one source map set or per-parameter map file.');
  if (mapSet) validateMapSetGeometry(mapSet, target, 'Seed map set');
  const vertices = target?.vertices ?? reference.vertices;
  if (!Number.isInteger(vertices) || vertices < 1) {
    throw new Error('Seed_Fine_Fit could not determine the target vertex/voxel count.');
  }

  const effectiveMapping = { ...autoSeedMapping(model, mapSet?.values ?? []), ...(mapping ?? {}) };

  const resolveEntry = (param, entry, isOptional) => {
    if (!entry || entry.mode === 'unset') {
      if (isOptional) return null;
      throw new Error(`Seed parameter "${param}" has no seed assigned; choose a source map, constant, or map file.`);
    }
    if (entry.mode === 'default') {
      if (!isOptional) {
        throw new Error(`Seed parameter "${param}" cannot use "default"; choose a source map, constant, or map file.`);
      }
      return null;
    }
    if (entry.mode === 'constant') {
      const value = Number(entry.value);
      if (!Number.isFinite(value)) {
        throw new Error(`Seed parameter "${param}" constant must be a finite number.`);
      }
      const row = new Float64Array(vertices);
      row.fill(value);
      return row;
    }
    if (entry.mode === 'source') {
      if (!mapSet) throw new Error(`Seed parameter "${param}" references source map "${entry.source}", but no seed map set is loaded.`);
      const found = lookupRow(mapSet.maps, entry.source);
      if (!found) {
        throw new Error(`Seed parameter "${param}" references missing row "${entry.source}" in ${mapSet.label}.`);
      }
      const scale = entry.scale === undefined ? 1 : Number(entry.scale);
      if (!Number.isFinite(scale)) {
        throw new Error(`Seed parameter "${param}" scale must be a finite number.`);
      }
      const row = new Float64Array(vertices);
      for (let v = 0; v < vertices; v += 1) row[v] = found.data[v] * scale;
      return row;
    }
    if (entry.mode === 'file') {
      const extraKey = entry.file ?? entry.path ?? entry.key;
      const extra = extraLookup.get(extraKey);
      if (!extra) {
        throw new Error(`Seed parameter "${param}" references missing map file "${extraKey}".`);
      }
      validateMapSetGeometry(extra, target ?? {
        space: reference.space,
        vertices,
        hemisphere: reference.hemisphere,
        nvertLh: reference.nvertLh,
        volume: reference.volume,
      }, `Seed map file "${extra.name ?? extraKey}"`);
      const scale = entry.scale === undefined ? 1 : Number(entry.scale);
      if (!Number.isFinite(scale)) {
        throw new Error(`Seed parameter "${param}" scale must be a finite number.`);
      }
      const row = new Float64Array(vertices);
      for (let v = 0; v < vertices; v += 1) row[v] = extra.data[v] * scale;
      return row;
    }
    throw new Error(`Seed parameter "${param}" has unknown mode ${JSON.stringify(entry.mode)}.`);
  };

  const resolvedRows = [];
  for (const param of base) {
    resolvedRows.push({ name: param, data: resolveEntry(param, effectiveMapping[param], false) });
  }

  const optionalResolved = new Map();
  for (const param of optional) {
    optionalResolved.set(param, resolveEntry(param, effectiveMapping[param], true));
  }
  const hasExplicitExponent = hasCss && optionalResolved.get('Exponent') !== null;
  const hasAnyExplicitHrf = hasFitHrf && VERTEX_HRF_PARAMS.some((name) => optionalResolved.get(name) !== null);

  // Match exes/samsrf/core/src/job.rs: when CSS + fitted HRF has any seeded HRF row,
  // emit an explicit Exponent row (defaulting to 1.0) before the 5 HRF rows so n+5 is never emitted.
  if (hasCss && (hasExplicitExponent || hasAnyExplicitHrf)) {
    const expRow = optionalResolved.get('Exponent') ?? new Float64Array(vertices).fill(1);
    resolvedRows.push({ name: 'Exponent', data: expRow });
  }
  if (hasAnyExplicitHrf) {
    VERTEX_HRF_PARAMS.forEach((name, idx) => {
      const hrfRow = optionalResolved.get(name) ?? new Float64Array(vertices).fill(DEFAULT_HRF_SEEDS[idx]);
      resolvedRows.push({ name, data: hrfRow });
    });
  }

  // Row 0 is the Fine_Fit_Threshold quality row: MATLAB's `samsrf_fit_prf` gates on row 1 of
  // `Model.Seed_Fine_Fit` verbatim (`Rimg(v) >= Fine_Fit_Threshold`), which for averaged SamSrf
  // results is `nR^2` (and `R^2` for single-run / unnormalized maps). Under `qualityRow: 'auto'`
  // prefer stored `nR^2`, then stored `R^2`, then synthesize 1 where all base seeds are finite
  // and 0 otherwise. Fallback applies only to a missing row, never to per-vertex NaN or -0 values.
  let r2Row = null;
  let selectedQuality = 'synthetic';
  let row0Name = 'R^2';
  if (qualityRow === 'nR^2') {
    const name = mapSet ? findNormalizedR2Name(mapSet.maps.keys()) : null;
    if (!name) {
      throw new Error(`Seed qualityRow "nR^2" was requested, but ${mapSet?.label ?? 'no seed map set'} does not contain an nR^2 row.`);
    }
    r2Row = Float64Array.from(mapSet.maps.get(name));
    selectedQuality = 'nR^2';
    row0Name = name;
  } else if (qualityRow === 'R^2') {
    const name = mapSet ? findRawR2Name(mapSet.maps.keys()) : null;
    if (!name) {
      throw new Error(`Seed qualityRow "R^2" was requested, but ${mapSet?.label ?? 'no seed map set'} does not contain an R^2 row.`);
    }
    r2Row = Float64Array.from(mapSet.maps.get(name));
    selectedQuality = 'R^2';
    row0Name = name;
  } else if (mapSet) {
    const normName = findNormalizedR2Name(mapSet.maps.keys());
    const rawName = normName ? null : findRawR2Name(mapSet.maps.keys());
    if (normName) {
      r2Row = Float64Array.from(mapSet.maps.get(normName));
      selectedQuality = 'nR^2';
      row0Name = normName;
    } else if (rawName) {
      r2Row = Float64Array.from(mapSet.maps.get(rawName));
      selectedQuality = 'R^2';
      row0Name = rawName;
    }
  }
  if (!r2Row) {
    r2Row = new Float64Array(vertices);
    for (let v = 0; v < vertices; v += 1) {
      let ok = true;
      for (let r = 0; r < base.length; r += 1) {
        if (!Number.isFinite(resolvedRows[r].data[v])) {
          ok = false;
          break;
        }
      }
      r2Row[v] = ok ? 1 : 0;
    }
  }

  const values = [row0Name, ...resolvedRows.map((row) => row.name)];
  const data = new Float64Array(values.length * vertices);
  data.set(r2Row, 0);
  resolvedRows.forEach((row, idx) => data.set(row.data, (idx + 1) * vertices));
  return { values, vertices, data, qualityRow: selectedQuality };
}
