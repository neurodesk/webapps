import pkg from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "eeg-explorer",
  title: "EEG Explorer",
  version: pkg.version,
});
