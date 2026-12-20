import { NVImage } from '@niivue/niivue';
import { ESI_LAYER_URL } from '@/utils/NiiViewer.utils';
import { normalizeChannelName } from '@/utils/eegTopographyUtils';
import {
  median,
  euclideanDistance,
  vectorSubtract,
  vectorAdd,
  dotProduct,
  crossProduct,
  vectorLength,
  matrixTrans,
  matrixInverse,
  matrixMul,
  indexOfMax,
} from '@/utils/arrayAndMatrixMathUtils';

// ─── Grid structure ───────────────────────────────────────────────────────────
//
// Computed once, at parse time (see parseInverseSolutionFieldtrip.js) — none of these
// depend on sourcePowers, only on the static source positions, so they never need to
// re-run per EEG click.

export function estimateGridSpacing(positions, sampleSize = 200) {
  // estimate the grid spacing by calculating the median nearest-neighbor distance between source points,
  // using a sample of points if there are many
  const nSources = positions.length;
  const step = Math.max(1, Math.floor(positions.length / sampleSize)); // don't check every single point, just a spread sample
  let nearestDistances = [];
  for (let i = 0; i < nSources; i += step) {
    let nearest = Infinity;
    for (let j = 0; j < nSources; j++) {
      if (j === i) continue;
      const d = euclideanDistance(positions[i], positions[j]);
      nearest = Math.min(nearest, d);
    }
    nearestDistances.push(nearest);
  }

  return median(nearestDistances);
}

export function isParallel(a, b) {
  // The cross product of two vectors is vector with length ~0, when two vectors point in the same (paralell) or opposite (antiparellel) direction
  // isParallel returns True in this case. => used to skip a redundant neighbor-offset candidate that doesn't add an indepdant axis
  // The tolerance is relative (scaled by the vectors' own lengths), not a fixed 1e-6.
  return vectorLength(crossProduct(a, b)) < 1e-6 * vectorLength(a) * vectorLength(b);
}

export function isCoplanar(a, b, c) {
  // The triple scalar product is similar to isParallel, but then for three vectors a,b,c
  // It is ~0 when all three vectors lie in the same plane
  // isCoplanar() returns True in this case => used to reject a third neighbour-offset candidate that doesn't add the missing third dimension.
  // The tolerance is relative (scaled by the vectors' own lengths), not a fixed 1e-6.
  const tripleProduct = dotProduct(a, crossProduct(b, c));
  return Math.abs(tripleProduct) < 1e-6 * vectorLength(a) * vectorLength(b) * vectorLength(c);
}

export function pickIndependentBasis(offsets) {
  // Tries triples of candidate offset vectors until it finds one that form a genuine 3D space
  const nVectors = offsets.length;
  for (let a = 0; a < nVectors; a++) {
    for (let b = a + 1; b < nVectors; b++) {
      // first test if a double is parallel
      if (isParallel(offsets[a], offsets[b])) continue;
      for (let c = b + 1; c < nVectors; c++) {
        // if not, then take a third and check if they lie on the same plane
        if (isCoplanar(offsets[a], offsets[b], offsets[c])) continue;
        // if not, you have an independant basis (note these are not necessarily orthogonal!)
        return [offsets[a], offsets[b], offsets[c]];
      }
    }
  }
  return null;
}

export function findSourceGridBasis(sourcePositions) {
  if (sourcePositions.length < 4) return null; // too few sources
  const gridSpacing = estimateGridSpacing(sourcePositions); // estimate grid spacing
  const tolerance = gridSpacing * 0.1;

  for (const anchor of sourcePositions) {
    const offsets = [];
    for (const point of sourcePositions) {
      if (point === anchor) continue; // skip if point is the same as the anchor
      const offset = vectorSubtract(point, anchor);
      // Check if the offset length is approximately equal to the estimated spacing (within tolerance)
      if (Math.abs(vectorLength(offset) - gridSpacing) <= tolerance) {
        // if so, this means the point is a neighbor of the anchor in the grid, and we can use it to find a basis
        offsets.push(offset);
      }
    }
    // Now we have a list of offsets from the anchor to its neighbors.
    // We can try to pick an independent basis from these offsets.
    const basis = pickIndependentBasis(offsets);
    if (basis) return { anchor, basis, gridSpacing };
  }
  return null;
}

