import { Gunzip } from "fflate";
import type { AtlasChoice } from "./types.ts";

// Maximum uncompressed MGH volume size (256 MiB guards against gzip bombs).
const MAX_MGH_BYTES = 256 * 1024 * 1024;
const MGH_HEADER_BYTES = 284;

const MRI_UCHAR = 0;
const MRI_INT = 1;
const MRI_FLOAT = 3;
const MRI_SHORT = 4;

export interface MghHeader {
  version: number;
  width: number;
  height: number;
  depth: number;
  nframes: number;
  dtype: number;
  zooms: [number, number, number];
}

export interface MghVolume {
  header: MghHeader;
  data: Float64Array | Int32Array | Uint8Array | Int16Array | Float32Array;
}

export function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * Bounded gzip decompression that aborts immediately if output exceeds maxBytes
 * (prevents gzip bombs from exhausting memory before size validation).
 */
export function decompressMgz(bytes: Uint8Array, maxBytes = MAX_MGH_BYTES): Uint8Array {
  if (!isGzip(bytes)) {
    if (bytes.byteLength > maxBytes) {
      throw new Error(`MGH file exceeds maximum allowed size (${maxBytes} bytes).`);
    }
    return bytes;
  }
  if (bytes.byteLength < 18) {
    throw new Error("MGZ file appears truncated or damaged (too short for gzip header/trailer).");
  }
  // Quick pre-check of gzip ISIZE trailer (mod 2^32) for fast rejection of obviously huge streams
  const trailerView = new DataView(bytes.buffer, bytes.byteOffset + bytes.byteLength - 4, 4);
  const declaredIsize = trailerView.getUint32(0, true);
  if (declaredIsize > maxBytes) {
    throw new Error(`Decompressed MGZ exceeds maximum allowed size (${maxBytes} bytes).`);
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  let overflow = false;
  let finished = false;
  let streamErr: Error | null = null;

  const gunzip = new Gunzip((chunk, final) => {
    total += chunk.byteLength;
    if (total > maxBytes) {
      overflow = true;
      throw new Error(`Decompressed MGZ exceeds maximum allowed size (${maxBytes} bytes).`);
    }
    chunks.push(chunk);
    if (final) finished = true;
  });

  try {
    // Feed in 64 KiB slices so oversized streams abort early instead of decompressing in one call.
    const SLICE = 65536;
    for (let offset = 0; offset < bytes.byteLength; offset += SLICE) {
      const end = Math.min(offset + SLICE, bytes.byteLength);
      gunzip.push(bytes.subarray(offset, end), end === bytes.byteLength);
      if (overflow) break;
    }
  } catch (error) {
    streamErr = error instanceof Error ? error : new Error(String(error));
  }

  if (overflow) {
    throw new Error(`Decompressed MGZ exceeds maximum allowed size (${maxBytes} bytes).`);
  }
  if (streamErr) {
    throw new Error(`MGZ file appears truncated or damaged: ${streamErr.message}`);
  }
  if (!finished || (total >>> 0) !== declaredIsize) {
    throw new Error("MGZ file appears truncated or damaged (incomplete gzip stream or size mismatch).");
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

export function parseMghHeader(rawBytes: Uint8Array): MghHeader {
  // Only need header bytes, but full stream verification catches truncated gzip files.
  const bytes = decompressMgz(rawBytes);
  if (bytes.byteLength < MGH_HEADER_BYTES) {
    throw new Error("MGH/MGZ file is shorter than the 284-byte FreeSurfer header.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getInt32(0, false);
  if (version !== 1) {
    throw new Error(`Unsupported MGH/MGZ header version ${version} (expected 1).`);
  }
  const width = view.getInt32(4, false);
  const height = view.getInt32(8, false);
  const depth = view.getInt32(12, false);
  const nframes = view.getInt32(16, false);
  const dtype = view.getInt32(20, false);
  const goodRasFlag = view.getInt16(28, false);
  const dx = goodRasFlag ? view.getFloat32(30, false) : 1.0;
  const dy = goodRasFlag ? view.getFloat32(34, false) : 1.0;
  const dz = goodRasFlag ? view.getFloat32(38, false) : 1.0;
  return {
    version,
    width,
    height,
    depth,
    nframes,
    dtype,
    zooms: [dx, dy, dz],
  };
}

export function readMgzVoxelVolume(rawBytes: Uint8Array): number {
  const header = parseMghHeader(rawBytes);
  const [dx, dy, dz] = header.zooms;
  const vol = dx * dy * dz;
  if (!Number.isFinite(vol) || vol <= 0) {
    throw new Error(`Invalid MGH/MGZ voxel zooms: [${dx}, ${dy}, ${dz}]`);
  }
  return vol;
}

export function parseMghVolume(rawBytes: Uint8Array): MghVolume {
  const bytes = decompressMgz(rawBytes);
  if (bytes.byteLength < MGH_HEADER_BYTES) {
    throw new Error("MGH/MGZ file is shorter than the 284-byte FreeSurfer header.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getInt32(0, false);
  if (version !== 1) {
    throw new Error(`Unsupported MGH/MGZ header version ${version} (expected 1).`);
  }
  const width = view.getInt32(4, false);
  const height = view.getInt32(8, false);
  const depth = view.getInt32(12, false);
  const nframes = view.getInt32(16, false);
  const dtype = view.getInt32(20, false);
  if (width <= 0 || height <= 0 || depth <= 0 || nframes < 1) {
    throw new Error(`Invalid MGH/MGZ dimensions: ${width}x${height}x${depth}x${nframes}.`);
  }
  const goodRasFlag = view.getInt16(28, false);
  const zooms: [number, number, number] = goodRasFlag
    ? [view.getFloat32(30, false), view.getFloat32(34, false), view.getFloat32(38, false)]
    : [1, 1, 1];
  const header: MghHeader = { version, width, height, depth, nframes, dtype, zooms };

  const nvox = width * height * depth * nframes;
  let elemBytes: number;
  if (dtype === MRI_UCHAR) elemBytes = 1;
  else if (dtype === MRI_SHORT) elemBytes = 2;
  else if (dtype === MRI_INT || dtype === MRI_FLOAT) elemBytes = 4;
  else throw new Error(`Unsupported MGH data type code: ${dtype}`);

  const required = MGH_HEADER_BYTES + nvox * elemBytes;
  if (bytes.byteLength < required) {
    throw new Error(
      `MGH/MGZ voxel payload truncated: expected at least ${required} bytes, got ${bytes.byteLength}.`,
    );
  }

  let data: Uint8Array | Int16Array | Int32Array | Float32Array;
  if (dtype === MRI_UCHAR) {
    data = bytes.subarray(MGH_HEADER_BYTES, MGH_HEADER_BYTES + nvox);
  } else if (dtype === MRI_SHORT) {
    const out = new Int16Array(nvox);
    let off = MGH_HEADER_BYTES;
    for (let i = 0; i < nvox; i++, off += 2) out[i] = view.getInt16(off, false);
    data = out;
  } else if (dtype === MRI_INT) {
    const out = new Int32Array(nvox);
    let off = MGH_HEADER_BYTES;
    for (let i = 0; i < nvox; i++, off += 4) out[i] = view.getInt32(off, false);
    data = out;
  } else {
    const out = new Float32Array(nvox);
    let off = MGH_HEADER_BYTES;
    for (let i = 0; i < nvox; i++, off += 4) out[i] = view.getFloat32(off, false);
    data = out;
  }
  return { header, data };
}

// Exact label definitions from NOMIS_func.py FS6_CNR_peratlas
const WM_LABELS = [2, 41];
const LH_CORTEX_LABELS = [
  1000, 1002, 1003, 1005, 1006, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014, 1015, 1016, 1017,
  1018, 1019, 1020, 1021, 1022, 1023, 1024, 1025, 1026, 1027, 1028, 1029, 1030, 1031, 1034, 1035,
];
const RH_CORTEX_LABELS = [
  2000, 2002, 2003, 2005, 2006, 2007, 2008, 2009, 2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017,
  2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026, 2027, 2028, 2029, 2030, 2031, 2034, 2035,
];
const CORTEX_LABELS = [...LH_CORTEX_LABELS, ...RH_CORTEX_LABELS];
const SUBCORT_GRAY_LABELS = [10, 11, 12, 13, 17, 18, 26, 28, 49, 50, 51, 52, 53, 54, 58, 60];
const TOTAL_GRAY_LABELS = [8, 47, ...SUBCORT_GRAY_LABELS, ...CORTEX_LABELS];
const VENTRICLE_LABELS = [4, 5, 14, 15, 24, 43, 44];

const ASEG_BIG_REGIONS: Array<[string, number[]]> = [
  ["totalgrayvol", TOTAL_GRAY_LABELS],
  ["cortexvol", CORTEX_LABELS],
  ["lhcortexvol", LH_CORTEX_LABELS],
  ["rhcortexvol", RH_CORTEX_LABELS],
  ["subcortgrayvol", SUBCORT_GRAY_LABELS],
  ["cerebralwhitemattervol", WM_LABELS],
  ["ventricles", VENTRICLE_LABELS],
];

const ASEG_SINGLE_LABELS: Array<[number, string]> = [
  [2, "left-cerebral-white-matter"],
  [4, "left-lateral-ventricle"],
  [5, "left-inf-lat-vent"],
  [7, "left-cerebellum-white-matter"],
  [8, "left-cerebellum-cortex"],
  [10, "left-thalamus-proper"],
  [11, "left-caudate"],
  [12, "left-putamen"],
  [13, "left-pallidum"],
  [14, "3rd-ventricle"],
  [15, "4th-ventricle"],
  [16, "brain-stem"],
  [17, "left-hippocampus"],
  [18, "left-amygdala"],
  [24, "csf"],
  [26, "left-accumbens-area"],
  [28, "left-ventraldc"],
  [41, "right-cerebral-white-matter"],
  [43, "right-lateral-ventricle"],
  [44, "right-inf-lat-vent"],
  [46, "right-cerebellum-white-matter"],
  [47, "right-cerebellum-cortex"],
  [49, "right-thalamus-proper"],
  [50, "right-caudate"],
  [51, "right-putamen"],
  [52, "right-pallidum"],
  [53, "right-hippocampus"],
  [54, "right-amygdala"],
  [58, "right-accumbens-area"],
  [60, "right-ventraldc"],
];

const ASEG_CNR_REGIONS = [
  "totalgrayvol",
  "cortexvol",
  "lhcortexvol",
  "rhcortexvol",
  "subcortgrayvol",
  "cerebralwhitemattervol",
  "ventricles",
  "left-cerebellum-cortex",
  "left-thalamus-proper",
  "left-caudate",
  "left-putamen",
  "left-pallidum",
  "brain-stem",
  "left-hippocampus",
  "left-amygdala",
  "left-accumbens-area",
  "left-ventraldc",
  "right-cerebellum-cortex",
  "right-thalamus-proper",
  "right-caudate",
  "right-putamen",
  "right-pallidum",
  "right-hippocampus",
  "right-amygdala",
  "right-accumbens-area",
  "right-ventraldc",
];

const DK_BASE_LABELS: Array<[number, string]> = [
  [0, "unknown"],
  [1, "bankssts"],
  [2, "caudalanteriorcingulate"],
  [3, "caudalmiddlefrontal"],
  [5, "cuneus"],
  [6, "entorhinal"],
  [7, "fusiform"],
  [8, "inferiorparietal"],
  [9, "inferiortemporal"],
  [10, "isthmuscingulate"],
  [11, "lateraloccipital"],
  [12, "lateralorbitofrontal"],
  [13, "lingual"],
  [14, "medialorbitofrontal"],
  [15, "middletemporal"],
  [16, "parahippocampal"],
  [17, "paracentral"],
  [18, "parsopercularis"],
  [19, "parsorbitalis"],
  [20, "parstriangularis"],
  [21, "pericalcarine"],
  [22, "postcentral"],
  [23, "posteriorcingulate"],
  [24, "precentral"],
  [25, "precuneus"],
  [26, "rostralanteriorcingulate"],
  [27, "rostralmiddlefrontal"],
  [28, "superiorfrontal"],
  [29, "superiorparietal"],
  [30, "superiortemporal"],
  [31, "supramarginal"],
  [32, "frontalpole"],
  [33, "temporalpole"],
  [34, "transversetemporal"],
  [35, "insula"],
];

const DKT_BASE_LABELS: Array<[number, string]> = DK_BASE_LABELS.filter(
  ([offset]) => offset !== 1 && offset !== 32 && offset !== 33,
);

const DESTRIEUX_BASE_LABELS: Array<[number, string]> = [
  [1, "g&s_frontomargin"],
  [2, "g&s_occipital_inf"],
  [3, "g&s_paracentral"],
  [4, "g&s_subcentral"],
  [5, "g&s_transv_frontopol"],
  [6, "g&s_cingul-ant"],
  [7, "g&s_cingul-mid-ant"],
  [8, "g&s_cingul-mid-post"],
  [9, "g_cingul-post-dorsal"],
  [10, "g_cingul-post-ventral"],
  [11, "g_cuneus"],
  [12, "g_front_inf-opercular"],
  [13, "g_front_inf-orbital"],
  [14, "g_front_inf-triangul"],
  [15, "g_front_middle"],
  [16, "g_front_sup"],
  [17, "g_ins_lg&s_cent_ins"],
  [18, "g_insular_short"],
  [19, "g_occipital_middle"],
  [20, "g_occipital_sup"],
  [21, "g_oc-temp_lat-fusifor"],
  [22, "g_oc-temp_med-lingual"],
  [23, "g_oc-temp_med-parahip"],
  [24, "g_orbital"],
  [25, "g_pariet_inf-angular"],
  [26, "g_pariet_inf-supramar"],
  [27, "g_parietal_sup"],
  [28, "g_postcentral"],
  [29, "g_precentral"],
  [30, "g_precuneus"],
  [31, "g_rectus"],
  [32, "g_subcallosal"],
  [33, "g_temp_sup-g_t_transv"],
  [34, "g_temp_sup-lateral"],
  [35, "g_temp_sup-plan_polar"],
  [36, "g_temp_sup-plan_tempo"],
  [37, "g_temporal_inf"],
  [38, "g_temporal_middle"],
  [39, "lat_fis-ant-horizont"],
  [40, "lat_fis-ant-vertical"],
  [41, "lat_fis-post"],
  [43, "pole_occipital"],
  [44, "pole_temporal"],
  [45, "s_calcarine"],
  [46, "s_central"],
  [47, "s_cingul-marginalis"],
  [48, "s_circular_insula_ant"],
  [49, "s_circular_insula_inf"],
  [50, "s_circular_insula_sup"],
  [51, "s_collat_transv_ant"],
  [52, "s_collat_transv_post"],
  [53, "s_front_inf"],
  [54, "s_front_middle"],
  [55, "s_front_sup"],
  [56, "s_interm_prim-jensen"],
  [57, "s_intrapariet&p_trans"],
  [58, "s_oc_middle&lunatus"],
  [59, "s_oc_sup&transversal"],
  [60, "s_occipital_ant"],
  [61, "s_oc-temp_lat"],
  [62, "s_oc-temp_med&lingual"],
  [63, "s_orbital_lateral"],
  [64, "s_orbital_med-olfact"],
  [65, "s_orbital-h_shaped"],
  [66, "s_parieto_occipital"],
  [67, "s_pericallosal"],
  [68, "s_postcentral"],
  [69, "s_precentral-inf-part"],
  [70, "s_precentral-sup-part"],
  [71, "s_suborbital"],
  [72, "s_subparietal"],
  [73, "s_temporal_inf"],
  [74, "s_temporal_sup"],
  [75, "s_temporal_transverse"],
];

interface RunningStats {
  count: number;
  mean: number;
  m2: number;
}

function addValue(stats: RunningStats, x: number): void {
  stats.count += 1;
  const delta = x - stats.mean;
  stats.mean += delta / stats.count;
  const delta2 = x - stats.mean;
  stats.m2 += delta * delta2;
}

function combineStats(parts: RunningStats[]): { mean: number; variance: number; count: number } {
  let count = 0;
  let mean = 0;
  let m2 = 0;
  for (const part of parts) {
    if (part.count === 0) continue;
    if (count === 0) {
      count = part.count;
      mean = part.mean;
      m2 = part.m2;
    } else {
      const total = count + part.count;
      const delta = part.mean - mean;
      mean = mean + (delta * part.count) / total;
      m2 = m2 + part.m2 + (delta * delta * count * part.count) / total;
      count = total;
    }
  }
  const variance = count > 1 ? m2 / (count - 1) : Number.NaN;
  return { mean, variance, count };
}

function computeCnrValue(gmMean: number, gmVar: number, wmMean: number, wmVar: number): number {
  const denom = gmVar + wmVar;
  if (!Number.isFinite(gmMean) || !Number.isFinite(wmMean) || !Number.isFinite(denom) || denom <= 0) {
    return Number.NaN;
  }
  const diff = gmMean - wmMean;
  return (diff * diff) / denom;
}

function collectLabelStats(
  brain: MghVolume,
  parc: MghVolume,
  neededLabels: Set<number>,
): Map<number, RunningStats> {
  const bh = brain.header;
  const ph = parc.header;
  if (
    bh.width !== ph.width ||
    bh.height !== ph.height ||
    bh.depth !== ph.depth ||
    bh.nframes !== ph.nframes
  ) {
    throw new Error(
      `MGZ dimension mismatch: brain.mgz is ${bh.width}×${bh.height}×${bh.depth}×${bh.nframes} but parcellation is ${ph.width}×${ph.height}×${ph.depth}×${ph.nframes}.`,
    );
  }
  const b = brain.data;
  const p = parc.data;
  const statsByLabel = new Map<number, RunningStats>();
  for (const id of neededLabels) {
    statsByLabel.set(id, { count: 0, mean: 0, m2: 0 });
  }
  for (let i = 0; i < p.length; i++) {
    const label = p[i];
    const bucket = statsByLabel.get(label);
    if (bucket !== undefined) {
      addValue(bucket, b[i]);
    }
  }
  return statsByLabel;
}

export function computeAsegCnr(brain: MghVolume, dktAsegParc: MghVolume): Record<string, number> {
  const needed = new Set<number>();
  for (const [, labels] of ASEG_BIG_REGIONS) for (const id of labels) needed.add(id);
  for (const [id] of ASEG_SINGLE_LABELS) needed.add(id);

  const byLabel = collectLabelStats(brain, dktAsegParc, needed);
  const regionMoments = new Map<string, { mean: number; variance: number }>();

  for (const [name, labels] of ASEG_BIG_REGIONS) {
    const parts = labels.map((id) => byLabel.get(id)!).filter((s) => s && s.count > 0);
    const merged = combineStats(parts);
    regionMoments.set(name, { mean: merged.mean, variance: merged.variance });
  }
  for (const [id, name] of ASEG_SINGLE_LABELS) {
    const s = byLabel.get(id)!;
    regionMoments.set(name, {
      mean: s.count > 0 ? s.mean : Number.NaN,
      variance: s.count > 1 ? s.m2 / (s.count - 1) : Number.NaN,
    });
  }

  const wm = regionMoments.get("cerebralwhitemattervol");
  if (!wm || !Number.isFinite(wm.mean) || !Number.isFinite(wm.variance)) {
    throw new Error("Could not compute cerebral white matter statistics from MGZ volumes.");
  }

  const out: Record<string, number> = {};
  for (const name of ASEG_CNR_REGIONS) {
    const gm = regionMoments.get(name);
    if (!gm) continue;
    const val = computeCnrValue(gm.mean, gm.variance, wm.mean, wm.variance);
    if (Number.isFinite(val)) {
      out[`${name}_cnr`] = val;
    }
  }
  return out;
}

export function computeCorticalCnr(
  brain: MghVolume,
  parc: MghVolume,
  atlas: AtlasChoice,
): { lh: Record<string, number>; rh: Record<string, number> } {
  const baseLabels =
    atlas === "DK"
      ? DK_BASE_LABELS
      : atlas === "DKT"
        ? DKT_BASE_LABELS
        : DESTRIEUX_BASE_LABELS;
  const lhBase = atlas === "Destrieux" ? 11100 : 1000;
  const rhBase = atlas === "Destrieux" ? 12100 : 2000;

  const needed = new Set<number>(WM_LABELS);
  for (const [offset] of baseLabels) {
    needed.add(lhBase + offset);
    needed.add(rhBase + offset);
  }
  const byLabel = collectLabelStats(brain, parc, needed);
  const wm = combineStats(WM_LABELS.map((id) => byLabel.get(id)!).filter((s) => s && s.count > 0));
  if (!Number.isFinite(wm.mean) || !Number.isFinite(wm.variance)) {
    throw new Error(`Could not compute cerebral white matter statistics for ${atlas} CNR.`);
  }

  const lh: Record<string, number> = {};
  const rh: Record<string, number> = {};
  for (const [offset, region] of baseLabels) {
    const ls = byLabel.get(lhBase + offset)!;
    if (ls.count > 1) {
      const val = computeCnrValue(ls.mean, ls.m2 / (ls.count - 1), wm.mean, wm.variance);
      if (Number.isFinite(val)) lh[`${region}_cnr`] = val;
    }
    const rs = byLabel.get(rhBase + offset)!;
    if (rs.count > 1) {
      const val = computeCnrValue(rs.mean, rs.m2 / (rs.count - 1), wm.mean, wm.variance);
      if (Number.isFinite(val)) rh[`${region}_cnr`] = val;
    }
  }
  return { lh, rh };
}
