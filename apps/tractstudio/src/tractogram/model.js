// Immutable tractogram geometry + non-destructive editing state & bundle manager.
//
// Design invariants:
// - `sourceVertices` is NEVER mutated during selection, classification, or export.
// - Each streamline has a stable 0-based integer `id` from `0 .. streamlineCount - 1`.
// - Selection (`selected: Uint8Array`) is completely independent of review state
//   (`reviewState: Uint8Array`: 0=unreviewed, 1=accepted, 2=rejected, 3=uncertain).
// - An optional explicit `userTransform` (4x4 RAS+ mm affine) can be applied to produce
//   `vertices` (world-display / working coordinates) while keeping `sourceVertices` intact.

import { BUNDLE_PALETTE, REVIEW_STATE } from "../config.js";
import {
  clone4,
  computePointsBounds,
  identity4,
  isIdentity4,
  transformVertices,
} from "../coordinates/affine.js";

let nextTractogramUid = 1;
let nextBundleUid = 1;

export function createTractogram({
  name,
  format,
  vertices,
  offsets,
  sha256 = "",
  sourceHeader = null,
  dpv = {},
  dps = {},
  groups = {},
  weights = null,
  warnings = [],
}) {
  if (!(vertices instanceof Float32Array)) {
    throw new Error("Tractogram vertices must be a Float32Array.");
  }
  if (!(offsets instanceof Uint32Array) || offsets.length < 1) {
    throw new Error("Tractogram offsets must be a non-empty Uint32Array.");
  }
  const streamlineCount = offsets.length - 1;
  const vertexCount = Math.floor(vertices.length / 3);
  if (offsets[0] !== 0 || offsets[streamlineCount] > vertexCount) {
    throw new Error("Tractogram offsets are inconsistent with vertex count.");
  }

  const streamlineIds = new Uint32Array(streamlineCount);
  for (let i = 0; i < streamlineCount; i += 1) streamlineIds[i] = i;

  // Preserve original geometry as an immutable source snapshot.
  const sourceVertices = new Float32Array(vertices);
  const workingVertices = new Float32Array(sourceVertices);
  const bounds = computePointsBounds(workingVertices);

  // Per-streamline axis-aligned bounding boxes (6 floats per streamline: minX..maxZ).
  const streamlineBounds = computeStreamlineBounds(workingVertices, offsets);

  const selection = new Uint8Array(streamlineCount);
  const reviewState = new Uint8Array(streamlineCount); // defaults to UNREVIEWED (0)

  const id = `tract_${nextTractogramUid++}`;
  const bundles = buildInitialBundles(id, name, streamlineCount, groups);

  return {
    id,
    name,
    format,
    sha256,
    sourceHeader,
    streamlineCount,
    vertexCount,
    streamlineIds,
    sourceVertices,
    vertices: workingVertices,
    offsets,
    bounds,
    streamlineBounds,
    dpv,
    dps,
    groups,
    weights,
    warnings: [...warnings],
    userTransform: identity4(),
    selection,
    reviewState,
    bundles,
    activeBundleId: bundles[0]?.id ?? null,
  };
}

export function computeStreamlineBounds(vertices, offsets) {
  const n = offsets.length - 1;
  const out = new Float32Array(n * 6);
  for (let s = 0; s < n; s += 1) {
    const start = offsets[s];
    const end = offsets[s + 1];
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let v = start; v < end; v += 1) {
      const x = vertices[v * 3];
      const y = vertices[v * 3 + 1];
      const z = vertices[v * 3 + 2];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    const base = s * 6;
    out[base] = minX;
    out[base + 1] = minY;
    out[base + 2] = minZ;
    out[base + 3] = maxX;
    out[base + 4] = maxY;
    out[base + 5] = maxZ;
  }
  return out;
}

function buildInitialBundles(tractogramId, name, streamlineCount, groups) {
  const groupNames = Object.keys(groups ?? {});
  const allIndices = new Uint32Array(streamlineCount);
  for (let i = 0; i < streamlineCount; i += 1) allIndices[i] = i;

  if (groupNames.length === 0) {
    return [
      createBundle({
        tractogramId,
        name: stripTractExtension(name),
        indices: allIndices,
        color: BUNDLE_PALETTE[0],
        isPrimary: true,
      }),
    ];
  }

  // Expose each named TRX group as a visible, individually coloured bundle so
  // "Bundle colour" works immediately and toggling a bundle isolates/hides it directly.
  const assigned = new Uint8Array(streamlineCount);
  const bundles = [];
  groupNames.forEach((groupName, idx) => {
    const raw = groups[groupName];
    const indices = raw instanceof Uint32Array ? new Uint32Array(raw) : Uint32Array.from(raw);
    for (let i = 0; i < indices.length; i += 1) {
      if (indices[i] < streamlineCount) assigned[indices[i]] = 1;
    }
    bundles.push(
      createBundle({
        tractogramId,
        name: groupName,
        indices,
        color: BUNDLE_PALETTE[idx % BUNDLE_PALETTE.length],
        isPrimary: false,
        visible: true,
        sourceGroup: groupName,
      }),
    );
  });

  // Keep any streamlines not covered by a named group visible in an Unassigned bundle.
  const unassigned = [];
  for (let s = 0; s < streamlineCount; s += 1) {
    if (!assigned[s]) unassigned.push(s);
  }
  if (unassigned.length > 0) {
    bundles.push(
      createBundle({
        tractogramId,
        name: "Unassigned",
        indices: Uint32Array.from(unassigned),
        color: BUNDLE_PALETTE[bundles.length % BUNDLE_PALETTE.length],
        isPrimary: false,
        visible: true,
        isSyntheticUnassigned: true,
      }),
    );
  }
  return bundles;
}

