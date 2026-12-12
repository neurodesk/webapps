import { analyzeSingleCellDataset } from '@neurodesk/genomics-core/singlecell';

self.onmessage = async (event) => {
  const { id, files, options } = event.data;
  try {
    if (!files?.length) throw new Error('Load a single-cell MatrixMarket bundle or TSV table first.');
    self.postMessage({ type: 'progress', id, fraction: 0.3, message: `Indexing ${files.length} file(s)…` });
    const result = await analyzeSingleCellDataset({
      files,
      selectedGene: options?.selectedGene || '',
    });
    self.postMessage({ type: 'done', id, result });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  }
};
