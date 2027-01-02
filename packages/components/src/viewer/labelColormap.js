/**
 * Apply a discrete label colormap table to a NiiVue 1.0 volume through the
 * unified colormap API (`addColormap` + `setVolume`).
 *
 * NiiVue 1.0 classifies a colormap as a label table iff it has a `labels` array;
 * this helper ensures `labels` is present (keyed by `I` when provided) and
 * copies `I` so caller tables are never mutated in place. Default colormap
 * names are scoped per viewer instance to avoid collisions in NiiVue's global
 * colormap registry.
 */
const viewerIds = new WeakMap();
let nextViewerId = 0;

function defaultColormapName(nv, volumeIndex) {
  let viewerId = viewerIds.get(nv);
  if (viewerId === undefined) {
    viewerId = ++nextViewerId;
    viewerIds.set(nv, viewerId);
  }
  return `labels-${viewerId}-${volumeIndex}`;
}

export async function applyLabelColormap(nv, volumeIndex, cmap, name = defaultColormapName(nv, volumeIndex)) {
  if (typeof cmap === 'string') {
    await nv.setVolume(volumeIndex, { colormap: cmap });
    return cmap;
  }
  const hasIndices = Array.isArray(cmap.I);
  const table = {
    ...cmap,
    labels: Array.isArray(cmap.labels)
      ? [...cmap.labels]
      : hasIndices
        ? cmap.I.map((value) => String(value))
        : cmap.R.map((_, index) => String(index)),
    ...(hasIndices ? { I: [...cmap.I] } : {}),
  };
  const canonical = nv.addColormap(name, table);
  await nv.setVolume(volumeIndex, { colormap: canonical });
  return canonical;
}

/** Standard single-class cyan binary brain-mask label colormap for NiiVue 1.0. */
export function brainMaskColormap(label = 'Brain mask') {
  return {
    R: [0, 64],
    G: [0, 180],
    B: [0, 255],
    A: [0, 255],
    I: [0, 1],
    labels: ['', label],
  };
}
