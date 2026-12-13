import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeBamCoverage, parseBaiIndex, parseBamHeader } from '../src/indexed.js';
import { mapReadsToReference, verifyPlasmidReads } from '../src/mapper.js';
import {
  analyzeDifferentialExpression,
  benjaminiHochberg,
  digamma,
  studentTTwoSidedPValue,
  trigamma,
} from '../src/de.js';
import { drawDePlot, drawPlasmidVerifyPlot, drawReadMapperPlot } from '../src/plots-wave4.js';
import {
  generateSyntheticExpressionDe,
  generateSyntheticPlasmidVerify,
  generateSyntheticReadMapper,
} from '../src/fixtures-wave4.js';
import { GenomicsFormatError } from '../src/io.js';

function createMockCanvas() {
  return {
    width: 720,
    height: 380,
    getContext: () => ({
      setTransform() {},
      fillRect() {},
      strokeRect() {},
      fillText() {},
      measureText: () => ({ width: 40 }),
      beginPath() {},
      moveTo() {},
      lineTo() {},
      closePath() {},
      arc() {},
      fill() {},
      stroke() {},
      save() {},
      restore() {},
      setLineDash() {},
      translate() {},
      rotate() {},
      clip() {},
      rect() {},
    }),
  };
}

test('Read Mapper maps synthetic FASTQ reads accurately and exports valid BAM + BAI readable by indexed.js', async () => {
  const fx = generateSyntheticReadMapper();
  const res = await mapReadsToReference(fx.reference.text, fx.reads.text, { k: 11, w: 5 });

  assert.equal(res.totalReads, fx.truth.totalReads);
  assert.equal(res.mappedReads, fx.truth.expectedMapped);
  assert.equal(res.unmappedReads, fx.truth.expectedUnmapped);
  assert.ok(res.meanIdentity > 99.0, `expected >99% identity, got ${res.meanIdentity}`);
  assert.ok(res.breadth1x > 99.5, `expected near-100% breadth1x, got ${res.breadth1x}`);
  assert.ok(res.samText.includes('@HD\tVN:1.6\tSO:coordinate'));

  // Verify exported BAM + BAI round-trip cleanly through our binary BAM/BAI reader
  const hdr = await parseBamHeader(res.bamBytes);
  assert.equal(hdr.refs[0].name, 'syn_amplicon_1');
  assert.equal(hdr.refs[0].length, fx.truth.refLength);
  const bai = await parseBaiIndex(res.baiBytes);
  assert.equal(bai.unplacedUnmapped, fx.truth.expectedUnmapped);
  const cov = await analyzeBamCoverage(res.bamBytes, { baiSource: res.baiBytes });
  assert.equal(cov.totalReads, fx.truth.totalReads);
  assert.equal(cov.mappedReads, fx.truth.expectedMapped);
  assert.equal(cov.unmappedReads, fx.truth.expectedUnmapped);

  const canvas = createMockCanvas();
  drawReadMapperPlot(canvas, res, { mode: 'coverage' });
  drawReadMapperPlot(canvas, res, { mode: 'identity' });
});

test('Plasmid Verify maps circular origin-spanning reads and recovers exact SNP and 3-bp deletion inside GenBank features', async () => {
  const fx = generateSyntheticPlasmidVerify();
  const res = await verifyPlasmidReads(fx.reference.text, fx.reads.text, { circular: 'auto', minDepth: 3, minAltFraction: 0.25 });

  assert.equal(res.plasmidName, 'pSYN_Verify');
  assert.equal(res.circular, true);
  assert.equal(res.mappedReads, fx.truth.totalReads);
  assert.ok(res.originSpanningReads >= 2, `expected origin-spanning reads, got ${res.originSpanningReads}`);
  assert.equal(res.dropoutRegions.length, 0);
  assert.equal(res.variants.length, 2, `expected 2 variants (1 SNP + 1 DEL), got ${JSON.stringify(res.variants)}`);

  const snp = res.variants.find((v) => v.type === 'SNP');
  assert.ok(snp, 'expected SNP discrepancy');
  assert.equal(snp.pos, fx.truth.snpPos1);
  assert.equal(snp.ref, fx.truth.snpRef);
  assert.equal(snp.alt, fx.truth.snpAlt);
  assert.ok(snp.features.includes('sfGFP'), `expected sfGFP feature annotation, got ${snp.features}`);

  const del = res.variants.find((v) => v.type === 'DEL');
  assert.ok(del, 'expected DEL discrepancy');
  assert.equal(del.lengthDelta, -3);
  assert.equal(del.start, fx.truth.delStart0);
  assert.ok(del.features.includes('AmpR'), `expected AmpR feature annotation, got ${del.features}`);
  assert.ok(res.variantsVcf.includes('##fileformat=VCFv4.2'));
  assert.equal(res.consensusLength, fx.truth.length - 3);

  const canvas = createMockCanvas();
  drawPlasmidVerifyPlot(canvas, res, { mode: 'circle' });
  drawPlasmidVerifyPlot(canvas, res, { mode: 'coverage' });
});

test('Differential Expression special functions and Smyth empirical Bayes moderated t-test match mathematical oracles', async () => {
  // Known special-function identities:
  // digamma(1) = -gamma = -0.5772156649015329, trigamma(1) = pi^2 / 6 = 1.6449340668482264
  assert.ok(Math.abs(digamma(1) - (-0.5772156649015329)) < 1e-12);
  assert.ok(Math.abs(trigamma(1) - (Math.PI * Math.PI) / 6) < 1e-12);
  // Two-sided t(df=10) at t=2.2281388519649385 -> p = 0.05 exact
  assert.ok(Math.abs(studentTTwoSidedPValue(2.2281388519649385, 10) - 0.05) < 1e-10);
  // Benjamini-Hochberg exact check
  const bh = benjaminiHochberg([0.001, 0.04, 0.03, 0.5]);
  assert.ok(Math.abs(bh[0] - 0.004) < 1e-12);
  assert.ok(Math.abs(bh[2] - 0.05333333333333334) < 1e-12);
  assert.ok(Math.abs(bh[1] - 0.05333333333333334) < 1e-12);
  assert.ok(Math.abs(bh[3] - 0.5) < 1e-12);

  // Full synthetic DE benchmark: recover all 10 UP and 10 DOWN genes cleanly
  const fx = generateSyntheticExpressionDe();
  const res = await analyzeDifferentialExpression(fx.counts.text, fx.design.text, {
    fdrThreshold: 0.05,
    lfcThreshold: 1.0,
    normalization: 'median-of-ratios',
  });
  assert.equal(res.contrastLabel, 'Treated vs Control');
  assert.equal(res.testedGeneCount, 120);
  assert.equal(res.upRegulated, 10);
  assert.equal(res.downRegulated, 10);
  const calledUp = res.genes.filter((g) => g.direction === 'UP').map((g) => g.gene).sort();
  const calledDown = res.genes.filter((g) => g.direction === 'DOWN').map((g) => g.gene).sort();
  assert.deepEqual(calledUp, [...fx.truth.upGenes].sort());
  assert.deepEqual(calledDown, [...fx.truth.downGenes].sort());

  // Rejects <2 replicates cleanly
  await assert.rejects(
    () => analyzeDifferentialExpression(fx.counts.text, 'sample\tcondition\nCtrl_1\tControl\nTreated_1\tTreated\n'),
    (err) => err instanceof GenomicsFormatError,
  );

  const canvas = createMockCanvas();
  drawDePlot(canvas, res, { mode: 'volcano' });
  drawDePlot(canvas, res, { mode: 'ma' });
});
