import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildInputPreview,
  buildViewerPreview,
  createInputPreviewController,
  renderStagedFilesPreviewHtml,
} from '../src/preview.js';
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

test('buildInputPreview handles VCF with VEP CSQ annotations and wide tables with >12 columns', async () => {
  const vep = generateSyntheticVariantEffects();
  const vcfFile = makeFile(vep.vcfGz.bytes, vep.vcfGz.filename);
  const vcfPreview = await buildInputPreview([vcfFile], { kind: 'vcf', actionLabel: 'Annotate variants' });

  assert.equal(vcfPreview.summary.hasCsq, true);
  assert.equal(vcfPreview.summary.previewVariants, 12);
  assert.match(vcfPreview.html, /VEP \(CSQ\)/);
  assert.match(vcfPreview.html, />CHROM</);
  assertHintsWithinLimit(vcfPreview.html);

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

test('buildInputPreview handles counts-design, spatial, intervals, paf, reads-ref, and genbank kinds', async () => {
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
  });
  assert.ok(readsAndRef.summary.referenceLength > 0);
  assert.match(readsAndRef.html, /Reference Features/);
  assertHintsWithinLimit(readsAndRef.html);

  const pcr = generateSyntheticPcrTemplate();
  const gbPreview = await buildInputPreview([makeFile(pcr.template.text, pcr.template.name)], {
    kind: 'genbank',
    extraCards: [{ label: 'Forward primer', value: pcr.forwardPrimer }],
    actionLabel: 'Simulate PCR',
  });
  assert.equal(gbPreview.summary.length, pcr.truth.templateLength);
  assert.match(gbPreview.html, new RegExp(pcr.forwardPrimer));
  assertHintsWithinLimit(gbPreview.html);
});

test('buildInputPreview handles binary tracks, BAM+BAI+BED, single-cell MatrixMarket, AB1, Newick, MSA, and corrupt fallbacks', async () => {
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
    { kind: 'tracks', actionLabel: 'Load tracks' },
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
  });
  assert.equal(ab1Preview.format, 'AB1');
  assert.equal(ab1Preview.summary.baseCount, ab1.truth.length);

  // Auto-detection routes VCF and FASTQ without explicit kind
  const autoFastq = await buildInputPreview([makeFile(generateSyntheticFastq({ readCount: 5, readLength: 60 }).text, 'auto.fq')]);
  assert.equal(autoFastq.format, 'FASTQ');
  assert.equal(autoFastq.summary.sampledReads, 5);

  const nwk = generateSyntheticNewick();
  const nwkPreview = await buildInputPreview([makeFile(nwk.tree.text, nwk.tree.name)], {
    kind: 'newick',
    secondaryFiles: [makeFile(nwk.metadata.text, nwk.metadata.name)],
    actionLabel: 'Render tree',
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

  const badBin = await buildInputPreview([makeFile(corruptBytes, 'broken.bam')], { kind: 'bam' });
  assert.equal(badBin.summary.fallback, true);
  assert.match(badBin.html, /broken\.bam/);
});

