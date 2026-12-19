import pkg from "../package.json" with { type: "json" };

export const APP = {
  id: "cartilage-t1rho",
  title: "Cartilage T1rho",
  version: pkg.version,
  fileHint: "4D multi-TSL T1rho or multi-TE T2 cartilage NIfTI or DICOM series",
  outputs: [
    "relaxation_time_ms",
    "relaxation_rate_s",
    "s0_amplitude",
    "r2_map",
    "offset_map",
    "fit_status_map",
    "laminar_zone_map",
    "metrics",
    "decay_curve",
    "provenance",
  ],
};
