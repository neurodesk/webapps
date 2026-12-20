// EEG topography utilities
// Electrode position parsing lives in src/loaders/parseElectrodePositionElc.js (and future format parsers alongside it).

import convexHull from 'convex-hull';
import { parseElectrodeContactName } from './electrodeContactName';
import { ELECTRODE_LAYER_URL } from '@/utils/NiiViewer.utils';

// ─── Channel matching ───────────────────────────────────────────────────────
// Maps raw EEG channel names onto parsed electrode template positions.

// Strips recording-type prefixes ("EEG ", "MEG ") and dash reference suffixes ("-Ref", "-A1", etc.)
// so that "EEG Fp1-Ref" normalises to "fp1" for lookup. Does not touch spaces within the
// remaining name — some formats (e.g. sEEG contact labels like "R latOrbG1") use a space
// as part of the label itself, not as a suffix separator.
export function normalizeChannelName(name) {
  return name
    .replace(/^(eeg|meg)\s+/i, '') // remove leading "EEG " / "MEG " prefix
    .replace(/-.*$/, '') // remove dash suffix (e.g. -Ref, -A1)
    .toLowerCase();
}

/**
 * Finds channel names that occur more than once (after normalizeChannelName) — used to
 * reject a recording outright at load time rather than silently mishandle it downstream.
 * A duplicate name is more than a cosmetic problem: channelSettings keys its per-channel
 * type/bad state by name, so two channels sharing a name already collapse into one shared
 * entry today; ESI's channel matching likewise can't tell which physical channel a model's
 * channel name refers to and has to refuse to compute for it (see
 * electricalSourceImagingUtils.js's buildChannelNameIndex).
 *
 * @param {string[]} channelNames
 * @returns {string[]} the (normalized) names that occur more than once, deduplicated —
 *   empty when every name is unique
 */
export function findDuplicateChannelNames(channelNames) {
  const seen = new Set();
  const duplicates = new Set();
  for (const name of channelNames) {
    const normalized = normalizeChannelName(name);
    if (seen.has(normalized)) duplicates.add(normalized);
    seen.add(normalized);
  }
  return [...duplicates];
}

/**
 * Match raw EEG channel names against a parsed electrode position list.
 *
 * @param {string[]} channelNames  - channel labels from the EEG recording
 * @param {{ label: string, x: number, y: number, z: number }[]} electrodes - from parseElectrodePositionElc
 * @returns {{ matched: { channelIdx: number, name: string, pos: object }[], unmatchedNames: string[] }}
 */
export function matchChannelsToPositions(channelNames, electrodes) {
  // Build a lookup map from normalised electrode label → electrode object
  const lookup = new Map();
  for (const el of electrodes) {
    lookup.set(el.label.toLowerCase(), el);
  }

  const matched = [];
  const unmatchedNames = [];

  for (let i = 0; i < channelNames.length; i++) {
    const name = channelNames[i];
    const pos = lookup.get(normalizeChannelName(name));
    if (pos) {
      matched.push({ channelIdx: i, name, pos });
    } else {
      unmatchedNames.push(name);
    }
  }

  return { matched, unmatchedNames };
}

// ─── Scalp mesh geometry & voltage interpolation ───────────────────────────
// Builds the triangulated scalp surface and colours it (and per-electrode
// markers) from matched channel voltages.

// A closed surface needs at least four points: three only make a flat triangle
export const MIN_MESH_ELECTRODES = 4;

/**
 * Build a triangulated scalp mesh from electrode positions.
 *
 * A convex hull of the raw positions can leave out electrodes that sit slightly inside
 * it (in concave regions of the head, or among densely spaced 10-05 positions), so they
 * would get a vertex but no triangle. To make every electrode part of the surface, the
 * electrodes are first projected onto a sphere fitted to them (centre = centroid,
 * radius = mean distance to the centroid). Every point on a sphere lies on its convex
 * hull, so the hull of the projected points contains every electrode. That triangulation
 * is then applied to the original positions, so the mesh follows the actual head shape.
 *
 * Vertex order in the output matches the input electrodes array, so
 * electrodes[i] corresponds to vertices[i*3 .. i*3+2].
 *
 * @param {{ label, x, y, z }[]} electrodes - at least four electrode positions
 * @returns {{ vertices: Float32Array, indices: Uint32Array }}
 * @throws {Error} when there are fewer than four electrodes, when all electrodes are at
 *   (nearly) the same position or in one plane, or when an electrode lies at the fitted
 *   sphere's centre
 */
