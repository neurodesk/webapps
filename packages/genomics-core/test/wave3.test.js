import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeBamCoverage,
  buildBamAndBaiBytes,
  buildBigWigBytes,
  buildTabixVcfAndIndex,
  encodeBgzf,
  parseBaiIndex,
  parseBamHeader,
  parseBigWigHeader,
  parseTabixIndex,
  parseVcfContigLengths,
  queryBamRegion,
  queryBigWig,
  queryTabixVcf,
} from '../src/indexed.js';
import { GenomicsFormatError, GenomicsLimitError } from '../src/io.js';
import {
  analyzeSingleCellDataset,
  analyzeSpatialDataset,
  buildSymmetricKnnGraph,
  computeMoransI,
  parseMatrixMarket,
} from '../src/singlecell.js';
import { analyzeVariantEffects } from '../src/variants-effects.js';
import { analyzePafSynteny } from '../src/synteny.js';
import {
  drawCoveragePlot,
  drawSingleCellPlot,
  drawSpatialPlot,
  drawSyntenyPlot,
  drawVariantEffectsPlot,
} from '../src/plots-wave3.js';
import {
  generateSyntheticBamCoverage,
  generateSyntheticIndexedTracks,
  generateSyntheticPafSynteny,
  generateSyntheticSingleCell,
  generateSyntheticSpatial,
  generateSyntheticVariantEffects,
} from '../src/fixtures-wave3.js';

function createMockCanvas() {
  return {
    width: 720,
    height: 380,
    getContext: () => ({
      setTransform() {},
      fillRect() {},
      strokeRect() {},
      fillText() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      bezierCurveTo() {},
      closePath() {},
      arc() {},
      fill() {},
      stroke() {},
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      setLineDash() {},
    }),
  };
}

test('BigWig and Tabix VCF binary readers perform exact File.slice random-access queries', async () => {
  const fx = generateSyntheticIndexedTracks();

  const bwHdr = await parseBigWigHeader(fx.bigwig.bytes);
  assert.equal(bwHdr.version, 4);
  assert.deepEqual(bwHdr.chroms, ['chr1']);
  assert.equal(bwHdr.chromBounds.chr1, 5000);

  const bwFull = await queryBigWig(fx.bigwig.bytes, { chrom: 'chr1', start: 0, end: 5000, header: bwHdr });
  assert.equal(bwFull.intervals.length, fx.truth.bwCount);
  const bwSub = await queryBigWig(fx.bigwig.bytes, { chrom: 'chr1', start: 1000, end: 1500, header: bwHdr });
  assert.equal(bwSub.intervals.length, 5);
  assert.ok(bwSub.maxVal > 35);

  const tbi = await parseTabixIndex(fx.tbi.bytes);
  assert.deepEqual(tbi.names, ['chr1']);
  const vcfAll = await queryTabixVcf(fx.vcfGz.bytes, tbi, { chrom: 'chr1', start: 0, end: 5000 });
  assert.equal(vcfAll.variants.length, fx.truth.vcfCount);
  const vcfWin = await queryTabixVcf(fx.vcfGz.bytes, tbi, { chrom: 'chr1', start: 1000, end: 2000 });
  assert.deepEqual(vcfWin.variants.map((v) => v.id), ['rs1002', 'rs1003']);
});

test('BAM + BAI binary reader computes exact random-access query and target coverage QC', async () => {
  const fx = generateSyntheticBamCoverage();
  const hdr = await parseBamHeader(fx.bam.bytes);
  assert.deepEqual(hdr.refNames, ['chr1', 'chr2']);
  const bai = await parseBaiIndex(fx.bai.bytes);
  assert.equal(bai.nRef, 2);

  // Random-access query on chr2 [500, 700) -> 2 tiled windows * 25 copies = 50 reads
  const q = await queryBamRegion(fx.bam.bytes, bai, { chrom: 'chr2', start: 500, end: 700 });
  assert.equal(q.reads.length, 50);

  // Full coverage QC with BED targets — verify BOTH targeted BAI scan and whole-BAM scan
  const bedFile = new File([fx.bed.text], fx.bed.filename, { type: 'text/plain' });
  const cov = await analyzeBamCoverage(fx.bam.bytes, { baiSource: fx.bai.bytes, bedSource: bedFile, targetDepth: 20 });
  assert.equal(cov.qcScope, 'targets');
  assert.equal(cov.profileScope, 'targets');
  assert.equal(cov.profileLength, 1600);
  assert.equal(cov.perContig.length, 0);
  assert.equal(cov.mappedReads, fx.truth.mappedReads);
  assert.equal(cov.duplicateReads, fx.truth.duplicateReads);
  assert.equal(cov.indexStats.totalReads, fx.truth.totalReads);
  assert.equal(cov.indexStats.mappedReads, fx.truth.mappedReads);
  assert.equal(cov.indexStats.unmappedReads, fx.truth.unmappedReads);
  assert.ok(Math.abs(cov.meanDepth - fx.truth.targetMeanDepth) < 1e-6);
  assert.ok(Math.abs(cov.breadth20x - fx.truth.targetBreadth20x) < 1e-6);
  assert.equal(cov.perTarget.length, 3);
  assert.equal(cov.perTarget[0].meanDepth, 30);
  assert.equal(cov.perTarget[1].meanDepth, 15);
  assert.equal(cov.perTarget[2].meanDepth, 25);

  // Whole-BAM scan + BED (without BAI) reports exact whole-BAM read totals + per-contig coverage
  const covFull = await analyzeBamCoverage(fx.bam.bytes, { bedSource: bedFile, targetDepth: 20 });
  assert.equal(covFull.qcScope, 'whole-bam');
  assert.equal(covFull.totalReads, fx.truth.totalReads);
  assert.equal(covFull.mappedReads, fx.truth.mappedReads);
  assert.equal(covFull.unmappedReads, fx.truth.unmappedReads);
  assert.equal(covFull.duplicateReads, fx.truth.duplicateReads);
  assert.equal(covFull.perContig.length, 2);
  assert.ok(Math.abs(covFull.meanDepth - fx.truth.targetMeanDepth) < 1e-6);

  const canvas = createMockCanvas();
  drawCoveragePlot(canvas, cov, { mode: 'profile' });
  drawCoveragePlot(canvas, cov, { mode: 'breadth' });
});

