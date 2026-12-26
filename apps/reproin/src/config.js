// DOM-independent app logic, unit-tested under Node (test/config.test.js).
import { clearNiftiText, decodeNiftiBuffer, isGzipped } from "@neurodesk/webapp-components/file-io/nifti";
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "reproin",
  version: packageJson.version,
});

// Top-level folder inside the downloaded ZIP.
export const DATASET = "bids";

const label = (value) => String(value ?? "").trim();

// Form or automation values -> convertToBids options. Empty labels defer to dcm2niix.
export function conversionOptions({ subject, session, anonymize, shiftDates, keepDerivatives } = {}) {
  return {
    subject: label(subject),
    session: label(session),
    anonymize: Boolean(anonymize),
    shiftDates: Boolean(shiftDates),
    keepDerivatives: Boolean(keepDerivatives),
  };
}

const isNifti = (path) => /\.nii(\.gz)?$/.test(path);

// Sidebar rows truncate their end, so show "anat/acq-tfl3_T1w.nii.gz" rather than the full path:
// parent folder plus the file name without its sub-/ses- entities, which the folders already state.
// ponytail: rows of different sessions can look alike; the ZIP and file names keep them apart.
export function shortLabel(path) {
  const parts = path.split("/");
  const name = parts.pop().replace(/^sub-[^_]+_(ses-[^_]+_)?/, "");
  return parts.length ? `${parts.pop()}/${name}` : name;
}

// Result rows: the ZIP first, then every dataset file by path. Only NIfTI opens in the viewer.
export function resultRows(tree, dataset) {
  const rows = { [dataset.name]: { description: `BIDS dataset (${dataset.name})`, file: dataset, viewable: false } };
  for (const path of [...tree.keys()].sort()) {
    rows[path] = { description: shortLabel(path), path, file: new File([tree.get(path)], path.split("/").pop()), viewable: isNifti(path) };
  }
  return rows;
}

function previewPriority(path) {
  const normalized = `/${String(path).replace(/^\/+/, "")}`;
  const isDerivative = /\/derivatives\//i.test(normalized);
  if (!isDerivative) {
    if (/\/anat\/[^/]*_T1w\.nii(\.gz)?$/i.test(normalized)) return 0;
    if (/\/anat\/[^/]*_T2w\.nii(\.gz)?$/i.test(normalized)) return 1;
    if (/\/anat\/[^/]*_FLAIR\.nii(\.gz)?$/i.test(normalized)) return 2;
    if (/\/anat\/[^/]*\.nii(\.gz)?$/i.test(normalized)) return 3;
    return 4;
  }
  return 5;
}

// Choose the first NIfTI scan to display automatically right after conversion, preferring anatomical scans.
export function selectInitialPreviewRow(rows) {
  const candidates = Object.entries(rows ?? {}).filter(([, row]) => row?.viewable === true);
  if (!candidates.length) return null;
  let bestStage = candidates[0][0];
  let bestScore = previewPriority(bestStage);
  for (let index = 1; index < candidates.length; index += 1) {
    const [stage] = candidates[index];
    const score = previewPriority(stage);
    if (score < bestScore) {
      bestStage = stage;
      bestScore = score;
    }
  }
  return bestStage;
}

const WASM_TRAP_RE = /(?:function signature mismatch|memory access out of bounds|table index is out of bounds|indirect call to null|integer divide by zero|integer overflow|invalid conversion to integer|\bunreachable\b|\bRuntimeError\b)/i;

/** Map raw WebAssembly trap errors from dcm2niix to a readable message. */
export function formatConversionError(error) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (WASM_TRAP_RE.test(message)) {
    return "dcm2niix could not decode this DICOM file in the browser (unsupported compressed format or decoder error). Convert it to uncompressed DICOM or NIfTI locally first.";
  }
  return message || "Conversion failed.";
}