export function buildElectrodeMesh(electrodes) {
  const n = electrodes.length;

  if (n < MIN_MESH_ELECTRODES) {
    throw new Error('At least four electrodes are required.');
  }

  // Original electrode coordinates
  const vertices = electrodes.map((e) => [e.x, e.y, e.z]);

  // Estimate sphere centre as the centroid
  const center = [0, 1, 2].map((k) => vertices.reduce((sum, p) => sum + p[k], 0) / n);

  // Estimate sphere radius as the mean distance from the centre
  const radius =
    vertices.reduce((sum, p) => {
      const dx = p[0] - center[0];
      const dy = p[1] - center[1];
      const dz = p[2] - center[2];
      return sum + Math.sqrt(dx * dx + dy * dy + dz * dz);
    }, 0) / n;

  if (radius < 1e-12) {
    throw new Error('Electrode coordinates have near-zero spatial extent.');
  }

  // Project electrodes onto the sphere
  const projected = vertices.map((p) => {
    const dx = p[0] - center[0];
    const dy = p[1] - center[1];
    const dz = p[2] - center[2];
    const distance = Math.hypot(dx, dy, dz);

    if (distance < 1e-12) {
      throw new Error('An electrode lies at the estimated sphere centre.');
    }

    return [
      center[0] + (dx / distance) * radius,
      center[1] + (dy / distance) * radius,
      center[2] + (dz / distance) * radius,
    ];
  });

  // Compute convex hull on the projected spherical points
  const faces = convexHull(projected);

  // Points in one plane (e.g. a flat 2D layout) don't enclose anything, so there are no triangles
  if (faces.length === 0) {
    throw new Error('All electrodes lie in one plane.');
  }

  // Sanity check: on a sphere every electrode should end up in a triangle.
  // Only when a template has two electrodes in the same direction from the
  // centre, one would be discarded.
  // Warn rather than throw — a mesh with a small hole beats no topography at all.
  const hullVertices = new Set(faces.flat());
  const missingLabels = electrodes.filter((_, i) => !hullVertices.has(i)).map((e) => e.label);
  if (missingLabels.length > 0) {
    console.warn(
      `buildElectrodeMesh: ${missingLabels.length} electrode(s) not part of the mesh:`,
      missingLabels
    );
  }

  // Return original coordinates and hull triangle indices
  return {
    // NiiVue expects all vertex positions as a single flat Float32Array: [x0,y0,z0, x1,y1,z1, ...]
    // One electrode = one vertex = three consecutive numbers. 346 electrodes → 1038 numbers.
    vertices: new Float32Array(vertices.flat()),
    // Flattens the faces into a Uint32Array [i0,j0,k0, i1,j1,k1, ...] of indices NiiVue expects
    // Each triplet references three vertex indices that form one triangle on the mesh surface.
    indices: new Uint32Array(faces.flat()),
  };
}

/**
 * Debugging helper only — not part of the normal app flow. Downloads an array of scalars
 * (e.g. a mesh's Float32Array vertices or per-vertex colours) as a plain-text file with
 * one value per line, so it can be inspected or loaded into another tool (MATLAB, Python, ...).
 * Triggers a browser download via a temporary <a download> link.
 *
 * @param {ArrayLike<number>} array - values to write (Float32Array, Uint32Array, plain array, ...)
 * @param {string} filename         - name of the downloaded file, e.g. 'vertices.txt'
 * @returns {void}
 */
// eslint-disable-next-line no-unused-vars -- kept on purpose as a debugging helper
function downloadArray(array, filename) {
  const text = Array.from(array).join('\n');
  const blob = new Blob([text], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);

  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();

  URL.revokeObjectURL(url);
}

/**
 * Gaussian radial basis interpolation at a single 3D query point.
 * Uses Euclidean distance in MNI mm space — no unit-sphere projection needed
 * since electrode positions from .elc already follow the actual head shape.
 *
 * @param {[number,number,number]} queryXYZ
 * @param {[number,number,number][]} matchedXYZ  - positions of matched electrodes
 * @param {number[]} voltages                    - voltage per matched electrode
 * @param {number} sigma                         - falloff in mm (default 30mm ≈ 2 electrode spacings)
 * @returns {number}
 */