test('Single-cell MatrixMarket reader recovers exact cluster markers and rejects H5AD cleanly', async () => {
  const fx = generateSyntheticSingleCell();
  const files = [
    new File([fx.matrixGz.bytes], fx.matrixGz.filename),
    new File([fx.barcodes.text], fx.barcodes.filename),
    new File([fx.features.text], fx.features.filename),
    new File([fx.embeddings.text], fx.embeddings.filename),
  ];

  const sc = await analyzeSingleCellDataset({ files, selectedGene: 'MS4A1' });
  assert.equal(sc.nCells, fx.truth.nCells);
  assert.equal(sc.nGenes, fx.truth.nGenes);
  assert.deepEqual(sc.clusters.map((c) => c.name), fx.truth.clusters);
  assert.equal(sc.selectedGene, 'MS4A1');

  const tTop = sc.clusters.find((c) => c.name === 'T_cells').topMarker;
  const bTop = sc.clusters.find((c) => c.name === 'B_cells').topMarker;
  const mTop = sc.clusters.find((c) => c.name === 'Monocytes').topMarker;
  assert.ok(['CD3D', 'CD3E', 'IL7R', 'CCR7'].includes(tTop), `unexpected T marker: ${tTop}`);
  assert.ok(['MS4A1', 'CD79A', 'CD79B', 'HLA-DRA'].includes(bTop), `unexpected B marker: ${bTop}`);
  assert.ok(['LYZ', 'S100A8', 'S100A9', 'FCN1'].includes(mTop), `unexpected Mono marker: ${mTop}`);

  // H5AD binary magic must throw clear guidance error
  const fakeH5ad = new File([new Uint8Array([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])], 'sample.h5ad');
  await assert.rejects(() => analyzeSingleCellDataset({ files: [fakeH5ad] }), /HDF5\/H5AD/);

  // MatrixMarket standalone sanity
  const mm = parseMatrixMarket('%%MatrixMarket matrix coordinate integer general\n2 2 2\n1 1 5\n2 2 9\n');
  assert.equal(mm.nnz, 2);
  assert.deepEqual([...mm.values], [5, 9]);

  const canvas = createMockCanvas();
  drawSingleCellPlot(canvas, sc, { mode: 'embedding', colorBy: 'cluster' });
  drawSingleCellPlot(canvas, sc, { mode: 'embedding', colorBy: 'gene' });
  drawSingleCellPlot(canvas, sc, { mode: 'dotplot' });
});

test('Variant Effects parses VEP CSQ and SnpEff ANN accurately with worst-consequence picking', async () => {
  const fx = generateSyntheticVariantEffects();
  const res = await analyzeVariantEffects(fx.vcfGz.bytes, { pickWorst: true });
  assert.equal(res.annotationSource, 'VEP');
  assert.equal(res.totalVariants, fx.truth.totalVariants);
  assert.equal(res.impactCounts.HIGH, fx.truth.high);
  assert.equal(res.impactCounts.MODERATE, fx.truth.moderate);
  assert.equal(res.impactCounts.LOW, fx.truth.low);
  assert.equal(res.impactCounts.MODIFIER, fx.truth.modifier);

  // passOnly excludes LowQual EGFR intron variant
  const passRes = await analyzeVariantEffects(fx.vcfGz.bytes, { passOnly: true, pickWorst: true });
  assert.equal(passRes.matchedCount, 15);

  // SnpEff ANN format support
  const snpeffVcf = [
    '##fileformat=VCFv4.2',
    '##INFO=<ID=ANN,Number=.,Type=String,Description="Functional annotations: \'Allele | Annotation | Annotation_Impact | Gene_Name | Gene_ID | Feature_Type | Feature_ID | Transcript_BioType | Rank | HGVS.c | HGVS.p\'">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    'chr1\t1000\t.\tG\tA\t99\tPASS\tANN=A|stop_gained|HIGH|SYN1|G1|transcript|T1|protein_coding|1/4|c.50G>A|p.Trp17*',
    '',
  ].join('\n');
  const effRes = await analyzeVariantEffects(new TextEncoder().encode(snpeffVcf));
  assert.equal(effRes.annotationSource, 'SnpEff');
  assert.equal(effRes.impactCounts.HIGH, 1);
  assert.equal(effRes.records[0].gene, 'SYN1');

  const canvas = createMockCanvas();
  drawVariantEffectsPlot(canvas, res, { mode: 'consequences' });
  drawVariantEffectsPlot(canvas, res, { mode: 'genes' });
});

