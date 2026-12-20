import pkg from "../package.json";

export const APP = {
  id: "flim-phasor",
  title: "FLIM Phasor",
  name: "FLIM Phasor",
  version: pkg.version,
};

export const PARAM_IDS = [
  "frequencyMhz",
  "harmonic",
  "referenceLifetimeNs",
  "intensityMin",
  "intensityMax",
  "medianSize",
  "medianRepeat",
  "binWidthNs",
  "enableFret",
  "donorLifetimeNs",
  "donorG",
  "donorS",
  "donorFretting",
  "donorBackground",
  "backgroundG",
  "backgroundS",
  "fretMaxDist",
  "cursor1G",
  "cursor1S",
  "cursor1R",
  "cursor2G",
  "cursor2S",
  "cursor2R",
];
