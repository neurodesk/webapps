import { BUNDLES_72, ENDINGS_144, buildTractColormap } from "@neurodesk/tractseg/bundles";
import manifest from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "tractseg",
  title: "TractSeg",
  version: manifest.version,
});

export function subjectPrefixFromFilename(filename) {
  if (!filename) return "subject";
  return filename
    .replace(/\.nii(\.gz)?$/i, "")
    .replace(/[_-]?(peaks|dwi)$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "") || "subject";
}

export function buildBundleColormap() {
  return buildTractColormap(BUNDLES_72);
}

export function buildEndingsColormap() {
  return buildTractColormap(ENDINGS_144);
}