test('buildViewerPreview supports all 5 pure viewers and enforces size and text-track boundaries', async () => {
  const plasmid = generateSyntheticPlasmid();
  const pvPlasmid = await buildViewerPreview('plasmid-map', [makeFile(plasmid.text, plasmid.name)]);
  assert.equal(pvPlasmid.kind, 'plasmid-map');
  assert.equal(pvPlasmid.record.name, plasmid.truth.name);
  assert.deepEqual(pvPlasmid.orfs, []);
  assert.deepEqual(pvPlasmid.restrictionSites, []);

  const ab1 = generateSyntheticAb1();
  const pvSanger = await buildViewerPreview('sanger-trace', [
    makeFile(ab1.referenceFasta, 'ref.fasta'),
    makeFile(ab1.bytes, ab1.name),
  ]);
  assert.equal(pvSanger.kind, 'sanger-trace');
  assert.equal(pvSanger.ab1.sequence.length, ab1.truth.length);

  const nwk = generateSyntheticNewick();
  const pvTree = await buildViewerPreview('tree-view', [
    makeFile(nwk.tree.text, nwk.tree.name),
    makeFile(nwk.metadata.text, nwk.metadata.name),
  ]);
  assert.equal(pvTree.kind, 'tree-view');
  assert.equal(pvTree.result.tipCount, nwk.truth.tipCount);
  assert.equal(pvTree.result.rooting, 'as-is');

  const msa = generateSyntheticMsa();
  const pvMsa = await buildViewerPreview('seq-align', [makeFile(msa.alignment.text, msa.alignment.name)]);
  assert.equal(pvMsa.kind, 'seq-align');
  assert.equal(pvMsa.result.sequenceCount, msa.truth.sequenceCount);

  const gt = generateSyntheticGenomeTracks();
  const pvTracks = await buildViewerPreview(
    'genome-tracks',
    [makeFile(gt.gff3.text, gt.gff3.name), makeFile(gt.bed.text, gt.bed.name)],
    { region: 'chr1:100-2000' },
  );
  assert.equal(pvTracks.kind, 'genome-tracks');
  assert.equal(pvTracks.tracks.length, 2);
  assert.deepEqual(pvTracks.region, { chrom: 'chr1', start: 99, end: 2000 });

  // Binary tracks in genome-tracks must return null (fall back to HTML preview).
  const idx = generateSyntheticIndexedTracks();
  const pvBinaryTrack = await buildViewerPreview('genome-tracks', [makeFile(idx.bigwig.bytes, idx.bigwig.filename)]);
  assert.equal(pvBinaryTrack, null);

  // Oversized file (> 2 MB) must return null.
  const oversized = { name: 'big.gb', size: 2 * 1024 * 1024 + 1 };
  assert.equal(await buildViewerPreview('plasmid-map', [oversized]), null);

  // Corrupt file must return null, never throw.
  assert.equal(await buildViewerPreview('plasmid-map', [makeFile('invalid content', 'bad.gb')]), null);
});

test('createInputPreviewController emits immediate staging HTML, handles race conditions, suppress, clear, and cancel', async () => {
  const updates = [];
  const controller = createInputPreviewController({
    onUpdate: (st) => updates.push(st),
  });

  assert.equal(controller.hasPreview(), false);

  const volcano = generateSyntheticVolcano({ geneCount: 30 });
  const plasmid = generateSyntheticPlasmid();

  // Slow file A whose stream resolves only when we release it
  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  const slowFile = {
    name: 'slow.tsv',
    size: volcano.text.length,
    slice(start, end) {
      return {
        async arrayBuffer() {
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

  // Supersede A with fast load B before A finishes
  const fastFile = makeFile(plasmid.text, plasmid.name);
  const resB = await controller.load([fastFile], {
    kind: 'genbank',
    viewerKind: 'plasmid-map',
    actionLabel: 'Build plasmid map',
  });
  assert.equal(resB.status, 'ready');
  assert.equal(resB.viewerData.kind, 'plasmid-map');
  assert.equal(resB.viewerData.record.name, plasmid.truth.name);

  // Release slow load A — its stale result MUST NOT overwrite B
  releaseSlow();
  const resA = await pA;
  assert.equal(resA, null);
  assert.equal(controller.getState().viewerData.record.name, plasmid.truth.name);

  // suppress() hides preview and marks suppressed = true
  controller.suppress();
  assert.equal(controller.hasPreview(), false);
  assert.equal(controller.getState().suppressed, true);
  assert.equal(controller.getState().html, '');

  // Starting a new load resets suppressed = false
  const pC = controller.load([slowFile], { kind: 'table' });
  assert.equal(controller.getState().suppressed, false);
  assert.equal(controller.hasPreview(), true);

  // cancel() aborts in-flight work without clearing current staged HTML
  controller.cancel();
  await pC;
  assert.equal(controller.hasPreview(), true);
  assert.match(controller.getState().html, /slow\.tsv/);

  // clear() resets preview and suppressed = false
  controller.clear();
  assert.equal(controller.hasPreview(), false);
  assert.equal(controller.getState().suppressed, false);

  // Empty load([]) resets to idle and notifies onUpdate
  const beforeEmpty = updates.length;
  const emptyRes = await controller.load([]);
  assert.equal(emptyRes, null);
  assert.equal(updates.length, beforeEmpty + 1);
  assert.equal(updates[updates.length - 1].status, 'idle');
});