test('PAF preserves untagged blocks and treats MAPQ 255 as unavailable', async () => {
  const row = 'chr1\t248387328\t5618\t12693\t+\tchr1\t248956422\t260873\t267915\t7028\t7089\t';
  const source = new TextEncoder().encode(row + '255\n' + row + '256\n');
  const result = await analyzePafSynteny(source, { primaryOnly: true });
  assert.equal(result.totalLines - result.validLines, 1);
  assert.equal(result.keptBlocks, 1);
  assert.equal(result.blocks[0].mapq, 255);
  assert.equal(result.blocks[0].tp, '');
  const filtered = await analyzePafSynteny(source, { minMapq: 1 });
  assert.equal(filtered.keptBlocks, 0);
});

test('PAF Synteny computes exact block counts, identity, inversion percentage, and primary filter', async () => {
  const fx = generateSyntheticPafSynteny();
  const allRes = await analyzePafSynteny(new TextEncoder().encode(fx.paf.text), { minMapq: 0, minBlockLen: 100 });
  assert.equal(allRes.keptBlocks, fx.truth.totalBlocks);
  assert.equal(allRes.targetContigs.length, 3);
  assert.equal(allRes.queryContigs.length, 3);

  const primRes = await analyzePafSynteny(new TextEncoder().encode(fx.paf.text), { minMapq: 20, primaryOnly: true });
  assert.equal(primRes.keptBlocks, fx.truth.primaryBlocks);
  assert.equal(primRes.blocks.filter((b) => b.strand === '-').length, fx.truth.invertedPrimaryBlocks);
  assert.ok(primRes.weightedIdentity > 97 && primRes.weightedIdentity < 99);

  const canvas = createMockCanvas();
  drawSyntenyPlot(canvas, primRes, { mode: 'dotplot' });
  drawSyntenyPlot(canvas, primRes, { mode: 'ribbons' });
});

test('Spatial transcriptomics computes high Moran I for patterned genes and low Moran I for uniform genes', async () => {
  const fx = generateSyntheticSpatial();
  const res = await analyzeSpatialDataset({
    coordsFile: fx.coords.text,
    countsFile: fx.counts.text,
    selectedGene: 'MBP',
    kNeighbors: 6,
  });
  assert.equal(res.nSpots, fx.truth.nSpots);
  assert.deepEqual(res.domains.map((d) => d.domain), fx.truth.domains);
  assert.ok(res.moransI > 0.75, `expected strong positive Moran I for MBP, got ${res.moransI}`);

  const uniform = res.spatialGenes.find((g) => g.gene === 'GAD1');
  assert.ok(uniform && Math.abs(uniform.moransI) < 0.25, `expected near-zero Moran I for uniform GAD1, got ${uniform?.moransI}`);

  // Direct computeMoransI sanity on 1D/2D checkerboard vs smooth gradient
  const xs = [0, 1, 2, 3, 0, 1, 2, 3];
  const ys = [0, 0, 0, 0, 1, 1, 1, 1];
  const smooth = computeMoransI(xs, ys, [0, 0, 5, 5, 0, 0, 5, 5], { k: 2 });
  assert.ok(smooth.moransI > 0.5);

  const canvas = createMockCanvas();
  drawSpatialPlot(canvas, res, { mode: 'tissue', colorBy: 'gene' });
  drawSpatialPlot(canvas, res, { mode: 'tissue', colorBy: 'domain' });
  drawSpatialPlot(canvas, res, { mode: 'domains' });
});