export function createBundle({
  id = null,
  tractogramId,
  name,
  indices,
  color = BUNDLE_PALETTE[0],
  visible = true,
  isPrimary = false,
  sourceGroup = null,
  isSyntheticUnassigned = false,
}) {
  let resolvedId;
  if (typeof id === "string" && id.trim()) {
    resolvedId = id.trim();
    const match = /^bundle_(\d+)$/.exec(resolvedId);
    if (match) {
      const num = Number.parseInt(match[1], 10);
      if (Number.isSafeInteger(num) && num >= nextBundleUid) {
        nextBundleUid = num + 1;
      }
    }
  } else {
    resolvedId = `bundle_${nextBundleUid++}`;
  }
  return {
    id: resolvedId,
    tractogramId,
    name: String(name || "Bundle").trim() || "Bundle",
    indices: indices instanceof Uint32Array ? new Uint32Array(indices) : Uint32Array.from(indices),
    color: [color[0], color[1], color[2], color[3] ?? 255],
    visible: Boolean(visible),
    isPrimary: Boolean(isPrimary),
    sourceGroup,
    isSyntheticUnassigned: Boolean(isSyntheticUnassigned),
  };
}

export function stripTractExtension(filename) {
  return String(filename || "tractogram")
    .replace(/\.(tck|trk|trx)(\.gz)?$/i, "")
    .trim() || "tractogram";
}

/**
 * Apply an explicit 4x4 affine to `sourceVertices` non-destructively.
 * Always transforms from `sourceVertices` so repeated transforms never accumulate rounding error.
 */
export function setTractogramTransform(tractogram, affine4) {
  tractogram.userTransform = clone4(affine4);
  if (isIdentity4(affine4)) {
    tractogram.vertices.set(tractogram.sourceVertices);
  } else {
    transformVertices(affine4, tractogram.sourceVertices, tractogram.vertices);
  }
  tractogram.bounds = computePointsBounds(tractogram.vertices);
  tractogram.streamlineBounds = computeStreamlineBounds(tractogram.vertices, tractogram.offsets);
  return tractogram;
}

/**
 * Return a boolean visibility mask (Uint8Array) of length `streamlineCount`
 * indicating which streamlines are currently visible based on bundle visibility
 * and review-state display filters.
 */
export function computeVisibilityMask(tractogram, { showRejected = false, showUncertain = true } = {}) {
  const n = tractogram.streamlineCount;
  const visible = new Uint8Array(n);
  for (const bundle of tractogram.bundles) {
    if (!bundle.visible) continue;
    const idx = bundle.indices;
    for (let i = 0; i < idx.length; i += 1) {
      const s = idx[i];
      if (s < n) visible[s] = 1;
    }
  }
  const states = tractogram.reviewState;
  for (let s = 0; s < n; s += 1) {
    if (!visible[s]) continue;
    if (!showRejected && states[s] === REVIEW_STATE.REJECTED) visible[s] = 0;
    else if (!showUncertain && states[s] === REVIEW_STATE.UNCERTAIN) visible[s] = 0;
  }
  return visible;
}

export function getSelectedIndices(tractogram) {
  const sel = tractogram.selection;
  let count = 0;
  for (let i = 0; i < sel.length; i += 1) if (sel[i]) count += 1;
  const out = new Uint32Array(count);
  let k = 0;
  for (let i = 0; i < sel.length; i += 1) if (sel[i]) out[k++] = i;
  return out;
}

/**
 * Invert selection across all currently visible streamlines:
 * - Visible unselected streamlines become selected (1).
 * - Previously selected streamlines become unselected (0).
 * - Non-visible (hidden/rejected) streamlines stay unselected (0) so inverting
 *   and rejecting never unexpectedly touches hidden bundles.
 */
export function invertSelectionMask(tractogram, visibilityMask = null) {
  const sel = tractogram.selection;
  const n = tractogram.streamlineCount;
  let count = 0;
  for (let s = 0; s < n; s += 1) {
    if (visibilityMask && !visibilityMask[s]) {
      sel[s] = 0;
    } else {
      sel[s] = sel[s] ? 0 : 1;
      if (sel[s]) count += 1;
    }
  }
  return count;
}

