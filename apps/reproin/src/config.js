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

function splitUnknownPath(path) {
  const idx = path.lastIndexOf("/Unknown/");
  const prefix = idx >= 0 ? path.slice(0, idx + 9) : path.startsWith("Unknown/") ? "Unknown/" : null;
  if (!prefix) return null;
  const rest = path.slice(prefix.length);
  if (!rest || rest.includes("/")) return null;
  const stem = rest.replace(/\.nii\.gz$/i, "").replace(/\.[^.]+$/, "");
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

function rewriteTextEntities(text, maps, rawSubjectHint = null) {
  let out = String(text ?? "");
  let currentSub = rawSubjectHint;
  if (!currentSub) {
    const found = /(?:^|[^A-Za-z0-9])sub-([A-Za-z0-9]+)(?![A-Za-z0-9])/.exec(out);
    if (found && maps.subjectMap.has(found[1])) currentSub = found[1];
  }
  const sesMap = (currentSub && maps.sessionMapBySubject.get(currentSub)) || maps.globalSessionMap;
  if (maps.subjectMap.size) {
    out = out.replace(/(^|[^A-Za-z0-9])sub-([A-Za-z0-9]+)(?![A-Za-z0-9])/g, (match, lead, raw) => (
      maps.subjectMap.has(raw) ? `${lead}sub-${maps.subjectMap.get(raw)}` : match
    ));
  }
  if (sesMap.size || maps.globalSessionMap.size) {
    out = out.replace(/(^|[^A-Za-z0-9])ses-([A-Za-z0-9]+)(?![A-Za-z0-9])/g, (match, lead, raw) => {
      const mapped = sesMap.get(raw) ?? maps.globalSessionMap.get(raw);
      return mapped !== undefined ? `${lead}ses-${mapped}` : match;
    });
  }
  if (maps.unknownStemMap.size) {
    const entries = [...maps.unknownStemMap.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [oldStem, newStem] of entries) {
      if (out.includes(oldStem)) out = out.replaceAll(oldStem, newStem);
      const oldBase = oldStem.split("/").pop();
      const newBase = newStem.split("/").pop();
      if (oldBase && oldBase !== newBase && out.includes(`Unknown/${oldBase}`)) {
        out = out.replaceAll(`Unknown/${oldBase}`, `Unknown/${newBase}`);
      }
    }
  }
  return out;
}

function extractProvenanceSecrets(text) {
  const secrets = new Set();
  const lines = String(text ?? "").split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return secrets;
  const headers = lines[0].split("\t").map((col) => col.trim());
  const sensitiveCols = new Set([
    "StudyInstanceUID", "StudyDescription", "SeriesDescription", "ProtocolName",
    "StudyDate", "StudyTime", "PatientID", "OutputStem",
  ]);
  for (let i = 1; i < lines.length; i += 1) {
    const cells = lines[i].split("\t");
    if (cells[0]?.trim() === "StudyInstanceUID") continue;
    headers.forEach((col, idx) => {
      if (!sensitiveCols.has(col) || idx >= cells.length) return;
      const val = cells[idx].trim();
      if (!val) return;
      if (col === "PatientID" ? val.length >= 2 : val.length >= 4) secrets.add(val);
      if (col === "StudyTime") {
        const hhmmss = val.split(".")[0];
        if (hhmmss.length >= 6) secrets.add(hhmmss);
      }
    });
  }
  return secrets;
}

/** Redact DICOM UIDs from a conversion log line when anonymization is enabled. */
export function redactLogUids(line) {
  return String(line ?? "").replace(DICOM_UID_RE, "(anonymized)");
}

/**
 * Anonymize a BIDS tree after the reproin-rs post-pass:
 * - strip `.reproin_provenance.tsv`
 * - rewrite `sub-*` / `ses-*` (and unrescued `Unknown/` stems) to typed or neutral labels
 *   across paths, `participants.tsv`, `*_scans.tsv`, `IntendedFor`, and `.bidsignore`/`README`
 * - filter scan JSON sidecars through an allowlist of technical & BIDS fields
 * - scrub `participants.tsv` demographics (`age`, `sex`) and `*_scans.tsv` (`acq_time`, `operator`, `randstr`)
 * - track unreadable JSON sidecars and build a log redactor so raw UIDs/paths never appear in logs.
 */
export async function anonymizeBidsTree(tree, { subject = "", session = "" } = {}) {
  const provenanceSecrets = new Set();
  for (const [path, blob] of tree) {
    if (/(?:^|\/)\.reproin_provenance\.tsv$/i.test(path)) {
      for (const secret of extractProvenanceSecrets(await blob.text())) provenanceSecrets.add(secret);
    }
  }

  const maps = buildLabelMaps(tree, { subject, session });
  const out = new Map();
  const unreadableSidecars = [];

  for (const [origPath, blob] of tree) {
    if (/(?:^|\/)\.reproin_provenance\.tsv$/i.test(origPath)) continue;
    const rawSubMatch = /(?:^|\/)sub-([A-Za-z0-9]+)(?=[/_]|$)/.exec(origPath);
    const rawSub = rawSubMatch?.[1] ?? null;
    const newPath = rewriteTextEntities(origPath, maps, rawSub);

    if (/\.json$/i.test(origPath) && !BIDS_METADATA_JSON_RE.test(origPath)) {
      const raw = await blob.text();
      try {
        const parsed = JSON.parse(escapeControlCharsInJson(raw));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const clean = {};
          for (const [key, value] of Object.entries(parsed)) {
            if (!ALLOWED_SIDECAR_KEYS.has(key)) continue;
            if (key === "IntendedFor") {
              if (typeof value === "string") clean[key] = rewriteTextEntities(value, maps, rawSub);
              else if (Array.isArray(value)) {
                clean[key] = value.map((entry) => (typeof entry === "string" ? rewriteTextEntities(entry, maps, rawSub) : entry));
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
        (cell, col) => (col === "participant_id" ? rewriteTextEntities(cell, maps) : cell),
      );
      out.set(newPath, new Blob([cleaned], { type: "text/tab-separated-values" }));
      continue;
    } else if (/(?:^|\/)[^/]*_scans\.tsv$/i.test(origPath)) {
      // Always scrub acq_time, operator and randstr when anonymizing (even if shiftDates is checked).
      const cleaned = scrubTsvColumns(
        await blob.text(),
        /^(?:acq_time|operator|randstr)$/i,
        (cell, col) => (col === "filename" ? rewriteTextEntities(cell, maps, rawSub) : cell),
      );
      out.set(newPath, new Blob([cleaned], { type: "text/tab-separated-values" }));
      continue;
    } else if (TEXT_REWRITE_RE.test(origPath)) {
      const rewritten = rewriteTextEntities(await blob.text(), maps, rawSub);
      out.set(newPath, new Blob([rewritten], { type: blob.type || "text/plain" }));
      continue;
    } else if (isNifti(origPath)) {
      out.set(newPath, await scrubNiftiBlob(blob, origPath));
      continue;
    }
    out.set(newPath, blob);
  }

  const secretPatterns = [...provenanceSecrets]
    .sort((a, b) => b.length - a.length)
    .map((secret) => new RegExp(escapeRegex(secret), "gi"));

  const redactLogLine = (line) => {
    let text = rewriteTextEntities(redactLogUids(line), maps);
    for (const pattern of secretPatterns) text = text.replace(pattern, "(anonymized)");
    return text;
  };

  return { files: out, unreadableSidecars, redactLogLine };
}