export function mapPositionsToGridIndices(sourcePositions, anchor, basis) {
  // basis = [b1, b2, b3], each a 3D vector (e.g. b1 = [x1,y1,z1]) — what one step along
  // grid-axis 1 (or 2, or 3) looks like in real-world mm space.
  // (i,j,k) = the grid indices (integers) we want to find for each position: how many
  // steps along each basis direction it takes to reach that position from the anchor.
  // offset = the real, known mm displacement from the anchor to a given position.
  //
  // Every position on the lattice satisfies: offset = i*b1 + j*b2 + k*b3
  // e.g. if b1=[2,0,0], b2=[0,2,0], b3=[0,0,2] (a simple axis-aligned 2mm grid) and a
  // point's offset from the anchor is [4,2,6], then i=2, j=1, k=3 — 2 steps along b1,
  // 1 along b2, 3 along b3 — since 2·[2,0,0] + 1·[0,2,0] + 3·[0,0,2] = [4,2,6].
  //
  // We know offset and [b1,b2,b3], and want to solve for the unknown (i,j,k).
  // => conds * [i,j,k] = offset
  //    Note that conds needs b1,b2,b3 as its COLUMNS, not its rows (see MatrixLinSolve tests for an example)
  //    transpose [b1,b2,b3 to get conds => conds = matrixTrans([b1,b2,b3])
  //
  // That equation only goes forward, index → mm (vox2mm).
  // To go the other way, mm → index (mm2vox), it has to be inverted:
  // [i,j,k] = matrixInverse(conds) * offset.
  // matrixLinSolve(conds, offset) does exactly this in one call, but it re-inverts conds
  // internally every time it's called. Conds however never changes across the whole loop of
  // source positions below, so instead conds is inverted once up front (basisInverted),
  // and each position below reuses it via a plain matrixMul, avoiding thousands a redundant matrix
  // inversion per source.

  const basisTransposed = matrixTrans(basis); // conds — basis vectors as columns, not rows
  const basisInverted = matrixInverse(basisTransposed);

  let sourceVolumeIndices = [];
  let iMin = Infinity;
  let jMin = Infinity;
  let kMin = Infinity;
  let iMax = -Infinity;
  let jMax = -Infinity;
  let kMax = -Infinity;
  for (let iSource = 0; iSource < sourcePositions.length; iSource++) {
    const source = sourcePositions[iSource];
    // substract anchor from the point to get the offset
    const offset = vectorSubtract(source, anchor);
    // get volume indices (i,j,k) for each source pos (in mm)
    let [i, j, k] = matrixMul(
      basisInverted,
      offset.map((i) => [i])
    ).map((i) => i[0]);

    // Round the indices as the floating point math might return 1.999999 instead of 2
    i = Math.round(i);
    j = Math.round(j);
    k = Math.round(k);
    sourceVolumeIndices.push([i, j, k]); // store i,j,k for each source

    // find [iMin, jMin and kMin]
    if (i < iMin) iMin = i;
    if (j < jMin) jMin = j;
    if (k < kMin) kMin = k;

    // find [iMax, jMax and kMax]
    if (i > iMax) iMax = i;
    if (j > jMax) jMax = j;
    if (k > kMax) kMax = k;
  }

  // These volume indices however are in respect to the anchor, which could be any source point within the grid
  // Instead we want to substract [iMin, jMin and kMin] from these to get indices starting from 0
  for (let iSource = 0; iSource < sourceVolumeIndices.length; iSource++) {
    sourceVolumeIndices[iSource] = vectorSubtract(sourceVolumeIndices[iSource], [iMin, jMin, kMin]);
  }

  const gridDimensions = [iMax - iMin + 1, jMax - jMin + 1, kMax - kMin + 1]; // correct Max to same zero start and + 1 to offset indices starting from 0

  // minCorner = how many basis-steps the zero-shift above moved everything by — needed by
  // buildAffineMatrix to recover the real-world mm position of voxel [0,0,0], since that's
  // no longer the anchor itself once indices get shifted to be zero-based.
  const minCorner = [iMin, jMin, kMin];

  return { sourceVolumeIndices, gridDimensions, minCorner };
}

