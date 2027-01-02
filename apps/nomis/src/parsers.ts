import { unzipSync } from "fflate";
import { computeAsegCnr, computeCorticalCnr, parseMghVolume, readMgzVoxelVolume } from "./mgz.ts";
import type {
  AtlasChoice,
  CnrSource,
  ParsedSubjectInput,
  SexCode,
  SubjectCovariates,
} from "./types.ts";

export interface NamedFileBytes {
  name: string;
  relativePath: string;
  bytes: Uint8Array;
}

const MAX_RELEVANT_ZIP_ENTRIES = 4096;
const MAX_ZIP_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const MAX_ZIP_SINGLE_FILE_BYTES = 256 * 1024 * 1024;

const textDecoder = new TextDecoder("utf-8");

const CORTICAL_ATLAS_FILES: Record<string, string> = {
  "lh.aparc.stats": "lh.aparc.csv",
  "rh.aparc.stats": "rh.aparc.csv",
  "lh.aparc.dktatlas.stats": "lh.aparc.DKTatlas.csv",
  "rh.aparc.dktatlas.stats": "rh.aparc.DKTatlas.csv",
  "lh.aparc.a2009s.stats": "lh.aparc.a2009s.csv",
  "rh.aparc.a2009s.stats": "rh.aparc.a2009s.csv",
  "lh.ba_exvivo.stats": "lh.BA_exvivo.csv",
  "rh.ba_exvivo.stats": "rh.BA_exvivo.csv",
  "lh.aparc.pial.stats": "lh.aparc.pial.csv",
  "rh.aparc.pial.stats": "rh.aparc.pial.csv",
  "lh.aparc.pialdkt.stats": "lh.aparc.pialDKT.csv",
  "rh.aparc.pialdkt.stats": "rh.aparc.pialDKT.csv",
  "lh.aparc.pial.dkt.stats": "lh.aparc.pialDKT.csv",
  "rh.aparc.pial.dkt.stats": "rh.aparc.pialDKT.csv",
  "lh.aparc.pial.a2009s.stats": "lh.aparc.pial.a2009s.csv",
  "rh.aparc.pial.a2009s.stats": "rh.aparc.pial.a2009s.csv",
};

const NOMIS_STATS_NAMES = new Set(["aseg.stats", "wmparc.stats", ...Object.keys(CORTICAL_ATLAS_FILES)]);

const NOMIS_MGZ_NAMES = new Set([
  "brain.mgz",
  "brain.mgh",
  "aparc+aseg.mgz",
  "aparc+aseg.mgh",
  "aparc.dktatlas+aseg.mgz",
  "aparc.dktatlas+aseg.mgh",
  "aparc.a2009s+aseg.mgz",
  "aparc.a2009s+aseg.mgh",
]);

const ALL_KNOWN_ATLAS_KEYS = [
  "aseg.csv",
  "aseg_bigregions.csv",
  "brainstem.csv",
  "lhpcsub.csv",
  "rhpcsub.csv",
  "wmparc.csv",
  "lh.aparc.csv",
  "rh.aparc.csv",
  "lh.aparc.DKTatlas.csv",
  "rh.aparc.DKTatlas.csv",
  "lh.aparc.a2009s.csv",
  "rh.aparc.a2009s.csv",
  "lh.BA_exvivo.csv",
  "rh.BA_exvivo.csv",
  "lh.aparc.pial.csv",
  "rh.aparc.pial.csv",
  "lh.aparc.pialDKT.csv",
  "rh.aparc.pialDKT.csv",
  "lh.aparc.pial.a2009s.csv",
  "rh.aparc.pial.a2009s.csv",
];

const ATLAS_PREFIX_MAP: Record<string, string> = Object.fromEntries(
  ALL_KNOWN_ATLAS_KEYS.flatMap((k) => [
    [k.toLowerCase(), k],
    [k.replace(/\.csv$/i, "").toLowerCase(), k],
  ]),
);

const DK_ONLY_REGIONS = new Set(["bankssts", "frontalpole", "temporalpole"]);

const ID_COLUMN_ALIASES = [
  "id",
  "subject",
  "subjects",
  "subject_id",
  "subjectid",
  "participant",
  "participants",
  "participant_id",
  "participantid",
  "sub_id",
  "subid",
  "subj_id",
  "subjid",
  "subj",
  "sid",
  "mri_id",
  "mriid",
  "scan_id",
  "scanid",
  "case_id",
  "caseid",
  "sample_id",
  "sampleid",
  "fsid",
  "fs_id",
];

function normalizeHeaderKey(header: string): string {
  return header.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function isFsCandidateFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith(".stats") ||
    lower.endsWith(".mgz") ||
    lower.endsWith(".mgh") ||
    lower.includes("hipposfvolumes") ||
    lower.includes("brainstemssvolumes")
  );
}

function isSessionSegment(seg: string): boolean {
  return (
    /^(ses|session|tp|timepoint|visit|wave|run)[-_]?\w*$/i.test(seg) ||
    /^(baseline|followup|follow[-_]?up|bl|fu\d*)$/i.test(seg)
  );
}

/**
 * Filter used BEFORE reading directory uploads or decompressing ZIP entries so large
 * FreeSurfer subject directories (300+ MB of surf/, mri/T1.mgz, etc.) skip unused files.
 */
export function isRelevantNomisFile(relativePath: string): boolean {
  const norm = relativePath.replace(/\\/g, "/");
  if (norm.endsWith("/") || norm.startsWith("__MACOSX/") || norm.includes("/._")) return false;
  const base = (norm.split("/").pop() ?? norm).toLowerCase();
  if (!base || base.startsWith("._")) return false;
  if (base.endsWith(".zip") || base.endsWith(".csv") || base.endsWith(".tsv")) return true;
  if (NOMIS_STATS_NAMES.has(base)) return true;
  if (NOMIS_MGZ_NAMES.has(base)) return true;
  if (base === "001.mgz" || base === "001.mgh") {
    const relLower = norm.toLowerCase();
    return (
      relLower.endsWith("/orig/001.mgz") ||
      relLower.endsWith("/orig/001.mgh") ||
      relLower === "001.mgz" ||
      relLower === "001.mgh"
    );
  }
  if ((base.includes("hipposfvolumes") || base.includes("brainstemssvolumes")) && base.endsWith(".txt")) {
    return true;
  }
  return false;
}

function normalizeSex(
  raw: string | undefined | null,
  warnings?: string[],
  subjectId?: string,
): SexCode | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (!s || s === "na" || s === "nan" || s === "--") return null;
  if (s === "f" || s === "female" || s === "w" || s === "woman") return "F";
  if (s === "m" || s === "male" || s === "man") return "M";
  if (warnings) {
    warnings.push(
      `Subject "${subjectId ?? "unknown"}": unrecognized sex value "${raw.trim()}" (use F or M; numeric codes such as 0/1 are not assumed because conventions vary).`,
    );
  }
  return null;
}

function parseFinite(raw: string | undefined | null, decimalComma = false): number | null {
  if (raw == null) return null;
  let trimmed = raw.trim();
  if (!trimmed || trimmed === "--" || trimmed.toLowerCase() === "na" || trimmed.toLowerCase() === "nan") {
    return null;
  }
  if (decimalComma && /^-?\d+,\d+(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    trimmed = trimmed.replace(",", ".");
  }
  const v = Number(trimmed);
  return Number.isFinite(v) ? v : null;
}

export function parseDelimitedTable(text: string): {
  headers: string[];
  rows: Record<string, string>[];
  delimiter: string;
} {
  const clean = text.replace(/^\uFEFF/, "");
  const firstLine = clean.split(/\r?\n/, 1)[0] ?? "";
  const tabCount = (firstLine.match(/\t/g) ?? []).length;
  const commaCount = (firstLine.match(/,/g) ?? []).length;
  const semiCount = (firstLine.match(/;/g) ?? []).length;
  const delim =
    tabCount >= commaCount && tabCount > 0
      ? "\t"
      : semiCount > commaCount && semiCount > 0
        ? ";"
        : ",";

  const rawRows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && clean[i + 1] === "\n") i++;
      row.push(field.trim());
      field = "";
      if (row.some((cell) => cell.length > 0)) rawRows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0)) rawRows.push(row);
  }
  if (rawRows.length === 0) return { headers: [], rows: [], delimiter: delim };
  const headers = rawRows[0].map((h) => h.trim());
  const rows: Record<string, string>[] = [];
  for (let r = 1; r < rawRows.length; r++) {
    const cells = rawRows[r];
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = cells[c] ?? "";
    }
    rows.push(obj);
  }
  return { headers, rows, delimiter: delim };
}

function detectFreeSurferVersionWarning(text: string): string | null {
  const head = text.slice(0, 2500);
  const versionMatch =
    head.match(/freesurfer-[^\s]*-(\d+)\.(\d+)/i) ??
    head.match(/#.*FreeSurfer\s+v?(\d+)\.(\d+)/i);
  if (head.toLowerCase().includes("fastsurfer")) {
    return "FastSurfer output detected in stats header. NOMIS models are calibrated strictly for FreeSurfer 6.0 recon-all -all; Z-scores may be systematically biased.";
  }
  if (versionMatch) {
    const major = Number(versionMatch[1]);
    if (Number.isFinite(major) && major !== 6) {
      return `FreeSurfer ${versionMatch[1]}.${versionMatch[2]} detected in stats header. NOMIS norms were trained on FreeSurfer 6.0 recon-all -all; Z-scores from other versions may show systematic bias.`;
    }
  }
  return null;
}

function extractSubjectNameFromStats(text: string): string | null {
  const match = text.match(/^#\s*subjectname\s+(\S+)/m);
  return match ? match[1].trim() : null;
}

export function parseAsegStats(text: string): {
  aseg: Record<string, number>;
  bigRegions: Record<string, number>;
  subjectName: string | null;
  warning: string | null;
} {
  const aseg: Record<string, number> = {};
  const bigRegions: Record<string, number> = {};
  const subjectName = extractSubjectNameFromStats(text);
  const warning = detectFreeSurferVersionWarning(text);

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      if (line.includes("Measure")) {
        const parts = line.split(",");
        if (parts.length >= 4) {
          const region = parts[1].replace(/\s+/g, "").toLowerCase();
          const val = parseFinite(parts[3]);
          if (region && val !== null) {
            bigRegions[region] = val;
          }
        }
      }
      continue;
    }
    const cols = line.split(/\s+/);
    if (cols.length >= 5) {
      const vol = parseFinite(cols[3]);
      const name = cols[4].toLowerCase();
      if (vol !== null && name) {
        aseg[name] = vol;
      }
    }
  }

  const ccParts = ["cc_posterior", "cc_mid_posterior", "cc_central", "cc_mid_anterior", "cc_anterior"];
  if (ccParts.every((k) => Number.isFinite(aseg[k]))) {
    aseg["cc"] = ccParts.reduce((acc, k) => acc + aseg[k], 0);
  }
  const ventParts = [
    "3rd-ventricle",
    "4th-ventricle",
    "left-inf-lat-vent",
    "left-lateral-ventricle",
    "right-inf-lat-vent",
    "right-lateral-ventricle",
  ];
  if (ventParts.every((k) => Number.isFinite(aseg[k]))) {
    aseg["ventricles"] = ventParts.reduce((acc, k) => acc + aseg[k], 0);
  }

  return { aseg, bigRegions, subjectName, warning };
}

