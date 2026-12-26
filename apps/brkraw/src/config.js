// DOM-independent app configuration and helpers for BrkRaw.
import { AFFINE_SPACES, SUBJECT_POSES, SUBJECT_TYPES } from "@neurodesk/brkraw/affine";

export const APP = Object.freeze({
  id: "brkraw",
  title: "BrkRaw",
});

export function normalizeSpace(value) {
  return AFFINE_SPACES.includes(value) ? value : "subject_ras";
}

export function normalizeSubjectType(value) {
  if (!value || value === "auto") return "";
  return SUBJECT_TYPES.includes(value) ? value : "";
}

export function normalizeSubjectPose(value) {
  if (!value || value === "auto") return "";
  return SUBJECT_POSES.includes(value) ? value : "";
}

export function recoKey(scanId, recoId) {
  return `${scanId}:${recoId}`;
}

export function parseRecoKey(key) {
  const [scanStr, recoStr] = String(key || "").split(":");
  const scanId = Number.parseInt(scanStr, 10);
  const recoId = Number.parseInt(recoStr, 10);
  if (!Number.isFinite(scanId) || !Number.isFinite(recoId)) return null;
  return { scanId, recoId };
}

/**
 * Choose the best default reconstruction when a Bruker study loads:
 * prefers the first convertible single-pack 3D anatomical multi-slice/volume scan
 * over a 1-slice localizer or 4D fieldmap, falling back to the first convertible reco.
 */
export function defaultRecoOf(summary) {
  const recos = (summary?.scans ?? []).flatMap((s) => s.recos).filter((r) => r.convertible);
  if (!recos.length) return null;
  const is3d = (r) => !(r.shape?.slice(3).some((n) => n > 1));
  const isAnat = (r) => r.numSlicePacks === 1 && (r.dim === 3 || (r.numSlices?.[0] ?? 0) > 1);
  const preferred =
    recos.find((r) => isAnat(r) && is3d(r) && !/localizer|pilot|fieldmap|b0map|shim/i.test(r.protocol)) ??
    recos.find((r) => isAnat(r) && !/localizer|pilot/i.test(r.protocol));
  return preferred ?? recos.find((r) => r.numSlicePacks === 1 && (r.shape?.[2] ?? 0) > 1) ?? recos[0];
}

export async function isZipArchiveFile(file) {
  if (!file) return false;
  if (/\.(zip|pvdatasets)$/i.test(file.name || "")) return true;
  if (typeof file.slice !== "function" || typeof file.size !== "number" || file.size < 4) return false;
  try {
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    return (
      head.byteLength >= 4
      && head[0] === 0x50
      && head[1] === 0x4b
      && (
        (head[2] === 0x03 && head[3] === 0x04)
        || (head[2] === 0x05 && head[3] === 0x06)
        || (head[2] === 0x07 && head[3] === 0x08)
      )
    );
  } catch {
    return false;
  }
}

export function scanOptionLabel(reco) {
  const dims = reco.shape?.length ? reco.shape.join("×") : "?";
  const packs = reco.numSlicePacks > 1 ? `, ${reco.numSlicePacks} packs` : "";
  const method = reco.methodName ? reco.methodName.replace(/^Bruker:/i, "") : "";
  const suffix = reco.convertible
    ? ""
    : reco.exceedsLimit
      ? " [exceeds 1 GiB limit]"
      : reco.isSpectroscopic
        ? " [spectroscopic — unsupported]"
        : " [unsupported]";
  return `Scan ${reco.scanId} · Reco ${reco.recoId} — ${reco.protocol} (${dims}${packs}${method ? `, ${method}` : ""})${suffix}`;
}

export function scanMetaSummary(reco) {
  const dims = reco.shape?.join(" × ") || "?";
  const vox = reco.zooms?.length ? `${reco.zooms.slice(0, 3).map((v) => v.toFixed(3)).join(" × ")} mm` : "";
  const timing = [
    reco.trMs ? `TR ${Number(reco.trMs).toFixed(0)} ms` : null,
    reco.teMs ? `TE ${Number(reco.teMs).toFixed(1)} ms` : null,
  ].filter(Boolean).join(" · ");
  return [dims, vox, timing].filter(Boolean).join(" · ");
}

/**
 * Privacy-safe output filename stem: intentionally omits the study folder/archive name
 * because ParaVision study folders commonly encode acquisition dates and subject IDs.
 */
export function outputStem({ scanId, recoId, slicePackIndex = 0, slicePackCount = 1 }) {
  const base = `scan${scanId}_reco${recoId}`;
  return slicePackCount > 1 ? `${base}_pack${slicePackIndex}` : base;
}
