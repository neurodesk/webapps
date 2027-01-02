export interface LabelColormapTable {
  R: number[];
  G: number[];
  B: number[];
  A?: number[];
  I?: number[];
  labels?: string[];
}

export interface LabelColormapTarget {
  addColormap(name: string, cmap: LabelColormapTable & { labels: string[] }): string;
  setVolume(volumeIndex: number, options: { colormap: string }): Promise<void>;
}

export function applyLabelColormap(
  nv: LabelColormapTarget,
  volumeIndex: number,
  cmap: string | LabelColormapTable,
  name?: string,
): Promise<string>;

export function brainMaskColormap(label?: string): Required<LabelColormapTable>;