/**
 * Return indices of all visible streamlines that are NOT currently selected.
 * Used by "Keep only selected" to reject every unselected visible streamline in one reversible step.
 */
export function getUnselectedVisibleIndices(tractogram, visibilityMask = null) {
  const sel = tractogram.selection;
  const n = tractogram.streamlineCount;
  const out = [];
  for (let s = 0; s < n; s += 1) {
    if (visibilityMask && !visibilityMask[s]) continue;
    if (!sel[s]) out.push(s);
  }
  return Uint32Array.from(out);
}

export function getSubsetIndices(tractogram, subset = "retained", bundleId = null) {
  const n = tractogram.streamlineCount;
  const states = tractogram.reviewState;
  const sel = tractogram.selection;
  let scope = null;
  if (bundleId) {
    const bundle = tractogram.bundles.find((b) => b.id === bundleId);
    if (bundle) {
      scope = new Uint8Array(n);
      for (let i = 0; i < bundle.indices.length; i += 1) scope[bundle.indices[i]] = 1;
    }
  }
  const indices = [];
  for (let s = 0; s < n; s += 1) {
    if (scope && !scope[s]) continue;
    const st = states[s];
    if (subset === "all") indices.push(s);
    else if (subset === "retained" && st !== REVIEW_STATE.REJECTED) indices.push(s);
    else if (subset === "accepted" && st === REVIEW_STATE.ACCEPTED) indices.push(s);
    else if (subset === "rejected" && st === REVIEW_STATE.REJECTED) indices.push(s);
    else if (subset === "uncertain" && st === REVIEW_STATE.UNCERTAIN) indices.push(s);
    else if (subset === "selected" && sel[s]) indices.push(s);
  }
  return Uint32Array.from(indices);
}

export function summarizeReviewStates(tractogram, indices = null) {
  const states = tractogram.reviewState;
  const sel = tractogram.selection;
  let total = 0;
  let unreviewed = 0;
  let accepted = 0;
  let rejected = 0;
  let uncertain = 0;
  let selected = 0;
  if (indices) {
    total = indices.length;
    for (let i = 0; i < indices.length; i += 1) {
      const s = indices[i];
      if (sel[s]) selected += 1;
      const st = states[s];
      if (st === REVIEW_STATE.ACCEPTED) accepted += 1;
      else if (st === REVIEW_STATE.REJECTED) rejected += 1;
      else if (st === REVIEW_STATE.UNCERTAIN) uncertain += 1;
      else unreviewed += 1;
    }
  } else {
    total = tractogram.streamlineCount;
    for (let s = 0; s < total; s += 1) {
      if (sel[s]) selected += 1;
      const st = states[s];
      if (st === REVIEW_STATE.ACCEPTED) accepted += 1;
      else if (st === REVIEW_STATE.REJECTED) rejected += 1;
      else if (st === REVIEW_STATE.UNCERTAIN) uncertain += 1;
      else unreviewed += 1;
    }
  }
  return {
    total,
    retained: total - rejected,
    unreviewed,
    accepted,
    rejected,
    uncertain,
    selected,
  };
}

/**
 * Extract a subset of streamlines (with preserved dpv, dps, weights, and exact vertices)
 * for export or derived bundle operations. Never mutates the source tractogram.
 */
export function extractSubsetData(tractogram, indices) {
  const { vertices, offsets, dpv, dps, weights } = tractogram;
  let totalVerts = 0;
  for (let i = 0; i < indices.length; i += 1) {
    const s = indices[i];
    totalVerts += offsets[s + 1] - offsets[s];
  }
  const outVertices = new Float32Array(totalVerts * 3);
  const outOffsets = new Uint32Array(indices.length + 1);
  const outDpv = {};
  for (const key of Object.keys(dpv)) outDpv[key] = new Float32Array(totalVerts);
  const outDps = {};
  for (const key of Object.keys(dps)) outDps[key] = new Float32Array(indices.length);
  const outWeights = weights ? new Float32Array(indices.length) : null;

  let vCursor = 0;
  for (let i = 0; i < indices.length; i += 1) {
    const s = indices[i];
    const start = offsets[s];
    const end = offsets[s + 1];
    const len = end - start;
    outOffsets[i] = vCursor;
    outVertices.set(vertices.subarray(start * 3, end * 3), vCursor * 3);
    for (const key of Object.keys(dpv)) {
      outDpv[key].set(dpv[key].subarray(start, end), vCursor);
    }
    for (const key of Object.keys(dps)) {
      outDps[key][i] = dps[key][s];
    }
    if (outWeights) outWeights[i] = weights[s];
    vCursor += len;
  }
  outOffsets[indices.length] = vCursor;

  return {
    vertices: outVertices,
    offsets: outOffsets,
    originalIds: Uint32Array.from(indices),
    dpv: outDpv,
    dps: outDps,
    weights: outWeights,
  };
}
