// Grouping and short names for the individual result downloads. The archive is offered
// once, as "Download all results"; every other packaged output has exactly one row.
import { SURFACE_LABELS } from "./display.js";

const surfaceKeys = space => [
  `lh_white_${space}`,
  `rh_white_${space}`,
  `lh_pial_${space}`,
  `rh_pial_${space}`,
  `lh_white_${space}_largest`,
  `rh_white_${space}_largest`,
];

export const OUTPUT_GROUPS = [
  { id: "native", title: "Native space (input MRI)", keys: ["t1w_native", ...surfaceKeys("native")] },
  { id: "mni", title: "MNI152 space", keys: ["t1w_mni", "seg9", "ribbon_prob", ...surfaceKeys("mni")] },
  { id: "records", title: "Transforms and provenance", keys: ["xfm_native_to_mni", "xfm_mni_to_native", "provenance"] },
];

const FIXED_LABELS = {
  t1w_native: "T1w input, as provided",
  t1w_mni: "T1w, preprocessed",
  seg9: "Nine-class segmentation",
  ribbon_prob: "Soft ribbon map (deformation input)",
  xfm_native_to_mni: "Surface transform native → MNI152",
  xfm_mni_to_native: "Surface transform MNI152 → native",
  provenance: "Provenance (JSON)",
  archive: "All results (ZIP)",
};

export const OUTPUT_NOTES = {
  ribbon_prob: "Logistic of the negative, smoothed signed distance to the initial ribbon level-set mask. This geometric initialization prior is used as a deformation-network input. It is neither a calibrated probability of cortical tissue nor a map derived from the final deformed surfaces.",
};

/** Outputs the viewer can open: volumes and model surfaces, except the soft ribbon map. */
export function isViewable(entry) {
  if (entry.key === "ribbon_prob") return false;
  return entry.kind === "volume" || (entry.kind === "surface" && !entry.postprocessed);
}

/** Short row label; the group says the space and the row tooltip keeps the full label and filename. */
export function outputLabel(entry) {
  if (FIXED_LABELS[entry.key]) return FIXED_LABELS[entry.key];
  const match = /^(lh|rh)_(white|pial)_(?:mni|native)(_largest)?$/.exec(entry.key);
  if (!match) return entry.label;
  const name = `${SURFACE_LABELS[`${match[1]}_${match[2]}`]} surface`;
  return match[3] ? `${name}, largest component` : name;
}

/** Every packaged output key except the archive appears in exactly one group. */
export function groupedKeys() {
  return OUTPUT_GROUPS.flatMap(group => group.keys);
}
