import { analyzePeriapicalCbct } from './core/periapicalCbct.js';

globalThis.onmessage = (event) => {
  const { t1Vol, t2Vol, seedRasMm, t2SeedRasMm, options } = event.data || {};
  try {
    const result = analyzePeriapicalCbct(t1Vol, seedRasMm, {
      ...options,
      t2Vol: t2Vol || null,
      t2SeedRasMm: t2SeedRasMm || null,
      onProgress: (pct, message) => {
        globalThis.postMessage({ type: 'progress', pct, message });
      },
    });
    const transfer = [result.t1.mask.buffer];
    if (result.t2?.mask) transfer.push(result.t2.mask.buffer);
    globalThis.postMessage({ type: 'done', result }, transfer);
  } catch (err) {
    globalThis.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
