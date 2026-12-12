import { parseRegionString, parseTrackFile } from '@neurodesk/genomics-core/intervals';

self.onmessage = async (event) => {
  const { id, files, options } = event.data;
  try {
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
      const chrom = chromBounds.has(parsedReg.chrom) ? parsedReg.chrom : chroms[0];
      const maxEnd = chromBounds.get(chrom) || 1000;
      if (parsedReg.chrom !== chrom) {
        warnings.push(`Contig "${parsedReg.chrom}" was not found; showing "${chrom}" instead.`);
      }
      region = {
        chrom,
        start: parsedReg.start !== null ? Math.min(parsedReg.start, Math.max(0, maxEnd - 1)) : 0,
        end: parsedReg.end !== null ? Math.min(Math.max(parsedReg.end, (parsedReg.start ?? 0) + 1), maxEnd) : maxEnd,
      };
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
