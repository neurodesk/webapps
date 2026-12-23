import manifest from "../package.json" with { type: "json" };

export const APP = {
  id: "limbstack",
  title: "LimbStack MRI",
  subtitle: "Multi-stack limb FSE, UTE dES, DTI & muscle fibres",
  version: manifest.version,
};

export function defaultAcqMatrixForBodyPart(bodyPart) {
  return bodyPart === "arm" ? 192 : 256;
}

/**
 * Resolve the effective FSE acquisition matrix for a pipeline run.
 * Explicit `overrideAcqMatrix` always wins. When `overrideBodyPart` overrides the
 * classified/UI anatomy (e.g. automation running `bodyPart: "thigh"` on an
 * arm-classified input) and no sidecar `AcquisitionMatrixPE` set the matrix,
 * resolve the default from the overridden `bodyPart` (256 for thigh/leg, 192 for
 * arm) instead of forwarding a stale UI `#acqMatrix` value.
 */
export function resolveAcqMatrixOption({
  overrideAcqMatrix,
  overrideBodyPart,
  uiBodyPart,
  uiAcqMatrix,
  acqMatrixFromSidecar = false,
} = {}) {
  if (overrideAcqMatrix !== undefined && overrideAcqMatrix !== null) {
    const explicit = Number(overrideAcqMatrix);
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
  }
  const effectiveBodyPart = overrideBodyPart ?? uiBodyPart ?? "leg";
  const parsedUi = Number(uiAcqMatrix);
  const hasValidUi = Number.isFinite(parsedUi) && parsedUi > 0;
  if (overrideBodyPart !== undefined && overrideBodyPart !== uiBodyPart && !acqMatrixFromSidecar) {
    return defaultAcqMatrixForBodyPart(effectiveBodyPart);
  }
  return hasValidUi ? parsedUi : defaultAcqMatrixForBodyPart(effectiveBodyPart);
}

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
