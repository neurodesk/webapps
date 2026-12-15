import { analyzeCbctQa } from './core/cbctQa.js';

globalThis.onmessage = (event) => {
  const { vol, protocol, options } = event.data || {};
  try {
    const result = analyzeCbctQa(vol, protocol, {
      ...options,
      onProgress: (pct, message) => {
        globalThis.postMessage({ type: 'progress', pct, message });
      },
    });
    globalThis.postMessage({ type: 'done', result });
  } catch (err) {
    globalThis.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
