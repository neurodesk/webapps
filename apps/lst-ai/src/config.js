export const APP = Object.freeze({
  id: "lst-ai",
  title: "LST-AI",
});

export const MCDONALD_CLASSES = Object.freeze([
  { label: 1, key: "periventricular", name: "Periventricular", color: [230, 57, 70] },
  { label: 2, key: "juxtacortical", name: "Juxtacortical", color: [255, 183, 3] },
  { label: 3, key: "subcortical", name: "Subcortical", color: [58, 134, 255] },
  { label: 4, key: "infratentorial", name: "Infratentorial", color: [155, 93, 229] },
].map((entry) => Object.freeze(entry)));

export function mcdonaldColormap() {
  return {
    R: [0, ...MCDONALD_CLASSES.map(({ color }) => color[0])],
    G: [0, ...MCDONALD_CLASSES.map(({ color }) => color[1])],
    B: [0, ...MCDONALD_CLASSES.map(({ color }) => color[2])],
    A: [0, ...MCDONALD_CLASSES.map(() => 255)],
    I: [0, ...MCDONALD_CLASSES.map(({ label }) => label)],
    labels: ["", ...MCDONALD_CLASSES.map(({ name }) => name)],
  };
}

export function legendOfRegions(regions = []) {
  const labels = MCDONALD_CLASSES.map(({ label, name, color }) => ({ index: label, name, color: [...color, 255] }));
  const labelVolumes = Object.fromEntries(regions.map(({ id, volumeMl }) => [id, volumeMl]));
  return { labels, metrics: { labelVolumes } };
}

export function readinessHint({ flair, t1 }) {
  if (flair && t1) return "Ready to segment and classify MS lesions.";
  if (flair) return "FLAIR loaded. Now add the paired T1-weighted image.";
  if (t1) return "T1 loaded. Now add the paired FLAIR image.";
  return "Load both a FLAIR and a T1-weighted image.";
}

export function parseThreshold(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n < 1 ? n : 0.5;
}

export function parseLesionMin(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function overlayLayerOptions(stage, file, opacity) {
  if (stage === "annotated") {
    return { url: file, name: file.name, calMin: 0, calMax: 4, opacity };
  }
  if (stage === "mask") {
    return { url: file, name: file.name, colormap: "red", calMin: 0.5, calMax: 1, isTransparentBelowCalMin: true, opacity };
  }
  return { url: file, name: file.name, colormap: "warm", calMin: 0.1, calMax: 1, isTransparentBelowCalMin: true, opacity };
}