test('Wave 3 Round 1 regressions: BAM overhang, overlapping BED union, exact target reads, empty BGZF block, truncation, and multi-block records', async () => {
  // 1. Read overhanging contig end (pos=95, 10M on 100 bp contig) must not hang and must clip cleanly to [95, 100)
  const { bamBytes: ovBam, baiBytes: ovBai } = buildBamAndBaiBytes(
    [{ name: 'chr1', length: 100 }],
    [{ name: 'overhang', refId: 0, pos: 95, mapq: 60, flag: 0, cigar: [[0, 10]] }],
  );
  const ovCov = await analyzeBamCoverage(ovBam, { baiSource: ovBai });
  assert.equal(ovCov.totalReads, 1);
  assert.ok(Math.abs(ovCov.meanDepth - 0.05) < 1e-9);
  assert.equal(ovCov.coveredBases, 5);

  // 2. Overlapping BED targets ([0,20), [0,10), [40,60)) + unknown contig:
  // Read covers [0, 10) -> union target bases = 40, covered bases = 10, exact mean = 0.25 (zero double counting)
  const { bamBytes: bedBam, baiBytes: bedBai } = buildBamAndBaiBytes(
    [{ name: 'chr1', length: 100 }],
    [{ name: 'r1', refId: 0, pos: 0, mapq: 60, flag: 0, cigar: [[0, 10]] }],
  );
  const bedText = 'chr1\t0\t20\tT1\nchr1\t0\t10\tT2\nchr1\t40\t60\tT3\nchrUnk\t0\t10\tT4\n';
  const bedCov = await analyzeBamCoverage(bedBam, {
    baiSource: bedBai,
    bedSource: new File([bedText], 'targets.bed'),
  });
  assert.equal(bedCov.targetBases, 40);
  assert.ok(Math.abs(bedCov.meanDepth - 0.25) < 1e-9);
  assert.equal(bedCov.perTarget.length, 3);
  const t1 = bedCov.perTarget.find((t) => t.name === 'T1');
  const t2 = bedCov.perTarget.find((t) => t.name === 'T2');
  const t3 = bedCov.perTarget.find((t) => t.name === 'T3');
  assert.equal(t1.reads, 1);
  assert.equal(t2.reads, 1);
  assert.equal(t3.reads, 0);
  assert.ok(bedCov.warnings.some((w) => w.includes('chrUnk')));

  // 3. maxReads cap throws GenomicsLimitError instead of fabricating 0x coverage
  await assert.rejects(
    () => analyzeBamCoverage(bedBam, { maxReads: 0 }),
    (err) => err instanceof GenomicsLimitError,
  );

  // 4. Embedded empty BGZF block (SAMv1 §4.1.2) between header and reads must continue reading cleanly
  const emptyBlock = encodeBgzf(new Uint8Array(0)); // 28 bytes
  const bsize0 = (ovBam[16] | (ovBam[17] << 8)) + 1;
  const spliced = new Uint8Array(ovBam.byteLength + emptyBlock.byteLength);
  spliced.set(ovBam.subarray(0, bsize0), 0);
  spliced.set(emptyBlock, bsize0);
  spliced.set(ovBam.subarray(bsize0), bsize0 + emptyBlock.byteLength);
  const splicedCov = await analyzeBamCoverage(spliced);
  assert.equal(splicedCov.totalReads, 1);
  assert.equal(splicedCov.coveredBases, 5);

  // 5. Truncated trailing BAM record throws GenomicsFormatError
  const corruptBlock = encodeBgzf(new Uint8Array([0x40, 0x00, 0x00, 0x00, 0, 0, 0, 0]));
  const truncBam = new Uint8Array(bsize0 + corruptBlock.byteLength + emptyBlock.byteLength);
  truncBam.set(ovBam.subarray(0, bsize0), 0);
  truncBam.set(corruptBlock, bsize0);
  truncBam.set(emptyBlock, bsize0 + corruptBlock.byteLength);
  await assert.rejects(
    () => analyzeBamCoverage(truncBam),
    (err) => err instanceof GenomicsFormatError,
  );

  // 6. Multi-block records: 45 KB BAM read (> 60 KiB BGZF payload with SEQ+QUAL) & 70 KB VCF line
  const longSeq = 'A'.repeat(45_000);
  const { bamBytes: bigBam, baiBytes: bigBai } = buildBamAndBaiBytes(
    [{ name: 'chr1', length: 100_000 }],
    [{ name: 'long_read', refId: 0, pos: 500, mapq: 60, flag: 0, cigar: [[0, 45_000]], seq: longSeq }],
  );
  const bigBaiParsed = await parseBaiIndex(bigBai);
  const bigQ = await queryBamRegion(bigBam, bigBaiParsed, { chrom: 'chr1', start: 1000, end: 2000 });
  assert.equal(bigQ.reads.length, 1);
  assert.equal(bigQ.reads[0].name, 'long_read');
  assert.equal(bigQ.reads[0].end, 45_500);

  const hugeInfo = `DP=50;PAD=${'X'.repeat(70_000)}`;
  const { vcfGzBytes: bigVcf, tbiBytes: bigTbi } = buildTabixVcfAndIndex([
    '##fileformat=VCFv4.2',
    '##contig=<ID=chr1,length=100000>',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    `chr1\t100\tsv_del\tA\t<DEL>\t99\tPASS\tSVTYPE=DEL;END=500`,
    `chr1\t1200\tbig_var\tC\tT\t99\tPASS\t${hugeInfo}`,
  ].join('\n'));
  const bigTbiParsed = await parseTabixIndex(bigTbi);
  const contigLens = await parseVcfContigLengths(bigVcf);
  assert.equal(contigLens.chr1, 100_000);
  const svQ = await queryTabixVcf(bigVcf, bigTbiParsed, { chrom: 'chr1', start: 150, end: 200 });
  assert.deepEqual(svQ.variants.map((v) => v.id), ['sv_del']);
  const bigVcfQ = await queryTabixVcf(bigVcf, bigTbiParsed, { chrom: 'chr1', start: 1100, end: 1300 });
  assert.deepEqual(bigVcfQ.variants.map((v) => v.id), ['big_var']);

  // 7. BigWig 8-byte uint64 section count + trailing magic 0x888FFC26 & BAM unplaced reads sorted LAST + BAI n_no_coor
  const bwBytes = buildBigWigBytes({ chr1: 1000 }, [{ chrom: 'chr1', start: 0, end: 100, value: 5 }]);
  const bwView = new DataView(bwBytes.buffer, bwBytes.byteOffset, bwBytes.byteLength);
  assert.equal(bwView.getUint32(bwBytes.byteLength - 4, true), 0x888ffc26);
  const fullDataOff = Number(bwView.getBigUint64(16, true));
  assert.equal(Number(bwView.getBigUint64(fullDataOff, true)), 1);

  const { bamBytes: unpBam, baiBytes: unpBai } = buildBamAndBaiBytes(
    [{ name: 'chr1', length: 1000 }],
    [
      { name: 'unplaced', refId: -1, pos: -1, mapq: 0, flag: 4, cigar: [] },
      { name: 'mapped', refId: 0, pos: 10, mapq: 60, flag: 0, cigar: [[0, 50]] },
    ],
  );
  const unpBaiParsed = await parseBaiIndex(unpBai);
  assert.equal(unpBaiParsed.unplacedUnmapped, 1);
  const unpCov = await analyzeBamCoverage(unpBam, { baiSource: unpBai });
  assert.equal(unpCov.totalReads, 2);
  assert.equal(unpCov.mappedReads, 1);
  assert.equal(unpCov.unmappedReads, 1);
});

