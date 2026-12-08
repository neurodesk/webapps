import pkg from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "hippunfold",
  title: "HippUnfold",
  version: pkg.version,
  upstreamVersion: "2.4.1",
});

export const SUBFIELD_LABELS = Object.freeze([
  { id: 0, name: "Background", r: 0, g: 0, b: 0, a: 0 },
  { id: 1, name: "Sub", r: 0, g: 40, b: 210, a: 220 },
  { id: 2, name: "CA1", r: 0, g: 165, b: 220, a: 220 },
  { id: 3, name: "CA2", r: 45, g: 205, b: 55, a: 220 },
  { id: 4, name: "CA3", r: 235, g: 205, b: 0, a: 220 },
  { id: 5, name: "CA4", r: 235, g: 110, b: 0, a: 220 },
  { id: 6, name: "DG", r: 210, g: 30, b: 30, a: 220 },
  { id: 7, name: "SRLM", r: 140, g: 55, b: 190, a: 220 },
  { id: 8, name: "Cyst", r: 215, g: 145, b: 215, a: 220 },
]);

export function buildSubfieldColormap() {
  return {
    R: SUBFIELD_LABELS.map((e) => e.r),
    G: SUBFIELD_LABELS.map((e) => e.g),
    B: SUBFIELD_LABELS.map((e) => e.b),
    A: SUBFIELD_LABELS.map((e) => e.a),
    I: SUBFIELD_LABELS.map((e) => e.id),
    labels: SUBFIELD_LABELS.map((e) => e.name),
  };
}

export function subjectPrefixFromFilename(filename) {
  const base = String(filename || "sub-01")
    .replace(/\.(nii\.gz|nii|dcm|ima|zip)$/i, "")
    .replace(/[^A-Za-z0-9_-]+/g, "_");
  const subMatch = base.match(/^(sub-[A-Za-z0-9]+)/);
  return subMatch ? subMatch[1] : base.slice(0, 32) || "sub-01";
}
