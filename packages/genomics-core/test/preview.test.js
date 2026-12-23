import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'fflate';
import { parseAb1 } from '../src/ab1.js';
import { MAX_GENBANK_BYTES, parseSequenceRecord } from '../src/genbank.js';
import { parseBamHeader, parseBigWigHeader, parseVcfContigLengths } from '../src/indexed.js';
import { parseGff3, parseTrackFile, resolveGenomeRegion } from '../src/intervals.js';
import { GenomicsLimitError, readBoundedText } from '../src/io.js';
import { analyzeMsaText, previewMsaFile } from '../src/msa.js';
import { analyzeTree, parseNewick } from '../src/newick.js';
import {
  MAX_VIEWER_PREVIEW_BYTES,
  buildInputPreview,
  buildViewerPreview,
  createInputPreviewController,
  previewDelimitedFile,
  renderAb1PreviewResult,
  renderGenbankPreviewResult,
  renderMsaPreviewResult,
  renderNewickPreviewResult,
  renderStagedFilesPreviewHtml,
  renderTracksPreviewResult,
} from '../src/preview.js';
import { renderDataTable, truncateAllele } from '../src/report.js';
import {
  generateSyntheticAb1,
  generateSyntheticFastq,
  generateSyntheticPlasmid,
  generateSyntheticVolcano,
} from '../src/fixtures.js';
import {
  generateSyntheticGenomeTracks,
  generateSyntheticIntervals,
  generateSyntheticMsa,
  generateSyntheticNewick,
  generateSyntheticPcrTemplate,
} from '../src/fixtures-wave2.js';
import {
  generateSyntheticBamCoverage,
  generateSyntheticIndexedTracks,
  generateSyntheticPafSynteny,
  generateSyntheticSingleCell,
  generateSyntheticSpatial,
  generateSyntheticVariantEffects,
} from '../src/fixtures-wave3.js';
import {
  generateSyntheticExpressionDe,
  generateSyntheticPlasmidVerify,
} from '../src/fixtures-wave4.js';

const PREVIEW_SRC_PATH = fileURLToPath(new URL('../src/preview.js', import.meta.url));

function makeFile(data, name, type = 'application/octet-stream') {
  return new File([data], name, { type });
}

function assertHintsWithinLimit(html) {
  const hints = [...html.matchAll(/<p class="nd-hint">([\s\S]*?)<\/p>/g)];
  assert.ok(hints.length >= 1, 'expected at least one .nd-hint paragraph');
  for (const match of hints) {
    const plain = match[1]
      .replace(/<[^>]+>/g, '')
      .replaceAll('&amp;', '&')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&quot;', '"')
      .replaceAll('&#39;', "'");
    assert.ok(plain.length <= 90, `hint exceeded 90 chars (${plain.length}): ${plain}`);
  }
}