test('Wave 3 Round 1 regressions: exact Welch t-stat, MatrixMarket dedup/bounds, spatial join & exact Cliff-Ord Moran I', async () => {
  // 1. Exact Welch two-sample t-stat oracle: [10, 10] vs [0, 10] -> meanIn=10, varIn=0, meanOut=5, varOut=50, se=5, t=1.0
  const welchTable = [
    'barcode\tumap_1\tumap_2\tcluster\tG1\tMT-CO1',
    'c1\t0\t0\tA\t10\t1',
    'c2\t0\t1\tA\t10\t1',
    'c3\t5\t0\tB\t0\t1',
    'c4\t5\t1\tB\t10\t1',
  ].join('\n');
  const scRes = await analyzeSingleCellDataset({ files: [new File([welchTable], 'cells.tsv')] });
  assert.equal(scRes.expressionUnits, 'Input values');
  const mA = scRes.markers.find((m) => m.cluster === 'A' && m.gene === 'G1');
  assert.ok(mA, 'expected marker G1 in cluster A');
  assert.ok(Math.abs(mA.tStat - 1.0) < 1e-9, `expected exact Welch t = 1.0, got ${mA.tStat}`);
  assert.ok(scRes.clusters.every((c) => c.meanMitoPct > 0), 'expected MT-CO1 mito% computed in combined table');

  // 2. MatrixMarket duplicate coordinate aggregation (pct expressing must stay <= 100%) + bounds check
  const dupMtx = [
    '%%MatrixMarket matrix coordinate integer general',
    '2 2 3',
    '1 1 5',
    '1 1 7',
    '2 2 4',
  ].join('\n');
  const parsedDup = parseMatrixMarket(dupMtx);
  assert.equal(parsedDup.nnz, 2);
  assert.equal(parsedDup.duplicateMerged, 1);
  assert.equal(parsedDup.values[0], 12);
  assert.throws(
    () => parseMatrixMarket('%%MatrixMarket matrix coordinate integer general\n500000 10 0\n'),
    (err) => err instanceof GenomicsLimitError,
  );

  // 3. Exact symmetric k-NN Cliff-Ord Moran's I oracle: x=[0,1,3,7,12], y=0, v=[0,0,0,1,1], k=2 -> I = 0.25
  const mExact = computeMoransI([0, 1, 3, 7, 12], [0, 0, 0, 0, 0], [0, 0, 0, 1, 1], { k: 2 });
  assert.ok(Math.abs(mExact.moransI - 0.25) < 1e-12, `expected exact symmetric Moran I = 0.25, got ${mExact.moransI}`);
  assert.ok(Math.abs(mExact.expectedI - (-0.25)) < 1e-12);
  assert.ok(Number.isFinite(mExact.zScore) && mExact.zScore > 0);

  // 4. Spatial join: zero match throws, partial match excludes unmatched spots with warning, duplicate ID throws
  const coords = 'spot_id\tx\ty\tdomain\nS1\t0\t0\tD1\nS2\t1\t0\tD1\nS3\t0\t1\tD2\nS4\t1\t1\tD2\n';
  await assert.rejects(
    () => analyzeSpatialDataset({ coordsFile: coords, countsFile: 'spot_id\tG1\nX1\t5\nX2\t6\n' }),
    (err) => err instanceof GenomicsFormatError,
  );
  const partial = await analyzeSpatialDataset({
    coordsFile: coords,
    countsFile: 'spot_id\tG1\nS1\t10\nS2\t10\nS3\t1\n',
  });
  assert.equal(partial.nSpots, 3);
  assert.ok(partial.warnings.some((w) => w.includes('Matched 3 of 4')));
  await assert.rejects(
    () => analyzeSpatialDataset({ coordsFile: `${coords}S1\t2\t2\tD1\n`, countsFile: 'spot_id\tG1\nS1\t5\nS2\t6\n' }),
    (err) => err instanceof GenomicsFormatError,
  );
  // Combined spatial table where spot_id is NOT column 0
  const reorderedCombined = 'x\ty\tspot_id\tdomain\tG1\n0\t0\tS1\tD1\t10\n1\t0\tS2\tD1\t10\n0\t1\tS3\tD2\t1\n1\t1\tS4\tD2\t1\n';
  const combRes = await analyzeSpatialDataset({ coordsFile: reorderedCombined });
  assert.equal(combRes.nSpots, 4);
  assert.equal(combRes.spots[0].expr, 10);
  assert.deepEqual(combRes.domains.map(d => d.domain), ['D1', 'D2']);
  const unlabelled = await analyzeSpatialDataset({
    coordsFile: 'spot_id\tx\ty\tG1\nS1\t0\t0\t10\nS2\t1\t0\t5\nS3\t1\t1\t1\n',
  });
  assert.deepEqual(unlabelled.domains.map(d => d.domain), ['Unassigned']);

  // 5. Large-n (>3000) expanding-ring spatial hash k-NN graph builds cleanly
  const nBig = 3050;
  const xsBig = new Float64Array(nBig);
  const ysBig = new Float64Array(nBig);
  const vsBig = new Float64Array(nBig);
  for (let i = 0; i < nBig; i++) {
    xsBig[i] = i % 61;
    ysBig[i] = Math.floor(i / 61);
    vsBig[i] = xsBig[i] > 30 ? 5 : 0;
  }
  const bigGraph = buildSymmetricKnnGraph(xsBig, ysBig, { k: 4 });
  const bigMoran = computeMoransI(xsBig, ysBig, vsBig, { k: 4, graph: bigGraph });
  assert.ok(bigMoran.moransI > 0.9, `expected strong positive Moran I on large grid, got ${bigMoran.moransI}`);
});

