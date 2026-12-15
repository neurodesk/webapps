import { analyzeVariantEffects } from '@neurodesk/genomics-core/variants-effects';

self.onmessage = async (event) => {
  const { id, file, options } = event.data;
  try {
    self.postMessage({ type: 'progress', id, fraction: 0.3, message: `Streaming ${file.name}…` });
    const result = await analyzeVariantEffects(file, {
      impactFilter: options?.impactFilter || 'ALL',
      geneQuery: options?.geneQuery || '',
      passOnly: Boolean(options?.passOnly),
      pickWorst: options?.pickWorst !== false,
    });
    self.postMessage({ type: 'done', id, result });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  }
};