export function parseCorticalStats(
  text: string,
  pialOnly: boolean,
): {
  measures: Record<string, number>;
  headerSummary: Record<string, number>;
  subjectName: string | null;
  warning: string | null;
} {
  const measures: Record<string, number> = {};
  const headerSummary: Record<string, number> = {};
  const subjectName = extractSubjectNameFromStats(text);
  const warning = detectFreeSurferVersionWarning(text);

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      if (line.includes("Measure")) {
        const parts = line.split(",");
        if (parts.length >= 4) {
          const region = parts[1].replace(/\s+/g, "").toLowerCase();
          const val = parseFinite(parts[3]);
          if (region && val !== null) {
            headerSummary[region] = val;
          }
        }
      }
      continue;
    }
    const cols = line.split(/\s+/);
    if (cols.length >= 5) {
      const struct = cols[0].toLowerCase();
      const surfArea = parseFinite(cols[2]);
      const grayVol = parseFinite(cols[3]);
      const thickAvg = parseFinite(cols[4]);
      if (surfArea !== null) measures[`${struct}_surfarea`] = surfArea;
      if (!pialOnly) {
        if (grayVol !== null) measures[`${struct}_grayvol`] = grayVol;
        if (thickAvg !== null) measures[`${struct}_thickavg`] = thickAvg;
      }
    }
  }
  return { measures, headerSummary, subjectName, warning };
}

export function parseWmparcStats(text: string): Record<string, number> {
  const wmparc: Record<string, number> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cols = line.split(/\s+/);
    if (cols.length >= 5) {
      const name = cols[4];
      if (!name.includes("wm")) continue;
      const vol = parseFinite(cols[3]);
      if (vol !== null) {
        wmparc[name.toLowerCase()] = vol;
      }
    }
  }
  return wmparc;
}

export function parseSubfieldVolumesTxt(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cols = line.split(/\s+/);
    if (cols.length >= 2) {
      const name = cols[0].toLowerCase();
      const val = parseFinite(cols[1]);
      if (name && val !== null) out[name] = val;
    }
  }
  return out;
}

/**
 * Extract only NOMIS-relevant entries from ZIP archives with pre-decompression size guards
 * via fflate's filter callback. Namespaces extracted paths using each ZIP's full relative path
 * whenever multiple ZIPs, mixed ZIP+loose FreeSurfer inputs, or root stats/mri entries appear,
 * while avoiding doubled IDs (e.g. s1.zip containing s1/stats) when unambiguous.
 */
