import { NVImage } from '@niivue/niivue';
import { ESI_LAYER_URL } from '@/utils/NiiViewer.utils';
import { normalizeChannelName } from '@/utils/channelNameUtils';
import { indexOfMax } from '@/utils/arrayAndMatrixMathUtils';
export {
  estimateGridSpacing,
  isParallel,
  isCoplanar,
  pickIndependentBasis,
  findSourceGridBasis,
  mapPositionsToGridIndices,
  buildAffineMatrix,
  detectInverseSolutionMethod,
} from '@/utils/inverseSolutionGridUtils';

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
