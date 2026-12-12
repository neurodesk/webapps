import { parseRegionString, parseTrackFile } from '@neurodesk/genomics-core/intervals';

const MAX_TRACK_FILES = 12;

self.onmessage = async (event) => {
  const { id, files, options } = event.data;
  try {
    if (!files?.length) throw new Error('Load at least one track file.');
    if (files.length > MAX_TRACK_FILES) {
      throw new Error(`Too many track files (${files.length}); maximum is ${MAX_TRACK_FILES}.`);
    }
    const tracks = [];
    const warnings = [];
    const chromBounds = new Map();

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      self.postMessage({ type: 'progress', id, fraction: i / Math.max(1, files.length), message: `Parsing ${file.name}…` });
      const parsed = await parseTrackFile(file);
      tracks.push(parsed);
      warnings.push(...(parsed.warnings || []));
      for (const [chrom, bound] of Object.entries(parsed.chromBounds || {})) {
        if (!chromBounds.has(chrom) || bound > chromBounds.get(chrom)) {
          chromBounds.set(chrom, bound);
        }
      }
    }

    const chroms = [...chromBounds.keys()];
    if (!chroms.length) throw new Error('No valid genomic features or contigs were found in the loaded files.');

    let region = null;
    if (options?.region) {
      const parsedReg = parseRegionString(options.region);
      if (!chromBounds.has(parsedReg.chrom)) {
        const fallback = chroms[0];
        const maxEnd = chromBounds.get(fallback) || 1000;
        warnings.push(`Contig "${parsedReg.chrom}" was not found; showing full "${fallback}" (1-${maxEnd.toLocaleString()}).`);
        region = { chrom: fallback, start: 0, end: maxEnd };
      } else {
        const chrom = parsedReg.chrom;
        const maxEnd = chromBounds.get(chrom) || 1000;
        const start = parsedReg.start !== null ? parsedReg.start : 0;
        const end = parsedReg.end !== null ? parsedReg.end : maxEnd;
        if (start >= maxEnd) {
          warnings.push(`Requested region ${chrom}:${(start + 1).toLocaleString()}-${end.toLocaleString()} lies beyond observed contig end (${maxEnd.toLocaleString()} bp).`);
        }
        region = { chrom, start, end };
      }
    } else {
      const chrom = chroms[0];
      region = { chrom, start: 0, end: chromBounds.get(chrom) || 1000 };
    }

    self.postMessage({
      type: 'done',
      id,
      result: {
        tracks,
        chroms,
        chromBounds: Object.fromEntries(chromBounds),
        region,
        warnings,
      },
    });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  }
};
