// DOM-independent app config: identity plus shared settings & provenance from @neurodesk/microscope-qc.
import automation from "../automation.json" with { type: "json" };
import { provenance as baseProvenance } from "@neurodesk/microscope-qc/config";

export {
  ANALYSES,
  MAX_FILE_BYTES,
  MAX_PEAK_BYTES,
  SettingsError,
  boxHalfWidth,
  checkFileSize,
  checkStack,
  peakBytes,
  readSettings,
  saturationLevel,
  suggestedAnalysis,
} from "@neurodesk/microscope-qc/config";

export const APP = Object.freeze({
  id: "microscope-qc",
  title: automation.title,
  version: "0.1.20261216",
});

export function provenance(args) {
  return baseProvenance({ ...args, version: APP.version });
}

const HEADER_DEFAULTS = Object.freeze({
  microscope: "widefield",
  na: "",
  refractiveIndex: "",
  emission: "",
  excitation: "",
  pixelX: "",
  pixelY: "",
  zStep: "",
});

/**
 * Merges header-recorded voxel size and optics into the current form values:
 * fields recorded by the new file overwrite the form and are marked as metadata-filled;
 * fields not recorded by the new file are cleared back to their default if they came from
 * the previous file's metadata, while user-typed fields keep their value.
 */
export function mergeHeaderMetadata(currentValues, decoded, metadataFilled = new Set()) {
  const { pixelSize } = decoded.metadata;
  const { optics } = decoded;
  const incoming = {
    pixelX: pixelSize?.x,
    pixelY: pixelSize?.y ?? pixelSize?.x,
    zStep: pixelSize?.z,
    microscope: optics.type,
    na: optics.na,
    refractiveIndex: optics.refractiveIndex,
    emission: optics.emission,
    excitation: optics.excitation,
  };
  const nextValues = { ...currentValues };
  const nextFilled = new Set(metadataFilled);
  for (const [id, raw] of Object.entries(incoming)) {
    if (raw !== null && raw !== undefined) {
      nextValues[id] = id === "microscope" ? String(raw) : String(Number(Number(raw).toPrecision(8)));
      nextFilled.add(id);
    } else if (nextFilled.has(id)) {
      nextValues[id] = HEADER_DEFAULTS[id];
      nextFilled.delete(id);
    }
  }
  const recorded = Object.entries({
    pixel: pixelSize?.x,
    "z step": pixelSize?.z,
    NA: optics.na,
    "refractive index": optics.refractiveIndex,
    emission: optics.emission,
    excitation: optics.excitation,
    type: optics.type,
  })
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k]) => k);
  return { values: nextValues, metadataFilled: nextFilled, recorded };
}

/**
 * Removes header-filled tracking only for fields explicitly supplied by automation parameters,
 * keeping tracking intact on fields carried over from file metadata.
 */
export function clearMetadataFilledForParameters(metadataFilled, parameters = null) {
  const next = new Set(metadataFilled);
  if (!parameters) return next;
  for (const [id, value] of Object.entries(parameters)) {
    if (value !== undefined && value !== null) {
      next.delete(id);
    }
  }
  return next;
}
