// DOM-independent configuration, tooth catalog, and validated settings for Arch Analysis.
import automation from "../automation.json" with { type: "json" };
import examples from "../examples.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";

export const APP = Object.freeze({
  id: "arch-analysis",
  title: automation.title,
  version: packageJson.version,
  disclaimer: DENTAL_DISCLAIMER,
});

const upperAsset = examples[0]?.files?.find((f) => f.role === "upper");
const lowerAsset = examples[0]?.files?.find((f) => f.role === "lower");

export const PHANTOM_GUARDS = Object.freeze({
  upper: Object.freeze({
    name: upperAsset?.name ?? "synthetic-upper-arch.stl",
    sha256: upperAsset?.sha256 ?? "",
  }),
  lower: Object.freeze({
    name: lowerAsset?.name ?? "synthetic-lower-arch.stl",
    sha256: lowerAsset?.sha256 ?? "",
  }),
});

export const UPPER_FDIS = Object.freeze(["16", "15", "14", "13", "12", "11", "21", "22", "23", "24", "25", "26"]);
export const LOWER_FDIS = Object.freeze(["46", "45", "44", "43", "42", "41", "31", "32", "33", "34", "35", "36"]);
export const UPPER_ANT6_FDIS = Object.freeze(["13", "12", "11", "21", "22", "23"]);
export const LOWER_ANT6_FDIS = Object.freeze(["43", "42", "41", "31", "32", "33"]);

export const DEFAULT_TOOTH_WIDTHS_MM = Object.freeze({
  16: 10.2, 15: 6.8, 14: 7.0, 13: 7.8, 12: 6.7, 11: 8.6,
  21: 8.6, 22: 6.7, 23: 7.8, 24: 7.0, 25: 6.8, 26: 10.2,
  46: 10.9, 45: 7.16, 44: 7.1, 43: 6.8, 42: 6.0, 41: 5.04,
  31: 5.04, 32: 6.0, 33: 6.8, 34: 7.1, 35: 7.16, 36: 10.9,
});

export const DEFAULT_SETTINGS = Object.freeze({
  viewPreset: "occlusal",
  activeArch: "lower",
  pickPointType: "cusp",
});

export function isVerifiedArchPhantom(role, filename, sha256) {
  const guard = PHANTOM_GUARDS[role];
  return Boolean(guard && filename === guard.name && sha256 === guard.sha256);
}

export function validateToothWidths(widths, { allowPartial = false } = {}) {
  const out = {};
  for (const fdi of [...UPPER_FDIS, ...LOWER_FDIS]) {
    const raw = widths?.[fdi];
    if (raw === null || raw === undefined || raw === "") {
      if (allowPartial) {
        out[fdi] = null;
        continue;
      }
      throw new RangeError(`Mesiodistal width for tooth ${fdi} is required.`);
    }
    const val = Number(raw);
    if (!Number.isFinite(val) || val < 2.0 || val > 20) {
      throw new RangeError(`Mesiodistal width for tooth ${fdi} must be between 2 and 20 mm.`);
    }
    out[fdi] = Number(val.toFixed(3));
  }
  return out;
}
