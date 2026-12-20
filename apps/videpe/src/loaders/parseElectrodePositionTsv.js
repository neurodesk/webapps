import { inferMmScaleFromRange } from '@/utils/inferElectrodePositionUnitScale';

// Labels used by different recording systems for the three standard fiducials.
const FIDUCIAL_LABELS = {
  LPA: ['lpa', 'fidt9', 'las', 'left'],
  RPA: ['rpa', 'fidt10', 'ras', 'right'],
  Nz: ['nz', 'fidnz', 'nas', 'nasion'],
};

function classifyFiducial(label) {
  const lower = label.toLowerCase();
  for (const [key, aliases] of Object.entries(FIDUCIAL_LABELS)) {
    if (aliases.includes(lower)) return key;
  }
  return null;
}

// Where the columns an electrode-position .tsv needs are in its header (-1 when missing).
// "label" is MNE-Python's tsv montage export header; "name" is this app's own
// convention for user-supplied files (see parseElectrodePositionFile.test.js).
const findPositionColumns = (header) => ({
  nameIndex: header.findIndex((element) => element === 'name' || element === 'label'),
  xIndex: header.findIndex((element) => element === 'x'),
  yIndex: header.findIndex((element) => element === 'y'),
  zIndex: header.findIndex((element) => element === 'z'),
});

/**
 * Whether a .tsv header line belongs to an electrode-position file: it has a name (or label)
 * column and x, y and z. Tells positions apart from other .tsv files by content, whatever the
 * file is called (e.g. BIDS _channels.tsv and _events.tsv have no coordinates).
 *
 * @param {string} headerLine - the first line of the file.
 * @returns {boolean}
 */
export function isElectrodePositionHeader(headerLine) {
  const columns = findPositionColumns(headerLine.trim().split('\t'));
  return Object.values(columns).every((index) => index !== -1);
}

// Parse a .tsv file text into electrode positions and fiducials.
//
// Returns:
//   electrodes  – [{ label, x, y, z, metrics? }] in mm, fiducials excluded. `metrics` is only
//                 present when the file has at least one extra numeric column beyond
//                 name/label/x/y/z (e.g. `spike_count`), keyed by that column's header name.
//   fiducials   – { LPA?, RPA?, Nz? } each { x, y, z } in mm
//   hasFiducials – true only when all three of LPA, RPA, Nz were found
export function parseElectrodePositionTsv(text) {
  const result = { electrodes: [], fiducials: {}, hasFiducials: false };
  // Guard close if text is empty => returns default (empty) electrodes, fiducials and hasFiducial=false
  if (!text || !text.trim()) return result;

  const lines = text.split('\n').map((l) => l.trim());

  const header = lines[0].split('\t');
  const elecLines = lines.slice(1).filter((l) => l.length > 0);

  const { nameIndex, xIndex, yIndex, zIndex } = findPositionColumns(header);

  // Any other named column (e.g. "spike_count") is a per-electrode metric that can drive the
  // 3D connectome's node display — see ImagingControls' Electrode Display dropdown. Blank
  // header cells are excluded since they have no name to key `metrics` by.
  const metricIndices = header
    .map((_, i) => i)
    .filter((i) => ![nameIndex, xIndex, yIndex, zIndex].includes(i) && header[i]?.trim()); // exclude indices above and empty/undefind headers

  const rows = [];
  for (let i = 0; i < elecLines.length; i++) {
    const elec = elecLines[i].split('\t');

    const label = elec[nameIndex];
    const x = parseFloat(elec[xIndex]);
    const y = parseFloat(elec[yIndex]);
    const z = parseFloat(elec[zIndex]);

    // Check if the label and all coordinates are found
    if (!label || isNaN(x) || isNaN(y) || isNaN(z)) continue;

    // Only numeric cells become metrics (non-numeric or missing cell for a metric column
    // is simply omitted for that row rather than rejecting the row (unlike x/y/z)).
    // This means that "missing" nodes can appear in the electrode connectome that
    // node (i.e. electrode) has no value. The other electrodes will still be displayed.
    // This is an intentional design decision to make sure a single missing value doesn't skip the whole metric
    const metrics = {};
    for (const metricIndex of metricIndices) {
      const value = parseFloat(elec[metricIndex]);
      if (!isNaN(value)) metrics[header[metricIndex]] = value;
    }

    rows.push({ label, x, y, z, ...(Object.keys(metrics).length > 0 ? { metrics } : {}) });
  }
  if (rows.length === 0) return result;

  // No unit header in this format, so units are inferred from coordinate magnitude.
  const scale = inferMmScaleFromRange(rows.flatMap((r) => [r.x, r.y, r.z]));

  for (const { label, x, y, z, metrics } of rows) {
    const scaled = { x: x * scale, y: y * scale, z: z * scale };
    // Check if the label is a fiducial point, if so, add to fiducials instead of electrodes
    const fidKey = classifyFiducial(label);
    if (fidKey) {
      result.fiducials[fidKey] = scaled;
    } else {
      result.electrodes.push({ label, ...scaled, ...(metrics ? { metrics } : {}) });
    }
  }

  // Check if all 3 fiducial points are present => hasFiducials === true
  result.hasFiducials = ['LPA', 'RPA', 'Nz'].every((k) => k in result.fiducials);
  return result;
}
