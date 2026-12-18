import pkg from "../package.json" with { type: "json" };

export const APP = {
  id: "myelin-water",
  title: "Myelin Water Imaging",
  version: pkg.version,
  fileHint: "4D multi-echo T2 NIfTI or DICOM series",
  outputs: [
    "mwf_pct",
    "ie_fraction_pct",
    "mw_gmt2_ms",
    "ie_gmt2_ms",
    "alpha_deg",
    "snr",
    "fnr",
    "chi2_ratio",
    "valid_mask",
    "metrics",
    "spectrum",
    "provenance",
  ],
};