export function buildAffineMatrix(anchor, basis, minCorner) {
  // The affine (NIfTI vox2mm convention) maps voxel index (i,j,k) → real-world mm position [x,y,z]:
  // [x,y,z] = i*b1 + j*b2 + k*b3 + origin, => can be writtenas Affine 4×4 matrix [b1 b2 b3 | origin; 0 0 0 1].
  //   | b1x, b2x, b3x, originx |
  //   | b1y, b2y, b3y, originy |
  //   | b1z, b2z, b3z, originz |
  //   |   0,   0,   0,   1     |
  //
  // origin = the real-world mm position of voxel [0,0,0] in the 'zero-shifted' grid.
  // Note this is not anchor itself — mapPositionsToGridIndices's zero-shift moved voxel [0,0,0] away from the
  // anchor by minCorner=[iMin,jMin,kMin] basis-steps, so origin = anchor + (that many steps
  // back toward the anchor). Same forward index→mm math as mapPositionsToGridIndices's own
  // vox2mm equation (conds*[i,j,k]=offset), just evaluated at [i,j,k]=minCorner instead of
  // solved for.
  const [b1, b2, b3] = basis;
  const conds = matrixTrans(basis); // basis vectors as columns, not rows (see mapPositionsToGridIndices)
  const originOffset = matrixMul(
    conds,
    minCorner.map((m) => [m])
  ).map((row) => row[0]); // conds · [i,j,k] = origin shift in mm
  const origin = vectorAdd(anchor, originOffset); // anchor + originShift => realworld location in mm of voxel [0,0,0]

  return [
    [b1[0], b2[0], b3[0], origin[0]],
    [b1[1], b2[1], b3[1], origin[1]],
    [b1[2], b2[2], b3[2], origin[2]],
    [0, 0, 0, 1],
  ];
}

// ─── Per-click source power computation ───────────────────────────────────────
//
// Runs on every EEG plot click, using the grid structure precomputed above (already
// sitting on inverseSolution by the time these are called).

// Computes the instantaneous dipole power at each inside-brain source point for a single
// clicked EEG timepoint. For each source, multiplies its [3 × nChannels] inverse filter
// (stored row-major in flatSourceFilters) by the channel voltage vector, giving a
// [momentX, momentY, momentZ] dipole moment vector. Power = ||moment||² = mx²+my²+mz².
//
// @param {Float64Array} flatSourceFilters - pre-packed filter data from parseInverseSolutionFieldtrip
// @param {number[]|Float64Array} channelVoltages - voltage at each channel at the clicked timepoint,
//   flat 1D array ordered to match inverseSolution.inverseSolutionChannelNames (not a column vector)
// @param {number} nInsideSources - number of inside-brain source points
// @param {number} nChannels - number of EEG channels
// @returns {Float64Array} source power per inside-brain point, length = nInsideSources
export function calculateSourcePower({
  flatSourceFilters,
  channelVoltages,
  nInsideSources,
  nChannels,
}) {
  const sourcePowers = new Float64Array(nInsideSources);

  for (let iSource = 0; iSource < nInsideSources; iSource++) {
    const baseSourceIndex = iSource * 3 * nChannels;
    let momentX = 0,
      momentY = 0,
      momentZ = 0;
    for (let iChannel = 0; iChannel < nChannels; iChannel++) {
      const voltage = channelVoltages[iChannel];
      momentX += flatSourceFilters[baseSourceIndex + iChannel] * voltage;
      momentY += flatSourceFilters[baseSourceIndex + nChannels + iChannel] * voltage;
      momentZ += flatSourceFilters[baseSourceIndex + 2 * nChannels + iChannel] * voltage;
    }
    // Squared L2 norm of the dipole moment vector = instantaneous source power
    sourcePowers[iSource] = momentX * momentX + momentY * momentY + momentZ * momentZ;
  }

  return sourcePowers;
}

