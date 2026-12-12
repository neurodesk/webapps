import { analyzeBamCoverage } from '@neurodesk/genomics-core/indexed';

function findCompanionBai(bamFile, baiFiles) {
  const lower = bamFile.name.toLowerCase();
  const exact = baiFiles.find((f) => f.name.toLowerCase() === `${lower}.bai`);
  if (exact) return exact;
  const stem = lower.replace(/\.bam$/i, '');
  const byStem = baiFiles.find((f) => f.name.toLowerCase() === `${stem}.bai`);
  return byStem || null;
}

self.onmessage = async (event) => {
  const { id, files, targetFile, options } = event.data;
  try {
    if (!files?.length) throw new Error('Load a .bam alignment file first.');
    const bamFile = files.find((f) => /\.bam$/i.test(f.name || ''));
    if (!bamFile) throw new Error('No .bam alignment file found in the selection.');
    const baiFiles = files.filter((f) => /\.bai$/i.test(f.name || ''));
    let baiFile = null;
    if (baiFiles.length > 0) {
      baiFile = findCompanionBai(bamFile, baiFiles);
      if (!baiFile) {
        throw new Error(`Index file "${baiFiles[0].name}" does not match BAM file "${bamFile.name}".`);
      }
    }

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