export function gaussianRBF(queryXYZ, matchedXYZ, voltages, sigma = 30) {
  let weightedSum = 0;
  let weightSum = 0;
  const twoSigmaSq = 2 * sigma * sigma;

  for (let i = 0; i < matchedXYZ.length; i++) {
    const dx = queryXYZ[0] - matchedXYZ[i][0];
    const dy = queryXYZ[1] - matchedXYZ[i][1];
    const dz = queryXYZ[2] - matchedXYZ[i][2];
    const w = Math.exp(-(dx * dx + dy * dy + dz * dz) / twoSigmaSq);
    weightedSum += w * voltages[i];
    weightSum += w;
  }

  return weightSum > 0 ? weightedSum / weightSum : 0;
}

/**
 * Nearest-neighbour interpolation at a single 3D query point: copies the voltage of
 * the closest matched electrode. Gives a patchwork of flat regions (one per matched
 * electrode) rather than a smooth map — mainly useful to check which electrode drives
 * which part of the mesh.
 *
 * @param {[number,number,number]} queryXYZ
 * @param {[number,number,number][]} matchedXYZ  - positions of matched electrodes
 * @param {number[]} voltages                    - voltage per matched electrode
 * @returns {number} the closest electrode's voltage, or NaN when matchedXYZ is empty
 */
export function nearestNeighbour(queryXYZ, matchedXYZ, voltages) {
  if (matchedXYZ.length === 0) {
    return NaN;
  }

  let minDistanceSquared = Infinity;
  let nearestIndex = -1;

  for (let j = 0; j < matchedXYZ.length; j++) {
    const dx = queryXYZ[0] - matchedXYZ[j][0];
    const dy = queryXYZ[1] - matchedXYZ[j][1];
    const dz = queryXYZ[2] - matchedXYZ[j][2];

    const distanceSquared = dx * dx + dy * dy + dz * dz;

    if (distanceSquared < minDistanceSquared) {
      minDistanceSquared = distanceSquared;
      nearestIndex = j;
    }
  }

  return voltages[nearestIndex];
}

/**
 * Inverse-distance weighted (IDW) interpolation at a single 3D query point, using only
 * the k nearest matched electrodes. Each one's weight is 1 / distance^p, so closer
 * electrodes count more; a higher p makes the map follow the nearest electrode more
 * closely, a lower p smooths it out. Unlike gaussianRBF this is a true interpolant:
 * at an electrode's own position it returns exactly that electrode's voltage.
 *
 * @param {[number,number,number]} queryXYZ
 * @param {[number,number,number][]} matchedXYZ  - positions of matched electrodes
 * @param {number[]} voltages                    - voltage per matched electrode
 * @param {number} k                             - number of nearest electrodes to use (default 5)
 * @param {number} p                             - distance power (default 2 = inverse squared distance)
 * @returns {number} the weighted voltage, or NaN when matchedXYZ is empty
 */
export function inverseDistanceWeighting(queryXYZ, matchedXYZ, voltages, k = 5, p = 2) {
  const neighbours = [];

  for (let j = 0; j < matchedXYZ.length; j++) {
    const dx = queryXYZ[0] - matchedXYZ[j][0];
    const dy = queryXYZ[1] - matchedXYZ[j][1];
    const dz = queryXYZ[2] - matchedXYZ[j][2];

    const distanceSquared = dx * dx + dy * dy + dz * dz;

    // Return the exact voltage if coordinates coincide
    if (distanceSquared < 1e-24) {
      return voltages[j];
    }

    neighbours.push({
      index: j,
      distance: Math.sqrt(distanceSquared),
    });
  }

  if (neighbours.length === 0) {
    return NaN;
  }

  // Select the k nearest neighbours
  neighbours.sort((a, b) => a.distance - b.distance);
  const nearest = neighbours.slice(0, Math.min(k, neighbours.length));

  // Compute inverse-distance weights
  let weightedSum = 0;
  let weightSum = 0;

  for (const neighbour of nearest) {
    const weight = 1 / Math.pow(neighbour.distance, p);

    weightedSum += weight * voltages[neighbour.index];
    weightSum += weight;
  }

  // Normalized weighted average (weights sum to 1)
  return weightedSum / weightSum;
}