test('Wave 3 Round 1 regressions: Variant Effects multi-allelic AF, filter-before-pickWorst, SO ranking, ANN=., and strict PAF', async () => {
  const vcf = [
    '##fileformat=VCFv4.2',
    '##INFO=<ID=CSQ,Number=.,Type=String,Description="Consequence annotations from Ensembl VEP. Format: Allele|Consequence|IMPACT|SYMBOL|Gene|Feature_type|Feature|BIOTYPE|EXON|INTRON|HGVSc|HGVSp">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    'chr1\t100\trs1\tA\tC,G\t99\tPASS\tAF=0.1,0.9;CSQ=C|stop_gained|HIGH|GENEA|ENSG1|Transcript|ENST1|protein_coding|1/3||c.10A>C|p.Tyr4Ter,G|missense_variant|MODERATE|GENEB|ENSG2|Transcript|ENST2|protein_coding|2/5||c.20A>G|p.Lys7Arg',
    'chr1\t200\trs2\tG\tA\t99\tPASS\tCSQ=.',
    'chr1\t300\trs3\tT\tC\t99\tPASS\tCSQ=C|splice_donor_5th_base_variant&intron_variant|LOW|GENEC|ENSG3|Transcript|ENST3|protein_coding||1/4|c.50+5T>C|',
  ].join('\n');

  const all = await analyzeVariantEffects(new TextEncoder().encode(vcf), { pickWorst: true });
  assert.equal(all.annotatedVariants, 2);
  assert.equal(all.unannotatedVariants, 1);
  const spliceRec = all.records.find((r) => r.gene === 'GENEC');
  assert.equal(spliceRec.consequence, 'splice_donor_5th_base_variant');

  const geneB = await analyzeVariantEffects(new TextEncoder().encode(vcf), { geneQuery: 'GENEB', pickWorst: true });
  assert.equal(geneB.records.length, 1);
  assert.equal(geneB.records[0].gene, 'GENEB');
  assert.equal(geneB.records[0].allele, 'G');
  assert.equal(geneB.records[0].af, 0.9);

  const badPaf = [
    'q1\t1000\tNaN\t500\t+\tt1\t1000\t0\t500\t450\t500\t60',
    'q1\t1000\t0\t500\t+\tt1\t1000\t0\t500\t600\t500\t60',
    'q1\t1000\t0\t500\t+\tt1\t1000\t0\t500\t480\t500\t60',
  ].join('\n');
  const pafRes = await analyzePafSynteny(new TextEncoder().encode(badPaf), { minMapq: 0, minBlockLen: 100 });
  assert.equal(pafRes.validLines, 1);
  assert.equal(pafRes.keptBlocks, 1);
  assert.ok(pafRes.warnings.some((w) => w.includes('Skipped 2')));
});