// The location (mm/world space => expected by NiiVue's mm2frac) highest powered source
// Used as get function when the user clicks and generates a new voltageSnapshot,
// used to snap the crosshair to the peak power.
export function getMaxSourcePowerLocation({ sourcePowers, insideSourcePositions }) {
  return insideSourcePositions[indexOfMax(sourcePowers)];
}

export function ijkIndexToFlatIndex(i, j, k, gridDimensions) {
  // Convert a (i,j,k) grid index into a flat array index, one scalar per voxel, in
  // i-fastest / k-slowest order (matches NIfTI's on-disk voxel layout):
  // flat index 0,1,2,...,dimI-1 steps through i alone (j=0,k=0); once i wraps, j increments;
  // once j wraps too, k increments. E.g. for gridDimensions=[2,2,2], the order is:
  // (0,0,0),(1,0,0),(0,1,0),(1,1,0),(0,0,1),(1,0,1),(0,1,1),(1,1,1) → flat indices 0..7
  const [dimI, dimJ] = gridDimensions; // k is the slowest axis, so its size (dimK) never enters the formula
  const flatIndex = i + j * dimI + k * dimI * dimJ;
  return flatIndex;
}

export function buildSourceVolumeGrid(sourceVolumeIndices, sourcePowers, gridDimensions) {
  // Create ESI volume grid as flat array and occupy it with (inside) source power values
  let sourceVolumeGrid = new Float32Array(
    gridDimensions[0] * gridDimensions[1] * gridDimensions[2]
  );

  // first check if we have equal number of insidesourcepositions as sourcepowers
  if (sourceVolumeIndices.length !== sourcePowers.length) {
    throw new Error(
      `unequal number of inside source volume indices (n=${sourceVolumeIndices.length}) compared to source powers (n=${sourcePowers.length})`
    );
  }
  // Loop over source powers and sum up in "grid"
  for (let iSource = 0; iSource < sourceVolumeIndices.length; iSource++) {
    const [i, j, k] = sourceVolumeIndices[iSource];
    const flatArrayInd = ijkIndexToFlatIndex(i, j, k, gridDimensions);
    // sum sourcePowers to the correct flat array pos
    sourceVolumeGrid[flatArrayInd] = sourceVolumeGrid[flatArrayInd] + sourcePowers[iSource];
  }

  return sourceVolumeGrid;
}

// boundMin/boundMax are the outer limits of this layer's Threshold slider, not literal
// cal_min/cal_max values — NiiViewer resolves a user-chosen 0-1 fraction against them (see
// getCalBounds) before applying anything to NiiVue's node/edge color range.
// subtype is the inverse solution method (see detectInverseSolutionMethod), shown after the
// type on the layer's settings card — null when the filename didn't name a known method.
export function convertSourcePowersToConnectome(
  insideSourcePositions,
  sourcePowers,
  subtype = null
) {
  let boundMax = 1e-9;
  for (let i = 0; i < sourcePowers.length; i++) {
    if (sourcePowers[i] > boundMax) boundMax = sourcePowers[i];
  }
  // Source power is always non-negative (squared magnitude) — 0 is a meaningful, fixed
  // floor for the color scale, not just the sample minimum.
  const boundMin = 0;

  const nodes = insideSourcePositions.map((pos, i) => ({
    name: `esi-src-${i}`,
    x: pos[0], // pos is [x, y, z], not an object with .x
    y: pos[1],
    z: pos[2],
    colorValue: sourcePowers[i],
    sizeValue: sourcePowers[i] / boundMax, // 0 → invisible, 1 → full nodeScale size
  }));

  return {
    url: ESI_LAYER_URL,
    name: 'ESI Source Power',
    type: 'Electrical Source Imaging',
    subtype,
    kind: 'connectome',
    nodes,
    edges: [],
    boundMin,
    boundMax,
  };
}

