/**
 * Display palette for the SimCortex seg9 classes.
 */

import { SEG9_CLASSES } from "./classes";

export type RGB = readonly [number, number, number];

export const SEG9_COLORS: readonly RGB[] = [
  [0, 0, 0], // background
  [245, 245, 245], // L inner cerebrum / white-seed region
  [220, 230, 245], // R inner cerebrum / white-seed region
  [205, 62, 78], // L cortical ribbon
  [230, 110, 90], // R cortical ribbon
  [220, 216, 20], // L hippocampus + amygdala
  [245, 190, 40], // R hippocampus + amygdala
  [120, 18, 134], // L lateral ventricle
  [160, 70, 200], // R lateral ventricle
];

export interface LabelColormap {
  R: number[];
  G: number[];
  B: number[];
  A: number[];
  I: number[];
  labels: string[];
}

/**
 * Label LUT; classes in `hidden` (and background) are fully transparent. In outline mode
 * every class is transparent: NiiVue's atlas outline then draws only the class borders.
 */
export function seg9Colormap(hidden: ReadonlySet<number> = new Set(), outline = false): LabelColormap {
  return {
    R: SEG9_COLORS.map((c) => c[0]),
    G: SEG9_COLORS.map((c) => c[1]),
    B: SEG9_COLORS.map((c) => c[2]),
    A: SEG9_COLORS.map((_, i) => (outline || i === 0 || hidden.has(i) ? 0 : 255)),
    I: SEG9_COLORS.map((_, i) => i),
    labels: [...SEG9_CLASSES],
  };
}

/**
 * Display labels: hidden classes become background, so neither their fill nor their
 * outline is drawn. Writes into `out` (the viewer's in-memory copy), never into `labels`.
 */
export function remapHiddenLabels(labels: ArrayLike<number>, hidden: ReadonlySet<number>, out: { [i: number]: number; length: number }): void {
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i]!;
    out[i] = hidden.has(label) ? 0 : label;
  }
}