test('Wave 3 Round 2 regressions: indexed truncation, BAI mismatch, streaming caps, VEP ALLELE_NUM collision, scale-invariant Moran I, and MatrixMarket NaN', async () => {
  // 1. Truncated multi-block BAM in indexed mode MUST throw GenomicsFormatError (never silent 0x)
  const fx = generateSyntheticBamCoverage();
  const truncBam = fx.bam.bytes.subarray(0, Math.floor(fx.bam.bytes.byteLength * 0.55));
  await assert.rejects(
    () => analyzeBamCoverage(truncBam, { baiSource: fx.bai.bytes, bedSource: new File([fx.bed.text], 't.bed') }),
    (err) => err instanceof GenomicsFormatError,
  );
  await assert.rejects(
    () => queryBamRegion(truncBam, fx.bai.bytes, { chrom: 'chr1', start: 400, end: 1200 }),
    (err) => err instanceof GenomicsFormatError,
  );

  // 2. Mismatched BAI reference count MUST throw GenomicsFormatError
  const { baiBytes: oneRefBai } = buildBamAndBaiBytes(
    [{ name: 'chr1', length: 4000 }],
    [{ name: 'r', refId: 0, pos: 400, mapq: 60, flag: 0, cigar: [[0, 100]] }],
  );
  await assert.rejects(
    () => analyzeBamCoverage(fx.bam.bytes, { baiSource: oneRefBai, bedSource: new File([fx.bed.text], 't.bed') }),
    (err) => err instanceof GenomicsFormatError,
  );

  // 3. Targeted BAI scan on 2-contig BAM with BED on chr1 only does not fabricate chr2 0x or mix scopes
  const chr1OnlyBed = new File(['chr1\t400\t1200\tEX1\n'], 'chr1.bed');
  const tCov = await analyzeBamCoverage(fx.bam.bytes, { baiSource: fx.bai.bytes, bedSource: chr1OnlyBed });
  assert.equal(tCov.qcScope, 'targets');
  assert.equal(tCov.perContig.length, 0);
  assert.equal(tCov.profileScope, 'targets');
  assert.equal(tCov.profileLength, 800);
  assert.ok(tCov.profile.every((b) => Math.abs(b.meanDepth - 30) < 1e-9));
  assert.equal(tCov.mappedReads, 242); // 240 primary + 2 duplicates overlapping EX1 (no chr2 reads mixed in)
  assert.equal(tCov.indexStats.mappedReads, 512);

  // 4. Streaming cap early exit stops on first matching BGZF block (reads far fewer bytes than full file)
  const manyReads = [];
  for (let i = 0; i < 600; i++) {
    manyReads.push({ name: `read_${i}_${'X'.repeat(80)}`, refId: 0, pos: 100 + i * 2, mapq: 60, flag: 0, cigar: [[0, 100]] });
  }
  const { bamBytes: multiBam, baiBytes: multiBai } = buildBamAndBaiBytes([{ name: 'chr1', length: 10_000 }], manyReads, { blockBytes: 2048 });
  const qOneRead = await queryBamRegion(multiBam, multiBai, { chrom: 'chr1', start: 100, end: 5000, maxReads: 1 });
  assert.equal(qOneRead.reads.length, 1);
  assert.equal(qOneRead.truncated, true);
  assert.ok(qOneRead.bytesRead < multiBam.byteLength / 2, `expected early streaming stop, read ${qOneRead.bytesRead} of ${multiBam.byteLength}`);

  const manyVcfLines = ['##fileformat=VCFv4.2', '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO'];
  for (let i = 0; i < 400; i++) {
    manyVcfLines.push(`chr1\t${100 + i * 5}\trs${i}\tA\tG\t99\tPASS\tDP=50;PAD=${'Y'.repeat(120)}`);
  }
  const { vcfGzBytes: multiVcf, tbiBytes: multiTbi } = buildTabixVcfAndIndex(manyVcfLines.join('\n'), { blockBytes: 2048 });
  const qOneVcf = await queryTabixVcf(multiVcf, multiTbi, { chrom: 'chr1', start: 0, end: 5000, maxRecords: 1 });
  assert.equal(qOneVcf.variants.length, 1);
  assert.equal(qOneVcf.truncated, true);
  assert.ok(qOneVcf.bytesRead < multiVcf.byteLength / 2, `expected early VCF streaming stop, read ${qOneVcf.bytesRead} of ${multiVcf.byteLength}`);

  // 5. VEP ALLELE_NUM and exact-vs-minimal allele collision (REF=A, ALT=C,AC, AF=0.1,0.9)
  const vepWithNum = [
    '##fileformat=VCFv4.2',
    '##INFO=<ID=CSQ,Number=.,Type=String,Description="Format: Allele|Consequence|IMPACT|SYMBOL|ALLELE_NUM">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    'chr1\t100\trs1\tA\tC,AC\t99\tPASS\tAF=0.1,0.9;CSQ=C|frameshift_variant|HIGH|GENEX|2',
  ].join('\n');
  const resWithNum = await analyzeVariantEffects(new TextEncoder().encode(vepWithNum));
  assert.equal(resWithNum.records[0].af, 0.9);

  const vepNoNum = [
    '##fileformat=VCFv4.2',
    '##INFO=<ID=CSQ,Number=.,Type=String,Description="Format: Allele|Consequence|IMPACT|SYMBOL">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    'chr1\t100\trs1\tA\tC,AC\t99\tPASS\tAF=0.1,0.9;CSQ=C|frameshift_variant|HIGH|GENEX',
  ].join('\n');
  const resNoNum = await analyzeVariantEffects(new TextEncoder().encode(vepNoNum));
  assert.equal(resNoNum.records[0].af, null);

  // 6. Scale-invariant & small-n Moran's I
  const m3 = computeMoransI([0, 1, 2], [0, 0, 0], [0, 1, 2], { k: 2 });
  assert.ok(Math.abs(m3.moransI - (-0.5)) < 1e-12, `expected -0.5 for n=3, got ${m3.moransI}`);
  assert.ok(Math.abs(m3.expectedI - (-0.5)) < 1e-12);
  assert.equal(m3.zScore, null);

  const mTiny = computeMoransI([0, 1, 3, 7, 12], [0, 0, 0, 0, 0], [0, 0, 0, 1e-7, 1e-7], { k: 2 });
  assert.ok(Math.abs(mTiny.moransI - 0.25) < 1e-12, `expected 0.25 at 1e-7 scale, got ${mTiny.moransI}`);
  assert.ok(Number.isFinite(mTiny.zScore) && mTiny.zScore > 0);

  // 7. Malformed MatrixMarket coordinate (NaN) must NOT corrupt (1, 1)
  const nanMtx = [
    '%%MatrixMarket matrix coordinate integer general',
    '2 2 2',
    '1 1 5',
    '1 NaN 8',
  ].join('\n');
  const parsedNan = parseMatrixMarket(nanMtx);
  assert.equal(parsedNan.nnz, 1);
  assert.equal(parsedNan.values[0], 5);
});