/**
 * Compute a per-vertex scalar (voltage) for every vertex in the electrode mesh.
 * Vertices that sit at a matched electrode take that electrode's recorded voltage
 * directly, so the mesh surface matches the electrode marker colour exactly there.
 * All other (unmatched) vertices are filled in by the chosen interpolation method,
 * using the settings set in the switch below (tune them there):
 *   - 'idw'     (default) inverse-distance weighting over the nearest matched electrodes
 *               (see inverseDistanceWeighting)
 *   - 'rbf'     Gaussian radial basis weighting over all matched electrodes (see gaussianRBF).
 *               This is a weighted average, not a true interpolant, which is why matched
 *               vertices bypass it — otherwise their own voltage would be blended away.
 *   - 'nearest' copies the voltage of the nearest matched electrode (see nearestNeighbour)
 * When there are no matched electrodes at all, unmatched vertices come back as NaN
 * for 'idw' and 'nearest', and as 0 for 'rbf'.
 *
 * @param {{ label, x, y, z }[]} electrodes  - full electrode list (determines vertex order)
 * @param {{ pos: { label, x, y, z } }[]} matched - matched channel entries from matchChannelsToPositions
 * @param {number[]} voltages                 - voltage per matched entry (same order as matched)
 * @param {'idw'|'rbf'|'nearest'} [method='idw'] - interpolation method for unmatched vertices
 * @returns {Float32Array}
 * @throws {Error} for an unknown method
 */
export function interpolateMeshVoltages(electrodes, matched, voltages, method = 'idw') {
  // Pick the interpolation method and its settings once, before the loop.
  // Tune k/p (IDW) or sigma (RBF) here.
  let interpolate;
  switch (method) {
    case 'idw':
      interpolate = (queryXYZ, matchedXYZ, voltages) =>
        inverseDistanceWeighting(queryXYZ, matchedXYZ, voltages, 5, 2); // k = 5 neighbours, p = 2
      break;
    case 'rbf':
      interpolate = (queryXYZ, matchedXYZ, voltages) =>
        gaussianRBF(queryXYZ, matchedXYZ, voltages, 30); // sigma = 30 mm
      break;
    case 'nearest':
      interpolate = nearestNeighbour;
      break;
    default:
      throw new Error(`Unknown interpolation method: ${method}`);
  }

  const matchedXYZ = matched.map((m) => [m.pos.x, m.pos.y, m.pos.z]);
  const scalars = new Float32Array(electrodes.length);

  for (let i = 0; i < electrodes.length; i++) {
    const electrode = electrodes[i];
    // check if the current electrode has been matched to a electrode position
    // returns an index when found and -1 when no match is found
    const matchedIndex = matched.findIndex((m) => m.pos.label === electrode.label);

    scalars[i] =
      matchedIndex === -1 // if no match => interpolate, if there is a match => take voltage
        ? interpolate([electrode.x, electrode.y, electrode.z], matchedXYZ, voltages)
        : voltages[matchedIndex];
  }
  //downloadArray(scalars, "voltages.txt");
  return scalars;
}

/**
 * Build one marker per template electrode for rendering individual electrode
 * positions alongside the interpolated mesh surface. Matched electrodes carry
 * their real, signed voltage so they can be highlighted distinctly from the
 * rest of the template grid, which has no recorded data to show.
 *
 * @param {{ label, x, y, z }[]} electrodes  - full electrode list from the template
 * @param {{ pos: { label, x, y, z } }[]} matched - matched channels from matchChannelsToPositions
 * @param {number[]} voltages                 - voltage per matched entry (same order as matched)
 * @returns {{ label, x, y, z, isMatched, value }[]}
 */
export function buildElectrodeMarkers(electrodes, matched, voltages) {
  const voltageByLabel = new Map();
  matched.forEach((m, i) => voltageByLabel.set(m.pos.label, voltages[i] ?? 0));

  return electrodes.map((e) => {
    const isMatched = voltageByLabel.has(e.label);
    return {
      label: e.label,
      x: e.x,
      y: e.y,
      z: e.z,
      isMatched,
      value: isMatched ? voltageByLabel.get(e.label) : 0,
    };
  });
}