// Build NIfTI volume power heatmap output
// takes gridDimensions, pixDims, affine, and sourceVolumeIndices pre-computed during parse time
// it just (re)computes the sourceVolumeGrid with the latest sourcePowers and creates an NVImage
// subtype: the inverse solution method — same as convertSourcePowersToConnectome above
export function convertSourcePowersToVolume(
  sourceVolumeIndices,
  sourcePowers,
  gridDimensions,
  pixDims,
  affine,
  subtype = null
) {
  // First build the source volume grid with the (updated) sourcePower values
  const sourceVolumeGrid = buildSourceVolumeGrid(sourceVolumeIndices, sourcePowers, gridDimensions);

  // Convert this into a Nifty volume
  const affineFlat = affine.flat(); // Flatten affine [4x4] into [16x1] => nifty array required affine.length == 16
  const datatypeCode = 16; // 16 stand for float32 (=> matches souceVolumeGrid's Float32Array)

  const niftyArray = NVImage.createNiftiArray(
    gridDimensions,
    pixDims,
    affineFlat,
    datatypeCode,
    sourceVolumeGrid
  ); // returns Uint8Array directly, no Promise;

  let boundMax = 1e-9;
  for (let i = 0; i < sourcePowers.length; i++) {
    if (sourcePowers[i] > boundMax) boundMax = sourcePowers[i];
  }
  // 0 is a meaningful, fixed floor — same as the connectome above. NiiVue's
  // ZERO_TO_MAX_TRANSPARENT_BELOW_MIN shader only ramps voxels toward transparent when the
  // applied cal_min > 0 (alpha *= (f/cal_min)²) — getInitialLayerSettings gives the ESI layer
  // a small positive starting fraction of this bound for that reason, rather than this bound
  // itself being non-zero.
  const boundMin = 0;

  return {
    url: ESI_LAYER_URL,
    bytes: niftyArray,
    name: 'ESI Source Power.nii', // '.nii' extension required! => NiiVue infers file type from this extension — a bare name crashes addVolumesFromUrl
    type: 'Electrical Source Imaging',
    subtype,
    kind: 'volume',
    edges: [],
    boundMin,
    boundMax,
  };
}

// ─── Inverse solution method ──────────────────────────────────────────────────
//
// The inverse_filters struct doesn't record which method built it, so the method is read
// from the filename instead — e.g. 'sub-19_meth-eloreta_desc-nonorm_inversefilters.mat' or
// 'sub-synth_desc-unitnoiselcmv_inversefilters.mat'.

// LCMV weight normalizations (FieldTrip's cfg.lcmv.weightnorm), by how they're spelled in a
// filename. Worth showing: unit-gain (no normalization) LCMV power is strongly depth-biased,
// the others compensate for that — so two "LCMV" files can give visibly different maps.
// A Map rather than an object literal, so a token like 'constructor' can't hit Object.prototype.
const LCMV_WEIGHT_NORMALIZATIONS = new Map([
  ['unitnoisegain', 'unit-noise-gain'],
  ['unitnoise', 'unit-noise-gain'],
  ['arraygain', 'array-gain'],
  ['array', 'array-gain'],
  ['unitgain', 'unit-gain'],
  ['unit', 'unit-gain'],
  ['nai', 'NAI'],
]);

// LCMV, optionally with its weight normalization glued on in front (e.g. 'unitnoiselcmv')
const LCMV_TOKEN_PATTERN = new RegExp(
  `^(${[...LCMV_WEIGHT_NORMALIZATIONS.keys()].join('|')})?lcmv$`
);

// All other methods. Each pattern must match a whole filename token, so 'mne' never matches
// inside 'wmne', 'loreta' never inside 'eloreta'/'sloreta', and so on — which also means the
// order of this list doesn't matter.
const INVERSE_SOLUTION_METHODS = [
  [/^mne$/, 'MNE'],
  [/^wmne$/, 'wMNE'],
  [/^dspm$/, 'dSPM'],
  [/^loreta$/, 'LORETA'],
  [/^eloreta$/, 'eLORETA'],
  [/^sloreta$/, 'sLORETA'],
  [/^laura$/, 'LAURA'],
];

