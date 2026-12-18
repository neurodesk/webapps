import pkg from "../package.json" with { type: "json" };

export const VERSION = pkg.version;

export {
  BRAIN_DENSITY_G_ML,
  DEFAULT_OPTIONS,
  HEMATOCRIT_RATIO,
  MIN_BOLUS_DROP_FRACTION,
  MOTION_OUTLIER_REL_TOL,
  SIGNAL_RATIO_FLOOR,
  analyzeDscVolume,
} from "./dsc.js";

export { cumtrapz, prepareBswSolver, trapz } from "./bsw.js";

export {
  DEFAULT_OSVD_GRID,
  buildCirculantAifMatrix,
  buildToeplitzAifMatrix,
  computeOscillationIndex,
  deconvolveCurve,
  jacobiSvd,
  prepareDeconvolution,
} from "./svd.js";
