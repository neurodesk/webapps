// DOM-independent app config and scientific constants.
// Internal coordinate convention: RAS+ millimetres (voxel-center origin), matching
// MRtrix3 TCK, TRX, NiBabel RASmm, and NiiVue world coordinates.
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "tractstudio",
  title: automation.title,
  version: packageJson.version,
  coordinateSystem: "RAS+ mm (voxel-center origin)",
  historySchemaVersion: "tractstudio-history/1.0",
});

export const REVIEW_STATE = Object.freeze({
  UNREVIEWED: 0,
  ACCEPTED: 1,
  REJECTED: 2,
  UNCERTAIN: 3,
});

export const REVIEW_STATE_NAME = Object.freeze({
  [REVIEW_STATE.UNREVIEWED]: "unreviewed",
  [REVIEW_STATE.ACCEPTED]: "accepted",
  [REVIEW_STATE.REJECTED]: "rejected",
  [REVIEW_STATE.UNCERTAIN]: "uncertain",
});

export const REVIEW_STATE_FROM_NAME = Object.freeze(
  Object.assign(Object.create(null), {
    unreviewed: REVIEW_STATE.UNREVIEWED,
    accepted: REVIEW_STATE.ACCEPTED,
    rejected: REVIEW_STATE.REJECTED,
    uncertain: REVIEW_STATE.UNCERTAIN,
  }),
);

// RGBA [0..255] colors used for WebGL tract rendering (not CSS).
export const RENDER_COLORS = Object.freeze({
  selected: [255, 224, 51, 255],
  unreviewed: [176, 186, 198, 255],
  accepted: [98, 196, 114, 255],
  rejected: [224, 82, 82, 180],
  uncertain: [242, 169, 59, 255],
  brushMesh: [0.35, 0.85, 0.45, 0.32],
  roiInclude: [0.35, 0.82, 0.45, 0.25],
  roiExclude: [0.90, 0.35, 0.35, 0.25],
  endpoints: [255, 196, 61, 255],
});

export const BUNDLE_PALETTE = Object.freeze([
  [78, 168, 222, 255],
  [107, 196, 109, 255],
  [244, 162, 97, 255],
  [231, 111, 81, 255],
  [181, 131, 221, 255],
  [42, 157, 143, 255],
  [233, 196, 106, 255],
  [240, 113, 158, 255],
]);

export const EDIT_TOOL = Object.freeze({
  NAVIGATE: "navigate",
  PICK: "pick",
  BRUSH: "brush",
  LASSO: "lasso",
});

export const LASSO_MODE = Object.freeze({
  VISIBLE_INTERSECT: "visible-intersect",
  ALL_INTERSECT: "all-intersect",
  ENDPOINTS: "endpoints",
  CONTAINED: "contained",
});

export const COLOR_MODE = Object.freeze({
  LOCAL_DIRECTION: "local",
  GLOBAL_DIRECTION: "global",
  BUNDLE: "bundle",
  REVIEW_STATE: "review",
  LENGTH: "length",
  SCALAR: "scalar",
});