test('Wave 3 Round 3 regressions: exact BED union read filter, exact integer profile bins, null missing BAI pseudo-bins, and constant 0.1 Moran I', async () => {
  // 1. Intervening off-target reads between [100,120) and [300,320) must be excluded from targeted QC
  const { bamBytes: gapBam, baiBytes: gapBai } = buildBamAndBaiBytes(
    [{ name: 'chr1', length: 1000 }],
    [
      { name: 'on1', refId: 0, pos: 100, mapq: 60, flag: 0, cigar: [[0, 20]] },
      { name: 'off_dup', refId: 0, pos: 180, mapq: 20, flag: 1024, cigar: [[0, 20]] },
      { name: 'off_low', refId: 0, pos: 220, mapq: 20, flag: 0, cigar: [[0, 20]] },
      { name: 'on2', refId: 0, pos: 300, mapq: 60, flag: 0, cigar: [[0, 20]] },
    ],
  );
  const gapBed = new File(['chr1\t100\t120\tT1\nchr1\t300\t320\tT2\n'], 'gap.bed');
  const gapCov = await analyzeBamCoverage(gapBam, { baiSource: gapBai, bedSource: gapBed });
  assert.equal(gapCov.mappedReads, 2);
  assert.equal(gapCov.duplicateReads, 0);
  assert.equal(gapCov.meanMapq, 60);

  // 1b. Separated BED targets (> 16,384 bp apart) exercise multi-span fetchSpans sorting without crashing
  const { bamBytes: farBam, baiBytes: farBai } = buildBamAndBaiBytes(
    [{ name: 'chr1', length: 60_000 }],
    [
      { name: 'far1', refId: 0, pos: 100, mapq: 60, flag: 0, cigar: [[0, 20]] },
      { name: 'mid_off', refId: 0, pos: 15_000, mapq: 10, flag: 1024, cigar: [[0, 20]] },
      { name: 'far2', refId: 0, pos: 30_000, mapq: 60, flag: 0, cigar: [[0, 20]] },
    ],
  );
  const farBed = new File(['chr1\t100\t120\tFAR1\nchr1\t30000\t30020\tFAR2\n'], 'far.bed');
  const farCov = await analyzeBamCoverage(farBam, { baiSource: farBai, bedSource: farBed });
  assert.equal(farCov.mappedReads, 2);
  assert.equal(farCov.duplicateReads, 0);
  assert.equal(farCov.meanMapq, 60);
  assert.equal(farCov.perTarget.length, 2);
  assert.equal(farCov.meanDepth, 1);

  // 2. 1-base target produces 1 bin (zero fabricated 0-depth bins), and 241-base target with 1 covered base integrates to 1.0 exact
  const { bamBytes: oneBpBam, baiBytes: oneBpBai } = buildBamAndBaiBytes(
    [{ name: 'chr1', length: 500 }],
    [{ name: 'single', refId: 0, pos: 100, mapq: 60, flag: 0, cigar: [[0, 1]] }],
  );
  const cov1bp = await analyzeBamCoverage(oneBpBam, {
    baiSource: oneBpBai,
    bedSource: new File(['chr1\t100\t101\tONE\n'], 'one.bed'),
  });
  assert.equal(cov1bp.profile.length, 1);
  assert.equal(cov1bp.profile[0].meanDepth, 1);

  const cov241bp = await analyzeBamCoverage(oneBpBam, {
    baiSource: oneBpBai,
    bedSource: new File(['chr1\t0\t241\tW241\n'], 'w241.bed'),
  });
  const integrated = cov241bp.profile.reduce((s, b) => s + b.meanDepth * (b.end - b.start), 0);
  assert.ok(Math.abs(integrated - 1.0) < 1e-12, `expected integrated profile depth 1.0, got ${integrated}`);

  // 3. BAI lacking pseudo-bin 37450 (only n_no_coor present) must report null mappedReads/totalReads, never 0
  const parsedBai = await parseBaiIndex(oneBpBai);
  parsedBai.refs[0].pseudoStats = null;
  const noPseudoCov = await analyzeBamCoverage(oneBpBam, {
    baiSource: parsedBai,
    bedSource: new File(['chr1\t100\t101\tONE\n'], 'one.bed'),
  });
  assert.equal(noPseudoCov.mappedReads, 1);
  assert.equal(noPseudoCov.indexStats.mappedReads, null);
  assert.equal(noPseudoCov.indexStats.totalReads, null);

  // 4. Constant decimal expression (6 × 0.1) must return Moran's I = 0 and zScore = null
  const mConst = computeMoransI([0, 1, 2, 3, 4, 5], [0, 0, 0, 0, 0, 0], [0.1, 0.1, 0.1, 0.1, 0.1, 0.1], { k: 2 });
  assert.equal(mConst.moransI, 0);
  assert.equal(mConst.zScore, null);
});

test('analyzeVariantEffects passOnly excludes unfiltered FILTER="." records unless includeUnfiltered is true', async () => {
  const vcf = [
    '##fileformat=VCFv4.2',
    '##INFO=<ID=CSQ,Number=.,Type=String,Description="Format: Allele|Consequence|IMPACT|SYMBOL">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    'chr17\t7674220\trs1\tC\tT\t.\t.\tCSQ=T|stop_gained|HIGH|TP53',
    'chr17\t7675088\trs2\tC\tT\t99\tLowQual\tCSQ=T|missense_variant|MODERATE|TP53',
    '',
  ].join('\n');
  const bytes = new TextEncoder().encode(vcf);

  const strictPass = await analyzeVariantEffects(bytes, { passOnly: true, pickWorst: true });
  assert.equal(strictPass.matchedCount, 0);
  assert.equal(strictPass.records.length, 0);

  const withUnfiltered = await analyzeVariantEffects(bytes, {
    passOnly: true,
    includeUnfiltered: true,
    pickWorst: true,
  });
  assert.equal(withUnfiltered.matchedCount, 1);
  assert.equal(withUnfiltered.records[0].id, 'rs1');
  assert.equal(withUnfiltered.records[0].filter, '.');

  const unfilteredAll = await analyzeVariantEffects(bytes, { passOnly: false, pickWorst: true });
  assert.equal(unfilteredAll.matchedCount, 2);
});
