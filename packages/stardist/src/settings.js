// Run settings, output names and the label colours: pure, for the page and the Node tests.
import { boundedNumber, outputName as coreOutputName } from "@neurodesk/microscopy-core/segmentation";
export { labelColormap } from "@neurodesk/microscopy-core/niivue";

/** The validated settings of one run; missing values take the chosen model's defaults. */
export function segmentationSettings(parameters, model) {
  const channel = boundedNumber(parameters.channel, 1, 1, 1024, "The channel", { integer: true });
  const tiles = boundedNumber(parameters.tiles, 0, 0, 8, "Tiles per axis", { integer: true });
  return {
    model: model.name,
    channel,
    probThresh: boundedNumber(parameters.probThresh, model.thresholds.prob, 0.01, 0.99, "The probability threshold"),
    nmsThresh: boundedNumber(parameters.nmsThresh, model.thresholds.nms, 0.01, 0.99, "The overlap threshold"),
    tiles,
  };
}

/** `<input name>_stardist_<suffix>`, keeping only characters safe in every file system. */
export function outputName(base, suffix) {
  return coreOutputName(base, "stardist", suffix);
}
