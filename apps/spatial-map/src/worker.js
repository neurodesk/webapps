import { analyzeSpatialDataset } from '@neurodesk/genomics-core/singlecell';

self.onmessage = async (event) => {
  const { id, coordsFile, countsFile, options } = event.data;
  try {
    self.postMessage({ type: 'progress', id, fraction: 0.3, message: `Mapping ${coordsFile.name}…` });
    const result = await analyzeSpatialDataset({
      coordsFile,
      countsFile: countsFile || null,
      selectedGene: options?.selectedGene || '',
      kNeighbors: Number(options?.kNeighbors) || 6,
    });
    self.postMessage({ type: 'done', id, result });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  }
};