test('preview.js static-import guard allows ONLY ./io.js and ./report.js', async () => {
  const src = await readFile(PREVIEW_SRC_PATH, 'utf8');
  const specifiers = [...src.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"];?/gm)].map((m) => m[1]);
  assert.deepEqual(specifiers.sort(), ['./io.js', './report.js']);
  assert.doesNotMatch(src, /\bimport\s*\(/, 'preview.js must not use dynamic import()');
});

test('renderDataTable wrapWords option and truncateAllele produce escaped tooltip cells', () => {
  const shortAllele = truncateAllele('ACGT', 28);
  assert.equal(shortAllele, 'ACGT');

  const longRef = 'ACGT'.repeat(750); // 3,000 bp
  const truncatedRef = truncateAllele(longRef, 28);
  assert.equal(typeof truncatedRef, 'object');
  assert.equal(truncatedRef.title, longRef);
  assert.match(truncatedRef.text, /^ACGTACGTACGTACGTACGTACGTACGT… \(3,000 bp\)$/);

  const longNote = 'Consequence<script>"quoted"</script>_annotation_exceeding_limit';
  const truncatedNote = truncateAllele(longNote, 20);
  assert.equal(typeof truncatedNote, 'object');
  assert.equal(truncatedNote.title, longNote);
  assert.match(truncatedNote.text, /\(63 chars\)$/);

  const wrappedHtml = renderDataTable(['REF', 'NOTE'], [[truncatedRef, truncatedNote]]);
  assert.match(wrappedHtml, /<table class="nd-data-table nd-wrap-words">/);
  assert.match(wrappedHtml, new RegExp(`title="${longRef}"`));
  assert.match(wrappedHtml, /title="Consequence&lt;script&gt;&quot;quoted&quot;&lt;\/script&gt;_annotation_exceeding_limit"/);

  const unwrappedHtml = renderDataTable(['A', 'B'], [['x', 'y']], { wrapWords: false });
  assert.match(unwrappedHtml, /<table class="nd-data-table">/);
  assert.doesNotMatch(unwrappedHtml, /nd-wrap-words/);
});

test('renderStagedFilesPreviewHtml renders nd-wrap-words table, extraCards, escaping, and <=90-char hint', () => {
  const f1 = makeFile('ACGT', 'sample_<1>.fastq.gz');
  const f2 = makeFile('chr1\t0\t10\n', 'targets.bed');
  const html = renderStagedFilesPreviewHtml([f1, f2], {
    actionLabel: 'Run FASTQ QC with an intentionally very long action button description for clamping',
    extraCards: [{ label: 'Mode', value: 'Paired' }],
  });

  assert.match(html, /<table class="nd-data-table nd-wrap-words">/);
  assert.match(html, /sample_&lt;1&gt;\.fastq\.gz/);
  assert.match(html, />FASTQ</);
  assert.match(html, />BED</);
  assert.match(html, />Paired</);
  assertHintsWithinLimit(html);

  const missingHtml = renderStagedFilesPreviewHtml([f1], {
    missingNote: 'Attach a reference sequence (.fasta or .gb) to map reads.',
  });
  assert.match(missingHtml, /Attach a reference sequence/);
  assertHintsWithinLimit(missingHtml);
});

test('buildInputPreview handles FASTQ head stats, gzipped streams, and bounded reads without scanning whole file', async () => {
  const fq = generateSyntheticFastq({ readCount: 40, readLength: 100 });
  const gzFile = makeFile(fq.gzipped, fq.name);
  const preview = await buildInputPreview([gzFile], { kind: 'fastq', actionLabel: 'Run FASTQ QC' });

  assert.equal(preview.format, 'FASTQ');
  assert.equal(preview.summary.sampledReads, 12);
  assert.equal(preview.summary.minLength, 100);
  assert.equal(preview.summary.maxLength, 100);
  assert.equal(preview.summary.phredHint, 'Phred+33');
  assert.match(preview.html, /<table class="nd-data-table nd-wrap-words">/);
  assert.match(preview.html, /Sampled GC/);
  assert.match(preview.html, /100 bp/);
  assertHintsWithinLimit(preview.html);

  // Bounded read check: simulate a 4 MB slice-only FASTQ file and verify only <= 64 KB is read.
  const oneRead = '@r0\n' + 'ACGT'.repeat(25) + '\n+\n' + 'I'.repeat(100) + '\n';
  const readBytes = new TextEncoder().encode(oneRead);
  const totalSize = 4 * 1024 * 1024;
  let bytesSliced = 0;
  const largeFakeFile = {
    name: 'huge-run.fastq',
    size: totalSize,
    slice(start, end) {
      const len = Math.max(0, Math.min(totalSize, end) - Math.max(0, start));
      bytesSliced += len;
      const chunk = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        chunk[i] = readBytes[(start + i) % readBytes.length];
      }
      return { arrayBuffer: async () => chunk.buffer };
    },
  };
  const largePreview = await buildInputPreview([largeFakeFile], { kind: 'fastq', actionLabel: 'Run FASTQ QC' });
  assert.equal(largePreview.summary.sampledReads, 12);
  assert.ok(bytesSliced <= 65536, `expected bounded head read <= 64 KiB, read ${bytesSliced} bytes`);
});

test('buildInputPreview handles VCF VEP annotations, >4000 header lines, long 3000 bp REF alleles, and wide tables', async () => {
  const vep = generateSyntheticVariantEffects();
  const vcfFile = makeFile(vep.vcfGz.bytes, vep.vcfGz.filename);
  const vcfPreview = await buildInputPreview([vcfFile], { kind: 'vcf', actionLabel: 'Annotate variants' });

  assert.equal(vcfPreview.summary.hasCsq, true);
  assert.equal(vcfPreview.summary.previewVariants, 12);
  assert.match(vcfPreview.html, /VEP \(CSQ\)/);
  assert.match(vcfPreview.html, />CHROM</);
  assertHintsWithinLimit(vcfPreview.html);

  // VCF with >4,000 header lines before #CHROM reports header scan stopped early instead of 0 sample(s).
  const bigHeaderLines = ['##fileformat=VCFv4.2'];
  for (let i = 0; i < 4050; i++) bigHeaderLines.push(`##contig=<ID=ctg${i},length=1000>`);
  bigHeaderLines.push('#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1\tS2');
  bigHeaderLines.push('ctg0\t10\t.\tA\tG\t50\tPASS\t.\tGT\t0/1\t0/0');
  const longHeaderVcf = await buildInputPreview([makeFile(`${bigHeaderLines.join('\n')}\n`, 'huge-header.vcf')], {
    kind: 'vcf',
    actionLabel: 'Inspect VCF',
  });
  assert.equal(longHeaderVcf.summary.stoppedAtHeaderLimit, true);
  assert.equal(longHeaderVcf.summary.sampleCount, null);
  assert.match(longHeaderVcf.primaryText, /header scan stopped early/);
  assert.doesNotMatch(longHeaderVcf.primaryText, /0 sample\(s\)/);
  assert.match(longHeaderVcf.html, /Preview scan stopped early in VCF header before #CHROM/);
  assert.match(longHeaderVcf.html, /<span class="nd-stat-label">Samples<\/span><span class="nd-stat-value">—<\/span>/);
  assertHintsWithinLimit(longHeaderVcf.html);

  // VCF with a 3,000 bp REF allele truncates display cleanly with title tooltip.
  const longRef = 'ACGT'.repeat(750);
  const svVcfText = `##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\nchr1\t100\tsv1\t${longRef}\tA\t99\tPASS\t.\n`;
  const svPreview = await buildInputPreview([makeFile(svVcfText, 'sv.vcf')], { kind: 'vcf' });
  assert.match(svPreview.html, /3,000 bp\)/);
  assert.match(svPreview.html, new RegExp(`title="${longRef}"`));
  assertHintsWithinLimit(svPreview.html);

  const wideHeaders = Array.from({ length: 16 }, (_, i) => `col_${i + 1}`);
  const wideRows = Array.from({ length: 15 }, (_, r) => wideHeaders.map((_, c) => (c === 0 ? `gene_${r}` : String(r * 10 + c))));
  const csvText = `${[wideHeaders.join(','), ...wideRows.map((r) => r.join(','))].join('\n')}\n`;
  const tablePreview = await buildInputPreview([makeFile(csvText, 'wide.csv')], {
    kind: 'table',
    actionLabel: 'Plot Volcano & MA',
  });

  assert.equal(tablePreview.format, 'CSV');
  assert.equal(tablePreview.summary.columns, 16);
  assert.equal(tablePreview.summary.hiddenCols, 4);
  assert.equal(tablePreview.summary.previewRows, 12);
  assert.match(tablePreview.html, /\(\+4 more\)/);
  assert.match(tablePreview.html, /class="nd-numeric"/);
  assertHintsWithinLimit(tablePreview.html);
});

test('previewDelimitedFile skips featureCounts # comments, aligns R-style shifted headers, and handles 512 KiB budget', async () => {
  const fcText = [
    '# Program:featureCounts v2.0.3; Command:"featureCounts -a genes.gtf -o counts.txt s1.bam s2.bam"',
    'Geneid\tChr\tStart\tEnd\tStrand\tLength\ts1.bam\ts2.bam',
    'GENE1\tchr1\t100\t500\t+\t400\t120\t240',
    'GENE2\tchr1\t900\t1400\t-\t500\t80\t95',
  ].join('\n') + '\n';
  const fcPreview = await previewDelimitedFile(makeFile(fcText, 'counts.txt'));
  assert.deepEqual(fcPreview.headers, ['Geneid', 'Chr', 'Start', 'End', 'Strand', 'Length', 's1.bam', 's2.bam']);
  assert.equal(fcPreview.rows.length, 2);
  assert.equal(fcPreview.rows[0][0], 'GENE1');
  assert.equal(fcPreview.rows[0][7], '240');

  // R-style matrix (row has headers.length + 1 columns) prepends Feature and keeps last column intact.
  const rText = [
    'Ctrl_1\tCtrl_2\tTreat_1\tTreat_2',
    'TP53\t12\t15\t42\t48',
    'BRCA1\t30\t28\t11\t9',
  ].join('\n') + '\n';
  const rPreview = await previewDelimitedFile(makeFile(rText, 'r_counts.tsv'));
  assert.deepEqual(rPreview.headers, ['Feature', 'Ctrl_1', 'Ctrl_2', 'Treat_1', 'Treat_2']);
  assert.equal(rPreview.totalCols, 5);
  assert.deepEqual(rPreview.rows[0], ['TP53', '12', '15', '42', '48']);

  // Oversized rows exceeding 512 KiB preview budget preserve already-parsed rows cleanly instead of throwing.
  const pad = 'X'.repeat(80_000);
  const bigLines = ['gene\tsample1\tnote'];
  for (let i = 0; i < 10; i++) bigLines.push(`G${i}\t${i * 10}\t${pad}`);
  const bigPreview = await previewDelimitedFile(makeFile(`${bigLines.join('\n')}\n`, 'wide-notes.tsv'), { maxRows: 12 });
  assert.ok(bigPreview, 'expected partial preview instead of null');
  assert.deepEqual(bigPreview.headers, ['gene', 'sample1', 'note']);
  assert.ok(bigPreview.rows.length >= 1, 'expected parsed rows before 512 KiB budget cap');
  assert.equal(bigPreview.hasMore, true);
});

test('FASTA preview computes exact 8,000 bp / 50.0% GC and labels >512 KiB contigs as sampled without Header unreadable', async () => {
  // 8,000 bp with exact 50% GC wrapped at 80 bp/line (100 lines)
  const chunk80 = 'ACGT'.repeat(20);
  const fasta8k = `>plasmid_8k synthetic circular\n${Array.from({ length: 100 }, () => chunk80).join('\n')}\n`;
  const f8k = makeFile(fasta8k, 'template_8k.fasta');

  const gb8k = await buildInputPreview([f8k], { kind: 'genbank', actionLabel: 'Check primers' });
  assert.equal(gb8k.summary.length, 8000);
  assert.equal(gb8k.summary.lengthSampled, false);
  assert.equal(gb8k.summary.gcPercent, 50);
  assert.match(gb8k.html, /8,000 bp/);
  assert.match(gb8k.html, /50\.0%/);
  assert.doesNotMatch(gb8k.html, /\(sampled\)/);
  assertHintsWithinLimit(gb8k.html);

  const reads8k = await buildInputPreview([f8k], { kind: 'reads-ref', actionLabel: 'Map reads' });
  assert.match(reads8k.html, /8,000 bp/);
  assert.match(reads8k.html, /50\.0%/);
  assert.doesNotMatch(reads8k.html, /\(sampled\)/);

  // >512 KiB single-contig FASTA wrapped at 100 bp/line (6,000 lines = 600,000 bp, 60% GC)
  const exact60 = 'GCGCGCATAT'.repeat(10); // 100 bp, 60% GC
  const bigFasta = `>chrBig large contig\n${Array.from({ length: 6000 }, () => exact60).join('\n')}\n`;
  const fBig = makeFile(bigFasta, 'chrBig.fasta');

  const trackBig = await buildInputPreview([fBig], { kind: 'tracks', actionLabel: 'Render tracks' });
  assert.doesNotMatch(trackBig.html, /Header unreadable/);
  assert.match(trackBig.html, /1 contig header\(s\) seen \(sampled\)/);
  assertHintsWithinLimit(trackBig.html);

  const gbBig = await buildInputPreview([fBig], { kind: 'genbank', actionLabel: 'Check primers' });
  assert.equal(gbBig.summary.lengthSampled, true);
  assert.match(gbBig.html, /≥ [\d,]+ bp \(sampled\)/);
  assert.match(gbBig.html, /60\.0% \(sampled\)/);
  assert.doesNotMatch(gbBig.html, /Header unreadable/);
  assertHintsWithinLimit(gbBig.html);

  const readsBig = await buildInputPreview([fBig], { kind: 'reads-ref', actionLabel: 'Map reads' });
  assert.match(readsBig.html, /≥ [\d,]+ bp \(sampled\)/);
  assert.match(readsBig.html, /60\.0% \(sampled\)/);
  assertHintsWithinLimit(readsBig.html);
});

test('cell-atlas combined TSV reports Genes × Sampled cells excluding metadata columns', async () => {
  const combinedTsv = [
    'barcode\tumap_1\tumap_2\tcluster\tCD3D\tMS4A1',
    'CELL_1\t1.2\t-0.5\tT_cell\t5\t0',
    'CELL_2\t-2.1\t0.8\tB_cell\t0\t9',
    'CELL_3\t1.5\t-0.3\tT_cell\t7\t1',
  ].join('\n') + '\n';
  const scCombined = await buildInputPreview([makeFile(combinedTsv, 'cells_combined.tsv')], {
    kind: 'singlecell',
    actionLabel: 'Explore cells',
  });
  assert.equal(scCombined.summary.geneColumns, 2);
  assert.equal(scCombined.summary.sampledCells, 3);
  assert.match(scCombined.html, /<span class="nd-stat-label">Genes × Sampled cells<\/span><span class="nd-stat-value">2 × 3<\/span>/);
  assertHintsWithinLimit(scCombined.html);

  const plainTsv = 'colA\tcolB\tcolC\n1\t2\t3\n4\t5\t6\n';
  const scPlain = await buildInputPreview([makeFile(plainTsv, 'notes.tsv')], { kind: 'singlecell' });
  assert.match(scPlain.html, /<span class="nd-stat-label">Sampled rows × cols<\/span><span class="nd-stat-value">2 × 3<\/span>/);
});

test('previewMsaFile skips pairwise identity cleanly and enforces maxDecompressedBytes on gzipped MSA', async () => {
  // 120 sequences × 2,000 columns: previewMsaFile skips O(n^2*L) identity and stays fast
  const rowSeq = 'ACGTACGTAC'.repeat(200); // 2,000 bp
  const lines = [];
  for (let i = 0; i < 120; i++) {
    lines.push(`>seq_${i}`);
    lines.push(rowSeq);
  }
  const bigMsaFile = makeFile(`${lines.join('\n')}\n`, 'large_120x2000.afa');
  const t0 = performance.now();
  const previewRes = await previewMsaFile(bigMsaFile);
  const elapsedMs = performance.now() - t0;

  assert.equal(previewRes.sequenceCount, 120);
  assert.equal(previewRes.columnCount, 2000);
  assert.equal(previewRes.identityComputed, false);
  assert.equal(previewRes.meanPairwiseIdentity, null);
  assert.deepEqual(previewRes.identityMatrix, { ids: [], values: [] });
  assert.ok(elapsedMs < 3000, `expected previewMsaFile to skip pairwise matrix quickly, took ${elapsedMs.toFixed(1)} ms`);

  // Full analyzeMsaText still computes pairwise identity by default
  const smallMsa = generateSyntheticMsa();
  const fullRes = analyzeMsaText(smallMsa.alignment.text);
  assert.equal(fullRes.identityComputed, true);
  assert.equal(typeof fullRes.meanPairwiseIdentity, 'number');
  assert.equal(fullRes.identityMatrix.ids.length, smallMsa.truth.sequenceCount);

  // Gzipped alignment expanding past 1 MiB throws GenomicsLimitError
  const hugeText = `>a\n${'A'.repeat(600_000)}\n>b\n${'A'.repeat(600_000)}\n`;
  const gzHuge = gzipSync(new TextEncoder().encode(hugeText));
  assert.ok(gzHuge.byteLength < 100_000, 'gzipped payload should be tiny while expanding > 1 MiB');
  await assert.rejects(
    () => previewMsaFile(makeFile(gzHuge, 'bomb.afa.gz')),
    (err) => err instanceof GenomicsLimitError,
  );
});

test('analyzeTree enforces maxDecompressedBytes across tree + metadata and enforces maxNodes', async () => {
  const nwk = generateSyntheticNewick();
  await assert.rejects(
    () => analyzeTree(makeFile(nwk.tree.text, nwk.tree.name), { maxNodes: 3 }),
    /exceeds 3 nodes/,
  );

  // Gzipped tree expanding past budget fails with GenomicsLimitError
  const leaves = Array.from({ length: 400 }, (_, i) => `taxon_${i}_padding_name:0.12345`);
  const largeTree = `(${leaves.join(',')});\n`;
  const gzTree = gzipSync(new TextEncoder().encode(largeTree));
  await assert.rejects(
    () => analyzeTree(makeFile(gzTree, 'large.nwk.gz'), { maxDecompressedBytes: 1024 }),
    (err) => err instanceof GenomicsLimitError,
  );

  // Combined tree + metadataFile shares the total maxDecompressedBytes budget
  const smallTree = '(A:0.1,B:0.2);';
  const bigMeta = `taxon\tclade\nA\t${'X'.repeat(2000)}\nB\t${'Y'.repeat(2000)}\n`;
  const gzMeta = gzipSync(new TextEncoder().encode(bigMeta));
  await assert.rejects(
    () => analyzeTree(makeFile(smallTree, 'small.nwk'), {
      metadataFile: makeFile(gzMeta, 'meta.tsv.gz'),
      maxDecompressedBytes: 512,
    }),
    (err) => err instanceof GenomicsLimitError,
  );
});

test('parseTrackFile enforces maxDecompressedBytes, parseGff3 preserves raw Parent splits, and resolveGenomeRegion handles fallbacks', async () => {
  const gffText = [
    '##gff-version 3',
    'chr1\tref\texon\t101\t200\t.\t+\t.\tID=e1;Parent=tx%2C1',
    'chr1\tref\texon\t301\t400\t.\t+\t.\tID=e2;Parent=tx1,tx2',
    'chr1\tref\texon\t501\t600\t.\t-\t.\tgene_id "G1"; transcript_id "T1";',
    'chr1\tref\tgene\t501\t600\t.\t-\t.\tgene_id "G1";',
  ].join('\n') + '\n';
  const parsedGff = parseGff3(gffText);
  assert.deepEqual(parsedGff.features[0].parents, ['tx,1']);
  assert.equal(parsedGff.features[0].parent, 'tx,1');
  assert.deepEqual(parsedGff.features[1].parents, ['tx1', 'tx2']);
  assert.deepEqual(parsedGff.features[2].parents, ['T1']);
  assert.deepEqual(parsedGff.features[3].parents, ['G1']);

  const bigBed = Array.from({ length: 5000 }, (_, i) => `chr1\t${i * 10}\t${i * 10 + 5}\tpeak_${i}`).join('\n') + '\n';
  const gzBed = gzipSync(new TextEncoder().encode(bigBed));
  await assert.rejects(
    () => parseTrackFile(makeFile(gzBed, 'big.bed.gz'), { maxDecompressedBytes: 2048 }),
    (err) => err instanceof GenomicsLimitError,
  );

  const boundsMap = new Map([['chr1', 10_000], ['chr2', 20_000]]);
  const unknownRes = resolveGenomeRegion(boundsMap, ['chr1', 'chr2'], 'chr99:1-500');
  assert.deepEqual(unknownRes.region, { chrom: 'chr1', start: 0, end: 10_000 });
  assert.equal(unknownRes.warnings.length, 1);
  assert.match(unknownRes.warnings[0], /Contig "chr99" was not found; showing full "chr1" \(1-10,000\)\./);

  const strippedRes = resolveGenomeRegion({ chr1: 10_000 }, ['chr1'], '1:100-500');
  assert.deepEqual(strippedRes.region, { chrom: 'chr1', start: 99, end: 500 });
  assert.deepEqual(strippedRes.warnings, []);

  const beyondRes = resolveGenomeRegion({ chr1: 5000 }, ['chr1'], 'chr1:6000-7000');
  assert.deepEqual(beyondRes.region, { chrom: 'chr1', start: 5999, end: 7000 });
  assert.match(beyondRes.warnings[0], /lies beyond observed contig end/);

  const defaultSpanRes = resolveGenomeRegion({ chr1: 500_000 }, ['chr1'], '', { defaultMaxSpan: 250_000 });
  assert.deepEqual(defaultSpanRes.region, { chrom: 'chr1', start: 0, end: 250_000 });
});

test('buildInputPreview handles counts-design, spatial, intervals, paf, reads-ref, genbank, tracks, bam, singlecell, ab1, newick, msa, and corrupt fallbacks', async () => {
  const de = generateSyntheticExpressionDe();
  const countsPreview = await buildInputPreview(
    [makeFile(de.counts.text, de.counts.filename)],
    {
      kind: 'counts-design',
      secondaryFiles: [makeFile(de.design.text, de.design.filename)],
      actionLabel: 'Run DE analysis',
    },
  );
  assert.equal(countsPreview.summary.hasCounts, true);
  assert.equal(countsPreview.summary.hasDesign, true);
  assert.match(countsPreview.html, /Counts Matrix Preview/);
  assert.match(countsPreview.html, /Design \/ Metadata Preview/);
  assertHintsWithinLimit(countsPreview.html);

  const sp = generateSyntheticSpatial();
  const spatialPreview = await buildInputPreview(
    [makeFile(sp.coords.text, sp.coords.filename)],
    {
      kind: 'spatial',
      secondaryFiles: [makeFile(sp.counts.text, sp.counts.filename)],
      actionLabel: 'Analyze spatial',
    },
  );
  assert.ok(spatialPreview.summary.coordCols >= 3);
  assert.ok(spatialPreview.summary.exprCols >= 2);
  assert.match(spatialPreview.html, /Spot Coordinates Preview/);
  assertHintsWithinLimit(spatialPreview.html);

  const iv = generateSyntheticIntervals();
  const ivPreview = await buildInputPreview(
    [makeFile(iv.trackA.text, iv.trackA.name)],
    {
      kind: 'intervals',
      secondaryFiles: [makeFile('chr1\t250000\nchr2\t180000\n', 'genome.sizes')],
      actionLabel: 'Run operation',
    },
  );
  assert.match(ivPreview.html, /BED \+ Genome sizes/);
  assert.ok(ivPreview.summary.contigsSeen.includes('chr1'));
  assertHintsWithinLimit(ivPreview.html);

  const paf = generateSyntheticPafSynteny();
  const pafWith255 = `${paf.paf.text}qX\t5000\t0\t1200\t+\ttX\t5000\t0\t1200\t1100\t1200\t255\n`;
  const pafPreview = await buildInputPreview([makeFile(pafWith255, 'comp.paf')], {
    kind: 'paf',
    actionLabel: 'Plot synteny',
  });
  assert.equal(pafPreview.format, 'PAF');
  assert.match(pafPreview.html, />Unavailable</);
  assertHintsWithinLimit(pafPreview.html);

  const pv = generateSyntheticPlasmidVerify();
  const readsOnly = await buildInputPreview([makeFile(pv.reads.text, pv.reads.filename)], {
    kind: 'reads-ref',
    secondaryFiles: [],
    actionLabel: 'Map reads',
  });
  assert.match(readsOnly.html, /Attach a reference sequence/);
  assertHintsWithinLimit(readsOnly.html);

  const readsAndRef = await buildInputPreview([makeFile(pv.reads.text, pv.reads.filename)], {
    kind: 'reads-ref',
    secondaryFiles: [makeFile(pv.reference.text, pv.reference.filename)],
    actionLabel: 'Map reads',
    parsers: { parseSequenceRecord, maxGenbankBytes: MAX_GENBANK_BYTES },
  });
  assert.ok(readsAndRef.summary.referenceLength > 0);
  assert.match(readsAndRef.html, /Reference Features/);
  assertHintsWithinLimit(readsAndRef.html);

  const pcr = generateSyntheticPcrTemplate();
  const gbPreview = await buildInputPreview([makeFile(pcr.template.text, pcr.template.name)], {
    kind: 'genbank',
    extraCards: [{ label: 'Forward primer', value: pcr.forwardPrimer }],
    actionLabel: 'Simulate PCR',
    parsers: { parseSequenceRecord, maxGenbankBytes: MAX_GENBANK_BYTES },
  });
  assert.equal(gbPreview.summary.length, pcr.truth.templateLength);
  assert.match(gbPreview.html, new RegExp(pcr.forwardPrimer));
  assertHintsWithinLimit(gbPreview.html);

  const idx = generateSyntheticIndexedTracks();
  const bamCov = generateSyntheticBamCoverage();
  const gt = generateSyntheticGenomeTracks();
  const tracksPreview = await buildInputPreview(
    [
      makeFile(idx.bigwig.bytes, idx.bigwig.filename),
      makeFile(bamCov.bam.bytes, bamCov.bam.filename),
      makeFile(idx.vcfGz.bytes, idx.vcfGz.filename),
      makeFile(gt.bed.text, gt.bed.name),
    ],
    {
      kind: 'tracks',
      actionLabel: 'Load tracks',
      parsers: { parseBigWigHeader, parseBamHeader, parseVcfContigLengths },
    },
  );
  assert.equal(tracksPreview.summary.trackCount, 4);
  assert.match(tracksPreview.html, />BigWig</);
  assert.match(tracksPreview.html, />BAM</);
  assert.match(tracksPreview.html, />Tabix VCF</);
  assert.match(tracksPreview.html, />BED</);
  assert.match(tracksPreview.html, /Header Contigs/);
  assertHintsWithinLimit(tracksPreview.html);

  const bamPreview = await buildInputPreview(
    [makeFile(bamCov.bam.bytes, bamCov.bam.filename), makeFile(bamCov.bai.bytes, bamCov.bai.filename)],
    {
      kind: 'bam',
      secondaryFiles: [makeFile(bamCov.bed.text, bamCov.bed.filename)],
      actionLabel: 'Compute coverage',
      parsers: { parseBamHeader },
    },
  );
  assert.ok(bamPreview.summary.contigCount >= 1);
  assert.equal(bamPreview.summary.hasIndex, true);
  assert.equal(bamPreview.summary.hasTargets, true);
  assert.match(bamPreview.html, /BAM Reference Contigs/);
  assert.match(bamPreview.html, /Target Intervals/);
  assertHintsWithinLimit(bamPreview.html);

  const sc = generateSyntheticSingleCell();
  const scPreview = await buildInputPreview(
    [
      makeFile(sc.matrixGz.bytes, sc.matrixGz.filename),
      makeFile(sc.barcodes.text, sc.barcodes.filename),
      makeFile(sc.features.text, sc.features.filename),
      makeFile(sc.embeddings.text, sc.embeddings.filename),
    ],
    { kind: 'singlecell', actionLabel: 'Analyze single-cell' },
  );
  assert.ok(scPreview.summary.nGenes > 0);
  assert.ok(scPreview.summary.nCells > 0);
  assert.ok(scPreview.summary.nnz > 0);
  assert.match(scPreview.html, /Genes × Cells/);
  assert.match(scPreview.html, /Sample Features/);
  assertHintsWithinLimit(scPreview.html);

  const ab1 = generateSyntheticAb1();
  const ab1Preview = await buildInputPreview([makeFile(ab1.bytes, ab1.name)], {
    kind: 'ab1',
    actionLabel: 'Analyze trace',
    parsers: { parseAb1 },
  });
  assert.equal(ab1Preview.format, 'AB1');
  assert.equal(ab1Preview.summary.baseCount, ab1.truth.length);

  // Auto-detection routes FASTQ without explicit kind
  const autoFastq = await buildInputPreview([makeFile(generateSyntheticFastq({ readCount: 5, readLength: 60 }).text, 'auto.fq')]);
  assert.equal(autoFastq.format, 'FASTQ');
  assert.equal(autoFastq.summary.sampledReads, 5);

  const nwk = generateSyntheticNewick();
  const nwkPreview = await buildInputPreview([makeFile(nwk.tree.text, nwk.tree.name)], {
    kind: 'newick',
    secondaryFiles: [makeFile(nwk.metadata.text, nwk.metadata.name)],
    actionLabel: 'Render tree',
    parsers: { parseNewick },
  });
  assert.equal(nwkPreview.summary.tipCount, nwk.truth.tipCount);
  assert.equal(nwkPreview.summary.hasMetadata, true);

  const msa = generateSyntheticMsa();
  const msaPreview = await buildInputPreview([makeFile(msa.alignment.text, msa.alignment.name)], {
    kind: 'msa',
    actionLabel: 'Analyze alignment',
  });
  assert.equal(msaPreview.summary.sampledSequences, msa.truth.sequenceCount);

  // Corrupt binary / malformed inputs must never throw and must fall back safely.
  const corruptBytes = new Uint8Array([0x00, 0xff, 0x01, 0x02, 0x00, 0xfe]);
  const badFastq = await buildInputPreview([makeFile('NOT_A_FASTQ\nACGT\n+\nIIII\n', 'corrupt.fastq')], { kind: 'fastq' });
  assert.equal(badFastq.summary.fallback, true);
  assert.match(badFastq.html, /corrupt\.fastq/);

  const badBin = await buildInputPreview([makeFile(corruptBytes, 'broken.bam')], {
    kind: 'bam',
    parsers: { parseBamHeader },
  });
  assert.equal(badBin.summary.fallback, true);
  assert.match(badBin.html, /broken\.bam/);
});

test('pure summary builders and decoupled buildViewerPreview support all 5 viewer types with byte caps', async () => {
  const plasmid = generateSyntheticPlasmid();
  const plasmidFile = makeFile(plasmid.text, plasmid.name);
  const pvPlasmid = await buildViewerPreview('plasmid-map', [plasmidFile], {
    parseViewer: async ([file], { signal, maxDecompressedBytes }) => {
      const text = await readBoundedText(file, { maxDecompressedBytes, signal });
      const record = parseSequenceRecord(text);
      return {
        viewerData: { kind: 'plasmid-map', record, orfs: [], restrictionSites: [] },
        ...renderGenbankPreviewResult(record, file, { actionLabel: 'Build plasmid map' }),
      };
    },
  });
  assert.equal(pvPlasmid.viewerData.record.name, plasmid.truth.name);
  assert.match(pvPlasmid.html, /Annotated Features/);
  assertHintsWithinLimit(pvPlasmid.html);

  const ab1 = generateSyntheticAb1();
  const ab1File = makeFile(ab1.bytes, ab1.name);
  const ab1Parsed = parseAb1(ab1.bytes.buffer.slice(ab1.bytes.byteOffset, ab1.bytes.byteOffset + ab1.bytes.byteLength));
  const ab1Summary = renderAb1PreviewResult(ab1Parsed, ab1File, makeFile(ab1.referenceFasta, 'ref.fasta'));
  assert.equal(ab1Summary.summary.baseCount, ab1.truth.length);
  assert.equal(ab1Summary.summary.hasReference, true);
  assertHintsWithinLimit(ab1Summary.html);

  const nwk = generateSyntheticNewick();
  const treeFile = makeFile(nwk.tree.text, nwk.tree.name);
  const metaFile = makeFile(nwk.metadata.text, nwk.metadata.name);
  const analyzedTree = await analyzeTree(treeFile, { metadataFile: metaFile, rooting: 'as-is' });
  const nwkFromAnalyze = renderNewickPreviewResult(analyzedTree, treeFile, null, metaFile);
  assert.equal(nwkFromAnalyze.summary.tipCount, nwk.truth.tipCount);
  assert.match(nwkFromAnalyze.html, /Sample Taxa/);
  assertHintsWithinLimit(nwkFromAnalyze.html);

  const msa = generateSyntheticMsa();
  const msaFile = makeFile(msa.alignment.text, msa.alignment.name);
  const msaRes = await previewMsaFile(msaFile);
  const msaSummary = renderMsaPreviewResult(msaRes, msaFile);
  assert.equal(msaSummary.summary.sequenceCount, msa.truth.sequenceCount);
  assert.equal(msaSummary.summary.identityComputed, false);
  assertHintsWithinLimit(msaSummary.html);

  const gt = generateSyntheticGenomeTracks();
  const gffFile = makeFile(gt.gff3.text, gt.gff3.name);
  const bedFile = makeFile(gt.bed.text, gt.bed.name);
  const tracks = [await parseTrackFile(gffFile), await parseTrackFile(bedFile)];
  const tracksSummary = renderTracksPreviewResult(tracks, [gffFile, bedFile], {
    region: { chrom: 'chr1', start: 99, end: 2000 },
    warnings: ['Contig "chrX" was not found; showing full "chr1" (1-5,000).'],
  });
  assert.equal(tracksSummary.summary.trackCount, 2);
  assert.match(tracksSummary.html, /chr1:100-2,000/);
  assertHintsWithinLimit(tracksSummary.html);

  // Without parseViewer, buildViewerPreview returns null.
  assert.equal(await buildViewerPreview('plasmid-map', [plasmidFile]), null);

  // Oversized file (> MAX_VIEWER_PREVIEW_BYTES) must return null without calling parseViewer.
  let called = false;
  const oversized = { name: 'big.gb', size: MAX_VIEWER_PREVIEW_BYTES + 1 };
  assert.equal(await buildViewerPreview('plasmid-map', [oversized], {
    parseViewer: async () => {
      called = true;
      return { ok: true };
    },
  }), null);
  assert.equal(called, false);
});

test('createInputPreviewController supports race guard, single-pass parseViewer, zero-I/O updateExtraCards, and reload after cancel', async () => {
  const updates = [];
  const controller = createInputPreviewController({
    onUpdate: (st) => updates.push(st),
  });

  assert.equal(controller.hasPreview(), false);

  const volcano = generateSyntheticVolcano({ geneCount: 30 });
  const plasmid = generateSyntheticPlasmid();

  // Slow file A whose stream resolves only when we release it
  let releaseSlow;
  let slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  let slowReads = 0;
  const slowFile = {
    name: 'slow.tsv',
    size: volcano.text.length,
    slice(start, end) {
      return {
        async arrayBuffer() {
          slowReads += 1;
          await slowGate;
          return new TextEncoder().encode(volcano.text.slice(start, end)).buffer;
        },
      };
    },
  };

  // Start load A: must synchronously emit loading state with staged HTML
  const pA = controller.load([slowFile], { kind: 'table', actionLabel: 'Plot Volcano & MA' });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].status, 'loading');
  assert.match(updates[0].html, /slow\.tsv/);
  assert.equal(controller.hasPreview(), true);

  // Supersede A with single-pass parseViewer load B on a read-counting mock file
  let plasmidReads = 0;
  const plasmidBytes = new TextEncoder().encode(plasmid.text);
  const trackedPlasmidFile = {
    name: plasmid.name,
    size: plasmidBytes.byteLength,
    slice(start, end) {
      return {
        async arrayBuffer() {
          plasmidReads += 1;
          return plasmidBytes.slice(start, end).buffer;
        },
      };
    },
  };

  const resB = await controller.load([trackedPlasmidFile], {
    kind: 'genbank',
    actionLabel: 'Build plasmid map',
    extraCards: [{ label: 'Forward primer', value: 'ACGTACGT' }],
    parseViewer: async ([file], { signal, maxDecompressedBytes }) => {
      const text = await readBoundedText(file, { maxDecompressedBytes, signal });
      const record = parseSequenceRecord(text);
      return {
        viewerData: { kind: 'plasmid-map', record },
        ...renderGenbankPreviewResult(record, file, { actionLabel: 'Build plasmid map' }),
      };
    },
  });
  assert.equal(resB.status, 'ready');
  assert.equal(resB.viewerData.kind, 'plasmid-map');
  assert.equal(resB.viewerData.record.name, plasmid.truth.name);
  assert.equal(plasmidReads, 1, 'single-pass parseViewer must NOT invoke buildInputPreview for a second file read');
  assert.match(resB.html, /ACGTACGT/);

  // updateExtraCards updates cards synchronously with ZERO file I/O
  const updatesBeforeCardEdit = updates.length;
  controller.updateExtraCards([{ label: 'Forward primer', value: 'TTTTGGGG' }]);
  assert.equal(plasmidReads, 1, 'updateExtraCards must not re-read the file');
  assert.equal(updates.length, updatesBeforeCardEdit + 1);
  assert.match(controller.getState().html, /TTTTGGGG/);
  assert.doesNotMatch(controller.getState().html, /ACGTACGT/);

  // reload() when already ready is a no-op with ZERO file I/O
  const reloadReady = await controller.reload();
  assert.equal(reloadReady.status, 'ready');
  assert.equal(plasmidReads, 1);

  // Release slow load A — its stale result MUST NOT overwrite B
  releaseSlow();
  const resA = await pA;
  assert.equal(resA, null);
  assert.equal(controller.getState().viewerData.record.name, plasmid.truth.name);

  // suppress() hides preview, marks suppressed = true, and blocks reload()
  controller.suppress();
  assert.equal(controller.hasPreview(), false);
  assert.equal(controller.getState().suppressed, true);
  assert.equal(controller.getState().html, '');
  assert.equal(await controller.reload(), null);

  // Start a new load C, cancel() mid-load, then reload() to resume to ready
  slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  const readsBeforeC = slowReads;
  const pC = controller.load([slowFile], { kind: 'table', actionLabel: 'Plot Volcano & MA' });
  assert.equal(controller.getState().status, 'loading');
  assert.equal(controller.getState().suppressed, false);
  assert.equal(controller.hasPreview(), true);

  controller.cancel();
  releaseSlow();
  assert.equal(await pC, null);
  assert.equal(controller.hasPreview(), true);
  assert.equal(controller.getState().status, 'loading');
  assert.match(controller.getState().html, /slow\.tsv/);

  // reload() resumes the cancelled loading preview and completes to ready
  slowGate = Promise.resolve();
  const reloaded = await controller.reload();
  assert.equal(reloaded.status, 'ready');
  assert.ok(slowReads > readsBeforeC);
  assert.match(reloaded.html, /Table Preview/);

  // clear() resets preview, lastLoadArgs, and suppressed = false
  controller.clear();
  assert.equal(controller.hasPreview(), false);
  assert.equal(controller.getState().suppressed, false);
  assert.equal(await controller.reload(), null);

  // Empty load([]) resets to idle and notifies onUpdate
  const beforeEmpty = updates.length;
  const emptyRes = await controller.load([]);
  assert.equal(emptyRes, null);
  assert.equal(updates.length, beforeEmpty + 1);
  assert.equal(updates[updates.length - 1].status, 'idle');
});
