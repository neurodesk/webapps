import { BOUNTI_GROUPS, resolveSegmentationPlan } from "@neurodesk/fetalsegmentation";

export const APP = Object.freeze({
  id: "fetalsegmentation",
  title: "Fetal Segmentation",
});

export function stripNiftiExtension(filename) {
  return String(filename || "fetal_brain")
    .replace(/\.nii\.gz$/i, "")
    .replace(/\.nii$/i, "");
}

export function buildOutputFilenames(inputName, protocol) {
  const stem = stripNiftiExtension(inputName);
  const suffix = protocol === "bet"
    ? "mask-bet-1"
    : protocol === "bounti-early"
      ? "mask-brain_bounti-early-19"
      : "mask-brain_bounti-19";
  return {
    segmentation: `${stem}-${suffix}.nii.gz`,
    betMask: `${stem}-mask-bet-1.nii.gz`,
    csv: `${stem}-${suffix}-volumetry.csv`,
    json: `${stem}-${suffix}-volumetry.json`,
  };
}

export function describePlan(params) {
  const plan = resolveSegmentationPlan(params);
  const mb = Math.round(plan.totalBytes / 1e6);
  const count = plan.allModels.length;
  const noun = count === 1 ? "model" : "models";
  const tta = plan.lrFlipTta ? " · L/R flip" : "";
  return `${count} ${noun} · ${mb} MB download, cached locally${tta}.`;
}

export function parseGaWeeks(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error("Gestational age must be a number between 16 and 40 weeks.");
  if (n < 16 || n > 40) throw new Error("Gestational age must be between 16 and 40 weeks.");
  return n;
}

export function distinctGroups(rows) {
  const present = new Set((rows || []).map((r) => r.group));
  return BOUNTI_GROUPS.filter((g) => present.has(g.id));
}

export function filterReportRows(rows, { group = "all", query = "" } = {}) {
  const needle = String(query || "").trim().toLowerCase();
  return (rows || []).filter((row) => {
    if (group !== "all" && row.group !== group) return false;
    if (!needle) return true;
    return (
      row.name.toLowerCase().includes(needle)
      || row.groupLabel.toLowerCase().includes(needle)
      || String(row.id) === needle
    );
  });
}