// ─── Electrode matrix & intracranial connectome ────────────────────────────
// Groups contacts into probe/group shafts for the matrix view (any channel type —
// EEG or SEEG) and the 3D connectome layer (SEEG-specific, see below).

/**
 * Groups channel names by parsed electrode group and number-within-group, sorted ascending
 * within each group — the row/column structure the topography matrix renders. Works for
 * any channel type (EEG or SEEG) whose names fit the group+number shape, e.g. "B1"/"B2"
 * or a high-density EEG net's "E1".."E208". Needs only channel names + a voltage per
 * channel index, no electrode positions, since this view has no position-file gate.
 * Channels that don't fit the group+number shape (e.g. "ECG") aren't dropped — they're
 * returned separately in `ungrouped`, named-column entries rather than a numbered
 * group+number row. (Named `ungrouped`, not `other`, to avoid confusion with the
 * channelSettings 'other' channel *type*, a separate concept.)
 *
 * @param {string[]} channelNames
 * @param {number[]} voltages  - one per channelNames index
 * @returns {{
 *   groups: { group: string, contacts: { numberInGroup: number, channelIdx: number, voltage: number }[] }[],
 *   ungrouped: { channelIdx: number, name: string, voltage: number }[]
 */
export function buildElectrodeMatrix(channelNames, voltages) {
  // Keyed by the lowercased group so casing differences never split one physical probe into
  // two rows; the display label itself (e.g. "E", not "e") comes from the first channel seen
  // for that group, via parseElectrodeContactName's groupLabel.
  const groupMap = new Map(); // lowercased group -> { label, contacts }
  const ungrouped = [];

  channelNames.forEach((name, channelIdx) => {
    const parsed = parseElectrodeContactName(name);
    if (!parsed) {
      ungrouped.push({ channelIdx, name, voltage: voltages[channelIdx] ?? 0 }); // doesn't fit the group+number shape
      return;
    }
    const { group, groupLabel, numberInGroup } = parsed;
    if (!groupMap.has(group)) groupMap.set(group, { label: groupLabel, contacts: [] });
    groupMap.get(group).contacts.push({
      numberInGroup,
      channelIdx,
      voltage: voltages[channelIdx] ?? 0,
    });
  });

  const groups = Array.from(groupMap.entries())
    .sort(([a], [b]) => a.localeCompare(b)) // alphabetical row order, e.g. "b" before "b'"
    .map(([, { label, contacts }]) => ({
      group: label,
      contacts: contacts.slice().sort((a, b) => a.numberInGroup - b.numberInGroup), // ascending column order
    }));

  return { groups, ungrouped };
}

// ─── Matrix rendering helpers ───────────────────────────────────────────────
// Pure layout helpers for EegMatrixViewer — splitting channels by type and wrapping a wide
// electrode group's contacts onto multiple lines are both plain array transforms, easier to
// unit-test here than inside the component.

/**
 * Splits channel names/voltages into per-type buckets so the matrix can render EEG and
 * SEEG contacts as separate sections (a recording can mix both, since channel type is now
 * user-editable per channel in the Montage Editor). Each bucket keeps its entries in
 * original channel order, with voltages aligned 1:1 to names.
 *
 * @param {string[]} channelNames
 * @param {number[]} voltages - one per channelNames index
 * @param {(string|undefined)[]} channelTypes - one channelSettings type ('eeg'|'seeg'|'other'
 *   |undefined) per channelNames index
 * @returns {{
 *   eeg: { names: string[], voltages: number[] },
 *   seeg: { names: string[], voltages: number[] },
 *   other: { names: string[], voltages: number[] }
 * }}
 */
export function splitChannelsByType(channelNames, voltages, channelTypes) {
  const buckets = {
    eeg: { names: [], voltages: [] },
    seeg: { names: [], voltages: [] },
    other: { names: [], voltages: [] },
  };

  channelNames.forEach((name, i) => {
    const type = channelTypes?.[i];
    const bucket = type === 'eeg' || type === 'seeg' ? buckets[type] : buckets.other;
    bucket.names.push(name);
    bucket.voltages.push(voltages[i] ?? 0);
  });

  return buckets;
}

// Contacts per wrapped line in the matrix view — a high-density EEG net (e.g. EGI's E1-E208
// under one group letter) would otherwise render as one absurdly wide row.
export const MATRIX_LINE_WIDTH = 16;

