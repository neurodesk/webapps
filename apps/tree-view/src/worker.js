import { analyzeTree } from '@neurodesk/genomics-core/newick';

self.onmessage = async (event) => {
  const { id, file, metadataFile, options } = event.data;
  try {
    self.postMessage({ type: 'progress', id, fraction: 0.3, message: `Parsing ${file.name}…` });
    const result = await analyzeTree(file, {
      metadataFile: metadataFile || null,
      ...options,
    });
    self.postMessage({ type: 'done', id, result });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  }
};
