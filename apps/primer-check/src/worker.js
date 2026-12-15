import { analyzePrimers } from '@neurodesk/genomics-core/primers';

self.onmessage = async (event) => {
  const { id, file, options } = event.data;
  try {
    self.postMessage({ type: 'progress', id, fraction: 0.3, message: `Checking primers against ${file.name}…` });
    const result = await analyzePrimers(file, options);
    self.postMessage({ type: 'done', id, result });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  }
};