/**
 * Splits one group's sorted contacts into fixed-width "lines" for rendering, using absolute
 * numberInGroup windows (1-16, 17-32, ...) — a missing number within those windows still gets
 * an empty cell at that position (no gap-collapsing). Window boundaries are always aligned to
 * the same 1-based grid regardless of what's passed as `maxNumberInGroup`, so if the caller
 * passes a value shared across several groups (e.g. the section-wide max), number N lands in
 * the same window for all of them — but EegMatrixViewer instead passes each group's own max, so
 * a short group doesn't render trailing empty lines just to match a longer group's line count.
 *
 * @param {{numberInGroup:number, channelIdx:number, voltage:number}[]} contacts - this group's contacts
 * @param {number} maxNumberInGroup - generate windows up to this numberInGroup value
 * @param {number} lineWidth - contacts per line, default MATRIX_LINE_WIDTH
 * @returns {{start:number, end:number, contacts:object[]}[]} - one entry per line, `start`/`end`
 *   are the true (1-based) numberInGroup values that line's columns represent
 */
export function chunkContactsIntoLines(contacts, maxNumberInGroup, lineWidth = MATRIX_LINE_WIDTH) {
  const lines = [];
  for (let start = 1; start <= maxNumberInGroup; start += lineWidth) {
    const end = Math.min(start + lineWidth - 1, maxNumberInGroup);
    lines.push({
      start,
      end,
      contacts: contacts.filter((c) => c.numberInGroup >= start && c.numberInGroup <= end),
    });
  }
  return lines;
}

/**
 * Splits a flat array into fixed-size chunks, in order — used for the matrix view's "Other"
 * section (channels that don't fit a group+contact row), whose entries are named individually
 * rather than positioned by contact number, so there's no gap-window logic to preserve.
 *
 * @param {T[]} items
 * @param {number} lineWidth - items per line, default MATRIX_LINE_WIDTH
 * @returns {T[][]}
 */
export function chunkArrayIntoLines(items, lineWidth = MATRIX_LINE_WIDTH) {
  const lines = [];
  for (let i = 0; i < items.length; i += lineWidth) {
    lines.push(items.slice(i, i + lineWidth));
  }
  return lines;
}

/**
 * Builds connectome nodes (one per matched intracranial electrode contact, colored
 * by voltage) and edges connecting consecutive *existing* contacts within the same
 * electrode group — one polyline per physical probe shaft. Contacts are connected
 * in sorted-contact-number order among the matched set, so a missing contact (e.g.
 * no channel for B3) is skipped rather than breaking the shaft into two pieces.
 *
 * @param {{ channelIdx, name, pos: { x, y, z } }[]} matched - from matchChannelsToPositions
 * @param {number[]} voltages  - one per matched entry (same order as matched)
 * @returns {{
 *   nodes: { name, x, y, z, colorValue, sizeValue }[],
 *   edges: { first: number, second: number, colorValue: number }[]
 */
export function buildIntracranialConnectome(matched, voltages) {
  // One node per matched contact — node index i corresponds to matched[i]/voltages[i].
  const nodes = matched.map((m, i) => ({
    name: m.name,
    x: m.pos.x,
    y: m.pos.y,
    z: m.pos.z,
    colorValue: voltages[i] ?? 0,
    sizeValue: 1,
    metrics: m.pos.metrics ?? {},
  }));

  // group contacts by electrode group, e.g. "B": ["B1", "B2"], "B'": ["B'1", "B'2"]
  const groupMap = new Map(); // electrode group -> { numberInGroup, nodeIndex, voltage }[]
  matched.forEach((m, nodeIndex) => {
    const parsed = parseElectrodeContactName(m.name);
    if (!parsed) return; // not on a probe shaft — no edge to draw for this contact
    if (!groupMap.has(parsed.group)) groupMap.set(parsed.group, []);
    groupMap
      .get(parsed.group)
      .push({ numberInGroup: parsed.numberInGroup, nodeIndex, voltage: voltages[nodeIndex] ?? 0 });
  });
  // connect the electrodes within a group with edges
  const edges = [];
  for (const contacts of groupMap.values()) {
    const sorted = contacts.slice().sort((a, b) => a.numberInGroup - b.numberInGroup); // shaft order, gaps just absent
    for (let i = 0; i < sorted.length - 1; i++) {
      edges.push({
        first: sorted[i].nodeIndex,
        second: sorted[i + 1].nodeIndex,
        colorValue: 1, // fix colorvalue of edges to have them fixed size and color (still scalable with sliders edgeScale)
      });
    }
  }

  return { nodes, edges };
}

