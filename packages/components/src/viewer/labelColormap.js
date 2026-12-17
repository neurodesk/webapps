/**
 * Apply a discrete label colormap table to a NiiVue 1.0 volume through the
 * unified colormap API (`addColormap` + `setVolume`).
 *
 * NiiVue 1.0 classifies a colormap as a label table iff it has a `labels` array;
 * this helper ensures `labels` is present and copies `I` so caller tables are
 * never mutated in place.
 */
export async function applyLabelColormap(nv, volumeIndex, cmap, name = `labels-${volumeIndex}`) {
  if (typeof cmap === 'string') {
    await nv.setVolume(volumeIndex, { colormap: cmap });
    return cmap;
  }
  const table = {
    ...cmap,
    labels: Array.isArray(cmap.labels) ? [...cmap.labels] : cmap.R.map((_, index) => String(index)),
    ...(Array.isArray(cmap.I) ? { I: [...cmap.I] } : {}),
  };
  const canonical = nv.addColormap(name, table);
  await nv.setVolume(volumeIndex, { colormap: canonical });
  return canonical;
}
