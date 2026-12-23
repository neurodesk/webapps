import manifest from "../package.json" with { type: "json" };

export const APP = {
  id: "limbstack",
  title: "LimbStack MRI",
  subtitle: "Multi-stack limb FSE, UTE dES, DTI & muscle fibres",
  version: manifest.version,
};

/**
 * Pick the initial viewer output after a run completes: show segmented muscle
 * labels overlaid on FSE whenever muscle ROIs exist (matching the bottom legend),
 * otherwise fall back to resampled or native stitched FSE.
 */
export function selectInitialResultArtifact(artifacts = [], rois = []) {
  if (rois?.length > 0) {
    const labels = artifacts.find((a) => a.id === "labels");
    if (labels) return labels;
  }
  return artifacts.find((a) => a.id === "fse-resampled")
    ?? artifacts.find((a) => a.id === "fse-stitched")
    ?? artifacts[0]
    ?? null;
}