function expandZipFiles(files: NamedFileBytes[]): NamedFileBytes[] {
  const zipCount = files.filter((f) => f.name.toLowerCase().endsWith(".zip")).length;
  const hasNonZipFsFiles = files.some(
    (f) => !f.name.toLowerCase().endsWith(".zip") && isFsCandidateFileName(f.name),
  );
  const expanded: NamedFileBytes[] = [];
  for (const file of files) {
    if (!file.name.toLowerCase().endsWith(".zip")) {
      expanded.push(file);
      continue;
    }
    const zipRelNorm = (file.relativePath || file.name).replace(/\\/g, "/").replace(/^\/+/, "");
    const zipPathPrefix = zipRelNorm.replace(/\.zip$/i, "");
    const zipParts = zipPathPrefix.split("/").filter(Boolean);
    const zipLeafStem = zipParts[zipParts.length - 1] ?? zipPathPrefix;
    const zipParentPrefix = zipParts.slice(0, -1).join("/");

    let relevantCount = 0;
    let plannedBytes = 0;
    let limitError: string | null = null;
    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipSync(file.bytes, {
        filter: (entry) => {
          if (limitError) return false;
          if (!isRelevantNomisFile(entry.name)) return false;
          relevantCount += 1;
          if (relevantCount > MAX_RELEVANT_ZIP_ENTRIES) {
            limitError = `ZIP archive "${file.name}" exceeds maximum relevant file limit (${MAX_RELEVANT_ZIP_ENTRIES}).`;
            return false;
          }
          const origSize = entry.originalSize ?? 0;
          if (origSize > MAX_ZIP_SINGLE_FILE_BYTES) {
            limitError = `ZIP entry "${entry.name}" exceeds maximum single-file size (${MAX_ZIP_SINGLE_FILE_BYTES} bytes).`;
            return false;
          }
          plannedBytes += origSize;
          if (plannedBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
            limitError = `ZIP archive "${file.name}" exceeds maximum uncompressed size limit (${MAX_ZIP_UNCOMPRESSED_BYTES} bytes).`;
            return false;
          }
          return true;
        },
      });
    } catch (error) {
      throw new Error(
        `Could not extract ZIP archive "${file.name}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (limitError) throw new Error(limitError);

    const entryKeys = Object.keys(entries);
    const hasRootFsDir = entryKeys.some((rel) => {
      const clean = rel.replace(/\\/g, "/").replace(/^\/+/, "");
      const first = clean.split("/")[0]?.toLowerCase();
      return first === "stats" || first === "mri";
    });
    const shouldPrefixZip = zipCount > 1 || hasRootFsDir || hasNonZipFsFiles;

    let actualBytes = 0;
    for (const [rel, data] of Object.entries(entries)) {
      actualBytes += data.byteLength;
      if (actualBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw new Error(
          `ZIP archive "${file.name}" exceeds maximum uncompressed size limit (${MAX_ZIP_UNCOMPRESSED_BYTES} bytes).`,
        );
      }
      const cleanRel = rel.replace(/\\/g, "/").replace(/^\/+/, "");
      const base = cleanRel.split("/").pop() ?? cleanRel;
      const isTopCsv =
        !cleanRel.includes("/") &&
        (base.toLowerCase().endsWith(".csv") || base.toLowerCase().endsWith(".tsv"));
      let relativePath = cleanRel;
      if (shouldPrefixZip && !isTopCsv) {
        const firstSeg = cleanRel.split("/")[0] ?? "";
        if (firstSeg === zipLeafStem && (!hasNonZipFsFiles || zipParentPrefix.length > 0)) {
          // Drop redundant leaf zip stem when inner folder already matches it (e.g. s1.zip -> s1/stats)
          relativePath = zipParentPrefix ? `${zipParentPrefix}/${cleanRel}` : cleanRel;
        } else {
          relativePath = `${zipPathPrefix}/${cleanRel}`;
        }
      }
      expanded.push({ name: base, relativePath, bytes: data });
    }
  }
  return expanded;
}

/**
 * Derive a collision-free subject key from a FreeSurfer relative path.
 * Uses the LAST occurrence of "stats" or "mri" so parent folders like "study/MRI/s1/stats/..."
 * produce ["study", "MRI", "s1"] rather than collapsing to ["study"].
 */
function extractSubjectPrefixSegments(relativePath: string): string[] | null {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = normalized.split("/").filter(Boolean);
  let dirIdx = -1;
  for (let i = parts.length - 2; i >= 0; i--) {
    const seg = parts[i].toLowerCase();
    if (seg === "stats" || seg === "mri") {
      dirIdx = i;
      break;
    }
  }
  if (dirIdx >= 1) {
    return parts.slice(0, dirIdx);
  }
  return null;
}

function resolveSubjectKeys(files: NamedFileBytes[]): Map<NamedFileBytes, string | null> {
  const segMap = new Map<NamedFileBytes, string[] | null>();
  const allSegs: string[][] = [];
  for (const f of files) {
    const segs = extractSubjectPrefixSegments(f.relativePath);
    segMap.set(f, segs);
    if (segs) allSegs.push(segs);
  }
  // Strip shared outer wrapper folders (e.g. "freesurfer_dir/sub-01/stats/...") when every
  // FreeSurfer file shares the same leading segment AND retains >= 1 subject segment underneath,
  // but never strip a BIDS subject segment ("sub-*") or the parent of a session folder ("ses-*").
  let stripDepth = 0;
  if (allSegs.length > 0) {
    while (
      allSegs.every((s) => s.length > stripDepth + 1) &&
      new Set(allSegs.map((s) => s[stripDepth])).size === 1
    ) {
      const candidate = allSegs[0][stripDepth];
      if (/^sub[-_]/i.test(candidate)) break;
      if (allSegs.some((s) => isSessionSegment(s[stripDepth + 1]))) break;
      stripDepth += 1;
    }
  }
  const keyMap = new Map<NamedFileBytes, string | null>();
  for (const [f, segs] of segMap.entries()) {
    keyMap.set(f, segs ? segs.slice(stripDepth).join("/") : null);
  }
  return keyMap;
}

function findIdColumn(headers: string[]): string | null {
  for (const c of ID_COLUMN_ALIASES) {
    const hit = headers.find((h) => normalizeHeaderKey(h) === c);
    if (hit) return hit;
  }
  const first = headers[0]?.trim() ?? "";
  if (
    /^measure:/i.test(first) ||
    /^(lh|rh)\.(aparc|ba_exvivo)/i.test(first) ||
    /^wmparc/i.test(first) ||
    /^aseg/i.test(first)
  ) {
    return headers[0];
  }
  return null;
}

function inferTableAtlasContext(filename: string, firstHeader: string): string | null {
  const base = filename.replace(/\.(csv|tsv)$/i, "").toLowerCase();
  if (ATLAS_PREFIX_MAP[base]) return ATLAS_PREFIX_MAP[base];

  const h = firstHeader.trim().toLowerCase();
  const hemi =
    h.startsWith("lh.") || base.startsWith("lh.") || base.startsWith("lh_")
      ? "lh"
      : h.startsWith("rh.") || base.startsWith("rh.") || base.startsWith("rh_")
        ? "rh"
        : null;

  if (hemi) {
    if (h.includes("pial.a2009s") || base.includes("pial.a2009s")) return `${hemi}.aparc.pial.a2009s.csv`;
    if (
      h.includes("pialdkt") ||
      h.includes("pial.dkt") ||
      base.includes("pialdkt") ||
      base.includes("pial.dkt")
    ) {
      return `${hemi}.aparc.pialDKT.csv`;
    }
    if (h.includes("pial") || base.includes("pial")) return `${hemi}.aparc.pial.csv`;
    if (h.includes("a2009s") || base.includes("a2009s") || base.includes("destrieux")) {
      return `${hemi}.aparc.a2009s.csv`;
    }
    if (h.includes("dkt") || base.includes("dkt")) return `${hemi}.aparc.DKTatlas.csv`;
    if (h.includes("ba_exvivo") || base.includes("ba_exvivo")) return `${hemi}.BA_exvivo.csv`;
    if (h.includes("aparc") || base.includes("aparc")) return `${hemi}.aparc.csv`;
  }
  if (base.includes("wmparc") || h.includes("wmparc")) return "wmparc.csv";
  if (base.includes("brainstem")) return "brainstem.csv";
  if (base.includes("lhpcsub")) return "lhpcsub.csv";
  if (base.includes("rhpcsub")) return "rhpcsub.csv";
  if (base.includes("aseg_bigregions")) return "aseg_bigregions.csv";
  if (base.includes("aseg") || h.startsWith("measure:")) return "aseg.csv";
  return null;
}

function hasAnyMorphometryColumn(
  headers: string[],
  modelMeasureIndex: Map<string, string[]>,
): boolean {
  const covCols = new Set([
    ...ID_COLUMN_ALIASES,
    "age",
    "age_years",
    "age_y",
    "sex",
    "gender",
    "etiv",
    "estimatedtotalintracranialvol",
    "icv",
    "tiv",
    "surfaceholes",
    "surface_holes",
    "total_surface_holes",
    "lhsurfaceholes",
    "lh_surfaceholes",
    "rhsurfaceholes",
    "rh_surfaceholes",
    "euler",
    "euler_number",
    "eno",
    "total_euler",
    "lh_euler",
    "lheuler",
    "lh_eno",
    "rh_euler",
    "rheuler",
    "rh_eno",
    "voxel",
    "voxel_size",
    "voxelsize",
    "voxel_mm3",
    "manufacturer",
    "scanner",
    "vendor",
    "mfs",
    "field_strength",
    "fieldstrength",
    "tesla",
  ]);
  for (const h of headers) {
    const lower = h.trim().toLowerCase();
    const norm = normalizeHeaderKey(h);
    if (covCols.has(norm)) continue;
    if (lower.includes(":")) {
      const prefix = lower.slice(0, lower.indexOf(":")).trim();
      if (ATLAS_PREFIX_MAP[prefix]) return true;
    }
    if (/^(lh|rh)_.+_(thickness|volume|area)$/.test(lower)) return true;
    if (modelMeasureIndex.has(lower)) return true;
  }
  return false;
}

function looksLikeCovariatesOnlyTable(
  headers: string[],
  modelMeasureIndex: Map<string, string[]>,
): boolean {
  const idCol = findIdColumn(headers);
  if (!idCol) return false;
  if (headers[0]?.trim().toLowerCase().startsWith("measure:")) return false;
  if (/^(lh|rh)\.(aparc|ba_exvivo)/i.test(headers[0]?.trim() ?? "")) return false;
  return !hasAnyMorphometryColumn(headers, modelMeasureIndex);
}

function looksLikeCnrTable(headers: string[]): boolean {
  const cnrCount = headers.filter((h) => h.toLowerCase().endsWith("_cnr")).length;
  return cnrCount >= 3 && !headers.some((h) => h.includes(":"));
}

type SummaryAtlasSource = "dkt" | "destrieux" | "dk" | "explicit";

const HEMISPHERE_SUMMARY_MEASURES = new Set([
  "left_meanthickness",
  "right_meanthickness",
  "left_whitesurfarea",
  "right_whitesurfarea",
]);

const SUMMARY_SOURCE_PRIORITY: Record<SummaryAtlasSource, number> = {
  explicit: 4,
  dkt: 3,
  destrieux: 2,
  dk: 1,
};

function summarySourceForAtlas(inferredAtlas: string | null): SummaryAtlasSource | null {
  if (!inferredAtlas) return "explicit";
  if (inferredAtlas.includes("BA_exvivo") || inferredAtlas.includes("pial")) return null;
  if (inferredAtlas.includes("DKTatlas")) return "dkt";
  if (inferredAtlas.includes("a2009s")) return "destrieux";
  if (inferredAtlas.includes("aparc")) return "dk";
  return "explicit";
}

interface ParsedTableBatch {
  subjects: ParsedSubjectInput[];
  summarySources: Map<ParsedSubjectInput, Record<string, SummaryAtlasSource>>;
  hasExplicitIdColumn: boolean;
  hasCovariateColumns: boolean;
  repeatedIdsInFile: Set<string>;
}

function parseTabularMorphometry(
  file: NamedFileBytes,
  modelMeasureIndex: Map<string, string[]>,
): ParsedTableBatch {
  const text = textDecoder.decode(file.bytes);
  const { headers, rows, delimiter } = parseDelimitedTable(text);
  const decimalComma = delimiter === ";";
  if (headers.length === 0 || rows.length === 0) {
    throw new Error(`Tabular file "${file.name}" has no data rows.`);
  }

  const findCol = (candidates: string[]): string | null => {
    for (const c of candidates) {
      const hit = headers.find((h) => normalizeHeaderKey(h) === c);
      if (hit) return hit;
    }
    return null;
  };

  const idCol = findIdColumn(headers);
  const ageCol = findCol(["age", "age_years", "age_y"]);
  const sexCol = findCol(["sex", "gender"]);
  const etivCol = findCol(["etiv", "estimatedtotalintracranialvol", "icv", "tiv"]);
  const shCol = findCol(["surfaceholes", "surface_holes", "total_surface_holes"]);
  const lhShCol = findCol(["lhsurfaceholes", "lh_surfaceholes", "lh_surface_holes"]);
  const rhShCol = findCol(["rhsurfaceholes", "rh_surfaceholes", "rh_surface_holes"]);
  const eulerCol = findCol(["euler", "euler_number", "eno", "total_euler"]);
  const lhEulerCol = findCol(["lh_euler", "lheuler", "lh_eno"]);
  const rhEulerCol = findCol(["rh_euler", "rheuler", "rh_eno"]);
  const voxelCol = findCol(["voxel", "voxel_size", "voxelsize", "voxel_mm3"]);
  const mfgCol = findCol(["manufacturer", "scanner", "vendor"]);
  const mfsCol = findCol(["mfs", "field_strength", "fieldstrength", "tesla"]);
  const hasCovariateColumns = Boolean(
    ageCol || sexCol || etivCol || shCol || lhShCol || eulerCol || lhEulerCol || voxelCol || mfgCol || mfsCol,
  );

  const inferredAtlas = inferTableAtlasContext(file.name, headers[0] ?? "");
  const headerLowerSet = new Set(headers.map((h) => h.trim().toLowerCase()));
  const hasDkOnlyRegions = [...headerLowerSet].some((h) =>
    [...DK_ONLY_REGIONS].some((r) => h.includes(r)),
  );
  const filenameHintDkt =
    file.name.toLowerCase().includes("dkt") || (headers[0] ?? "").toLowerCase().includes("dkt");

  const fileStem = file.name.replace(/\.(csv|tsv)$/i, "");

  // Count occurrences of raw IDs within THIS file so repeated sessions stay separate
  const idCounts = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    const rawId = (idCol ? rows[i][idCol] : "")?.trim() || `${fileStem}_row_${i + 1}`;
    idCounts.set(rawId, (idCounts.get(rawId) ?? 0) + 1);
  }
  const repeatedIdsInFile = new Set(
    [...idCounts.entries()].filter(([, n]) => n > 1).map(([k]) => k),
  );
  const idOccurrence = new Map<string, number>();
  const tableSummarySource = summarySourceForAtlas(inferredAtlas);

  const subjects: ParsedSubjectInput[] = [];
  const summarySourcesBySubject = new Map<ParsedSubjectInput, Record<string, SummaryAtlasSource>>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const baseId = (idCol ? row[idCol] : "")?.trim() || `${fileStem}_row_${i + 1}`;
    const occ = (idOccurrence.get(baseId) ?? 0) + 1;
    idOccurrence.set(baseId, occ);
    const id = repeatedIdsInFile.has(baseId) ? `${baseId}#${occ}` : baseId;

    const warnings: string[] = [];
    if (!idCol && i === 0) {
      warnings.push(
        `No subject ID column recognized in "${file.name}" (expected id, subject, participant_id, or FreeSurfer stats2table column 0); assigned file-scoped row IDs.`,
      );
    }
    if (repeatedIdsInFile.has(baseId)) {
      warnings.push(
        `Subject ID "${baseId}" appeared multiple times in "${file.name}"; kept as separate record "${id}" instead of merging rows.`,
      );
    }

    const age = ageCol ? parseFinite(row[ageCol], decimalComma) : null;
    const sex = sexCol ? normalizeSex(row[sexCol], warnings, id) : null;
    const etiv = etivCol ? parseFinite(row[etivCol], decimalComma) : null;
    const voxelSize = voxelCol ? parseFinite(row[voxelCol], decimalComma) : null;
    const manufacturer = mfgCol && row[mfgCol]?.trim() ? row[mfgCol].trim() : null;
    const fieldStrength = mfsCol ? parseFinite(row[mfsCol], decimalComma) : null;

    let surfaceHoles: number | null = shCol ? parseFinite(row[shCol], decimalComma) : null;
    let eulerNumber: number | null = eulerCol ? parseFinite(row[eulerCol], decimalComma) : null;
    let surfaceHolesSource: ParsedSubjectInput["surfaceHolesSource"] = "normative_mean";

    if (surfaceHoles !== null) {
      surfaceHolesSource = "csv";
    } else if (lhShCol && rhShCol) {
      const l = parseFinite(row[lhShCol], decimalComma);
      const r = parseFinite(row[rhShCol], decimalComma);
      if (l !== null && r !== null) {
        surfaceHoles = l + r;
        surfaceHolesSource = "csv";
      }
    } else if (lhEulerCol && rhEulerCol) {
      const le = parseFinite(row[lhEulerCol], decimalComma);
      const re = parseFinite(row[rhEulerCol], decimalComma);
      if (le !== null && re !== null) {
        eulerNumber = le + re;
        surfaceHoles = Math.max(1, (2 - le) / 2 + (2 - re) / 2);
        surfaceHolesSource = "euler";
      }
    } else if (eulerNumber !== null) {
      surfaceHoles = Math.max(1, (4 - eulerNumber) / 2);
      surfaceHolesSource = "euler";
    }

    const atlasMeasures: Record<string, Record<string, number>> = {};
    const cnrTables: Record<string, Record<string, number>> = {};
    const subjSummarySources: Record<string, SummaryAtlasSource> = {};

    const setMeasure = (
      atlasKey: string,
      measure: string,
      val: number,
      summarySrc?: SummaryAtlasSource,
    ) => {
      if (
        atlasKey === "__proto__" ||
        atlasKey === "constructor" ||
        atlasKey === "prototype" ||
        measure === "__proto__" ||
        measure === "constructor" ||
        measure === "prototype"
      ) {
        return;
      }
      if (!Object.hasOwn(atlasMeasures, atlasKey)) atlasMeasures[atlasKey] = {};
      atlasMeasures[atlasKey][measure] = val;
      if (atlasKey === "aseg_bigregions.csv" && HEMISPHERE_SUMMARY_MEASURES.has(measure)) {
        subjSummarySources[measure] = summarySrc ?? "explicit";
      }
    };
    const setCnr = (cnrKey: string, col: string, val: number) => {
      const normKey = cnrKey.toLowerCase();
      const normCol = col.toLowerCase();
      if (
        normKey === "__proto__" ||
        normKey === "constructor" ||
        normKey === "prototype" ||
        normCol === "__proto__" ||
        normCol === "constructor" ||
        normCol === "prototype"
      ) {
        return;
      }
      if (!Object.hasOwn(cnrTables, normKey)) cnrTables[normKey] = {};
      cnrTables[normKey][normCol] = val;
    };

    for (const h of headers) {
      if (h === idCol) continue;
      const val = parseFinite(row[h], decimalComma);
      if (val === null) continue;
      const lower = h.trim().toLowerCase();

      if (lower.startsWith("cnr.")) {
        const colonIdx = lower.indexOf(":");
        if (colonIdx > 4) {
          const tableKey = lower.slice(4, colonIdx).trim();
          const colName = lower.slice(colonIdx + 1).trim();
          setCnr(tableKey, colName, val);
          continue;
        }
      }

      if (lower.includes(":")) {
        const colonIdx = lower.indexOf(":");
        const prefix = lower.slice(0, colonIdx).trim();
        const measure = lower.slice(colonIdx + 1).trim();
        const atlasKey = ATLAS_PREFIX_MAP[prefix];
        if (atlasKey && measure) {
          setMeasure(atlasKey, measure, val, "explicit");
          continue;
        }
      }

      if (lower.endsWith("_cnr")) {
        setCnr("aseg", lower, val);
        continue;
      }

      if (lower === "lh_meanthickness_thickness") {
        if (tableSummarySource) setMeasure("aseg_bigregions.csv", "left_meanthickness", val, tableSummarySource);
        continue;
      }
      if (lower === "rh_meanthickness_thickness") {
        if (tableSummarySource) setMeasure("aseg_bigregions.csv", "right_meanthickness", val, tableSummarySource);
        continue;
      }
      if (lower === "lh_whitesurfarea_area") {
        if (tableSummarySource) setMeasure("aseg_bigregions.csv", "left_whitesurfarea", val, tableSummarySource);
        continue;
      }
      if (lower === "rh_whitesurfarea_area") {
        if (tableSummarySource) setMeasure("aseg_bigregions.csv", "right_whitesurfarea", val, tableSummarySource);
        continue;
      }
      if (lower === "lh_pialsurfarea_area") {
        setMeasure("aseg_bigregions.csv", "left_pialsurfarea", val);
        continue;
      }
      if (lower === "rh_pialsurfarea_area") {
        setMeasure("aseg_bigregions.csv", "right_pialsurfarea", val);
        continue;
      }

      const fsTableMatch = lower.match(/^(lh|rh)_(.+)_(thickness|volume|area)$/);
      if (fsTableMatch) {
        const hemi = fsTableMatch[1];
        const struct = fsTableMatch[2];
        const kind = fsTableMatch[3];
        const suffix = kind === "thickness" ? "thickavg" : kind === "volume" ? "grayvol" : "surfarea";
        const varName = `${struct}_${suffix}`;

        let targetAtlas: string | null = null;
        if (inferredAtlas && inferredAtlas.startsWith(`${hemi}.`)) {
          targetAtlas = inferredAtlas;
        } else {
          const candidates = (modelMeasureIndex.get(varName) ?? []).filter(
            (a) => a.startsWith(`${hemi}.`) && !a.includes("pial"),
          );
          if (candidates.length === 1) {
            targetAtlas = candidates[0];
          } else if (candidates.length > 1) {
            const dktKey = `${hemi}.aparc.DKTatlas.csv`;
            const dkKey = `${hemi}.aparc.csv`;
            if (filenameHintDkt && !hasDkOnlyRegions && candidates.includes(dktKey)) {
              targetAtlas = dktKey;
            } else if (candidates.includes(dkKey)) {
              targetAtlas = dkKey;
            } else {
              targetAtlas = candidates[0];
            }
          }
        }
        if (targetAtlas) {
          setMeasure(targetAtlas, varName, val);
        }
        continue;
      }

      const mappedAtlases = modelMeasureIndex.get(lower);
      if (mappedAtlases && mappedAtlases.length > 0) {
        if (inferredAtlas && mappedAtlases.includes(inferredAtlas)) {
          setMeasure(inferredAtlas, lower, val);
        } else if (mappedAtlases.length === 1) {
          setMeasure(mappedAtlases[0], lower, val);
        } else if (inferredAtlas === "aseg.csv" && mappedAtlases.includes("aseg_bigregions.csv")) {
          setMeasure("aseg_bigregions.csv", lower, val);
        } else {
          if (!warnings.some((w) => w.includes("Ambiguous unprefixed column"))) {
            warnings.push(
              `Ambiguous unprefixed column "${h}" in "${file.name}" matches multiple atlases/hemispheres (${mappedAtlases.join(", ")}); prefix with atlas (e.g. lh.aparc:${lower}) or name the file by atlas (e.g. lh.aparc.csv).`,
            );
          }
        }
      }
    }

    if (atlasMeasures["aseg.csv"]) {
      const a = atlasMeasures["aseg.csv"];
      const ccParts = ["cc_posterior", "cc_mid_posterior", "cc_central", "cc_mid_anterior", "cc_anterior"];
      if (!Number.isFinite(a["cc"]) && ccParts.every((k) => Number.isFinite(a[k]))) {
        a["cc"] = ccParts.reduce((acc, k) => acc + a[k], 0);
      }
      const ventParts = [
        "3rd-ventricle",
        "4th-ventricle",
        "left-inf-lat-vent",
        "left-lateral-ventricle",
        "right-inf-lat-vent",
        "right-lateral-ventricle",
      ];
      if (!Number.isFinite(a["ventricles"]) && ventParts.every((k) => Number.isFinite(a[k]))) {
        a["ventricles"] = ventParts.reduce((acc, k) => acc + a[k], 0);
      }
    }

    const totalMeasures = Object.values(atlasMeasures).reduce(
      (sum, tbl) => sum + Object.keys(tbl).length,
      0,
    );
    if (totalMeasures === 0 && Object.keys(cnrTables).length === 0) {
      continue;
    }

    const hasCnr = Object.keys(cnrTables).length > 0;
    const detectedAtlases: AtlasChoice[] = [];
    if (atlasMeasures["lh.aparc.csv"] || atlasMeasures["rh.aparc.csv"]) detectedAtlases.push("DK");
    if (atlasMeasures["lh.aparc.DKTatlas.csv"] || atlasMeasures["rh.aparc.DKTatlas.csv"]) detectedAtlases.push("DKT");
    if (atlasMeasures["lh.aparc.a2009s.csv"] || atlasMeasures["rh.aparc.a2009s.csv"]) detectedAtlases.push("Destrieux");

    const subjectObj: ParsedSubjectInput = {
      id,
      sourceType: "table",
      covariates: {
        age,
        sex,
        etiv,
        surfaceHoles,
        eulerNumber,
        voxelSize,
        manufacturer,
        fieldStrength,
      },
      atlasMeasures,
      cnrTables,
      cnrSource: hasCnr ? "csv" : "normative_mean",
      voxelSource: voxelSize !== null ? "csv" : "default",
      surfaceHolesSource,
      etivSource: etiv !== null ? "csv" : "normative_mean",
      detectedAtlases,
      filesLoaded: [file.name],
      warnings,
    };
    subjects.push(subjectObj);
    summarySourcesBySubject.set(subjectObj, subjSummarySources);
  }
  return {
    subjects,
    summarySources: summarySourcesBySubject,
    hasExplicitIdColumn: idCol !== null,
    hasCovariateColumns,
    repeatedIdsInFile,
  };
}

function valuesMatch(a: number, b: number): boolean {
  return a === b || Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

function mergeSubjectCnrTable(
  subjId: string,
  targetTables: Record<string, Record<string, number>>,
  cnrSources: Map<string, string>,
  cnrKey: string,
  incomingCols: Record<string, number>,
  sourceLabel: string,
): void {
  const normKey = cnrKey.toLowerCase();
  if (normKey === "__proto__" || normKey === "constructor" || normKey === "prototype") return;
  if (!Object.hasOwn(targetTables, normKey)) targetTables[normKey] = {};
  const existing = targetTables[normKey];
  for (const [col, val] of Object.entries(incomingCols)) {
    if (col === "__proto__" || col === "constructor" || col === "prototype") continue;
    const slotKey = `${normKey}:${col}`;
    const prev = Object.hasOwn(existing, col) ? existing[col] : undefined;
    if (prev !== undefined && !valuesMatch(prev, val)) {
      const prevSource = cnrSources.get(slotKey) ?? "earlier input";
      throw new Error(
        `Conflicting CNR value for subject "${subjId}" column "${slotKey}" (${prev} in "${prevSource}" vs ${val} in "${sourceLabel}"). Give each scan a unique subject ID or load cohorts separately.`,
      );
    }
    existing[col] = val;
    if (!cnrSources.has(slotKey)) cnrSources.set(slotKey, sourceLabel);
  }
}

function isCrossAtlasSummaryCompatible(
  prevSrc: SummaryAtlasSource | undefined,
  nextSrc: SummaryAtlasSource | undefined,
  prev: number,
  next: number,
): boolean {
  if (!prevSrc || !nextSrc || prevSrc === nextSrc) return false;
  // Only reconcile hemisphere summaries between distinct cortical atlases of the SAME scan
  // (DK/DKT/Destrieux differ by <= ~0.03% on real FS6 scans; >1% indicates a different scan).
  if (prevSrc === "explicit" || nextSrc === "explicit") return false;
  return Math.abs(prev - next) <= 0.01 * Math.max(1e-9, Math.abs(prev), Math.abs(next));
}

function mergeParsedSubject(
  target: ParsedSubjectInput,
  incoming: ParsedSubjectInput,
  targetSource: string,
  incomingSource: string,
  targetSummarySources: Record<string, SummaryAtlasSource>,
  incomingSummarySources: Record<string, SummaryAtlasSource>,
): void {
  // Verify no measure or CNR value conflicts before mutating target so two scans or
  // two sites sharing an ID never silently overwrite each other. Hemisphere-level
  // MeanThickness/WhiteSurfArea summaries from DIFFERENT cortical atlases of the same
  // scan (within 1% tolerance) are resolved by atlas precedence (DKT > Destrieux > DK).
  for (const [atlasKey, measures] of Object.entries(incoming.atlasMeasures)) {
    const existing = target.atlasMeasures[atlasKey];
    if (!existing) continue;
    for (const [measure, val] of Object.entries(measures)) {
      const prev = existing[measure];
      if (prev === undefined) continue;
      if (
        atlasKey === "aseg_bigregions.csv" &&
        HEMISPHERE_SUMMARY_MEASURES.has(measure) &&
        isCrossAtlasSummaryCompatible(
          targetSummarySources[measure],
          incomingSummarySources[measure],
          prev,
          val,
        )
      ) {
        continue;
      }
      if (!valuesMatch(prev, val)) {
        throw new Error(
          `Conflicting value for subject "${target.id}" measure "${atlasKey}:${measure}" (${prev} in "${targetSource}" vs ${val} in "${incomingSource}"). Give each scan or subject a unique ID, or load cohorts separately.`,
        );
      }
    }
  }
  for (const [cnrKey, cols] of Object.entries(incoming.cnrTables)) {
    const normKey = cnrKey.toLowerCase();
    const existing = target.cnrTables[normKey];
    if (!existing) continue;
    for (const [col, val] of Object.entries(cols)) {
      const prev = existing[col];
      if (prev !== undefined && !valuesMatch(prev, val)) {
        throw new Error(
          `Conflicting CNR value for subject "${target.id}" column "${normKey}:${col}" (${prev} in "${targetSource}" vs ${val} in "${incomingSource}"). Give each scan or subject a unique ID, or load cohorts separately.`,
        );
      }
    }
  }

  for (const [atlasKey, measures] of Object.entries(incoming.atlasMeasures)) {
    if (atlasKey === "__proto__" || atlasKey === "constructor" || atlasKey === "prototype") continue;
    if (!Object.hasOwn(target.atlasMeasures, atlasKey)) target.atlasMeasures[atlasKey] = {};
    const targetAtlas = target.atlasMeasures[atlasKey];
    for (const [measure, val] of Object.entries(measures)) {
      if (measure === "__proto__" || measure === "constructor" || measure === "prototype") continue;
      if (atlasKey === "aseg_bigregions.csv" && HEMISPHERE_SUMMARY_MEASURES.has(measure)) {
        const prevSrc = targetSummarySources[measure];
        const nextSrc = incomingSummarySources[measure];
        if (Object.hasOwn(targetAtlas, measure) && prevSrc && nextSrc && prevSrc !== nextSrc) {
          if (SUMMARY_SOURCE_PRIORITY[nextSrc] > SUMMARY_SOURCE_PRIORITY[prevSrc]) {
            targetAtlas[measure] = val;
            targetSummarySources[measure] = nextSrc;
          }
          continue;
        }
        targetAtlas[measure] = val;
        if (nextSrc) targetSummarySources[measure] = nextSrc;
      } else {
        targetAtlas[measure] = val;
      }
    }
  }
  for (const [cnrKey, cols] of Object.entries(incoming.cnrTables)) {
    const normKey = cnrKey.toLowerCase();
    if (normKey === "__proto__" || normKey === "constructor" || normKey === "prototype") continue;
    target.cnrTables[normKey] = {
      ...(Object.hasOwn(target.cnrTables, normKey) ? target.cnrTables[normKey] : {}),
      ...cols,
    };
  }

  const mergeCovNumber = (
    key: "age" | "etiv" | "surfaceHoles" | "voxelSize" | "fieldStrength",
    label: string,
    onSet?: () => void,
  ): void => {
    const nextVal = incoming.covariates[key];
    if (nextVal === null) return;
    const prevVal = target.covariates[key];
    if (prevVal === null) {
      target.covariates[key] = nextVal;
      onSet?.();
    } else if (!valuesMatch(prevVal, nextVal)) {
      target.warnings.push(
        `Conflicting ${label} for subject "${target.id}" across input files (kept ${prevVal}, ignored ${nextVal} from "${incomingSource}").`,
      );
    }
  };
  mergeCovNumber("age", "age");
  mergeCovNumber("etiv", "eTIV", () => {
    target.etivSource = incoming.etivSource;
  });
  mergeCovNumber("surfaceHoles", "SurfaceHoles", () => {
    target.surfaceHolesSource = incoming.surfaceHolesSource;
  });
  mergeCovNumber("voxelSize", "voxel size", () => {
    target.voxelSource = incoming.voxelSource;
  });
  mergeCovNumber("fieldStrength", "field strength");

  if (incoming.covariates.sex !== null) {
    if (target.covariates.sex === null) {
      target.covariates.sex = incoming.covariates.sex;
    } else if (target.covariates.sex !== incoming.covariates.sex) {
      target.warnings.push(
        `Conflicting sex for subject "${target.id}" across input files (kept ${target.covariates.sex}, ignored ${incoming.covariates.sex} from "${incomingSource}").`,
      );
    }
  }
  if (incoming.covariates.manufacturer !== null) {
    if (target.covariates.manufacturer === null) {
      target.covariates.manufacturer = incoming.covariates.manufacturer;
    } else if (target.covariates.manufacturer !== incoming.covariates.manufacturer) {
      target.warnings.push(
        `Conflicting scanner manufacturer for subject "${target.id}" across input files (kept ${target.covariates.manufacturer}, ignored ${incoming.covariates.manufacturer} from "${incomingSource}").`,
      );
    }
  }
  if (Object.keys(target.cnrTables).length > 0 && target.cnrSource === "normative_mean") {
    target.cnrSource = "csv";
  }
  for (const a of incoming.detectedAtlases) {
    if (!target.detectedAtlases.includes(a)) target.detectedAtlases.push(a);
  }
  for (const f of incoming.filesLoaded) {
    if (!target.filesLoaded.includes(f)) target.filesLoaded.push(f);
  }
  for (const w of incoming.warnings) {
    if (!target.warnings.includes(w)) target.warnings.push(w);
  }
}

interface CovariateEntry extends Partial<SubjectCovariates> {
  id: string;
  warnings: string[];
}

function mergeCovariateEntry(
  target: CovariateEntry,
  incoming: CovariateEntry,
  fileName: string,
): void {
  const mergeField = <K extends keyof SubjectCovariates>(key: K, label: string): void => {
    const nextVal = incoming[key];
    if (nextVal == null) return;
    const prevVal = target[key];
    if (prevVal == null) {
      target[key] = nextVal;
    } else if (prevVal !== nextVal) {
      target.warnings.push(
        `Conflicting ${label} for subject "${target.id}" across covariates files (kept ${String(prevVal)}, ignored ${String(nextVal)} from "${fileName}").`,
      );
    }
  };
  mergeField("age", "age");
  mergeField("sex", "sex");
  mergeField("etiv", "eTIV");
  mergeField("surfaceHoles", "SurfaceHoles");
  mergeField("eulerNumber", "Euler number");
  mergeField("voxelSize", "voxel size");
  mergeField("manufacturer", "scanner manufacturer");
  mergeField("fieldStrength", "field strength");
  for (const w of incoming.warnings) {
    if (!target.warnings.includes(w)) target.warnings.push(w);
  }
}

interface CnrCsvTable {
  key: string;
  sourceLabel: string;
  idCol: string;
  rows: Record<string, string>[];
  duplicateIds: Set<string>;
  decimalComma: boolean;
}

/**
 * Look up a subject ID in a covariate or CNR map, falling back to a path segment ONLY when
 * that segment uniquely identifies one subject across the entire loaded batch OR (when
 * allowMultiSession is true) all sharing subjects are distinct sessions of the same participant.
 */
function resolveUniqueSubjectMatch<T>(
  subjId: string,
  allSubjectIds: string[],
  lookup: (candidate: string) => T | undefined,
  allowMultiSession = true,
): T | undefined {
  const direct = lookup(subjId);
  if (direct !== undefined) return direct;
  if (!subjId.includes("/")) return undefined;

  const parts = subjId.split("/").filter(Boolean);
  // Check leaf-to-root segments (e.g. "s1" in "hc/s1", or "sub-01" in "sub-01/ses-01")
  for (let i = parts.length - 1; i >= 0; i--) {
    const seg = parts[i];
    const hit = lookup(seg);
    if (hit === undefined) continue;
    const sharing = allSubjectIds.filter((other) => other.split("/").includes(seg));
    if (sharing.length === 1) return hit;
    if (
      allowMultiSession &&
      i < parts.length - 1 &&
      sharing.every((other) => {
        const otherParts = other.split("/").filter(Boolean);
        const idx = otherParts.indexOf(seg);
        return (
          idx >= 0 &&
          idx < otherParts.length - 1 &&
          otherParts.slice(idx + 1).every((child) => isSessionSegment(child))
        );
      })
    ) {
      return hit;
    }
  }
  return undefined;
}

/**
 * Parse any combination of FreeSurfer 6.0 stats/mri files, subject folders, ZIP bundles,
 * covariates CSV/TSV, CNR CSVs, or tabular morphometry CSV/TSV files (including multi-table joins).
 */
export function parseNomisInputs(
  rawFiles: NamedFileBytes[],
  modelMeasureIndex: Map<string, string[]>,
): ParsedSubjectInput[] {
  const files = expandZipFiles(rawFiles);
  if (files.length === 0) {
    throw new Error("No supported files were found in the selection.");
  }

  const covariateRows = new Map<string, CovariateEntry>();
  const cnrCsvFiles: CnrCsvTable[] = [];
  const morphometryTableFiles: NamedFileBytes[] = [];
  const fsCandidateFiles: NamedFileBytes[] = [];
  const globalWarnings: string[] = [];

  for (const file of files) {
    const lowerName = file.name.toLowerCase();
    const relLower = file.relativePath.replace(/\\/g, "/").toLowerCase();

    if (isFsCandidateFileName(file.name)) {
      fsCandidateFiles.push(file);
      continue;
    }

    if (lowerName.endsWith(".csv") || lowerName.endsWith(".tsv")) {
      const text = textDecoder.decode(file.bytes);
      const { headers, rows, delimiter } = parseDelimitedTable(text);
      const decimalComma = delimiter === ";";
      if (headers.length === 0 || rows.length === 0) continue;

      if (looksLikeCnrTable(headers)) {
        const key = lowerName.replace(/\.(csv|tsv)$/i, "");
        const idCol = findIdColumn(headers) ?? headers[0];
        const seenCnrIds = new Set<string>();
        const duplicateIds = new Set<string>();
        const dedupedRows: Record<string, string>[] = [];
        for (const r of rows) {
          const sid = (r[idCol] ?? "").trim();
          if (sid && seenCnrIds.has(sid)) {
            duplicateIds.add(sid);
            continue;
          }
          if (sid) seenCnrIds.add(sid);
          dedupedRows.push(r);
        }
        cnrCsvFiles.push({
          key,
          sourceLabel: file.relativePath || file.name,
          idCol,
          rows: dedupedRows,
          duplicateIds,
          decimalComma,
        });
      } else if (looksLikeCovariatesOnlyTable(headers, modelMeasureIndex)) {
        const find = (names: string[]) => headers.find((h) => names.includes(normalizeHeaderKey(h)));
        const idCol = findIdColumn(headers)!;
        const ageCol = find(["age", "age_years", "age_y"]);
        const sexCol = find(["sex", "gender"]);
        const etivCol = find(["etiv", "estimatedtotalintracranialvol", "icv", "tiv"]);
        const shCol = find(["surfaceholes", "surface_holes", "total_surface_holes"]);
        const lhShCol = find(["lhsurfaceholes", "lh_surfaceholes", "lh_surface_holes"]);
        const rhShCol = find(["rhsurfaceholes", "rh_surfaceholes", "rh_surface_holes"]);
        const eulerCol = find(["euler", "euler_number", "eno", "total_euler"]);
        const lhEulerCol = find(["lh_euler", "lheuler", "lh_eno"]);
        const rhEulerCol = find(["rh_euler", "rheuler", "rh_eno"]);
        const voxelCol = find(["voxel", "voxel_size", "voxelsize", "voxel_mm3"]);
        const mfgCol = find(["manufacturer", "scanner", "vendor"]);
        const mfsCol = find(["mfs", "field_strength", "fieldstrength", "tesla"]);
        const seenInFile = new Set<string>();
        for (const r of rows) {
          const sid = (r[idCol] ?? "").trim();
          if (!sid) continue;
          if (seenInFile.has(sid)) {
            const prev = covariateRows.get(sid);
            prev?.warnings.push(
              `Duplicate subject ID "${sid}" in covariates file "${file.name}"; kept the first row and ignored subsequent duplicate row(s).`,
            );
            continue;
          }
          seenInFile.add(sid);
          const rowWarnings: string[] = [];
          let surfaceHoles: number | null = shCol ? parseFinite(r[shCol], decimalComma) : null;
          let eulerNumber: number | null = eulerCol ? parseFinite(r[eulerCol], decimalComma) : null;
          if (surfaceHoles === null && lhShCol && rhShCol) {
            const l = parseFinite(r[lhShCol], decimalComma);
            const cR = parseFinite(r[rhShCol], decimalComma);
            if (l !== null && cR !== null) surfaceHoles = l + cR;
          } else if (surfaceHoles === null && lhEulerCol && rhEulerCol) {
            const le = parseFinite(r[lhEulerCol], decimalComma);
            const re = parseFinite(r[rhEulerCol], decimalComma);
            if (le !== null && re !== null) {
              eulerNumber = le + re;
              surfaceHoles = Math.max(1, (2 - le) / 2 + (2 - re) / 2);
            }
          } else if (surfaceHoles === null && eulerNumber !== null) {
            surfaceHoles = Math.max(1, (4 - eulerNumber) / 2);
          }

          const entry: CovariateEntry = {
            id: sid,
            age: ageCol ? parseFinite(r[ageCol], decimalComma) : null,
            sex: sexCol ? normalizeSex(r[sexCol], rowWarnings, sid) : null,
            etiv: etivCol ? parseFinite(r[etivCol], decimalComma) : null,
            surfaceHoles,
            eulerNumber,
            voxelSize: voxelCol ? parseFinite(r[voxelCol], decimalComma) : null,
            manufacturer: mfgCol && r[mfgCol]?.trim() ? r[mfgCol].trim() : null,
            fieldStrength: mfsCol ? parseFinite(r[mfsCol], decimalComma) : null,
            warnings: rowWarnings,
          };
          const existing = covariateRows.get(sid);
          if (existing) {
            mergeCovariateEntry(existing, entry, file.name);
          } else {
            covariateRows.set(sid, entry);
          }
        }
      } else if (!relLower.includes("/raw_scores/") && !relLower.includes("/normative_z_scores/")) {
        morphometryTableFiles.push(file);
      }
    }
  }

  // Group FreeSurfer files by collision-free relative subject path or per-file # subjectname
  const subjectKeyMap = resolveSubjectKeys(fsCandidateFiles);
  const fsFilesBySubject = new Map<string, NamedFileBytes[]>();
  const looseNoHeader: NamedFileBytes[] = [];
  const looseByHeader = new Map<string, NamedFileBytes[]>();

  for (const f of fsCandidateFiles) {
    const key = subjectKeyMap.get(f);
    if (key) {
      const list = fsFilesBySubject.get(key) ?? [];
      list.push(f);
      fsFilesBySubject.set(key, list);
    } else if (f.name.toLowerCase().endsWith(".stats")) {
      const headerId = extractSubjectNameFromStats(textDecoder.decode(f.bytes));
      if (headerId) {
        const list = looseByHeader.get(headerId) ?? [];
        list.push(f);
        looseByHeader.set(headerId, list);
      } else {
        looseNoHeader.push(f);
      }
    } else {
      looseNoHeader.push(f);
    }
  }

  for (const [headerId, list] of looseByHeader.entries()) {
    const existing = fsFilesBySubject.get(headerId) ?? [];
    existing.push(...list);
    fsFilesBySubject.set(headerId, existing);
  }
  if (looseNoHeader.length > 0) {
    if (fsFilesBySubject.size === 1) {
      const onlyKey = [...fsFilesBySubject.keys()][0];
      fsFilesBySubject.get(onlyKey)!.push(...looseNoHeader);
    } else {
      const fallbackId =
        fsFilesBySubject.size === 0 && covariateRows.size === 1
          ? [...covariateRows.keys()][0]
          : "subject_1";
      const existing = fsFilesBySubject.get(fallbackId) ?? [];
      existing.push(...looseNoHeader);
      fsFilesBySubject.set(fallbackId, existing);
    }
  }

  const allFsIds = [...fsFilesBySubject.keys()];
  const subjectsById = new Map<string, ParsedSubjectInput>();
  const sourceBySubjectId = new Map<string, string>();
  const summarySourcesById = new Map<string, Record<string, SummaryAtlasSource>>();
  const cnrSourcesBySubject = new Map<ParsedSubjectInput, Map<string, string>>();

  // Parse every FreeSurfer subject folder
  for (const [subjId, subjFiles] of fsFilesBySubject.entries()) {
    const atlasMeasures: Record<string, Record<string, number>> = {};
    const cnrTables: Record<string, Record<string, number>> = {};
    const subjCnrSources = new Map<string, string>();
    const warnings = new Set<string>();
    const mgzBuffers: ParsedSubjectInput["mgzBuffers"] = {};
    const filesLoaded: string[] = [];

    let dktHeaderLh: Record<string, number> | null = null;
    let dktHeaderRh: Record<string, number> | null = null;
    let a2009sHeaderLh: Record<string, number> | null = null;
    let a2009sHeaderRh: Record<string, number> | null = null;
    let dkHeaderLh: Record<string, number> | null = null;
    let dkHeaderRh: Record<string, number> | null = null;
    let pialHeaderLh: Record<string, number> | null = null;
    let pialHeaderRh: Record<string, number> | null = null;

    // Collision guard: reject any subject receiving the same FreeSurfer file slot twice
    // from distinct sources rather than silently merging two people's data.
    const seenSlotPath = new Map<string, string>();
    for (const f of subjFiles) {
      const lower = f.name.toLowerCase();
      const relLower = f.relativePath.replace(/\\/g, "/").toLowerCase();
      const prevPath = seenSlotPath.get(lower);
      if (prevPath !== undefined) {
        throw new Error(
          `Subject "${subjId}" received duplicate FreeSurfer file "${f.name}" ("${prevPath}" and "${f.relativePath}"). Rename folders or archives so each subject has a unique path.`,
        );
      }
      seenSlotPath.set(lower, f.relativePath);
      filesLoaded.push(f.name);

      if (lower === "aseg.stats") {
        const parsed = parseAsegStats(textDecoder.decode(f.bytes));
        if (parsed.warning) warnings.add(parsed.warning);
        if (Object.keys(parsed.aseg).length > 0) atlasMeasures["aseg.csv"] = parsed.aseg;
        if (Object.keys(parsed.bigRegions).length > 0) {
          atlasMeasures["aseg_bigregions.csv"] = {
            ...(atlasMeasures["aseg_bigregions.csv"] ?? {}),
            ...parsed.bigRegions,
          };
        }
      } else if (lower === "wmparc.stats") {
        const parsed = parseWmparcStats(textDecoder.decode(f.bytes));
        if (Object.keys(parsed).length > 0) atlasMeasures["wmparc.csv"] = parsed;
      } else if (CORTICAL_ATLAS_FILES[lower]) {
        const targetKey = CORTICAL_ATLAS_FILES[lower];
        const pialOnly = targetKey.includes("pial");
        const parsed = parseCorticalStats(textDecoder.decode(f.bytes), pialOnly);
        if (parsed.warning) warnings.add(parsed.warning);
        if (Object.keys(parsed.measures).length > 0) {
          atlasMeasures[targetKey] = parsed.measures;
        }
        if (lower === "lh.aparc.dktatlas.stats") dktHeaderLh = parsed.headerSummary;
        if (lower === "rh.aparc.dktatlas.stats") dktHeaderRh = parsed.headerSummary;
        if (lower === "lh.aparc.a2009s.stats") a2009sHeaderLh = parsed.headerSummary;
        if (lower === "rh.aparc.a2009s.stats") a2009sHeaderRh = parsed.headerSummary;
        if (lower === "lh.aparc.stats") dkHeaderLh = parsed.headerSummary;
        if (lower === "rh.aparc.stats") dkHeaderRh = parsed.headerSummary;
        if (lower === "lh.aparc.pial.stats") pialHeaderLh = parsed.headerSummary;
        if (lower === "rh.aparc.pial.stats") pialHeaderRh = parsed.headerSummary;
      } else if (lower.includes("brainstemssvolumes") && lower.endsWith(".txt")) {
        const parsed = parseSubfieldVolumesTxt(textDecoder.decode(f.bytes));
        if (Object.keys(parsed).length > 0) atlasMeasures["brainstem.csv"] = parsed;
      } else if (lower.startsWith("lh.") && lower.includes("hipposfvolumes") && lower.endsWith(".txt")) {
        const parsed = parseSubfieldVolumesTxt(textDecoder.decode(f.bytes));
        if (Object.keys(parsed).length > 0) atlasMeasures["lhpcsub.csv"] = parsed;
      } else if (lower.startsWith("rh.") && lower.includes("hipposfvolumes") && lower.endsWith(".txt")) {
        const parsed = parseSubfieldVolumesTxt(textDecoder.decode(f.bytes));
        if (Object.keys(parsed).length > 0) atlasMeasures["rhpcsub.csv"] = parsed;
      } else if (lower === "brain.mgz" || lower === "brain.mgh") {
        mgzBuffers.brain = f.bytes;
      } else if (lower === "aparc+aseg.mgz" || lower === "aparc+aseg.mgh") {
        mgzBuffers.aparcAseg = f.bytes;
      } else if (lower === "aparc.dktatlas+aseg.mgz" || lower === "aparc.dktatlas+aseg.mgh") {
        mgzBuffers.aparcDktAseg = f.bytes;
      } else if (lower === "aparc.a2009s+aseg.mgz" || lower === "aparc.a2009s+aseg.mgh") {
        mgzBuffers.aparcA2009sAseg = f.bytes;
      } else if (lower === "001.mgz" || lower === "001.mgh" || relLower.endsWith("orig/001.mgz")) {
        mgzBuffers.orig001 = f.bytes;
      }
    }

    const big = (atlasMeasures["aseg_bigregions.csv"] ??= {});
    const fsSummarySources: Record<string, SummaryAtlasSource> = {};
    const lhSurf = dktHeaderLh ?? a2009sHeaderLh ?? dkHeaderLh;
    const lhSurfSource: SummaryAtlasSource | null = dktHeaderLh
      ? "dkt"
      : a2009sHeaderLh
        ? "destrieux"
        : dkHeaderLh
          ? "dk"
          : null;
    const rhSurf = dktHeaderRh ?? a2009sHeaderRh ?? dkHeaderRh;
    const rhSurfSource: SummaryAtlasSource | null = dktHeaderRh
      ? "dkt"
      : a2009sHeaderRh
        ? "destrieux"
        : dkHeaderRh
          ? "dk"
          : null;
    if (lhSurf?.whitesurfarea !== undefined && lhSurfSource) {
      big["left_whitesurfarea"] = lhSurf.whitesurfarea;
      fsSummarySources["left_whitesurfarea"] = lhSurfSource;
    }
    if (lhSurf?.meanthickness !== undefined && lhSurfSource) {
      big["left_meanthickness"] = lhSurf.meanthickness;
      fsSummarySources["left_meanthickness"] = lhSurfSource;
    }
    if (rhSurf?.whitesurfarea !== undefined && rhSurfSource) {
      big["right_whitesurfarea"] = rhSurf.whitesurfarea;
      fsSummarySources["right_whitesurfarea"] = rhSurfSource;
    }
    if (rhSurf?.meanthickness !== undefined && rhSurfSource) {
      big["right_meanthickness"] = rhSurf.meanthickness;
      fsSummarySources["right_meanthickness"] = rhSurfSource;
    }
    if (pialHeaderLh?.pialsurfarea !== undefined) big["left_pialsurfarea"] = pialHeaderLh.pialsurfarea;
    if (pialHeaderRh?.pialsurfarea !== undefined) big["right_pialsurfarea"] = pialHeaderRh.pialsurfarea;
    if (Object.keys(big).length === 0) delete atlasMeasures["aseg_bigregions.csv"];

    // Match covariates CSV row (exact match, unique path-segment match, or warned single-subject pairing)
    let covRow = resolveUniqueSubjectMatch(subjId, allFsIds, (cand) => covariateRows.get(cand));
    if (!covRow && fsFilesBySubject.size === 1 && covariateRows.size === 1) {
      const sole = [...covariateRows.values()][0];
      covRow = sole;
      if (sole.id !== subjId) {
        warnings.add(
          `Covariates CSV row "${sole.id}" did not match subject folder "${subjId}"; paired because both inputs contain a single subject.`,
        );
      }
    }
    if (covRow) {
      for (const w of covRow.warnings) warnings.add(w);
    }

    let voxelSize: number | null = null;
    let voxelSource: ParsedSubjectInput["voxelSource"] = "default";
    if (mgzBuffers.orig001) {
      try {
        voxelSize = readMgzVoxelVolume(mgzBuffers.orig001);
        voxelSource = "mgz";
      } catch (err) {
        warnings.add(
          `Could not read voxel zooms from orig/001.mgz: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (voxelSize === null && covRow?.voxelSize != null) {
      voxelSize = covRow.voxelSize;
      voxelSource = "csv";
    }

    const etivFromAseg = big["etiv"] ?? null;
    const etiv = etivFromAseg ?? covRow?.etiv ?? null;
    const etivSource: ParsedSubjectInput["etivSource"] =
      etivFromAseg !== null ? "aseg" : covRow?.etiv != null ? "csv" : "normative_mean";

    const shFromAseg = big["surfaceholes"] ?? null;
    const surfaceHoles = shFromAseg ?? covRow?.surfaceHoles ?? null;
    const surfaceHolesSource: ParsedSubjectInput["surfaceHolesSource"] =
      shFromAseg !== null
        ? "aseg"
        : covRow?.surfaceHoles != null
          ? covRow.eulerNumber != null
            ? "euler"
            : "csv"
          : "normative_mean";

    for (const cnrFile of cnrCsvFiles) {
      const hit =
        resolveUniqueSubjectMatch(
          subjId,
          allFsIds,
          (cand) => cnrFile.rows.find((r) => (r[cnrFile.idCol] ?? "").trim() === cand),
          false,
        ) ?? (fsFilesBySubject.size === 1 && cnrFile.rows.length === 1 ? cnrFile.rows[0] : undefined);
      if (hit) {
        const hitId = (hit[cnrFile.idCol] ?? "").trim();
        if (hitId && cnrFile.duplicateIds.has(hitId)) {
          warnings.add(
            `Duplicate subject ID "${hitId}" in CNR file "${cnrFile.sourceLabel}"; kept the first row and ignored subsequent duplicate row(s).`,
          );
        }
        const map: Record<string, number> = {};
        for (const [k, v] of Object.entries(hit)) {
          if (!k.toLowerCase().endsWith("_cnr")) continue;
          const num = parseFinite(v, cnrFile.decimalComma);
          if (num !== null) map[k.toLowerCase()] = num;
        }
        if (Object.keys(map).length > 0) {
          mergeSubjectCnrTable(
            subjId,
            cnrTables,
            subjCnrSources,
            cnrFile.key,
            map,
            cnrFile.sourceLabel,
          );
        }
      }
    }

    let cnrSource: CnrSource = Object.keys(cnrTables).length > 0 ? "csv" : "normative_mean";
    if (
      mgzBuffers.brain &&
      (mgzBuffers.aparcDktAseg || mgzBuffers.aparcAseg || mgzBuffers.aparcA2009sAseg)
    ) {
      cnrSource = "mgz";
    }

    const detectedAtlases: AtlasChoice[] = [];
    if (atlasMeasures["lh.aparc.csv"] || atlasMeasures["rh.aparc.csv"]) detectedAtlases.push("DK");
    if (atlasMeasures["lh.aparc.DKTatlas.csv"] || atlasMeasures["rh.aparc.DKTatlas.csv"]) detectedAtlases.push("DKT");
    if (atlasMeasures["lh.aparc.a2009s.csv"] || atlasMeasures["rh.aparc.a2009s.csv"]) detectedAtlases.push("Destrieux");

    const fsSubj: ParsedSubjectInput = {
      id: subjId,
      sourceType: "freesurfer",
      covariates: {
        age: covRow?.age ?? null,
        sex: covRow?.sex ?? null,
        etiv,
        surfaceHoles,
        eulerNumber: covRow?.eulerNumber ?? null,
        voxelSize,
        manufacturer: covRow?.manufacturer ?? null,
        fieldStrength: covRow?.fieldStrength ?? null,
      },
      atlasMeasures,
      cnrTables,
      mgzBuffers: Object.keys(mgzBuffers).length > 0 ? mgzBuffers : undefined,
      cnrSource,
      voxelSource,
      surfaceHolesSource,
      etivSource,
      detectedAtlases,
      filesLoaded,
      warnings: [...warnings],
    };
    subjectsById.set(subjId, fsSubj);
    sourceBySubjectId.set(subjId, subjFiles[0]?.relativePath || subjId);
    summarySourcesById.set(subjId, fsSummarySources);
    cnrSourcesBySubject.set(fsSubj, subjCnrSources);
  }

  // Longitudinal pipeline support (NOMIS_func.py lines 224-227 and 255-269)
  for (const subj of subjectsById.values()) {
    if (!subj.id.includes(".long.")) continue;
    const baseId = subj.id.split(".long.")[0];
    const baseSubj = subjectsById.get(baseId);
    if (!baseSubj) {
      if (subj.covariates.surfaceHoles === null || subj.covariates.voxelSize === null) {
        subj.warnings.push(
          `Longitudinal subject "${subj.id}" references cross-sectional folder "${baseId}", which was not uploaded; include "${baseId}" to inherit original voxel size and SurfaceHoles.`,
        );
      }
      continue;
    }
    if (baseSubj.mgzBuffers?.orig001) {
      try {
        subj.covariates.voxelSize = readMgzVoxelVolume(baseSubj.mgzBuffers.orig001);
        subj.voxelSource = "mgz";
      } catch {
        // Keep existing voxel size if base 001.mgz fails
      }
    }
    if (subj.covariates.surfaceHoles === null && baseSubj.covariates.surfaceHoles !== null) {
      subj.covariates.surfaceHoles = baseSubj.covariates.surfaceHoles;
      subj.surfaceHolesSource = baseSubj.surfaceHolesSource;
    }
  }

  // Parse tabular morphometry CSV/TSV files and join across DIFFERENT files ONLY when
  // explicit unique IDs exist in each table (never merge repeated IDs within one file or
  // join ID-less tables by row number).
  const unjoinableTableSubjects: ParsedSubjectInput[] = [];
  for (const tableFile of morphometryTableFiles) {
    const batch = parseTabularMorphometry(tableFile, modelMeasureIndex);
    if (batch.subjects.length === 0) {
      if (!batch.hasExplicitIdColumn && batch.hasCovariateColumns) {
        globalWarnings.push(
          `Ignored table "${tableFile.name}": no recognized subject ID column (e.g. id, subject_id, participant_id) and no morphometry measure columns were found.`,
        );
      } else {
        globalWarnings.push(
          `Ignored table "${tableFile.name}": no recognized NOMIS morphometry measures or subject covariates were found.`,
        );
      }
      continue;
    }
    const tableSource = tableFile.relativePath || tableFile.name;
    for (const parsedSubj of batch.subjects) {
      const incomingSummarySources = batch.summarySources.get(parsedSubj) ?? {};
      const baseId = parsedSubj.id.includes("#") ? parsedSubj.id.split("#")[0] : parsedSubj.id;
      const canJoinAcrossFiles =
        batch.hasExplicitIdColumn && !batch.repeatedIdsInFile.has(baseId);
      if (canJoinAcrossFiles) {
        const existing = subjectsById.get(parsedSubj.id);
        if (existing) {
          const targetSummarySources = summarySourcesById.get(parsedSubj.id) ?? {};
          mergeParsedSubject(
            existing,
            parsedSubj,
            sourceBySubjectId.get(parsedSubj.id) ?? existing.filesLoaded[0] ?? parsedSubj.id,
            tableSource,
            targetSummarySources,
            incomingSummarySources,
          );
          summarySourcesById.set(parsedSubj.id, targetSummarySources);
        } else {
          subjectsById.set(parsedSubj.id, parsedSubj);
          sourceBySubjectId.set(parsedSubj.id, tableSource);
          summarySourcesById.set(parsedSubj.id, { ...incomingSummarySources });
        }
      } else {
        unjoinableTableSubjects.push(parsedSubj);
      }
    }
  }

  const allTableSubjects = [
    ...[...subjectsById.values()].filter((s) => s.sourceType === "table"),
    ...unjoinableTableSubjects,
  ];
  const allTableIds = allTableSubjects.map((s) => s.id);

  // Apply covariates CSV rows & standalone CNR CSVs to tabular subjects
  for (const subj of allTableSubjects) {
    let covRow = resolveUniqueSubjectMatch(subj.id, allTableIds, (cand) => covariateRows.get(cand));
    if (!covRow && subj.id.includes("#")) {
      const baseId = subj.id.split("#")[0];
      const baseCov = covariateRows.get(baseId);
      if (baseCov) {
        covRow = baseCov;
        subj.warnings.push(
          `Covariates row "${baseId}" was applied to repeated record "${subj.id}"; verify timepoint-specific covariates (e.g. age).`,
        );
      }
    }
    if (!covRow && subjectsById.size + unjoinableTableSubjects.length === 1 && covariateRows.size === 1) {
      const sole = [...covariateRows.values()][0];
      covRow = sole;
      if (sole.id !== subj.id) {
        subj.warnings.push(
          `Covariates CSV row "${sole.id}" did not match subject "${subj.id}"; paired because both inputs contain a single subject.`,
        );
      }
    }
    if (covRow) {
      if (subj.covariates.age === null && covRow.age != null) subj.covariates.age = covRow.age;
      if (subj.covariates.sex === null && covRow.sex != null) subj.covariates.sex = covRow.sex;
      if (subj.covariates.etiv === null && covRow.etiv != null) {
        subj.covariates.etiv = covRow.etiv;
        subj.etivSource = "csv";
      }
      if (subj.covariates.surfaceHoles === null && covRow.surfaceHoles != null) {
        subj.covariates.surfaceHoles = covRow.surfaceHoles;
        subj.surfaceHolesSource = covRow.eulerNumber != null ? "euler" : "csv";
      }
      if (subj.covariates.voxelSize === null && covRow.voxelSize != null) {
        subj.covariates.voxelSize = covRow.voxelSize;
        subj.voxelSource = "csv";
      }
      if (subj.covariates.manufacturer === null && covRow.manufacturer != null) {
        subj.covariates.manufacturer = covRow.manufacturer;
      }
      if (subj.covariates.fieldStrength === null && covRow.fieldStrength != null) {
        subj.covariates.fieldStrength = covRow.fieldStrength;
      }
      for (const w of covRow.warnings) {
        if (!subj.warnings.includes(w)) subj.warnings.push(w);
      }
    }
    let subjCnrSources = cnrSourcesBySubject.get(subj);
    if (!subjCnrSources) {
      subjCnrSources = new Map<string, string>();
      const baseSource = sourceBySubjectId.get(subj.id) ?? subj.filesLoaded[0] ?? subj.id;
      for (const [k, cols] of Object.entries(subj.cnrTables)) {
        for (const col of Object.keys(cols)) {
          subjCnrSources.set(`${k.toLowerCase()}:${col}`, baseSource);
        }
      }
      cnrSourcesBySubject.set(subj, subjCnrSources);
    }
    for (const cnrFile of cnrCsvFiles) {
      const hit =
        resolveUniqueSubjectMatch(
          subj.id,
          allTableIds,
          (cand) => cnrFile.rows.find((r) => (r[cnrFile.idCol] ?? "").trim() === cand),
          false,
        ) ??
        (subjectsById.size + unjoinableTableSubjects.length === 1 && cnrFile.rows.length === 1
          ? cnrFile.rows[0]
          : undefined);
      if (hit) {
        const hitId = (hit[cnrFile.idCol] ?? "").trim();
        if (hitId && cnrFile.duplicateIds.has(hitId)) {
          const warn = `Duplicate subject ID "${hitId}" in CNR file "${cnrFile.sourceLabel}"; kept the first row and ignored subsequent duplicate row(s).`;
          if (!subj.warnings.includes(warn)) subj.warnings.push(warn);
        }
        const map: Record<string, number> = {};
        for (const [k, v] of Object.entries(hit)) {
          if (!k.toLowerCase().endsWith("_cnr")) continue;
          const num = parseFinite(v, cnrFile.decimalComma);
          if (num !== null) map[k.toLowerCase()] = num;
        }
        if (Object.keys(map).length > 0) {
          mergeSubjectCnrTable(
            subj.id,
            subj.cnrTables,
            subjCnrSources,
            cnrFile.key,
            map,
            cnrFile.sourceLabel,
          );
          if (subj.cnrSource === "normative_mean") subj.cnrSource = "csv";
        }
      }
    }
  }

  const allSubjects = [...subjectsById.values(), ...unjoinableTableSubjects];
  if (globalWarnings.length > 0) {
    for (const subj of allSubjects) {
      for (const w of globalWarnings) {
        if (!subj.warnings.includes(w)) subj.warnings.push(w);
      }
    }
  }
  if (
    covariateRows.size > 0 &&
    allSubjects.some((s) => s.id.includes(".long.") && covariateRows.has(s.id))
  ) {
    const referencedBases = new Set(
      allSubjects
        .filter((s) => s.id.includes(".long.") && covariateRows.has(s.id))
        .map((s) => s.id.split(".long.")[0]),
    );
    const filtered = allSubjects.filter(
      (s) => covariateRows.has(s.id) || !referencedBases.has(s.id),
    );
    if (filtered.length > 0) return filtered;
  }

  if (allSubjects.length === 0) {
    const detail = globalWarnings.length > 0 ? ` ${globalWarnings.join(" ")}` : "";
    throw new Error(
      `No FreeSurfer stats files or tabular morphometry records were recognized. Provide aseg.stats / aparc.stats, a FreeSurfer subject folder or ZIP, or a CSV/TSV morphometry table.${detail}`,
    );
  }

  return allSubjects;
}

/**
 * Compute regional MGZ CNR on-demand for the chosen atlas if MGZ volumes were supplied.
 */
export function ensureMgzCnr(
  subject: ParsedSubjectInput,
  atlas: AtlasChoice,
): {
  cnrTables: Record<string, Record<string, number>>;
  hasAsegCnr: boolean;
  hasCorticalCnr: boolean;
  cnrSource: CnrSource;
  warnings: string[];
} {
  const cnrTables: Record<string, Record<string, number>> = {};
  for (const [k, v] of Object.entries(subject.cnrTables)) {
    const normK = k.toLowerCase();
    if (normK === "__proto__" || normK === "constructor" || normK === "prototype") continue;
    cnrTables[normK] = v;
  }
  const warnings: string[] = [];
  const mgz = subject.mgzBuffers;
  const corticalKey = (
    atlas === "DK" ? "aparc" : atlas === "DKT" ? "aparc.dktatlas" : "aparc.a2009s"
  ).toLowerCase();

  let computedMgzAseg = false;
  let computedMgzCortical = false;

  if (mgz?.brain) {
    const brainVol = parseMghVolume(mgz.brain);

    if (!cnrTables["aseg"]) {
      const asegParcBytes = mgz.aparcDktAseg ?? mgz.aparcAseg;
      if (asegParcBytes) {
        if (!mgz.aparcDktAseg && mgz.aparcAseg) {
          warnings.push("aparc.DKTatlas+aseg.mgz not provided; computed aseg CNR using aparc+aseg.mgz.");
        }
        const parcVol = parseMghVolume(asegParcBytes);
        cnrTables["aseg"] = computeAsegCnr(brainVol, parcVol);
        computedMgzAseg = true;
      }
    }

    if (!cnrTables[`lh.${corticalKey}`] || !cnrTables[`rh.${corticalKey}`]) {
      const parcBytes =
        atlas === "DK"
          ? mgz.aparcAseg
          : atlas === "DKT"
            ? mgz.aparcDktAseg
            : mgz.aparcA2009sAseg;
      if (parcBytes) {
        const parcVol = parseMghVolume(parcBytes);
        const { lh, rh } = computeCorticalCnr(brainVol, parcVol, atlas);
        cnrTables[`lh.${corticalKey}`] = lh;
        cnrTables[`rh.${corticalKey}`] = rh;
        computedMgzCortical = true;
      }
    }
  }

  const hasAsegCnr = Boolean(cnrTables["aseg"] && Object.keys(cnrTables["aseg"]).length > 0);
  const hasCorticalCnr = Boolean(
    (cnrTables[`lh.${corticalKey}`] && Object.keys(cnrTables[`lh.${corticalKey}`]).length > 0) ||
      (cnrTables[`rh.${corticalKey}`] && Object.keys(cnrTables[`rh.${corticalKey}`]).length > 0),
  );

  let cnrSource: CnrSource = "normative_mean";
  if (computedMgzAseg || computedMgzCortical) {
    cnrSource = hasAsegCnr && hasCorticalCnr ? "mgz" : "partial_mgz";
  } else if (hasAsegCnr || hasCorticalCnr) {
    cnrSource = hasAsegCnr && hasCorticalCnr ? "csv" : "partial_csv";
  }

  return { cnrTables, hasAsegCnr, hasCorticalCnr, cnrSource, warnings };
}
