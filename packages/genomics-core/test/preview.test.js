import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'fflate';
import { parseAb1 } from '../src/ab1.js';
import { MAX_GENBANK_BYTES, parseSequenceRecord } from '../src/genbank.js';
import {
  buildBamAndBaiBytes,
  encodeBgzf,
  parseBamHeader,
  parseBigWigHeader,
  parseVcfContigLengths,
} from '../src/indexed.js';
import { parseGff3, parseTrackFile, resolveGenomeRegion } from '../src/intervals.js';
import { GenomicsLimitError, readBoundedText, streamLines } from '../src/io.js';
import { analyzeMsaText, previewMsaFile } from '../src/msa.js';
import { analyzeTree, parseNewick } from '../src/newick.js';
import {
  MAX_VIEWER_PREVIEW_BYTES,
  buildInputPreview,
  createInputPreviewController,
  previewDelimitedFile,
  renderAb1PreviewResult,
  renderGenbankPreviewResult,
  renderMsaPreviewResult,
  renderNewickPreviewResult,
  renderOversizedTreePreviewResult,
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

// The previewers stay decoupled from the format modules (parsers are injected),
// and each one is fetched only when a file of its kind is staged.
test('preview.js and its previewers import only io, report and each other, lazily by kind', async () => {
  const specifiers = (src, pattern) => [...src.matchAll(pattern)].map((m) => m[1]);
  const fromClause = /^(?:import|export)\b[^;'"]*?\bfrom\s+['"]([^'"]+)['"]/gm;
  const dynamicImport = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  const facade = await readFile(PREVIEW_SRC_PATH, 'utf8');
  for (const specifier of specifiers(facade, fromClause)) {
    assert.match(specifier, /^\.\/(?:report\.js|preview\/[a-z0-9-]+\.js)$/);
  }
  const lazy = specifiers(facade, dynamicImport);
  assert.ok(lazy.length > 0, 'previewers must load through dynamic import()');
  for (const specifier of lazy) assert.match(specifier, /^\.\/preview\/[a-z0-9-]+\.js$/);
  assert.equal(lazy.length, [...facade.matchAll(/\bimport\s*\(/g)].length, 'dynamic imports must use literal paths');

  const directory = new URL('../src/preview/', import.meta.url);
  for (const name of await readdir(directory)) {
    const src = await readFile(new URL(name, directory), 'utf8');
    assert.doesNotMatch(src, /\bimport\s*\(/, name + ' must not import further modules lazily');
    for (const specifier of specifiers(src, fromClause)) {
      assert.match(specifier, /^(?:\.\.\/(?:io|report)\.js|\.\/[a-z0-9-]+\.js)$/, name);
    }
  }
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

test('preview requires consistent R widths even beyond the displayed columns', async () => {
  const preview = (text) => previewDelimitedFile(makeFile(text, 'matrix.csv'), { maxCols: 2 });
  const mixed = await preview('gene,A,B\nG,1,2,extra\nH,3,4\n');
  assert.deepEqual(mixed.displayHeaders, ['gene', 'A']);
  assert.equal(mixed.totalCols, 3);
  const shifted = await preview('A,B,C\nG,1,2,3\nH,4,5,6\n');
  assert.deepEqual(shifted.displayHeaders, ['Feature', 'A']);
  assert.equal(shifted.totalCols, 4);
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

test('pure summary builders and controller parseViewer support all 5 viewer types with byte caps', async () => {
  const plasmid = generateSyntheticPlasmid();
  const plasmidFile = makeFile(plasmid.text, plasmid.name);
  const ctrl = createInputPreviewController();
  const pvPlasmid = await ctrl.load([plasmidFile], {
    kind: 'genbank',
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
  assert.match(nwkFromAnalyze.html, /Tip Metadata Preview/);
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

  // Oversized file (> MAX_VIEWER_PREVIEW_BYTES) skips parseViewer and falls back cleanly.
  let parseViewerCalled = false;
  const oversized = {
    name: 'big.gb',
    size: MAX_VIEWER_PREVIEW_BYTES + 1,
    slice() {
      return { arrayBuffer: async () => new TextEncoder().encode('LOCUS big_gb 5000000 bp DNA circular\n').buffer };
    },
  };
  const overRes = await ctrl.load([oversized], {
    kind: 'genbank',
    parseViewer: async () => {
      parseViewerCalled = true;
      return { viewerData: { ok: true } };
    },
  });
  assert.equal(parseViewerCalled, false);
  assert.equal(overRes.viewerData, null);
  assert.match(overRes.html, /big_gb/);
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

test('bounded gzip/BGZF prefix delivery yields full preview lines on highly compressible >1 MiB streams', async () => {
  // 1. Highly compressible gzipped VCF (~1.5 MiB uncompressed, < 30 KB compressed)
  const vcfHeader = '##fileformat=VCFv4.2\n##INFO=<ID=DP,Number=1,Type=Integer,Description="Depth">\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n';
  const vcfRow = 'chr1\t1000\trs12345\tA\tG\t99\tPASS\tDP=50;NOTE=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n';
  const bigVcfText = vcfHeader + vcfRow.repeat(18_000);
  const gzVcf = gzipSync(new TextEncoder().encode(bigVcfText), { mtime: 0 });
  assert.ok(gzVcf.byteLength < 50_000, `expected small compressed VCF, got ${gzVcf.byteLength}`);
  assert.ok(bigVcfText.length > 1024 * 1024);

  const vcfPreview = await buildInputPreview([makeFile(gzVcf, 'dense.vcf.gz')], { kind: 'vcf' });
  assert.equal(vcfPreview.summary.fallback, undefined);
  assert.equal(vcfPreview.summary.previewVariants, 12);
  assert.match(vcfPreview.html, /rs12345/);

  // Strict readBoundedText (default truncateAtLimit: false) still throws GenomicsLimitError
  await assert.rejects(
    () => readBoundedText(gzVcf, { maxDecompressedBytes: 512 * 1024 }),
    GenomicsLimitError,
  );

  // 2. Highly compressible gzipped FASTQ (> 1.2 MiB uncompressed)
  const fqRec = '@read_rep\n' + 'ACGT'.repeat(50) + '\n+\n' + 'I'.repeat(200) + '\n';
  const gzFq = gzipSync(new TextEncoder().encode(fqRec.repeat(3200)), { mtime: 0 });
  const fqPreview = await buildInputPreview([makeFile(gzFq, 'dense.fastq.gz')], { kind: 'fastq' });
  assert.equal(fqPreview.summary.sampledReads, 12);
  assert.equal(fqPreview.summary.minLength, 200);

  // 3. Highly compressible gzipped TSV (> 1.2 MiB uncompressed)
  const tsvHeader = 'gene\tlog2fc\tpval\tnote\n';
  const tsvRow = 'TP53\t2.5\t1e-8\t' + 'X'.repeat(120) + '\n';
  const gzTsv = gzipSync(new TextEncoder().encode(tsvHeader + tsvRow.repeat(10_000)), { mtime: 0 });
  const tsvPreview = await buildInputPreview([makeFile(gzTsv, 'dense.tsv.gz')], { kind: 'table' });
  assert.equal(tsvPreview.summary.previewRows, 12);
  assert.equal(tsvPreview.summary.columns, 4);

  // 4. BGZF stream with truncateAtLimit drops trailing incomplete line and calls onTruncated
  const bgzfPayload = 'row_0123456789\n'.repeat(10_000); // 150 KB
  const bgzfBytes = encodeBgzf(new TextEncoder().encode(bgzfPayload), { blockSize: 16_384 });
  let sawTruncated = false;
  const bgzfLines = [];
  for await (const line of streamLines(bgzfBytes, {
    maxDecompressedBytes: 40_005, // lands mid-line inside block 3
    truncateAtLimit: true,
    onTruncated: () => { sawTruncated = true; },
  })) {
    bgzfLines.push(line);
  }
  assert.equal(sawTruncated, true);
  assert.equal(bgzfLines.length, Math.floor(40_005 / 15));
  assert.ok(bgzfLines.every((l) => l === 'row_0123456789'), 'no partial trailing line may be yielded');
});

test('indexed preview budgets reject >512 KiB BAM headers cleanly and defer subsequent indexed files', async () => {
  // Synthetic BAM whose SAM header alone is ~620 KiB uncompressed
  const hugePg = `@PG\tID:test\tCL:${'A'.repeat(620 * 1024)}`;
  const { bamBytes: hugeBam } = buildBamAndBaiBytes([{ name: 'chr1', length: 5000 }], [], { pgLine: hugePg });
  const { bamBytes: smallBam } = buildBamAndBaiBytes([{ name: 'chr2', length: 3000 }], []);

  await assert.rejects(
    () => parseBamHeader(hugeBam, { maxDecompressedBytes: 512 * 1024, maxHeaderBytes: 512 * 1024 }),
    GenomicsLimitError,
  );

  // previewBam renders clean Large header summary instead of falling back to null
  const bamPrev = await buildInputPreview([makeFile(hugeBam, 'huge_hdr.bam')], {
    kind: 'bam',
    parsers: { parseBamHeader },
  });
  assert.equal(bamPrev.summary.headerTooLarge, true);
  assert.equal(bamPrev.summary.fallback, undefined);
  assert.match(bamPrev.html, /Large header \(inspect on Run\)/);
  assert.doesNotMatch(bamPrev.html, /Header unreadable/);

  // previewTracks marks oversized BAM and defers subsequent BAM within shared 512 KiB budget
  const tracksPrev = await buildInputPreview(
    [makeFile(hugeBam, 'huge_hdr.bam'), makeFile(smallBam, 'second.bam')],
    { kind: 'tracks', parsers: { parseBamHeader } },
  );
  assert.match(tracksPrev.html, /Large header \(inspect on Run\)/);
  assert.match(tracksPrev.html, /Header deferred \(preview budget\)/);
  assert.doesNotMatch(tracksPrev.html, /Header unreadable/);

  // BigWig & Tabix VCF header parsers report bytesRead / onBytesRead and enforce preview limits
  const idx = generateSyntheticIndexedTracks();
  const bwHdr = await parseBigWigHeader(idx.bigwig.bytes);
  assert.ok(bwHdr.bytesRead > 0);
  await assert.rejects(
    () => parseBigWigHeader(idx.bigwig.bytes, { maxChroms: 0 }),
    GenomicsLimitError,
  );
  let vcfBytesReported = -1;
  const vcfBounds = await parseVcfContigLengths(idx.vcfGz.bytes, {
    onBytesRead: (n) => { vcfBytesReported = n; },
  });
  assert.ok(vcfBytesReported > 0);
  assert.ok(Object.keys(vcfBounds).length >= 1);
  await assert.rejects(
    () => parseVcfContigLengths(idx.vcfGz.bytes, { maxContigs: 0 }),
    GenomicsLimitError,
  );
});

test('previewDelimitedFile preserves #CHROM GWAS headers under default and explicit skipHashComments while skipping featureCounts # lines', async () => {
  const gwasText = [
    '##source=plink2',
    '#CHROM\tPOS\tID\tP',
    '1\t100500\trs111\t1.2e-9',
    '2\t200500\trs222\t0.04',
  ].join('\n') + '\n';

  const defaultPrev = await buildInputPreview([makeFile(gwasText, 'gwas.tsv')], { kind: 'table' });
  assert.match(defaultPrev.html, /<th[^>]*>#CHROM<\/th>/);
  assert.match(defaultPrev.html, /rs111/);
  assert.equal(defaultPrev.summary.previewRows, 2);

  const explicitNoSkip = await buildInputPreview([makeFile(gwasText, 'gwas.tsv')], {
    kind: 'table',
    skipHashComments: false,
  });
  assert.match(explicitNoSkip.html, /<th[^>]*>#CHROM<\/th>/);
  assert.equal(explicitNoSkip.summary.previewRows, 2);

  // Leading # Program:featureCounts comment is still skipped by default
  const fcText = '# Program:featureCounts v2.0.3\nGeneid\ts1\ts2\nTP53\t10\t20\n';
  const fcPrev = await previewDelimitedFile(makeFile(fcText, 'counts.txt'));
  assert.deepEqual(fcPrev.headers, ['Geneid', 's1', 's2']);
  assert.equal(fcPrev.rows[0][0], 'TP53');
});

test('cell-atlas 6,000-gene combined TSV reports exact 6,000 × 3 and single genes.tsv previews as combined cell table', async () => {
  const geneCols = Array.from({ length: 6000 }, (_, i) => `G${i + 1}`);
  const header = ['barcode', 'umap_1', 'umap_2', 'cluster', ...geneCols].join('\t');
  const makeRow = (cellIdx) => [
    `CELL_${cellIdx}`,
    String(cellIdx),
    String(-cellIdx),
    `C${cellIdx % 2}`,
    ...Array.from({ length: 6000 }, (_, g) => (g % 200 === 0 ? '1' : '0')),
  ].join('\t');
  const wideTsv = `${header}\n${makeRow(1)}\n${makeRow(2)}\n${makeRow(3)}\n`;

  const scWide = await buildInputPreview([makeFile(wideTsv, 'atlas_6k.tsv')], { kind: 'singlecell' });
  assert.equal(scWide.summary.geneColumns, 6000);
  assert.equal(scWide.summary.sampledCells, 3);
  assert.equal(scWide.summary.totalColsTruncated, false);
  assert.match(scWide.html, />6,000 × 3</);
  assert.doesNotMatch(scWide.html, /4,092/);

  // Single combined table named genes.tsv must still preview as a combined cell table
  const genesNamedCombined = [
    'barcode\tumap_1\tumap_2\tcluster\tCD3D\tMS4A1',
    'C1\t0.5\t-0.2\tT\t5\t0',
    'C2\t-1.1\t0.9\tB\t0\t8',
  ].join('\n') + '\n';
  const scGenesNamed = await buildInputPreview([makeFile(genesNamedCombined, 'genes.tsv')], { kind: 'singlecell' });
  assert.equal(scGenesNamed.summary.geneColumns, 2);
  assert.equal(scGenesNamed.summary.sampledCells, 2);
  assert.match(scGenesNamed.html, /Table Preview \(genes\.tsv\)/);
  assert.doesNotMatch(scGenesNamed.html, /Sample Features &amp; Barcodes/);
});

test('previewNewick enforces 5,000-node and 2 MiB byte fallback caps and renderOversizedTreePreviewResult builds clean summary', async () => {
  const tips = Array.from({ length: 5050 }, (_, i) => `t${i}:0.1`);
  const bigNewick = `(${tips.join(',')});\n`;
  const prev = await buildInputPreview([makeFile(bigNewick, 'huge.nwk')], {
    kind: 'newick',
    parsers: { parseNewick },
  });
  assert.equal(prev.summary.oversized, true);
  assert.match(prev.html, /Large tree \(&gt; 5,000 nodes\)/);
  assertHintsWithinLimit(prev.html);

  // Compressed tree with only 2 tips (3 nodes) whose decompressed text exceeds 2 MiB reports byte limit, not node limit
  const bigByteNewick = `(a_${'X'.repeat(1_200_000)}:0.1,b_${'Y'.repeat(1_200_000)}:0.2);\n`;
  const gzBigTree = makeFile(gzipSync(new TextEncoder().encode(bigByteNewick)), 'huge_compressed.nwk.gz');
  assert.ok(gzBigTree.size < MAX_VIEWER_PREVIEW_BYTES);
  const bytePrev = await buildInputPreview([gzBigTree], {
    kind: 'newick',
    parsers: { parseNewick },
  });
  assert.equal(bytePrev.summary.oversized, true);
  assert.match(bytePrev.html, /Large tree \(&gt; 2\.00 MB\)/);
  assert.doesNotMatch(bytePrev.html, /5,000 nodes/);
  assertHintsWithinLimit(bytePrev.html);

  const direct = renderOversizedTreePreviewResult(makeFile('()', 'big.nwk'), null, {
    reason: 'Large tree (> 5,000 nodes) — inspect on Run',
    actionLabel: 'Render tree',
  });
  assert.equal(direct.summary.oversized, true);
  assert.match(direct.html, /big\.nwk/);
});

test('createInputPreviewController preserves in-flight updateExtraCards and supports unsuppress: true', async () => {
  const updates = [];
  const controller = createInputPreviewController({ onUpdate: (st) => updates.push(st) });
  const tsv = 'gene\tval\nTP53\t10\nBRCA1\t20\n';
  let release;
  let gate = new Promise((resolve) => { release = resolve; });
  let sliceReads = 0;
  const deferredFile = {
    name: 'deferred.tsv',
    size: tsv.length,
    slice(start, end) {
      return {
        async arrayBuffer() {
          sliceReads += 1;
          await gate;
          return new TextEncoder().encode(tsv.slice(start, end)).buffer;
        },
      };
    },
  };

  // Call updateExtraCards WHILE load() is still awaiting
  const loadPromise = controller.load([deferredFile], {
    kind: 'table',
    extraCards: [{ label: 'Forward primer', value: 'AAAA' }],
  });
  assert.equal(controller.getState().status, 'loading');
  assert.match(controller.getState().html, /AAAA/);

  controller.updateExtraCards([{ label: 'Forward primer', value: 'CCCC' }]);
  assert.match(controller.getState().html, /CCCC/);
  assert.doesNotMatch(controller.getState().html, /AAAA/);

  release();
  const readyState = await loadPromise;
  assert.equal(readyState.status, 'ready');
  assert.match(readyState.html, /CCCC/, 'in-flight updateExtraCards must NOT be overwritten when load completes');
  assert.doesNotMatch(readyState.html, /AAAA/);

  // suppress() followed by updateExtraCards(..., { unsuppress: true }) restores preview with ZERO extra I/O
  const readsBeforeUnsuppress = sliceReads;
  controller.suppress();
  assert.equal(controller.getState().suppressed, true);
  assert.equal(controller.hasPreview(), false);

  controller.updateExtraCards([{ label: 'Forward primer', value: 'GGGG' }], { unsuppress: true });
  assert.equal(controller.getState().suppressed, false);
  assert.equal(controller.getState().status, 'ready');
  assert.equal(controller.hasPreview(), true);
  assert.equal(sliceReads, readsBeforeUnsuppress, 'unsuppress after ready must restore with zero file I/O');
  assert.match(controller.getState().html, /GGGG/);

  // suppress() while loading followed by updateExtraCards(..., { unsuppress: true }) reloads cleanly
  gate = new Promise((resolve) => { release = resolve; });
  const p2 = controller.load([deferredFile], { kind: 'table', extraCards: [{ label: 'P', value: 'OLD' }] });
  controller.suppress();
  release();
  await p2;

  gate = Promise.resolve();
  const updatesBeforeReload = updates.length;
  controller.updateExtraCards([{ label: 'P', value: 'FRESH' }], { unsuppress: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(updates.length > updatesBeforeReload);
  assert.equal(controller.getState().suppressed, false);
  assert.equal(controller.getState().status, 'ready');
  assert.match(controller.getState().html, /FRESH/);
});

test('Genome Tracks uses 1-based BED coordinates, GenBank header-only avoids 0 features, and multi-allelic truncateAllele uses chars', async () => {
  // 1. BED 0..100 displays as 1..100 in kind: 'tracks', while kind: 'intervals' preserves 0..100
  const bedFile = makeFile('chr1\t0\t100\tpeak1\n', 'peaks.bed');
  const tracksPrev = await buildInputPreview([bedFile], { kind: 'tracks' });
  assert.match(tracksPrev.html, /<td>chr1<\/td><td class="nd-numeric">1<\/td><td class="nd-numeric">100<\/td>/);

  const ivPrev = await buildInputPreview([bedFile], { kind: 'intervals' });
  assert.match(ivPrev.html, /<td>chr1<\/td><td class="nd-numeric">0<\/td><td class="nd-numeric">100<\/td>/);

  // 2. Large (>2 MiB) GenBank LOCUS fallback reports unknown feature count (not 0 features)
  const gbHead = 'LOCUS       large_vec              12000 bp    DNA     circular SYN 01-JAN-2026\nFEATURES             Location/Qualifiers\n';
  const bigGbFile = {
    name: 'large_vec.gb',
    size: MAX_VIEWER_PREVIEW_BYTES + 1024,
    slice(start, end) {
      const sliceStr = gbHead.slice(start, end);
      return { arrayBuffer: async () => new TextEncoder().encode(sliceStr).buffer };
    },
  };
  const gbPrev = await buildInputPreview([bigGbFile], { kind: 'genbank', parsers: { parseSequenceRecord } });
  assert.equal(gbPrev.summary.featureCount, null);
  assert.match(gbPrev.html, />— \(on Run\)</);
  assert.match(gbPrev.secondaryText, /Header only/);
  assert.doesNotMatch(gbPrev.secondaryText, /0 features/);

  const rrPrev = await buildInputPreview([], {
    kind: 'reads-ref',
    secondaryFiles: [bigGbFile],
    parsers: { parseSequenceRecord },
  });
  assert.equal(rrPrev.summary.featureCount, null);
  assert.match(rrPrev.html, />— \(on Run\)</);
  assert.match(rrPrev.secondaryText, /Header only/);
  assert.doesNotMatch(rrPrev.secondaryText, /0 features/);

  // 3. Multi-allelic and REF>ALT strings report chars, never bp
  const multiAlt = `${'A'.repeat(21)},${'C'.repeat(20)}`; // length 42
  const truncMulti = truncateAllele(multiAlt, 28);
  assert.equal(typeof truncMulti, 'object');
  assert.match(truncMulti.text, /\(42 chars\)$/);
  assert.doesNotMatch(truncMulti.text, /\bbp\)/);

  const composite = `${'A'.repeat(20)}>${'G'.repeat(20)}`; // length 41
  const truncComp = truncateAllele(composite, 28);
  assert.match(truncComp.text, /\(41 chars\)$/);
  assert.doesNotMatch(truncComp.text, /\bbp\)/);
});

test('indexed preview budgets share ref & gzip-VCF limits across files, signal VCF block exhaustion, and keep Cell Atlas partial bundles intact', async () => {
  // 1. GRCh38 decoy+HLA scale (3,366 refs) previews cleanly in both BAM and BGZF VCF,
  //    while a second BAM pushing the aggregate past the shared 5,000-ref budget hits the limit.
  const makeMultiRefBam = (prefix, count) => {
    const refs = Array.from({ length: count }, (_, i) => ({ name: `${prefix}_${i}`, length: 1000 }));
    const { bamBytes } = buildBamAndBaiBytes(refs, []);
    return makeFile(bamBytes, `${prefix}.bam`);
  };
  const bam1 = makeMultiRefBam('a', 3366);
  const bam2 = makeMultiRefBam('b', 2000);
  const twoBamPrev = await buildInputPreview([bam1, bam2], {
    kind: 'tracks',
    parsers: { parseBamHeader },
  });
  assert.match(twoBamPrev.html, /3366 @SQ contig\(s\)/);
  assert.match(twoBamPrev.html, /Large header \(inspect on Run\)/);

  const grch38VcfLines = [
    '##fileformat=VCFv4.2',
    ...Array.from({ length: 3366 }, (_, i) => `##contig=<ID=h${i},length=10000>`),
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    'h0\t10\t.\tA\tG\t50\tPASS\t.',
  ].join('\n') + '\n';
  const grch38VcfBgzf = encodeBgzf(new TextEncoder().encode(grch38VcfLines));
  const grch38VcfPrev = await buildInputPreview([makeFile(grch38VcfBgzf, 'grch38.vcf.gz')], {
    kind: 'tracks',
    parsers: { parseVcfContigLengths },
  });
  assert.match(grch38VcfPrev.html, /3366 contig\(s\) in header/);
  assert.doesNotMatch(grch38VcfPrev.html, /Large header/);

  // 2. Three non-BGZF gzip VCF files share the 512 KiB preview byte budget
  const bigVcfText = [
    '##fileformat=VCFv4.2',
    ...Array.from({ length: 400 }, (_, i) => `##INFO=<ID=F${i},Number=1,Type=String,Description="${'X'.repeat(600)}">`),
    '##contig=<ID=chr1,length=10000>',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    'chr1\t10\t.\tA\tG\t50\tPASS\t.',
  ].join('\n');
  const gzVcfBytes = gzipSync(new TextEncoder().encode(bigVcfText));
  const vcfFiles = [1, 2, 3, 4].map((i) => makeFile(gzVcfBytes, `plain_${i}.vcf.gz`));
  const fourVcfPrev = await buildInputPreview(vcfFiles, {
    kind: 'tracks',
    parsers: { parseVcfContigLengths },
  });
  assert.match(fourVcfPrev.html, /plain_3\.vcf\.gz<\/td><td>Tabix VCF<\/td><td class="nd-numeric">[^<]+<\/td><td>Preview head scanned<\/td>/);
  assert.match(fourVcfPrev.html, /plain_4\.vcf\.gz<\/td><td>Tabix VCF<\/td><td class="nd-numeric">[^<]+<\/td><td>Header deferred \(preview budget\)<\/td>/);

  // 3. BGZF VCF with >16 tiny blocks signals block exhaustion instead of exact partial count,
  //    while full-analysis parseVcfContigLengths default keeps maxContigs=Infinity.
  const enc = new TextEncoder();
  const blockParts = [encodeBgzf(enc.encode('##fileformat=VCFv4.2\n'))];
  for (let i = 0; i < 20; i++) {
    const lines = Array.from({ length: 20 }, (_, j) => `##contig=<ID=c${i}_${j},length=5000>`).join('\n') + '\n';
    blockParts.push(encodeBgzf(enc.encode(lines)));
  }
  blockParts.push(encodeBgzf(enc.encode('#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\nc0_0\t1\t.\tA\tG\t50\tPASS\t.\n')));
  const totalLen = blockParts.reduce((s, b) => s + b.byteLength, 0);
  const stitched = new Uint8Array(totalLen);
  let off = 0;
  for (const part of blockParts) {
    stitched.set(part, off);
    off += part.byteLength;
  }
  let truncatedFired = false;
  const partialBounds = await parseVcfContigLengths(stitched, {
    maxBlocks: 16,
    onTruncated: () => { truncatedFired = true; },
  });
  assert.equal(truncatedFired, true);
  assert.ok(Object.keys(partialBounds).length < 400);

  const fullBounds = await parseVcfContigLengths(stitched);
  assert.equal(Object.keys(fullBounds).length, 400);

  const bgzfPrev = await buildInputPreview([makeFile(stitched, 'many_blocks.vcf.gz')], {
    kind: 'tracks',
    parsers: { parseVcfContigLengths },
  });
  assert.match(bgzfPrev.html, /≥ \d+ contig\(s\) in header \(sampled\)/);

  // 4. Partial 10x Cell Atlas bundle (features.tsv + barcodes.tsv in either order) keeps feature names
  const featFile = makeFile('ENSG001\tTP53\nENSG002\tBRCA1\n', 'features.tsv');
  const bcFile = makeFile('AAAC-1\nAAAG-1\n', 'barcodes.tsv');
  const orderA = await buildInputPreview([featFile, bcFile], { kind: 'singlecell' });
  const orderB = await buildInputPreview([bcFile, featFile], { kind: 'singlecell' });
  assert.match(orderA.html, /Sample Features &amp; Barcodes/);
  assert.match(orderA.html, /TP53/);
  assert.match(orderA.html, /AAAC-1/);
  assert.match(orderB.html, /Sample Features &amp; Barcodes/);
  assert.match(orderB.html, /TP53/);
  assert.match(orderB.html, /AAAC-1/);

  // 5. Highly compressible short-header gzip VCFs charge actual decoded bytes against shared 512 KiB budget
  //    AND a complete header with #CHROM on line 500 + large variant is NOT falsely marked (sampled).
  const line500Vcf = [
    '##fileformat=VCFv4.2',
    ...Array.from({ length: 498 }, (_, i) => `##contig=<ID=c${i},length=10000>`),
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    ...Array.from({ length: 4000 }, (_, i) => `c0\t${i + 1}\t.\tA\tG\t50\tPASS\tNOTE=${'Z'.repeat(160)}`),
  ].join('\n');
  const line500Gz = gzipSync(enc.encode(line500Vcf));
  const shortHdrFiles = [1, 2, 3, 4, 5].map((i) => makeFile(line500Gz, `short_hdr_${i}.vcf.gz`));
  const shortHdrPrev = await buildInputPreview(shortHdrFiles, {
    kind: 'tracks',
    parsers: { parseVcfContigLengths },
  });
  // First file has complete header (#CHROM on line 500) -> exact 498 contigs, NOT sampled
  assert.match(shortHdrPrev.html, /short_hdr_1\.vcf\.gz<\/td><td>Tabix VCF<\/td><td class="nd-numeric">[^<]+<\/td><td>498 contig\(s\) in header<\/td>/);
  // Actual decompressed chunk bytes across the 5 files exhaust the shared 512 KiB budget so file 5 defers
  assert.match(shortHdrPrev.html, /short_hdr_5\.vcf\.gz<\/td><td>Tabix VCF<\/td><td class="nd-numeric">[^<]+<\/td><td>Header deferred \(preview budget\)<\/td>/);

  // 6. Default parseVcfContigLengths keeps full-analysis maxContigs=Infinity (>100,000 contigs succeeds)
  const manyContigLines = ['##fileformat=VCFv4.2'];
  for (let i = 0; i < 100_001; i++) manyContigLines.push(`##contig=<ID=k${i},length=9>`);
  manyContigLines.push('#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO');
  manyContigLines.push('k0\t1\t.\tA\tG\t50\tPASS\t.');
  const manyContigBgzf = encodeBgzf(enc.encode(`${manyContigLines.join('\n')}\n`));
  const bigContigs = await parseVcfContigLengths(manyContigBgzf);
  assert.equal(Object.keys(bigContigs).length, 100_001);

  // 7. Truncated gzip trailer error still charges decoded bytes in finally so subsequent files defer
  const badHeaderLines = [
    '##fileformat=VCFv4.2',
    ...Array.from({ length: 398 }, (_, i) => `##INFO=<ID=B${i},Number=1,Type=String,Description="${'Y'.repeat(1260)}">`),
  ].join('\n') + '\n';
  const padLen = Math.max(0, 524_288 - badHeaderLines.length - 2);
  const badPayload = `${badHeaderLines}#${'P'.repeat(padLen)}\n`.slice(0, 524_288);
  assert.equal(badPayload.length, 524_288);
  const fullBadGz = gzipSync(enc.encode(badPayload));
  const truncatedTrailerGz = fullBadGz.subarray(0, fullBadGz.byteLength - 4);
  const badPrev = await buildInputPreview(
    [makeFile(truncatedTrailerGz, 'bad_trailer.vcf.gz'), makeFile(line500Gz, 'after_bad.vcf.gz')],
    { kind: 'tracks', parsers: { parseVcfContigLengths } },
  );
  assert.match(badPrev.html, /bad_trailer\.vcf\.gz<\/td><td>Tabix VCF<\/td><td class="nd-numeric">[^<]+<\/td><td>Header unreadable<\/td>/);
  assert.match(badPrev.html, /after_bad\.vcf\.gz<\/td><td>Tabix VCF<\/td><td class="nd-numeric">[^<]+<\/td><td>Header deferred \(preview budget\)<\/td>/);

  // 8. Corrupt BGZF CRC in BAM and VCF charges inflated bytes BEFORE CRC throws
  const bamRaw = new Uint8Array(524_288);
  bamRaw[0] = 66; bamRaw[1] = 65; bamRaw[2] = 77; bamRaw[3] = 1; // BAM\1
  new DataView(bamRaw.buffer).setUint32(4, 524_200, true); // lText spans full 524,288 bytes
  bamRaw.fill(65, 8);
  const corruptBamBytes = encodeBgzf(bamRaw, { blockSize: 60_000 });
  corruptBamBytes[corruptBamBytes.byteLength - 28 - 8] ^= 0xff; // corrupt CRC32 on final data block before EOF
  const corruptBamPrev = await buildInputPreview(
    [makeFile(corruptBamBytes, 'corrupt_crc.bam'), makeFile(line500Gz, 'after_corrupt_bam.vcf.gz')],
    { kind: 'tracks', parsers: { parseBamHeader, parseVcfContigLengths } },
  );
  assert.match(corruptBamPrev.html, /corrupt_crc\.bam<\/td><td>BAM<\/td><td class="nd-numeric">[^<]+<\/td><td>Header unreadable<\/td>/);
  assert.match(corruptBamPrev.html, /after_corrupt_bam\.vcf\.gz<\/td><td>Tabix VCF<\/td><td class="nd-numeric">[^<]+<\/td><td>Header deferred \(preview budget\)<\/td>/);

  // Corrupt BGZF CRC and ISIZE on the final data block (before the 28-byte EOF marker)
  // charge inflated bytes in both helper and streaming fallback paths.
  const corruptVcfPayload = enc.encode(`##fileformat=VCFv4.2\n#${'Z'.repeat(65_000)}\n`);
  const corruptVcfBlk = encodeBgzf(corruptVcfPayload, { blockSize: 60_000 });
  corruptVcfBlk[corruptVcfBlk.byteLength - 28 - 8] ^= 0xff; // corrupt CRC32 on final data block
  let corruptVcfBytesReported = 0;
  await assert.rejects(
    () => parseVcfContigLengths(corruptVcfBlk, { onBytesRead: (n) => { corruptVcfBytesReported = n; } }),
    /CRC32 mismatch/,
  );
  assert.equal(corruptVcfBytesReported, corruptVcfPayload.byteLength);

  const corruptVcfIsize = encodeBgzf(corruptVcfPayload, { blockSize: 60_000 });
  corruptVcfIsize[corruptVcfIsize.byteLength - 28 - 4] ^= 0xff; // corrupt ISIZE on final data block
  let corruptIsizeBytesReported = 0;
  await assert.rejects(
    () => parseVcfContigLengths(corruptVcfIsize, { onBytesRead: (n) => { corruptIsizeBytesReported = n; } }),
    /ISIZE mismatch/,
  );
  assert.equal(corruptIsizeBytesReported, corruptVcfPayload.byteLength);

  // Full 512 KiB BGZF VCF whose final data block CRC is corrupted exhausts the shared budget
  // in both the parseVcfContigLengths helper path and the pure streaming fallback path.
  const corruptFullVcfBgzf = encodeBgzf(enc.encode(badPayload), { blockSize: 60_000 });
  corruptFullVcfBgzf[corruptFullVcfBgzf.byteLength - 28 - 8] ^= 0xff;
  const corruptVcfHelperPrev = await buildInputPreview(
    [makeFile(corruptFullVcfBgzf, 'corrupt_bgzf.vcf.gz'), makeFile(line500Gz, 'after_corrupt_vcf.vcf.gz')],
    { kind: 'tracks', parsers: { parseVcfContigLengths } },
  );
  assert.match(corruptVcfHelperPrev.html, /after_corrupt_vcf\.vcf\.gz<\/td><td>Tabix VCF<\/td><td class="nd-numeric">[^<]+<\/td><td>Header deferred \(preview budget\)<\/td>/);

  const corruptVcfFallbackPrev = await buildInputPreview(
    [makeFile(corruptFullVcfBgzf, 'corrupt_bgzf_fallback.vcf.gz'), makeFile(line500Gz, 'after_corrupt_fallback.vcf.gz')],
    { kind: 'tracks', parsers: {} },
  );
  assert.match(corruptVcfFallbackPrev.html, /corrupt_bgzf_fallback\.vcf\.gz<\/td><td>Tabix VCF<\/td><td class="nd-numeric">[^<]+<\/td><td>Header unreadable<\/td>/);
  assert.match(corruptVcfFallbackPrev.html, /after_corrupt_fallback\.vcf\.gz<\/td><td>Tabix VCF<\/td><td class="nd-numeric">[^<]+<\/td><td>Header deferred \(preview budget\)<\/td>/);

  // 9. Stub injected parsers omitting byte reporting fall back to 64 KiB/file so the 9th file defers
  const nineBw = Array.from({ length: 9 }, (_, i) => makeFile('stub', `s${i + 1}.bw`));
  const bwStubPrev = await buildInputPreview(nineBw, {
    kind: 'tracks',
    parsers: { parseBigWigHeader: async () => ({ chroms: ['chr1'], chromBounds: { chr1: 1000 } }) },
  });
  assert.match(bwStubPrev.html, /s8\.bw<\/td><td>BigWig<\/td><td class="nd-numeric">[^<]+<\/td><td>1 contig\(s\)<\/td>/);
  assert.match(bwStubPrev.html, /s9\.bw<\/td><td>BigWig<\/td><td class="nd-numeric">[^<]+<\/td><td>Header deferred \(preview budget\)<\/td>/);

  const nineBam = Array.from({ length: 9 }, (_, i) => makeFile('stub', `b${i + 1}.bam`));
  const bamStubPrev = await buildInputPreview(nineBam, {
    kind: 'tracks',
    parsers: { parseBamHeader: async () => ({ refs: [{ name: 'chr1', length: 1000 }] }) },
  });
  assert.match(bamStubPrev.html, /b8\.bam<\/td><td>BAM<\/td><td class="nd-numeric">[^<]+<\/td><td>1 @SQ contig\(s\)<\/td>/);
  assert.match(bamStubPrev.html, /b9\.bam<\/td><td>BAM<\/td><td class="nd-numeric">[^<]+<\/td><td>Header deferred \(preview budget\)<\/td>/);

  const nineVcf = Array.from({ length: 9 }, (_, i) => makeFile('stub', `v${i + 1}.vcf.gz`));
  const vcfStubPrev = await buildInputPreview(nineVcf, {
    kind: 'tracks',
    parsers: { parseVcfContigLengths: async () => ({ chr1: 1000 }) },
  });
  assert.match(vcfStubPrev.html, /v8\.vcf\.gz<\/td><td>Tabix VCF<\/td><td class="nd-numeric">[^<]+<\/td><td>1 contig\(s\) in header<\/td>/);
  assert.match(vcfStubPrev.html, /v9\.vcf\.gz<\/td><td>Tabix VCF<\/td><td class="nd-numeric">[^<]+<\/td><td>Header deferred \(preview budget\)<\/td>/);
});