/**
 * Builds connectome nodes (one per matched electrode contact, colored by voltage)
 *
 * @param {{ channelIdx, name, pos: { x, y, z } }[]} matched - from matchChannelsToPositions
 * @param {number[]} voltages  - one per matched entry (same order as matched)
 * @returns {{
 *   nodes: { name, x, y, z, colorValue, sizeValue }[],
 *   edges: { first: number, second: number, colorValue: number }[]
 */
export function buildSurfaceEegConnectome(matched, voltages) {
  // One node per matched contact — node index i corresponds to matched[i]/voltages[i].
  const nodes = matched.map((m, i) => ({
    name: m.name,
    x: m.pos.x,
    y: m.pos.y,
    z: m.pos.z,
    colorValue: voltages[i] ?? 0,
    sizeValue: 1,
    metrics: m.pos.metrics ?? {},
  }));

  // Surface EEG doesn't need edges connecting the nodes
  const edges = [];

  return { nodes, edges };
}

/**
 * Pure derivation of the Neuroimaging pane's "connectome volume" layer entry from
 * the EEG state lifted out of EegViewer. Returns null when there's nothing to show
 * yet (not an intracranial recording, or no position-matched channels), so
 * PatientView.jsx can stay a thin orchestrator with no electrode-specific logic
 * of its own.
 *
 * @param {{ matched: object[], voltages: number[] }} args
 * @returns {{
 *   url: string, name: string, type: string, subtype: string, kind: 'connectome',
 *   nodes: { name, x, y, z, colorValue, sizeValue, metrics: object }[],
 *   edges: { first: number, second: number, colorValue: number }[],
 *   calMax: number,
 *   availableMetrics: string[],
 *   metricMax: Object<string, number>,
 *   hasVoltageSnapshot: boolean,
 * } | null} `nodes[i].colorValue`/`sizeValue` are voltage-coded by default — see
 *   `applyElectrodeDisplayMode` for switching them to a `None` or metric-driven display.
 *   `availableMetrics` is the sorted, de-duplicated union of metric names found across
 *   `nodes[i].metrics`, `metricMax` the (absolute-value, symmetric, 1e-6-floored) max of
 *   each of those metrics, and `hasVoltageSnapshot` whether `voltages` is non-empty — all
 *   three exist to drive ImagingControls' Electrode Display dropdown.
 */
export function buildElectrodeLayer({ matched, voltages }) {
  if (!matched?.length) return null; // nothing to render yet

  // split matched up in seeg and eeg
  // first get the indices for each
  const seegIdx = [];
  const eegIdx = [];
  matched.forEach((m, i) => {
    if (m.type === 'seeg') seegIdx.push(i);
    else if (m.type === 'eeg') eegIdx.push(i);
  });

  // helper function to split matched
  const pick = (idx, matched, voltages) => ({
    matched: idx.map((i) => matched[i]),
    voltages: idx.map((i) => voltages[i]),
  });

  const seeg = pick(seegIdx, matched, voltages);
  const eeg = pick(eegIdx, matched, voltages);

  const { nodes: seegNodes, edges } = buildIntracranialConnectome(seeg.matched, seeg.voltages);
  const { nodes: eegNodes } = buildSurfaceEegConnectome(eeg.matched, eeg.voltages);

  // seeg nodes MUST come first, otherwise the edges wouldn't be assigned to the right nodes
  const nodes = [...seegNodes, ...eegNodes];
  // subtypes determines the layer sub label after the 'Electrodes' type label in the draggable settings panel
  const subtype =
    seegIdx.length && eegIdx.length
      ? 'Intracranial & Surface EEG'
      : seegIdx.length
        ? 'Intracranial EEG'
        : 'Surface EEG';

  // calculate a voltage based calMax that serves as default
  // (which applyElectrodeDisplayMode() overwrites in new copies when switching displaymode)
  const calMax = Math.max(1e-6, ...voltages.map((v) => Math.abs(v))); // symmetric colour/size range; floor avoids div-by-zero downstream

  // get unique array of strings of the available metrics
  const availableMetrics = [...new Set(nodes.flatMap((node) => Object.keys(node.metrics)))].sort();

  const metricMax = {};
  // find abs max for each metric and store in metricMax
  for (let iMet = 0; iMet < availableMetrics.length; iMet++) {
    const metric = availableMetrics[iMet];
    metricMax[metric] = Math.max(1e-6, ...nodes.map((node) => Math.abs(node.metrics[metric] ?? 0))); // math.abs for same reason as calMax => symmetric colour/size range. ?? 0 prevents NaN from sneaking in and making max value NaN
  }

  const hasVoltageSnapshot = voltages.length > 0;

  return {
    url: ELECTRODE_LAYER_URL,
    name: `${subtype} Electrodes`,
    type: 'Electrodes',
    subtype: subtype,
    kind: 'connectome',
    nodes,
    edges,
    calMax,
    availableMetrics,
    metricMax,
    hasVoltageSnapshot,
  };
}

