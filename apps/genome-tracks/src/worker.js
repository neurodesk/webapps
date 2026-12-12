import { parseRegionString, parseTrackFile } from '@neurodesk/genomics-core/intervals';
import {
  parseBaiIndex,
  parseBamHeader,
  parseBigWigHeader,
  parseTabixIndex,
  queryBamRegion,
  queryBigWig,
  queryTabixVcf,
} from '@neurodesk/genomics-core/indexed';

const MAX_TRACK_FILES = 12;

function isBigWigName(name) {
  return /\.(?:bw|bigwig)$/i.test(name || '');
}
function isBamName(name) {
  return /\.bam$/i.test(name || '');
}
function isBaiName(name) {
  return /\.bai$/i.test(name || '');
}
function isTbiName(name) {
  return /\.tbi$/i.test(name || '');
}
function isVcfGzName(name) {
  return /\.vcf\.gz$/i.test(name || '');
}

function findCompanion(dataFile, indexFiles, suffix) {
  const exact = indexFiles.find((f) => f.name.toLowerCase() === `${dataFile.name.toLowerCase()}.${suffix}`);
  if (exact) return exact;
  const stem = dataFile.name.replace(/\.[^.]+$/, '').toLowerCase();
  const byStem = indexFiles.find((f) => f.name.toLowerCase() === `${stem}.${suffix}`);
  if (byStem) return byStem;
  return indexFiles.length === 1 ? indexFiles[0] : null;
}

self.onmessage = async (event) => {
  const { id, files, options } = event.data;
  try {
    if (!files?.length) throw new Error('Load at least one track file.');
    if (files.length > MAX_TRACK_FILES) {
      throw new Error(`Too many track files (${files.length}); maximum is ${MAX_TRACK_FILES}.`);
    }

    const tbiFiles = files.filter((f) => isTbiName(f.name));
    const baiFiles = files.filter((f) => isBaiName(f.name));
    const primaryFiles = files.filter((f) => !isTbiName(f.name) && !isBaiName(f.name));
    if (!primaryFiles.length) {
      throw new Error('Load a track file (.bed, .gff3, .bedgraph, .bw, .vcf.gz, or .bam) alongside index files.');
    }

    const tracks = [];
    const pendingIndexed = [];
    const warnings = [];
    const chromBounds = new Map();

    function mergeBounds(boundsObj) {
      for (const [chrom, bound] of Object.entries(boundsObj || {})) {
        if (!chromBounds.has(chrom) || bound > chromBounds.get(chrom)) {
          chromBounds.set(chrom, bound);
        }
      }
    }

    // Pass 1: parse text tracks and inspect headers/indices of binary/indexed tracks
    for (let i = 0; i < primaryFiles.length; i++) {
      const file = primaryFiles[i];
      self.postMessage({ type: 'progress', id, fraction: (i / Math.max(1, primaryFiles.length)) * 0.55, message: `Inspecting ${file.name}…` });
      if (isBigWigName(file.name)) {
        const hdr = await parseBigWigHeader(file);
        mergeBounds(hdr.chromBounds);
        pendingIndexed.push({ kind: 'bigwig', file, header: hdr, slot: tracks.length });
        tracks.push(null);
      } else if (isVcfGzName(file.name)) {
        const tbiFile = findCompanion(file, tbiFiles, 'tbi');
        if (!tbiFile) {
          throw new Error(`Indexed VCF "${file.name}" requires its matching .tbi index file.`);
        }
        const tbi = await parseTabixIndex(tbiFile);
        for (const name of tbi.names) {
          if (!chromBounds.has(name)) chromBounds.set(name, 5000);
        }
        pendingIndexed.push({ kind: 'vcf', file, tbi, slot: tracks.length });
        tracks.push(null);
      } else if (isBamName(file.name)) {
        const hdr = await parseBamHeader(file);
        mergeBounds(hdr.chromBounds);
        const baiFile = findCompanion(file, baiFiles, 'bai');
        const bai = baiFile ? await parseBaiIndex(baiFile) : null;
        if (!bai) warnings.push(`No .bai index attached for ${file.name}; scanning BAM sequentially.`);
        pendingIndexed.push({ kind: 'bam', file, bai, header: hdr, slot: tracks.length });
        tracks.push(null);
      } else {
        const parsed = await parseTrackFile(file);
        tracks.push(parsed);
        warnings.push(...(parsed.warnings || []));
        mergeBounds(parsed.chromBounds);
      }
    }

    const chroms = [...chromBounds.keys()];
    if (!chroms.length) throw new Error('No valid genomic features or contigs were found in the loaded files.');

    let region = null;
    if (options?.region) {
      const parsedReg = parseRegionString(options.region);
      if (!chromBounds.has(parsedReg.chrom)) {
        const fallback = chroms[0];
        const maxEnd = chromBounds.get(fallback) || 5000;
        warnings.push(`Contig "${parsedReg.chrom}" was not found; showing full "${fallback}" (1-${maxEnd.toLocaleString()}).`);
        region = { chrom: fallback, start: 0, end: maxEnd };
      } else {
        const chrom = parsedReg.chrom;
        const maxEnd = chromBounds.get(chrom) || 5000;
        const start = parsedReg.start !== null ? parsedReg.start : 0;
        const end = parsedReg.end !== null ? parsedReg.end : maxEnd;
        if (start >= maxEnd) {
          warnings.push(`Requested region ${chrom}:${(start + 1).toLocaleString()}-${end.toLocaleString()} lies beyond observed contig end (${maxEnd.toLocaleString()} bp).`);
        }
        region = { chrom, start, end };
      }
    } else {
      const chrom = chroms[0];
      const maxEnd = chromBounds.get(chrom) || 5000;
      region = { chrom, start: 0, end: Math.min(maxEnd, pendingIndexed.length ? 250_000 : maxEnd) };
    }

    // Pass 2: random-access File.slice() queries for indexed binary tracks over the resolved region
    for (let i = 0; i < pendingIndexed.length; i++) {
      const item = pendingIndexed[i];
      self.postMessage({
        type: 'progress',
        id,
        fraction: 0.55 + ((i + 1) / Math.max(1, pendingIndexed.length)) * 0.4,
        message: `Querying ${item.file.name} (${region.chrom}:${region.start + 1}-${region.end})…`,
      });
      if (item.kind === 'bigwig') {
        const q = await queryBigWig(item.file, { ...region, header: item.header });
        tracks[item.slot] = {
          name: item.file.name,
          format: 'bigwig',
          indexed: true,
          bins: q.intervals,
          bytesRead: q.bytesRead,
          chromBounds: item.header.chromBounds,
        };
      } else if (item.kind === 'vcf') {
        const q = await queryTabixVcf(item.file, item.tbi, region);
        tracks[item.slot] = {
          name: item.file.name,
          format: 'vcf',
          indexed: true,
          variants: q.variants,
          bytesRead: q.bytesRead,
        };
      } else if (item.kind === 'bam') {
        const q = await queryBamRegion(item.file, item.bai, region);
        tracks[item.slot] = {
          name: item.file.name,
          format: 'bam',
          indexed: Boolean(item.bai),
          reads: q.reads,
          bytesRead: q.bytesRead,
          chromBounds: item.header.chromBounds,
        };
      }
    }

    self.postMessage({
      type: 'done',
      id,
      result: {
        tracks,
        chroms,
        chromBounds: Object.fromEntries(chromBounds),
        region,
        hasIndexedTracks: pendingIndexed.length > 0,
        warnings,
      },
    });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  }
};
