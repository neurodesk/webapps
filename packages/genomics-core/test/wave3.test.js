import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeBamCoverage,
  parseBaiIndex,
  parseBamHeader,
  parseBigWigHeader,
  parseTabixIndex,
  queryBamRegion,
  queryBigWig,
  queryTabixVcf,
} from '../src/indexed.js';
import { analyzeSingleCellDataset, analyzeSpatialDataset, computeMoransI, parseMatrixMarket } from '../src/singlecell.js';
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

  // Full coverage QC with BED targets
  const bedFile = new File([fx.bed.text], fx.bed.filename, { type: 'text/plain' });
  const cov = await analyzeBamCoverage(fx.bam.bytes, { baiSource: fx.bai.bytes, bedSource: bedFile, targetDepth: 20 });
  assert.equal(cov.totalReads, fx.truth.totalReads);
  assert.equal(cov.mappedReads, fx.truth.mappedReads);
  assert.equal(cov.unmappedReads, fx.truth.unmappedReads);
  assert.equal(cov.duplicateReads, fx.truth.duplicateReads);
  assert.ok(Math.abs(cov.meanDepth - fx.truth.targetMeanDepth) < 1e-6);
  assert.ok(Math.abs(cov.breadth20x - fx.truth.targetBreadth20x) < 1e-6);
  assert.equal(cov.perTarget.length, 3);
  assert.equal(cov.perTarget[0].meanDepth, 30);
  assert.equal(cov.perTarget[1].meanDepth, 15);
  assert.equal(cov.perTarget[2].meanDepth, 25);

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