/**
 * Detects the inverse solution method from an inverse-solution filename — used as the ESI
 * layer's subtype on its settings card. Case-insensitive, and matched against whole
 * filename tokens (split on anything that isn't a letter or digit), not substrings.
 *
 * @param {string} fileName - e.g. 'sub-19_meth-eloreta_desc-nonorm_inversefilters.mat'
 * @returns {string|null} a display label (e.g. 'eLORETA', or 'LCMV (unit-noise-gain)' when
 *   an LCMV weight normalization is also in the filename), or null when no known method is
 *   found. The first matching token wins.
 */
export function detectInverseSolutionMethod(fileName) {
  // 'sub-19_meth-eloreta_desc-nonorm_inversefilters.mat'
  //   → ['sub', '19', 'meth', 'eloreta', 'desc', 'nonorm', 'inversefilters', 'mat']
  const tokens = fileName.toLowerCase().split(/[^a-z0-9]+/);

  for (const token of tokens) {
    const lcmvMatch = token.match(LCMV_TOKEN_PATTERN);
    if (lcmvMatch) {
      // The normalization is either glued onto 'lcmv' (e.g. 'unitnoiselcmv'), or its own
      // token elsewhere in the filename (e.g. 'meth-lcmv_desc-unitnoise').
      const normalizationKey =
        lcmvMatch[1] ?? tokens.find((t) => LCMV_WEIGHT_NORMALIZATIONS.has(t));
      const normalization = LCMV_WEIGHT_NORMALIZATIONS.get(normalizationKey);
      return normalization ? `LCMV (${normalization})` : 'LCMV';
    }

    const method = INVERSE_SOLUTION_METHODS.find(([pattern]) => pattern.test(token));
    if (method) return method[1];
  }
  return null;
}

// Builds a normalized-name → recording-channel-index lookup, reusing the same
// normalization electrode-position matching uses (so e.g. "EEG 1-Ref" matches a model's
// bare "1" label) — shared by both channel-matching functions below. A name that appears
// more than once in channelNames (e.g. a SEEG and an EEG channel that happen to share a
// name) is treated as unmatchable rather than silently resolving to whichever occurrence
// was seen last — feeding the wrong channel's voltage into the matrix multiply is worse
// than reporting no match at all. duplicateNames tracks which normalized names hit this
// case, so callers can tell "genuinely missing" apart from "ambiguous" for error reporting.
function buildChannelNameIndex(channelNames) {
  const index = new Map();
  const duplicateNames = new Set();
  channelNames.forEach((name, i) => {
    const normalized = normalizeChannelName(name);
    if (index.has(normalized) || duplicateNames.has(normalized)) {
      index.delete(normalized); // ambiguous — undo its earlier mapping, never re-add below
      duplicateNames.add(normalized);
      return;
    }
    index.set(normalized, i);
  });
  return { index, duplicateNames };
}

// Matches a recording's channel names against an inverse-solution model's own channel
// names — drives the Inverse Solution status LED's match count, independent of any EEG-
// plot click (channelNames is available as soon as a recording loads; channelSnapshot only
// exists after the first click).
//
// @param {string[]} channelNames - the recording's own channel names
// @param {string[]} inverseSolutionChannelNames - inverseSolution.inverseSolutionChannelNames, the
//   model's own channel names, in the model's own order
// @returns {{ matchCount: number, totalCount: number, isGoodMatch: boolean, duplicateChannelNames: string[] }}
//   isGoodMatch is true only for a *full* match — unlike electrode-position matching, a
//   partial match here isn't just a lower-quality result, it means ESI can't compute at all
//   (see matchVoltagesToInverseSolution below). duplicateChannelNames lists which of the
//   model's own channel names (its own spelling, not the recording's) are unmatched
//   specifically because the recording has more than one channel with that name — worth
//   surfacing distinctly from a channel that's simply absent.
export function matchChannelsToInverseSolution(channelNames, inverseSolutionChannelNames) {
  const { index, duplicateNames } = buildChannelNameIndex(channelNames);
  const matchCount = inverseSolutionChannelNames.filter((name) =>
    index.has(normalizeChannelName(name))
  ).length;
  const totalCount = inverseSolutionChannelNames.length;
  const duplicateChannelNames = inverseSolutionChannelNames.filter((name) =>
    duplicateNames.has(normalizeChannelName(name))
  );
  return { matchCount, totalCount, isGoodMatch: matchCount === totalCount, duplicateChannelNames };
}