/** Whether the converted output tree contains at least one BIDS `sub-*` subject folder outside `derivatives/`. */
export function hasBidsSubject(tree) {
  for (const path of tree?.keys?.() ?? []) {
    if (/(?:^|\/)derivatives\//i.test(path)) continue;
    if (/(?:^|\/)sub-[^/]+\//.test(path)) return true;
  }
  return false;
}

// Strict allowlist of technical acquisition and BIDS structural fields retained when
// "Anonymize sidecars" is enabled. Unknown vendor fields (such as CMRRMeasurementUUID,
// WipMemBlock, private UUIDs, dates, times, institution or patient tags) are dropped.
const ALLOWED_SIDECAR_KEYS = new Set([
  "TaskName", "CogAtlasID", "IntendedFor", "B0FieldIdentifier", "B0FieldSource",
  "Modality", "MagneticFieldStrength", "ImagingFrequency",
  "Manufacturer", "ManufacturersModelName", "ManufacturerModelName", "SoftwareVersions",
  "BodyPart", "BodyPartExamined",
  "MRAcquisitionType", "ScanningSequence", "SequenceVariant", "ScanOptions",
  "PulseSequenceType", "SequenceName", "PulseSequenceDetails", "InternalPulseSequenceName",
  "ImageType", "ImageTypeText", "NonlinearGradientCorrection",
  "SpoilingState", "SpoilingType", "MTState",
  "SeriesNumber", "AcquisitionNumber", "EchoNumber",
  "SliceThickness", "SpacingBetweenSlices", "SAR",
  "EchoTime", "EchoTime1", "EchoTime2", "RepetitionTime", "InversionTime", "FlipAngle",
  "SliceTiming", "VolumeTiming", "DelayTime", "AcquisitionDuration",
  "PartialFourier", "PartialFourierDirection", "PartialFourierEnabled",
  "BaseResolution", "ShimSetting", "TxRefAmp", "PhaseResolution",
  "ReceiveCoilName", "ReceiveCoilActiveElements", "CoilString", "CoilCombinationMethod",
  "ConsistencyInfo", "MatrixCoilMode",
  "PercentPhaseFOV", "PercentSampling",
  "PhaseEncodingSteps", "FrequencyEncodingSteps", "PhaseEncodingStepsOutOfPlane",
  "AcquisitionMatrixPE", "ReconMatrixPE", "PhaseEncodingLines", "Interpolation2D",
  "ParallelReductionFactorInPlane", "ParallelReductionFactorOutOfPlane", "ParallelAcquisitionTechnique",
  "MultibandAccelerationFactor", "EffectiveEchoSpacing", "TotalReadoutTime",
  "BandwidthPerPixelPhaseEncode", "PixelBandwidth", "DwellTime", "WaterFatShift",
  "EchoTrainLength", "NumberOfAverages", "RefLinesPE", "TablePosition",
  "ImageOrientationPatientDICOM", "ImageOrientationText", "PixelSpacing",
  "PhaseEncodingDirection", "SliceEncodingDirection", "PhaseEncodingAxis",
  "InPlanePhaseEncodingDirectionDICOM", "PhaseEncodingPolarityGE", "PhaseEncodingDirectionDisplayed",
  "PrescanReuseString", "RawImage",
  "KVP", "KilovoltagePeak", "XRayTubeCurrent", "ExposureTime", "Exposure", "XRayExposure",
  "GantryDetectorTilt", "TableHeight", "ReconstructionDiameter", "DataCollectionDiameter",
  "DistanceSourceToDetector", "DistanceSourceToPatient", "SpiralPitchFactor",
  "SingleCollimationWidth", "TotalCollimationWidth", "RescaleSlope", "RescaleIntercept", "RescaleType",
  "ConvolutionKernel", "FilterType", "RotationDirection", "ExposureModulationType",
  "Units", "DecayFactor", "DecayCorrection", "WindowCenter", "WindowWidth",
  "BidsGuess", "ConversionSoftware", "ConversionSoftwareVersion",
]);

const BIDS_METADATA_JSON_RE = /(?:^|\/)(?:dataset_description|participants|scans)\.json$/i;
const TEXT_REWRITE_RE = /(?:^|\/)(?:\.bidsignore|README(?:\.md)?|CHANGES)$/i;
const DICOM_UID_RE = /\b(?:\d+\.\d+(?:\.\d+){3,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;
const INPUT_PATH_RE = /\/input\/[^\s"'`,;)\]]+/g;
const PROTECTED_BIDS_ENTITIES = new Set([
  "sub", "ses", "run", "echo", "inv", "flip", "split", "chunk", "part", "mt", "hemi",
]);

function splitPathExtension(path) {
  if (/\.nii\.gz$/i.test(path)) {
    return { stem: path.slice(0, -7), ext: path.slice(-7) };
  }
  const slash = path.lastIndexOf("/");
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = base.lastIndexOf(".");
  if (dot > 0) {
    const extLen = base.length - dot;
    return { stem: path.slice(0, -extLen), ext: path.slice(-extLen) };
  }
  return { stem: path, ext: "" };
}

function splitUnknownPath(path) {
  const idx = path.lastIndexOf("/Unknown/");
  const prefix = idx >= 0 ? path.slice(0, idx + 9) : path.startsWith("Unknown/") ? "Unknown/" : null;
  if (!prefix) return null;
  const rest = path.slice(prefix.length);
  if (!rest || rest.includes("/")) return null;
  const { stem } = splitPathExtension(rest);
  return stem ? `${prefix}${stem}` : null;
}

async function scrubNiftiBlob(blob, path) {
  const raw = new Uint8Array(await blob.arrayBuffer());
  const wasGzipped = isGzipped(raw) || /\.gz$/i.test(path);
  const decoded = new Uint8Array(await decodeNiftiBuffer(raw));
  const scrubbed = clearNiftiText(decoded);
  if (!wasGzipped) return new Blob([scrubbed], { type: "application/octet-stream" });
  const compressed = new Blob([scrubbed]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(compressed).blob();
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeControlCharsInJson(text) {
  let out = "";
  let chunkStart = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (!inString) {
      if (code === 0x22) inString = true;
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (code === 0x5c) {
      escaped = true;
      continue;
    }
    if (code === 0x22) {
      inString = false;
      continue;
    }
    if (code < 0x20) {
      out += text.slice(chunkStart, i) + `\\u${code.toString(16).padStart(4, "0")}`;
      chunkStart = i + 1;
    }
  }
  return chunkStart === 0 ? text : out + text.slice(chunkStart);
}

function scrubTsvColumns(text, columnPattern, rewriteCell = null) {
  const lines = text.split(/\r?\n/);
  if (lines.length <= 1) return text;
  const headers = lines[0].split("\t");
  const scrubCols = new Set();
  headers.forEach((col, idx) => {
    if (columnPattern.test(col.trim())) scrubCols.add(idx);
  });
  return [lines[0], ...lines.slice(1).map((line) => {
    if (!line) return line;
    const cells = line.split("\t");
    for (let idx = 0; idx < cells.length; idx += 1) {
      if (scrubCols.has(idx)) cells[idx] = "n/a";
      else if (rewriteCell) cells[idx] = rewriteCell(cells[idx], headers[idx]?.trim() ?? "");
    }
    return cells.join("\t");
  })].join("\n");
}

function buildLabelMaps(tree, { subject = "", session = "" } = {}) {
  const subjects = new Set();
  const sessionsBySubject = new Map();
  const orphanSessions = new Set();
  const unknownStems = new Set();

  for (const path of tree.keys()) {
    if (/(?:^|\/)\.reproin_provenance\.tsv$/i.test(path)) continue;
    const subMatch = /(?:^|\/)sub-([A-Za-z0-9]+)(?=[/_]|$)/.exec(path);
    const sesMatch = /(?:^|\/|_)ses-([A-Za-z0-9]+)(?=[/_]|$)/.exec(path);
    if (subMatch) {
      subjects.add(subMatch[1]);
      if (sesMatch) {
        if (!sessionsBySubject.has(subMatch[1])) sessionsBySubject.set(subMatch[1], new Set());
        sessionsBySubject.get(subMatch[1]).add(sesMatch[1]);
      }
    } else if (sesMatch) {
      orphanSessions.add(sesMatch[1]);
    }
    const unknownStem = splitUnknownPath(path);
    if (unknownStem) unknownStems.add(unknownStem);
  }

  const cleanSub = label(subject);
  const cleanSes = label(session);
  const sortedSubjects = [...subjects].sort();
  const subjectMap = new Map();
  sortedSubjects.forEach((raw, idx) => {
    const mapped = cleanSub
      ? (sortedSubjects.length === 1 ? cleanSub : `${cleanSub}${String(idx + 1).padStart(2, "0")}`)
      : String(idx + 1).padStart(2, "0");
    subjectMap.set(raw, mapped);
  });

  const sessionMapBySubject = new Map();
  const globalSessionMap = new Map();
  for (const rawSub of sortedSubjects) {
    const sortedSessions = [...(sessionsBySubject.get(rawSub) ?? [])].sort();
    const map = new Map();
    sortedSessions.forEach((rawSes, idx) => {
      const mapped = cleanSes
        ? (sortedSessions.length === 1 ? cleanSes : `${cleanSes}${String(idx + 1).padStart(2, "0")}`)
        : String(idx + 1).padStart(2, "0");
      map.set(rawSes, mapped);
      if (!globalSessionMap.has(rawSes)) globalSessionMap.set(rawSes, mapped);
    });
    sessionMapBySubject.set(rawSub, map);
  }
  const sortedOrphans = [...orphanSessions].sort();
  sortedOrphans.forEach((rawSes, idx) => {
    if (!globalSessionMap.has(rawSes)) {
      globalSessionMap.set(rawSes, cleanSes
        ? (sortedOrphans.length === 1 ? cleanSes : `${cleanSes}${String(idx + 1).padStart(2, "0")}`)
        : String(idx + 1).padStart(2, "0"));
    }
  });

  const unknownStemMap = new Map();
  [...unknownStems].sort().forEach((stemPath, idx) => {
    const slash = stemPath.lastIndexOf("/");
    const dir = slash >= 0 ? stemPath.slice(0, slash + 1) : "";
    unknownStemMap.set(stemPath, `${dir}series-${String(idx + 1).padStart(2, "0")}`);
  });

  return { subjectMap, sessionMapBySubject, globalSessionMap, unknownStemMap };
}

function createSinglePassRewriter(maps, refMap = new Map()) {
  const allRefs = new Map();
  for (const [oldStem, newStem] of maps.unknownStemMap) {
    if (oldStem && oldStem !== newStem) allRefs.set(oldStem, newStem);
    const oldBase = oldStem.split("/").pop();
    const newBase = newStem.split("/").pop();
    if (oldBase && oldBase !== newBase) allRefs.set(`Unknown/${oldBase}`, `Unknown/${newBase}`);
  }
  for (const [from, to] of refMap) {
    if (from && from !== to) allRefs.set(from, to);
  }
  const refKeys = [...allRefs.keys()].sort((a, b) => b.length - a.length);
  const parts = [];
  if (refKeys.length) {
    parts.push(`(?<ref>${refKeys.map((key) => escapeRegex(key)).join("|")})(?![A-Za-z0-9_/-])`);
  }
  if (maps.subjectMap.size) parts.push("sub-(?<sub>[A-Za-z0-9]+)(?![A-Za-z0-9])");
  if (maps.globalSessionMap.size || maps.sessionMapBySubject.size) {
    parts.push("ses-(?<ses>[A-Za-z0-9]+)(?![A-Za-z0-9])");
  }
  if (!parts.length) return (text) => String(text ?? "");

  const combinedRe = new RegExp(`(?<![A-Za-z0-9])(?:${parts.join("|")})`, "g");
  return (text, rawSubjectHint = null) => {
    const src = String(text ?? "");
    let currentSub = rawSubjectHint;
    if (!currentSub) {
      const found = /(?<![A-Za-z0-9])sub-([A-Za-z0-9]+)(?![A-Za-z0-9])/.exec(src);
      if (found && maps.subjectMap.has(found[1])) currentSub = found[1];
    }
    const sesMap = (currentSub && maps.sessionMapBySubject.get(currentSub)) || maps.globalSessionMap;
    return src.replace(combinedRe, (match, ...args) => {
      const groups = args[args.length - 1];
      if (groups?.ref !== undefined && allRefs.has(groups.ref)) return allRefs.get(groups.ref);
      if (groups?.sub !== undefined) {
        return maps.subjectMap.has(groups.sub) ? `sub-${maps.subjectMap.get(groups.sub)}` : match;
      }
      if (groups?.ses !== undefined) {
        const mapped = sesMap.get(groups.ses) ?? maps.globalSessionMap.get(groups.ses);
        return mapped !== undefined ? `ses-${mapped}` : match;
      }
      return match;
    });
  };
}

function extractProvenanceInfo(text) {
  const logSecrets = new Set();
  const shortLogSecrets = new Set();
  const pathSecrets = new Set();
  const shortPatientIds = new Set();
  const lines = String(text ?? "").split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return { logSecrets, shortLogSecrets, pathSecrets, shortPatientIds };
  const headers = lines[0].split("\t").map((col) => col.trim());
  const logCols = new Set([
    "StudyInstanceUID", "StudyDescription", "SeriesDescription", "ProtocolName",
    "StudyDate", "StudyTime", "PatientID", "OutputStem",
  ]);
  const directPathCols = new Set(["PatientID", "StudyDate", "StudyTime", "StudyInstanceUID"]);
  const addPathSecret = (value) => {
    if (value.length >= 4) pathSecrets.add(value);
    const alnum = value.replace(/[^A-Za-z0-9]/g, "");
    if (alnum.length >= 4) pathSecrets.add(alnum);
  };
  for (let i = 1; i < lines.length; i += 1) {
    const cells = lines[i].split("\t");
    if (cells[0]?.trim() === "StudyInstanceUID") continue;
    headers.forEach((col, idx) => {
      if (idx >= cells.length) return;
      const val = cells[idx].trim();
      if (!val) return;
      if (logCols.has(col)) {
        if (val.length >= 4) logSecrets.add(val);
        else if (col === "PatientID" && val.length >= 2) shortLogSecrets.add(val);
        if (col === "StudyTime") {
          const hhmmss = val.split(".")[0];
          if (hhmmss.length >= 6) logSecrets.add(hhmmss);
        }
      }
      if (directPathCols.has(col)) {
        if (col === "PatientID") {
          if (val.length >= 4) {
            addPathSecret(val);
          } else {
            shortPatientIds.add(val);
            const alnum = val.replace(/[^A-Za-z0-9]/g, "");
            if (alnum.length >= 1 && alnum.length < 4) shortPatientIds.add(alnum);
          }
        } else {
          addPathSecret(val);
          if (col === "StudyTime") {
            const hhmmss = val.split(".")[0];
            if (hhmmss.length >= 6) addPathSecret(hhmmss);
          }
        }
      }
    });
  }
  return { logSecrets, shortLogSecrets, pathSecrets, shortPatientIds };
}

function scrubFreeTextEntitiesInStem(stem, pathSecretPatterns, shortPatientIds) {
  if (/(?:^|\/)Unknown\//.test(stem)) {
    return { stem, modified: false, modifiedEntityIdx: -1, hasShortId: false };
  }
  const slash = stem.lastIndexOf("/");
  const dir = slash >= 0 ? stem.slice(0, slash + 1) : "";
  const base = slash >= 0 ? stem.slice(slash + 1) : stem;
  const tokens = base.split("_");
  if (tokens.length < 2) {
    return { stem, modified: false, modifiedEntityIdx: -1, hasShortId: false };
  }
  // Never touch the final BIDS suffix token (e.g. T1w, bold, dwi, scans).
  const lastEntityIdx = tokens[tokens.length - 1].includes("-") ? tokens.length : tokens.length - 1;
  let modified = false;
  let modifiedEntityIdx = -1;
  let hasShortId = false;

  for (let i = 0; i < lastEntityIdx; i += 1) {
    const token = tokens[i];
    const dash = token.indexOf("-");
    if (dash <= 0) continue;
    const key = token.slice(0, dash);
    const val = token.slice(dash + 1);
    if (PROTECTED_BIDS_ENTITIES.has(key.toLowerCase())) continue;

    let nextVal = val;
    for (const pattern of pathSecretPatterns) {
      nextVal = nextVal.replace(pattern, "");
    }
    if (nextVal !== val) {
      const cleaned = nextVal.replace(/[^A-Za-z0-9]/g, "") || "anon";
      tokens[i] = `${key}-${cleaned}`;
      modified = true;
      modifiedEntityIdx = i;
    }

    const finalValLower = tokens[i].slice(dash + 1).toLowerCase();
    for (const shortId of shortPatientIds) {
      if (finalValLower.includes(shortId.toLowerCase())) {
        hasShortId = true;
        break;
      }
    }
  }

  return {
    stem: `${dir}${tokens.join("_")}`,
    modified,
    modifiedEntityIdx,
    hasShortId,
  };
}

function disambiguateCollidingStem(candidate, modifiedEntityIdx, usedLower) {
  const slash = candidate.lastIndexOf("/");
  const dir = slash >= 0 ? candidate.slice(0, slash + 1) : "";
  const base = slash >= 0 ? candidate.slice(slash + 1) : candidate;
  const tokens = base.split("_");
  const lastEntityIdx = tokens.length >= 2 && !tokens[tokens.length - 1].includes("-")
    ? tokens.length - 1
    : tokens.length;

  let targetIdx = modifiedEntityIdx >= 0 && modifiedEntityIdx < lastEntityIdx ? modifiedEntityIdx : -1;
  if (targetIdx < 0) {
    for (let i = lastEntityIdx - 1; i >= 0; i -= 1) {
      const dash = tokens[i].indexOf("-");
      if (dash > 0 && !PROTECTED_BIDS_ENTITIES.has(tokens[i].slice(0, dash).toLowerCase())) {
        targetIdx = i;
        break;
      }
    }
  }

  for (let counter = 2; ; counter += 1) {
    const nextTokens = [...tokens];
    if (targetIdx >= 0) {
      nextTokens[targetIdx] = `${nextTokens[targetIdx]}${counter}`;
    } else if (lastEntityIdx < nextTokens.length) {
      nextTokens.splice(lastEntityIdx, 0, `acq-anon${counter}`);
    } else {
      nextTokens[nextTokens.length - 1] = `${nextTokens[nextTokens.length - 1]}${counter}`;
    }
    const nextStem = `${dir}${nextTokens.join("_")}`;
    if (!usedLower.has(nextStem.toLowerCase())) return nextStem;
  }
}

function buildStemRewrites(tree, maps, pathSecrets, shortPatientIds) {
  const rewriteBaseStem = createSinglePassRewriter(maps);
  const pathSecretPatterns = [...pathSecrets]
    .sort((a, b) => b.length - a.length)
    .map((secret) => new RegExp(escapeRegex(secret), "gi"));
  const uniqueStems = new Map();
  for (const origPath of tree.keys()) {
    if (/(?:^|\/)\.reproin_provenance\.tsv$/i.test(origPath)) continue;
    const { stem } = splitPathExtension(origPath);
    if (!uniqueStems.has(stem)) {
      const rawSubMatch = /(?:^|\/)sub-([A-Za-z0-9]+)(?=[/_]|$)/.exec(origPath);
      const rawSub = rawSubMatch?.[1] ?? null;
      const rewritten = rewriteBaseStem(stem, rawSub);
      const scrubbed = scrubFreeTextEntitiesInStem(rewritten, pathSecretPatterns, shortPatientIds);
      uniqueStems.set(stem, { origStem: stem, rawSub, ...scrubbed });
    }
  }

  // Assign unmodified stems first so an ordinary scan keeps its exact name when a
  // scrubbed scan collides with it.
  const entries = [...uniqueStems.values()].sort((a, b) => {
    if (a.modified !== b.modified) return a.modified ? 1 : -1;
    return a.origStem.localeCompare(b.origStem);
  });

  const stemMap = new Map();
  const shortIdStems = new Set();
  const usedLower = new Set();
  for (const entry of entries) {
    let finalStem = entry.stem;
    if (usedLower.has(finalStem.toLowerCase())) {
      finalStem = disambiguateCollidingStem(finalStem, entry.modifiedEntityIdx, usedLower);
    }
    usedLower.add(finalStem.toLowerCase());
    stemMap.set(entry.origStem, finalStem);
    if (entry.hasShortId) shortIdStems.add(entry.origStem);
  }

  // Build exact stem-reference pairs (full stems + subject/session-relative stems for scans.tsv and IntendedFor).
  const refMap = new Map();
  const addRef = (from, to) => {
    if (!from || from === to) return;
    if (!refMap.has(from)) refMap.set(from, to);
  };
  for (const [origStem, finalStem] of stemMap) {
    addRef(origStem, finalStem);
    const origSubIdx = origStem.search(/(?:^|\/)sub-[A-Za-z0-9]+\//);
    const finalSubIdx = finalStem.search(/(?:^|\/)sub-[A-Za-z0-9]+\//);
    if (origSubIdx >= 0 && finalSubIdx >= 0) {
      const origFromSub = origStem.slice(origSubIdx).replace(/^\//, "");
      const finalFromSub = finalStem.slice(finalSubIdx).replace(/^\//, "");
      addRef(origFromSub, finalFromSub);
      const origAfterSub = origFromSub.replace(/^sub-[A-Za-z0-9]+\//, "");
      const finalAfterSub = finalFromSub.replace(/^sub-[A-Za-z0-9]+\//, "");
      addRef(origAfterSub, finalAfterSub);
      const origAfterSes = origAfterSub.replace(/^ses-[A-Za-z0-9]+\//, "");
      const finalAfterSes = finalAfterSub.replace(/^ses-[A-Za-z0-9]+\//, "");
      addRef(origAfterSes, finalAfterSes);
    }
  }
  const rewrite = createSinglePassRewriter(maps, refMap);
  return { stemMap, shortIdStems, rewrite };
}

/** Redact DICOM UIDs and UUIDs from a conversion log line when anonymization is enabled. */
export function redactLogUids(line) {
  return String(line ?? "").replace(DICOM_UID_RE, "(anonymized)");
}

/**
 * Create a log redactor for anonymized runs that removes DICOM UIDs/UUIDs, `/input/...` paths,
 * raw input filenames, rewritten BIDS paths (in one pass), and provenance secrets (with
 * whole-word matching for 2–3 character patient IDs).
 */
export function createAnonymizedLogRedactor({
  inputNames = [],
  rewrite = null,
  secrets = [],
  shortSecrets = [],
} = {}) {
  const patterns = new Set();
  for (const name of inputNames) {
    const raw = String(name ?? "").trim();
    if (!raw) continue;
    const base = raw.split(/[\\/]/).pop();
    if (base && base.length >= 4) patterns.add(base);
    const { stem } = splitPathExtension(base || "");
    if (stem && stem.length >= 4) patterns.add(stem);
  }
  for (const secret of secrets) {
    const val = String(secret ?? "").trim();
    if (val) patterns.add(val);
  }
  const regexes = [...patterns]
    .sort((a, b) => b.length - a.length)
    .map((token) => new RegExp(escapeRegex(token), "gi"));

  const shortRegexes = [...new Set([...shortSecrets].map((s) => String(s ?? "").trim()).filter((s) => s.length >= 2 && s.length < 4))]
    .sort((a, b) => b.length - a.length)
    .map((token) => new RegExp(`(?<!(?:sub|ses|run|echo)-)(?<![A-Za-z0-9])${escapeRegex(token)}(?![A-Za-z0-9])`, "gi"));

  return (line) => {
    let text = redactLogUids(line).replace(INPUT_PATH_RE, "/input/(anonymized)");
    if (rewrite) text = rewrite(text);
    for (const pattern of regexes) text = text.replace(pattern, "(anonymized)");
    for (const pattern of shortRegexes) text = text.replace(pattern, "(anonymized)");
    return text;
  };
}

/**
 * Anonymize a BIDS tree after the reproin-rs post-pass:
 * - strip `.reproin_provenance.tsv`
 * - rewrite `Unknown/` stems and `sub-*` / `ses-*` labels to typed or neutral labels in a single pass
 *   across paths, `participants.tsv`, `*_scans.tsv`, `IntendedFor`, and `.bidsignore`/`README`
 * - strip provenance identifiers (>= 4 chars) from free-text BIDS entity values while
 *   keeping keys, index entities, suffixes and extensions intact and disambiguating collisions
 * - flag files whose free-text entities match a short patient ID (< 4 chars) for manual review
 * - filter scan JSON sidecars through an allowlist of technical & BIDS fields
 * - scrub NIfTI header text and extensions, `participants.tsv` (`age`, `sex`) and `*_scans.tsv` (`acq_time`, `operator`, `randstr`)
 * - track unreadable JSON sidecars and build a log redactor so raw UIDs/paths/input names never appear in logs.
 */
export async function anonymizeBidsTree(tree, { subject = "", session = "", inputNames = [] } = {}) {
  const logSecrets = new Set();
  const shortLogSecrets = new Set();
  const pathSecrets = new Set();
  const shortPatientIds = new Set();
  for (const [path, blob] of tree) {
    if (/(?:^|\/)\.reproin_provenance\.tsv$/i.test(path)) {
      const info = extractProvenanceInfo(await blob.text());
      for (const s of info.logSecrets) logSecrets.add(s);
      for (const s of info.shortLogSecrets) shortLogSecrets.add(s);
      for (const s of info.pathSecrets) pathSecrets.add(s);
      for (const s of info.shortPatientIds) shortPatientIds.add(s);
    }
  }

  const maps = buildLabelMaps(tree, { subject, session });
  const { stemMap, shortIdStems, rewrite } = buildStemRewrites(tree, maps, pathSecrets, shortPatientIds);
  const out = new Map();
  const unreadableSidecars = [];
  const shortIdWarningsSet = new Set();

  for (const [origPath, blob] of tree) {
    if (/(?:^|\/)\.reproin_provenance\.tsv$/i.test(origPath)) continue;
    const rawSubMatch = /(?:^|\/)sub-([A-Za-z0-9]+)(?=[/_]|$)/.exec(origPath);
    const rawSub = rawSubMatch?.[1] ?? null;
    const { stem: origStem, ext } = splitPathExtension(origPath);
    const newStem = stemMap.get(origStem) ?? rewrite(origStem, rawSub);
    const newPath = `${newStem}${ext}`;
    if (shortIdStems.has(origStem)) shortIdWarningsSet.add(newPath);

    if (/\.json$/i.test(origPath) && !BIDS_METADATA_JSON_RE.test(origPath)) {
      const raw = await blob.text();
      try {
        const parsed = JSON.parse(escapeControlCharsInJson(raw));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const clean = {};
          for (const [key, value] of Object.entries(parsed)) {
            if (!ALLOWED_SIDECAR_KEYS.has(key)) continue;
            if (key === "IntendedFor") {
              if (typeof value === "string") clean[key] = rewrite(value, rawSub);
              else if (Array.isArray(value)) {
                clean[key] = value.map((entry) => (typeof entry === "string" ? rewrite(entry, rawSub) : entry));
              }
            } else {
              clean[key] = value;
            }
          }
          out.set(newPath, new Blob([`${JSON.stringify(clean, null, 2)}\n`], { type: "application/json" }));
          continue;
        }
        unreadableSidecars.push(newPath);
        out.set(newPath, new Blob(["{}\n"], { type: "application/json" }));
        continue;
      } catch {
        unreadableSidecars.push(newPath);
        out.set(newPath, new Blob(["{}\n"], { type: "application/json" }));
        continue;
      }
    } else if (/(?:^|\/)participants\.tsv$/i.test(origPath)) {
      const cleaned = scrubTsvColumns(
        await blob.text(),
        /^(?:age|sex)$/i,
        (cell, col) => (col === "participant_id" ? rewrite(cell) : cell),
      );
      out.set(newPath, new Blob([cleaned], { type: "text/tab-separated-values" }));
      continue;
    } else if (/(?:^|\/)[^/]*_scans\.tsv$/i.test(origPath)) {
      // Always scrub acq_time, operator and randstr when anonymizing (even if shiftDates is checked).
      const cleaned = scrubTsvColumns(
        await blob.text(),
        /^(?:acq_time|operator|randstr)$/i,
        (cell, col) => (col === "filename" ? rewrite(cell, rawSub) : cell),
      );
      out.set(newPath, new Blob([cleaned], { type: "text/tab-separated-values" }));
      continue;
    } else if (TEXT_REWRITE_RE.test(origPath)) {
      const rewritten = rewrite(await blob.text(), rawSub);
      out.set(newPath, new Blob([rewritten], { type: blob.type || "text/plain" }));
      continue;
    } else if (isNifti(origPath)) {
      out.set(newPath, await scrubNiftiBlob(blob, origPath));
      continue;
    }
    out.set(newPath, blob);
  }

  const redactLogLine = createAnonymizedLogRedactor({
    inputNames,
    rewrite,
    secrets: [...logSecrets, ...pathSecrets],
    shortSecrets: [...shortLogSecrets],
  });

  return {
    files: out,
    unreadableSidecars,
    shortIdWarnings: [...shortIdWarningsSet].sort(),
    redactLogLine,
  };
}