/**
 * Recomputes `colorValue`/`sizeValue` on a connectome's nodes for the Electrode Display
 * dropdown's selected mode, without mutating the input — always returns new node objects
 * so the caller can freely re-derive any mode from the same untouched
 * `electrodeLayer.nodes`, any number of times, in either direction. Mutating in place
 * would permanently destroy the original voltage-coded values the first time a user
 * switches away from Voltage mode.
 *
 * @param {{ name, x, y, z, colorValue, sizeValue, metrics: object }[]} nodes - from
 *   buildElectrodeLayer/buildIntracranialConnectome/buildSurfaceEegConnectome, already
 *   voltage-coded (colorValue = voltage, sizeValue = 1).
 * @param {'voltage' | 'none' | string} electrodeDisplayMode - the dropdown's selected
 *   `<option value>` (lowercase machine value, not its capitalized display label —
 *   see ImagingControls' Electrode Display dropdown). `'voltage'` keeps each node's
 *   existing colorValue and sizes it against the current snapshot's own max absolute
 *   voltage (voltages can swing negative, so this normalises by magnitude, not raw
 *   value); `'none'` resets to plain, uncoloured, fixed-size positions; anything else is
 *   looked up as a metric name in each node's `metrics`.
 * @param {Object<string, number>} metricMax - from buildElectrodeLayer, the max absolute
 *   value of each metric — used to normalise a metric mode's `sizeValue` into 0-1, the
 *   same range `sizeValue` uses everywhere else (see ImagingControls' Node Size slider).
 * @returns {object[]} `nodes` with `colorValue`/`sizeValue` set for the given mode. A node
 *   missing the selected metric gets `colorValue: 0, sizeValue: 0`, not an error.
 */
export function applyElectrodeDisplayMode(nodes, electrodeDisplayMode, metricMax = {}) {
  // metric Max is used to scale node size below — only touched in metric modes, since
  // metricMax isn't guaranteed to have an entry (or even exist) otherwise.
  let maxOfMetric = 0;
  if (electrodeDisplayMode !== 'none' && electrodeDisplayMode !== 'voltage') {
    maxOfMetric = metricMax[electrodeDisplayMode] ?? 0;
  }
  // voltage max, like metric max, scales node size in voltage mode
  let voltageMax = 0;
  if (electrodeDisplayMode === 'voltage') {
    voltageMax = Math.max(...nodes.map((node) => Math.abs(node.colorValue)), 0);
  }

  return nodes.map((node) => {
    let colorValue;
    let sizeValue;

    // 'none'-mode: node are fixed size and uncoloured (colorValue =0)
    if (electrodeDisplayMode === 'none') {
      colorValue = 0;
      sizeValue = 1;
    }
    // voltage mode: colorValue already voltage-coded (see default above), size relative to voltageMax, falback to 0
    else if (electrodeDisplayMode === 'voltage') {
      colorValue = node.colorValue;
      sizeValue = voltageMax > 0 ? Math.abs(colorValue) / voltageMax : 0;
    }
    // metric modes: colour and size relative to that metric's precomputed max
    else {
      colorValue = node.metrics[electrodeDisplayMode] ?? 0;
      sizeValue = maxOfMetric > 0 ? Math.abs(colorValue) / maxOfMetric : 0;
    }

    return { ...node, colorValue, sizeValue };
  });
}
