// DOM-independent app logic, unit-tested under Node (test/config.test.js).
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

const ANONYMIZED_SIDECAR_KEYS = new Set([
  "AcquisitionDateTime", "AcquisitionTime", "AcquisitionDate",
  "StudyDate", "SeriesDate", "ContentDate", "InstanceCreationDate",
  "StudyTime", "SeriesTime", "ContentTime", "InstanceCreationTime",
  "StudyDateTime", "SeriesDateTime", "ContentDateTime",
  "PatientName", "PatientID", "PatientBirthDate", "PatientBirthTime",
  "PatientSex", "PatientAge", "PatientWeight", "PatientSize", "PatientPosition",
  "PatientAddress", "PatientTelephoneNumbers", "PatientComments",
  "OtherPatientIDs", "OtherPatientNames", "OtherPatientIDsSequence",
  "IssuerOfPatientID", "PatientSexNeutered",
  "InstitutionName", "InstitutionAddress", "InstitutionalDepartmentName",
  "StationName", "DeviceSerialNumber",
  "ReferringPhysicianName", "PerformingPhysicianName", "PhysiciansOfRecord",
  "NameOfPhysiciansReadingStudy", "OperatorsName", "RequestingPhysician",
  "AccessionNumber", "StudyID",
  "StudyInstanceUID", "SeriesInstanceUID", "SOPInstanceUID",
  "FrameOfReferenceUID", "MediaStorageSOPInstanceUID", "ReferencedSOPInstanceUID",
  "StudyDescription", "SeriesDescription", "ProtocolName",
  "ProcedureStepDescription", "PerformedProcedureStepDescription",
  "ImageComments", "StudyComments", "DeidentificationMethod",
]);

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

function scrubTsvColumns(text, columnPattern) {
  const lines = text.split(/\r?\n/);
  if (lines.length <= 1) return null;
  const headers = lines[0].split("\t");
  const scrubCols = new Set();
  headers.forEach((col, idx) => {
    if (columnPattern.test(col.trim())) scrubCols.add(idx);
  });
  if (!scrubCols.size) return null;
  return [lines[0], ...lines.slice(1).map((line) => {
    if (!line) return line;
    const cells = line.split("\t");
    for (const idx of scrubCols) {
      if (idx < cells.length) cells[idx] = "n/a";
    }
    return cells.join("\t");
  })].join("\n");
}

/**
 * Strip identifying fields, dates, times, institution metadata and free-text descriptions
 * from BIDS scan sidecars, participants.tsv, scans.tsv and internal provenance files
 * after the reproin-rs post-pass has built the sub-/ses- layout.
 */
export async function anonymizeBidsTree(tree, { shiftDates = false } = {}) {
  const out = new Map();
  for (const [path, blob] of tree) {
    if (/(?:^|\/)\.reproin_provenance\.tsv$/i.test(path)) continue;
    if (/\.json$/i.test(path) && !/(?:^|\/)dataset_description\.json$/i.test(path)) {
      const raw = await blob.text();
      try {
        const parsed = JSON.parse(escapeControlCharsInJson(raw));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const key of ANONYMIZED_SIDECAR_KEYS) delete parsed[key];
          out.set(path, new Blob([`${JSON.stringify(parsed, null, 2)}\n`], { type: "application/json" }));
          continue;
        }
      } catch {
        // Leave unparseable JSON stripped to an empty object rather than leaking raw text.
        out.set(path, new Blob(["{}\n"], { type: "application/json" }));
        continue;
      }
    } else if (/(?:^|\/)participants\.tsv$/i.test(path)) {
      const cleaned = scrubTsvColumns(await blob.text(), /^(?:age|sex)$/i);
      if (cleaned !== null) {
        out.set(path, new Blob([cleaned], { type: "text/tab-separated-values" }));
        continue;
      }
    } else if (!shiftDates && /(?:^|\/)[^/]*_scans\.tsv$/i.test(path)) {
      const cleaned = scrubTsvColumns(await blob.text(), /^(?:acq_time|operator|randstr)$/i);
      if (cleaned !== null) {
        out.set(path, new Blob([cleaned], { type: "text/tab-separated-values" }));
        continue;
      }
    }
    out.set(path, blob);
  }
  return out;
}
