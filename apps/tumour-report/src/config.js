// Pure configuration, label styling and report formatting for Brain Tumour Report.
// No DOM imports so unit tests can run directly in Node.js.
import { TUMOUR_TYPES } from "@neurodesk/tumour-report/models";
import { gridsMatch } from "@neurodesk/tumour-report/preprocess";

export const APP = Object.freeze({
  id: "tumour-report",
  title: "Brain Tumour Report",
});

export const TUMOUR_TYPE_LABELS = Object.freeze(
  Object.fromEntries(TUMOUR_TYPES.map(({ id, label }) => [id, label])),
);

export function modeHint({ hasT1c, hasMask, needsMaskLabels = false, computeMniReport, skullStripped }) {
  if (!hasT1c) return "Load a native-space post-contrast T1 scan.";
  if (hasMask) {
    if (needsMaskLabels) {
      return "Choose which mask labels to include before running.";
    }
    return computeMniReport
      ? "Supplied mask mode · native morphometry + MNI report."
      : "Supplied mask mode · native morphometry only.";
  }
  const steps = [skullStripped ? "skull-stripped T1c" : "brain + tumour segmentation"];
  if (computeMniReport) steps.push("MNI report");
  return `Ready · ${steps.join(" + ")}.`;
}

export function runButtonLabel({ hasMask }) {
  return hasMask ? "Characterize mask" : "Segment & characterize";
}

export function tumourColormap() {
  return {
    R: [0, 224],
    G: [0, 62],
    B: [0, 62],
    A: [0, 255],
    labels: ["Background", "Tumour core"],
  };
}

export function brainColormap() {
  return {
    R: [0, 56],
    G: [0, 178],
    B: [0, 172],
    A: [0, 160],
    labels: ["Background", "Brain mask"],
  };
}

export function formatRegionName(raw) {
  if (!raw) return "";
  const cleaned = String(raw).replace(/_+$/, "");
  const match = cleaned.match(/^(.*)_(left|right)$/i);
  const side = match ? (match[2].toLowerCase() === "left" ? " (L)" : " (R)") : "";
  const base = (match ? match[1] : cleaned).replace(/[_-]+/g, " ").trim();
  if (!base) return cleaned;
  return `${base.charAt(0).toUpperCase()}${base.slice(1)}${side}`;
}

export function formatTractName(raw) {
  if (!raw) return "";
  const cleaned = String(raw).replace(/_+$/, "");
  const match = cleaned.match(/^(.*)_(L|R|left|right)$/i);
  let side = "";
  let base = cleaned;
  if (match) {
    side = match[2].toLowerCase().startsWith("l") ? " (L)" : " (R)";
    base = match[1];
  }
  return `${base.replace(/_/g, " ").trim()}${side}`;
}

export function statusSummary(report) {
  const m = report?.morphometry;
  if (!m) return "Report ready";
  if (m.lesionCount === 0) return "Report ready · No lesions segmented";
  const count = `${m.lesionCount} ${m.lesionCount === 1 ? "lesion" : "lesions"}`;
  return `Report ready · ${count} · ${m.totalVolumeMl.toFixed(1)} mL`;
}

export function geometryMatches(a, b, tolerances) {
  return gridsMatch(a, b, tolerances);
}

// Clear a previously loaded mask whenever a new T1c replaces an existing T1c
// (even if the voxel grids match, as on atlas-aligned datasets), or whenever
// geometry does not match.
export function shouldClearMaskOnT1cLoad({
  hadT1c,
  hasMask,
  clearMask = false,
  t1cDescription,
  maskDescription,
}) {
  if (!hasMask) return false;
  if (clearMask || hadT1c) return true;
  return !geometryMatches(t1cDescription, maskDescription);
}

export function maskLabelOptions(labels) {
  if (!Array.isArray(labels) || labels.length < 2) return [];
  const options = [{ value: "", label: "Choose labels to include…" }];
  if (labels.includes(1) && labels.includes(3)) {
    options.push({ value: "1,3", label: "BraTS tumour core (labels 1 + 3)" });
  } else if (labels.includes(1) && labels.includes(4)) {
    options.push({ value: "1,4", label: "BraTS tumour core (labels 1 + 4)" });
  }
  const summary = labels.length <= 12
    ? labels.join(", ")
    : `${labels.length} labels: ${labels[0]}..${labels[labels.length - 1]}`;
  options.push({ value: "all", label: `All non-zero labels (${summary})` });
  if (labels.length <= 32) {
    for (const label of labels) {
      options.push({ value: String(label), label: `Label ${label} only` });
    }
  }
  return options;
}

export function parseMaskLabelsChoice(value) {
  if (value === undefined || value === null || value === "") return null;
  const raw = Array.isArray(value) ? value.map((item) => String(item)).join(",") : String(value);
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === "all") return "all";
  const parts = trimmed.split(",");
  const labels = [];
  for (const part of parts) {
    const token = part.trim();
    if (!/^\d+$/.test(token)) {
      throw new Error(`Invalid mask label "${token || part}": expected "all" or comma-separated positive integers.`);
    }
    const n = Number(token);
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new Error(`Invalid mask label "${token}": expected a positive integer.`);
    }
    labels.push(n);
  }
  return [...new Set(labels)];
}
