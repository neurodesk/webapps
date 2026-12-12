import { parseRegionString, parseTrackFile } from '@neurodesk/genomics-core/intervals';
import { streamLines } from '@neurodesk/genomics-core/io';
import {
  parseBaiIndex,
  parseBamHeader,
  parseBigWigHeader,
  parseTabixIndex,
  parseVcfContigLengths,
  queryBamRegion,
  queryBigWig,
  queryTabixVcf,
  sameChromName,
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
function isPlainVcfName(name) {
  return /\.vcf$/i.test(name || '');
}

/**
 * Strictly match an index file to its companion data file (`foo.bam.bai` / `foo.bai`,
 * `foo.vcf.gz.tbi` / `foo.tbi`) without guessing across unrelated files.
 */
function findCompanion(dataFile, indexFiles, suffix) {
  const lower = dataFile.name.toLowerCase();
  const exact = indexFiles.find((f) => f.name.toLowerCase() === `${lower}.${suffix}`);
  if (exact) return exact;
  const stem = lower.replace(/\.(?:gz|bgz)$/i, '').replace(/\.[^.]+$/, '');
  const byStem = indexFiles.find((f) => f.name.toLowerCase() === `${stem}.${suffix}`);
  return byStem || null;
}

async function parsePlainVcfTrack(file, { maxVariants = 50_000 } = {}) {
  const variants = [];
  const chromBounds = Object.create(null);
  const warnings = [];
  let truncated = false;

  for await (const line of streamLines(file)) {
    if (!line) continue;
    if (line.startsWith('##contig=<')) {
      const idM = line.match(/ID=([^,>]+)/);
      const lenM = line.match(/length=(\d+)/);
      if (idM && lenM) {
        const len = Number.parseInt(lenM[1], 10);
        if (Number.isFinite(len) && len > 0) chromBounds[idM[1]] = Math.max(chromBounds[idM[1]] || 0, len);
      }
      continue;
    }
    if (line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length < 5) continue;
    const chrom = cols[0];
    const pos1 = Number.parseInt(cols[1], 10);
    if (!chrom || !Number.isFinite(pos1) || pos1 < 1) continue;
    const start = pos1 - 1;
    const ref = cols[3] || '';
    const alt = cols[4] || '';
    let end = start + Math.max(1, ref.length);
    const info = cols[7] || '';
    const endMatch = info.match(/(?:^|;)END=(\d+)(?:$|;)/);
    if (endMatch) {
      const parsedEnd = Number.parseInt(endMatch[1], 10);
      if (Number.isFinite(parsedEnd) && parsedEnd > start) end = Math.max(end, parsedEnd);
    }
    chromBounds[chrom] = Math.max(chromBounds[chrom] || 0, end);
    if (variants.length >= maxVariants) {
      truncated = true;
      continue;
    }
    variants.push({
      chrom,
      start,
      end,
      pos: pos1,
      id: cols[2] === '.' ? `${chrom}:${pos1}` : cols[2],
      name: cols[2] === '.' ? `${ref}>${alt}` : cols[2],
      ref,
      alt,
      qual: cols[5] === '.' ? null : Number(cols[5]),
      filter: cols[6] || '.',
      info,
    });
  }
  if (truncated) {
    warnings.push(`${file.name} exceeded ${maxVariants.toLocaleString()} variants; display capped. Attach a bgzipped .vcf.gz + .tbi for full random access.`);
  }
  return {
    name: file.name,
    format: 'vcf',
    indexed: false,
    variants,
    chromBounds,
    warnings,
  };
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
      throw new Error('Load a track file (.bed, .gff3, .bedgraph, .bw, .vcf/.vcf.gz, or .bam) alongside index files.');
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
          warnings.push(`No matching .tbi index attached for ${file.name}; parsed as plain VCF track.`);
          const parsed = await parsePlainVcfTrack(file);
          tracks.push(parsed);
          warnings.push(...parsed.warnings);
          mergeBounds(parsed.chromBounds);
        } else {
          const tbi = await parseTabixIndex(tbiFile);
          const vcfContigs = await parseVcfContigLengths(file);
          mergeBounds(vcfContigs);
          for (let r = 0; r < tbi.names.length; r++) {
            const name = tbi.names[r];
            const estBound = Math.max(5000, (tbi.refs[r]?.ioff?.length || 0) * 16_384);
            if (!chromBounds.has(name)) chromBounds.set(name, estBound);
          }
          pendingIndexed.push({ kind: 'vcf', file, tbi, slot: tracks.length });
          tracks.push(null);
        }
      } else if (isPlainVcfName(file.name)) {
        const parsed = await parsePlainVcfTrack(file);
        tracks.push(parsed);
        warnings.push(...parsed.warnings);
        mergeBounds(parsed.chromBounds);
      } else if (isBamName(file.name)) {
        const hdr = await parseBamHeader(file);
        mergeBounds(hdr.chromBounds);
        const baiFile = findCompanion(file, baiFiles, 'bai');
        const bai = baiFile ? await parseBaiIndex(baiFile) : null;
        if (!bai) warnings.push(`No matching .bai index attached for ${file.name}; scanning BAM sequentially.`);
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
      const matchedChrom = chromBounds.has(parsedReg.chrom)
        ? parsedReg.chrom
        : chroms.find((c) => sameChromName(c, parsedReg.chrom));
      if (!matchedChrom) {
        const fallback = chroms[0];
        const maxEnd = chromBounds.get(fallback) || 5000;
        warnings.push(`Contig "${parsedReg.chrom}" was not found; showing full "${fallback}" (1-${maxEnd.toLocaleString()}).`);
        region = { chrom: fallback, start: 0, end: maxEnd };
      } else {
        const chrom = matchedChrom;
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
        if (q.truncated) warnings.push(`${item.file.name} exceeded interval display cap in this window; zoom in for full detail.`);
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
        if (q.truncated) warnings.push(`${item.file.name} exceeded variant display cap in this window; zoom in for full detail.`);
        tracks[item.slot] = {
          name: item.file.name,
          format: 'vcf',
          indexed: true,
          variants: q.variants,
          bytesRead: q.bytesRead,
        };
      } else if (item.kind === 'bam') {
        const q = await queryBamRegion(item.file, item.bai, region);
        if (q.truncated) warnings.push(`${item.file.name} exceeded read display cap in this window; zoom in for full detail.`);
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
