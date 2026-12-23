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