// Finds which of the inverse-solution model's own channel names resolve (by name) to a
// recording channel that isn't itself typed EEG. Applying a scalp inverse filter to the voltage of
// an SEEG contact or an ECG channel would produce nonsensical results even when the name happens to
// match — this is a per-channel check, deliberately independent of the recording's
// overall majority type: extra non-EEG channels the model doesn't need are irrelevant, since
// matchVoltagesToInverseSolution never selects them in the first place. Only a needed
// channel's own type matters. A channel without a type counts as EEG.
//
// @param {string[]} channelNames - the recording's own channel names
// @param {(string|undefined)[]} channelTypes - one channelSettings type per channelNames
//   index (see EegViewer.jsx's channelTypes / useTimepointSnapshot.js)
// @param {string[]} inverseSolutionChannelNames - inverseSolution.inverseSolutionChannelNames, the
//   model's own channel names, in the model's own order
// @returns {string[]} the model's own channel names (not the recording's) that hit this —
//   empty when none do
export function findNonEegChannelsAmongNeeded(
  channelNames,
  channelTypes,
  inverseSolutionChannelNames
) {
  const { index } = buildChannelNameIndex(channelNames);
  return inverseSolutionChannelNames.filter((name) => {
    const i = index.get(normalizeChannelName(name));
    return i !== undefined && (channelTypes?.[i] ?? 'eeg') !== 'eeg';
  });
}

// Reorders/selects a per-click voltage snapshot into the inverse-solution model's own
// channel order (by name, not position) — calculateSourcePower's matrix multiply assumes
// channelVoltages[i] corresponds to inverseSolutionChannelNames[i]'s pre-computed filter
// row, and the recording's channel order/count has no reason to already match the model's
// (extra channels the model doesn't need are simply skipped). Returns null if any of
// inverseSolutionChannelNames has no match in channelNames — a missing model channel has
// no voltage to substitute, so the computation can't run at all, not just degrade.
//
// @param {string[]} channelNames - the recording's own channel names
// @param {number[]} voltages - one per channelNames index
// @param {string[]} inverseSolutionChannelNames - inverseSolution.inverseSolutionChannelNames, the
//   model's own channel names, in the model's own order
// @returns {number[] | null} one voltage per inverseSolutionChannelNames entry, in that
//   same (model) order — not the recording's order — or null if any entry has no match
export function matchVoltagesToInverseSolution(
  channelNames,
  voltages,
  inverseSolutionChannelNames
) {
  const { index } = buildChannelNameIndex(channelNames); // recording name -> recording index
  const matchedVoltages = [];
  // walk the MODEL's own channel order, looking each one up in the recording's index
  for (const modelChannelName of inverseSolutionChannelNames) {
    const i = index.get(normalizeChannelName(modelChannelName));
    if (i === undefined) return null;
    matchedVoltages.push(voltages[i]);
  }
  // matchedVoltages are the recording voltages, but then put in the correct InverseSolution order
  return matchedVoltages;
}

