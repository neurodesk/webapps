// Run settings, output names and label colormap for Cellpose: pure, for the page and Node tests.
import { boundedNumber, outputName as coreOutputName } from "@neurodesk/microscopy-core/segmentation";
export { labelColormap } from "@neurodesk/microscopy-core/niivue";

/** Validated settings for one Cellpose run; omitted values take the chosen model's defaults. */
export function segmentationSettings(parameters, model) {
  const channel = boundedNumber(parameters.channel, 1, 1, 256, "The primary channel", { integer: true });
  const nuclearChannel = boundedNumber(parameters.nuclearChannel, 0, 0, 256, "The nuclear channel", { integer: true });
  const diameter = boundedNumber(parameters.diameter, model.diamMean, 5, 500, "The cell diameter");
  const flowThresh = boundedNumber(parameters.flowThresh, model.defaults.flowThresh, 0, 3, "The flow error threshold");
  const cellprobThresh = boundedNumber(parameters.cellprobThresh, model.defaults.cellprobThresh, -6, 6, "The cell probability threshold");
  const minSize = boundedNumber(parameters.minSize, model.defaults.minSize, 1, 100000, "The minimum cell size", { integer: true });
  const anisotropy = boundedNumber(parameters.anisotropy, 1, 0.1, 20, "The Z anisotropy");
  return {
    model: model.name,
    channel,
    nuclearChannel: model.supportsNuclearChannel ? nuclearChannel : 0,
    diameter,
    flowThresh,
    cellprobThresh,
    minSize,
    do3D: Boolean(parameters.do3D),
    anisotropy,
  };
}

/** `<input name>_cellpose_<suffix>`, keeping only filesystem-safe characters. */
export function outputName(base, suffix) {
  return coreOutputName(base, "cellpose", suffix);
}
