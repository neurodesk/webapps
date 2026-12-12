import { analyzeBamCoverage } from '@neurodesk/genomics-core/indexed';

self.onmessage = async (event) => {
  const { id, files, targetFile, options } = event.data;
  try {
    if (!files?.length) throw new Error('Load a .bam alignment file first.');
    const bamFile = files.find((f) => /\.bam$/i.test(f.name || ''));
    if (!bamFile) throw new Error('No .bam alignment file found in the selection.');
    const baiFile = files.find((f) => /\.bai$/i.test(f.name || '')) || null;

    self.postMessage({ type: 'progress', id, fraction: 0.25, message: `Decoding ${bamFile.name}…` });
    const result = await analyzeBamCoverage(bamFile, {
      baiSource: baiFile,
      bedSource: targetFile || null,
      minMapq: Number(options?.minMapq) || 0,
      targetDepth: Number(options?.targetDepth) || 20,
      excludeFlags: options?.excludeDups === false ? 0x304 : 0x704,
    });
    self.postMessage({ type: 'done', id, result });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  }
};
