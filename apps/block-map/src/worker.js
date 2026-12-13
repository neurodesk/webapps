import { analyzePafSynteny } from '@neurodesk/genomics-core/synteny';

self.onmessage = async (event) => {
  const { id, file, options } = event.data;
  try {
    self.postMessage({ type: 'progress', id, fraction: 0.3, message: `Parsing ${file.name}…` });
    const result = await analyzePafSynteny(file, {
      minMapq: Number(options?.minMapq) || 0,
      minBlockLen: Number(options?.minBlockLen) || 1000,
      primaryOnly: Boolean(options?.primaryOnly),
    });
    self.postMessage({ type: 'done', id, result });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  }
};
