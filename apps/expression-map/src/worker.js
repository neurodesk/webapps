import { analyzeExpressionMap } from '@neurodesk/genomics-core/expression';

self.onmessage = async (event) => {
  const { id, file, metadataFile, options } = event.data;
  try {
    self.postMessage({ type: 'progress', id, fraction: 0.25, message: `Analyzing ${file.name}…` });
    const result = await analyzeExpressionMap(file, {
      metadataFile: metadataFile || null,
      ...options,
    });
    self.postMessage({ type: 'done', id, result });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  }
};