// Main entry point for Electrical Source Imaging. Called on each EEG plot click with
// the loaded inverse filter model and a snapshot of the current channel state.
// The model's flatSourceFilters is pre-computed at file-load time by parseInverseSolutionFieldtrip,
// so this function only performs the fast per-click matrix multiply.
//
// @param {object} inverseSolution - parsed inverse filter model from parseInverseSolutionFieldtrip:
//   { format, inverseSolutionMethod, flatSourceFilters, insideSourcePositions, nInsideSources, nChannels, inverseSolutionChannelNames, ... }
// @param {object} channelSnapshot - per-click EEG state lifted from EegViewer:
//   { isIntracranial: boolean, channelNames: string[], channelTypes: Array, voltages: number[] }
// @returns {{ maxSourcePowerLocation: number[], sourcePowerConnectomes: object, sourcePowerVolume: object }|null|[]}
//   an object exposing all three as lazy, memoized getters — each is only actually built (and
//   cached) the first time it's read, so a representation nothing ends up reading this click
//   never pays for its own conversion. Also null when the recording is missing a channel the model needs,
//   or one of the channels it needs isn't itself typed EEG (see matchVoltagesToInverseSolution
//   and findNonEegChannelsAmongNeeded) — either way the computation can't run at all, not just
//   degrade. Deliberately scoped to just the model's own channels, not the recording's
//   overall majority type — extra non-EEG channels the model doesn't need don't block this.
export function electricalSourceImaging(inverseSolution, channelSnapshot) {
  if (!inverseSolution) return null;
  if (!channelSnapshot?.voltages?.length) return null;
  if (inverseSolution.format === 'FieldTrip') {
    if (!inverseSolution?.flatSourceFilters?.length) return [];

    const {
      flatSourceFilters,
      insideSourcePositions,
      nInsideSources,
      nChannels,
      sourceVolumeIndices,
      gridDimensions,
      pixDims,
      affine,
      inverseSolutionChannelNames,
      inverseSolutionMethod = null, // e.g. 'eLORETA' — the ESI layer's subtype (see detectInverseSolutionMethod)
    } = inverseSolution;

    // ESI inverse filters are computed from scalp EEG models — applying them to a channel
    // that isn't itself typed EEG would produce nonsensical results, even if its name matches
    // one of the model's own channels.
    if (
      findNonEegChannelsAmongNeeded(
        channelSnapshot.channelNames,
        channelSnapshot.channelTypes,
        inverseSolutionChannelNames
      ).length > 0
    ) {
      return null;
    }

    const channelVoltages = matchVoltagesToInverseSolution(
      channelSnapshot.channelNames,
      channelSnapshot.voltages,
      inverseSolutionChannelNames
    );
    if (!channelVoltages) return null; // recording is missing a channel the model needs

    const sourcePowers = calculateSourcePower({
      flatSourceFilters,
      channelVoltages,
      nInsideSources,
      nChannels,
    });

    // getMaxSourcePowerLocation/sourcePowerConnectomes/sourcePowerVolume below are accessor ("get")
    // properties, not plain fields — building this object doesn't run either conversion.
    // A getter's body only executes the moment something actually reads that property
    // (e.g. NiiViewer reading .sourcePowerConnectomes while in connectome mode);
    // its `return` is just that getter function's own, same as any function.
    //
    // The first read of a given property builds it and caches the result (see the ??= below);
    // every later read of that same property — e.g. toggling back to a mode already visited
    // this click — returns the cached value instead of recomputing. Toggling to the *other*
    // mode for the first time still pays for that mode's conversion once. Nothing explicitly
    // clears the cache — the next EEG click produces an entirely new esiLayer object (fresh
    // cachedMaxSourcePowerLocation/cachedConnectomes/cachedVolume, starting at null), and this
    // one is simply discarded.
    let cachedMaxSourcePowerLocation = null;
    let cachedConnectomes = null;
    let cachedVolume = null;
    return {
      // location of the max source power => used to set crosshair automatically to the highest source loc
      get maxSourcePowerLocation() {
        return (cachedMaxSourcePowerLocation ??= getMaxSourcePowerLocation({
          sourcePowers,
          insideSourcePositions,
        }));
      },
      // Source Powers visualised as connectome
      get sourcePowerConnectomes() {
        return (cachedConnectomes ??= convertSourcePowersToConnectome(
          insideSourcePositions,
          sourcePowers,
          inverseSolutionMethod
        ));
      },
      // Source Powers visualised as volume
      get sourcePowerVolume() {
        return (cachedVolume ??= convertSourcePowersToVolume(
          sourceVolumeIndices,
          sourcePowers,
          gridDimensions,
          pixDims,
          affine,
          inverseSolutionMethod
        ));
      },
    };
  } else {
    throw new Error(`inverseFilter object has unkown/empty 'format' parameter.`);
  }
}
