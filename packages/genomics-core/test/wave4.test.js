import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { analyzeBamCoverage, parseBaiIndex, parseBamHeader, queryBamRegion } from '../src/indexed.js';
import { mapReadsToReference, parseReadInputs, verifyPlasmidReads } from '../src/mapper.js';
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
import { generateSyntheticAb1 } from '../src/fixtures.js';
import { GenomicsFormatError, GenomicsLimitError } from '../src/io.js';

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

test('Wave 4 Round 1 regressions: BAM measured qualities, circular split export, AB1 trimming, strict FASTQ, and limits', async () => {
  // Deterministic non-repetitive 120 bp reference
  const bases = 'ACGT';
  let s = 1337;
  const refSeq = Array.from({ length: 120 }, () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return bases[(s >>> 16) & 3];
  }).join('');
  const refFa = `>circ120\n${refSeq}\n`;

  // 1) BAM preserves exact measured Phred qualities (forward, reverse, unmapped)
  const fwdSeq = refSeq.slice(10, 50);
  const fwdQuals = Array.from({ length: 40 }, (_, i) => i);
  const fwdQualStr = fwdQuals.map((q) => String.fromCharCode(q + 33)).join('');
  const rc = (seq) => seq.split('').reverse().map((c) => ({ A: 'T', C: 'G', G: 'C', T: 'A' }[c] || 'N')).join('');
  const revSeqOrig = rc(refSeq.slice(50, 90));
  const revQualsOrig = Array.from({ length: 40 }, (_, i) => 5 + i);
  const revQualStr = revQualsOrig.map((q) => String.fromCharCode(q + 33)).join('');
  const unmSeq = 'A'.repeat(40);
  const unmQuals = Array.from({ length: 40 }, (_, i) => (i % 10));
  const unmQualStr = unmQuals.map((q) => String.fromCharCode(q + 33)).join('');
  const fq = [
    `@fwd\n${fwdSeq}\n+\n${fwdQualStr}`,
    `@rev\n${revSeqOrig}\n+\n${revQualStr}`,
    `@unm\n${unmSeq}\n+\n${unmQualStr}`,
    '',
  ].join('\n');

  const mapped = await mapReadsToReference(refFa, fq, { k: 9, w: 3, circular: false });
  assert.equal(mapped.mappedReads, 2);
  assert.equal(mapped.unmappedReads, 1);

  // Decode raw BAM records directly from BGZF stream to verify exact per-base qualities
  const rawBam = new Uint8Array(gunzipSync(mapped.bamBytes));
  const dv = new DataView(rawBam.buffer, rawBam.byteOffset, rawBam.byteLength);
  let off = 4;
  const lText = dv.getUint32(off, true); off += 4 + lText;
  const nRef = dv.getInt32(off, true); off += 4;
  for (let r = 0; r < nRef; r++) {
    const lName = dv.getUint32(off, true); off += 4 + lName + 4;
  }
  const bamQualsByName = new Map();
  while (off < rawBam.byteLength) {
    const bSize = dv.getUint32(off, true); off += 4;
    const lReadName = rawBam[off + 8];
    const nCigar = dv.getUint16(off + 12, true);
    const lSeq = dv.getInt32(off + 16, true);
    const name = new TextDecoder().decode(rawBam.subarray(off + 32, off + 32 + lReadName - 1));
    const qOff = off + 32 + lReadName + nCigar * 4 + Math.ceil(lSeq / 2);
    bamQualsByName.set(name, Array.from(rawBam.subarray(qOff, qOff + lSeq)));
    off += bSize;
  }
  assert.deepEqual(bamQualsByName.get('fwd'), fwdQuals);
  assert.deepEqual(bamQualsByName.get('rev'), [...revQualsOrig].reverse());
  assert.deepEqual(bamQualsByName.get('unm'), unmQuals);

  // 2) Circular origin-spanning read exports split primary + supplementary (0x800) inside [0, 120)
  const wrapRead = refSeq.slice(80, 120) + refSeq.slice(0, 40);
  const wrapFq = `@wrap1\n${wrapRead}\n+\n${'I'.repeat(80)}\n`;
  const circMap = await mapReadsToReference(refFa, wrapFq, { k: 9, w: 3, circular: true });
  assert.equal(circMap.mappedReads, 1);
  assert.equal(circMap.alignments.length, 2);
  const primary = circMap.alignments.find((a) => (a.flag & 0x800) === 0);
  const supp = circMap.alignments.find((a) => (a.flag & 0x800) !== 0);
  assert.ok(primary && supp, 'expected primary and supplementary records');
  assert.equal(primary.pos, 80);
  assert.equal(primary.end, 120);
  assert.equal(primary.cigarStr, '40M40S');
  assert.equal(supp.pos, 0);
  assert.equal(supp.end, 40);
  assert.equal(supp.cigarStr, '40S40M');
  assert.ok(circMap.samText.includes('SA:Z:circ120,1,+,40S40M,'));
  // BAI region fetch at origin [0, 40) finds the wrapped supplementary segment
  const originHits = await queryBamRegion(circMap.bamBytes, circMap.baiBytes, { chrom: 'circ120', start: 0, end: 40 });
  assert.equal(originHits.reads.length, 1);
  assert.equal(originHits.reads[0].start, 0);
  assert.equal(originHits.reads[0].end, 40);

  // 3) AB1 Mott quality trimming uses start/end (trims low-quality ends)
  const ab1Fx = generateSyntheticAb1();
  const ab1Trimmed = await parseReadInputs(ab1Fx.bytes, { trimSanger: true });
  const ab1Untrimmed = await parseReadInputs(ab1Fx.bytes, { trimSanger: false });
  assert.ok(ab1Trimmed.reads[0].seq.length < ab1Untrimmed.reads[0].seq.length, 'expected AB1 Mott trimming to shorten read');

  // 4) Strict FASTQ validation, 254-byte QNAME cap, and 50 kb read length cap
  await assert.rejects(() => parseReadInputs('@a\nACGT\n+\n!\n'), (e) => e instanceof GenomicsFormatError);
  await assert.rejects(() => parseReadInputs('@a\nACGT\nBAD\nIIII\n'), (e) => e instanceof GenomicsFormatError);
  await assert.rejects(() => parseReadInputs('@a\nACGT\n+\n'), (e) => e instanceof GenomicsFormatError);
  await assert.rejects(() => parseReadInputs(`@${'x'.repeat(255)}\nACGTACGTACGT\n+\nIIIIIIIIIIII\n`), (e) => e instanceof GenomicsFormatError);
  await assert.rejects(() => parseReadInputs(`>huge\n${'A'.repeat(60_000)}\n`), (e) => e instanceof GenomicsLimitError);
});

test('Wave 4 Round 1 regressions: Plasmid Verify exact-match consistency, indel quality/allele isolation, consensus majority, and compound features', async () => {
  const bases = 'ACGT';
  let s = 2026;
  const refSeq = Array.from({ length: 120 }, () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return bases[(s >>> 16) & 3];
  }).join('');
  const mutBase = (c) => (c === 'A' ? 'G' : 'A');

  // GenBank with origin-spanning feature join(91..120,1..20) and split feature join(1..15,100..120)
  const gb = [
    'LOCUS       pTEST                   120 bp    DNA     circular SYN 12-DEC-2026',
    'FEATURES             Location/Qualifiers',
    '     CDS             join(91..120,1..20)',
    '                     /label="OriginCDS"',
    '     misc_feature    join(1..15,100..120)',
    '                     /label="SplitFlanks"',
    'ORIGIN',
    `        1 ${refSeq.slice(0, 60).toLowerCase()}`,
    `       61 ${refSeq.slice(60, 120).toLowerCase()}`,
    '//',
    '',
  ].join('\n');

  // 1) Single-read minDepth=1 with SNP at pos 11 (1-based) inside OriginCDS -> NOT exact match, annotates OriginCDS
  const snp11Seq = `${refSeq.slice(0, 10)}${mutBase(refSeq[10])}${refSeq.slice(11)}`;
  const singleRes = await verifyPlasmidReads(gb, `@r1\n${snp11Seq}\n+\n${'I'.repeat(120)}\n`, {
    circular: true, minDepth: 1, minAltFraction: 0.25,
  });
  assert.equal(singleRes.variants.length, 1);
  assert.equal(singleRes.variants[0].pos, 11);
  assert.ok(singleRes.variants[0].features.includes('OriginCDS'));
  assert.ok(!singleRes.verdict.startsWith('PASS'));
  assert.ok(singleRes.variantsVcf.includes('\t.\tPASS\t'));
  assert.ok(singleRes.variantsVcf.includes('##INFO=<ID=AF,Number=A,'));
  assert.ok(singleRes.variantsVcf.includes('##INFO=<ID=FEATURE,Number=.,'));

  // 2) Sub-threshold majority (3 alt vs 2 ref at minAltFraction=0.75) -> never PASS — Exact match; SNP at 61 NOT in SplitFlanks
  const snp61Seq = `${refSeq.slice(0, 60)}${mutBase(refSeq[60])}${refSeq.slice(61)}`;
  const subThreshFq = [
    ...Array.from({ length: 3 }, (_, i) => `@alt${i}\n${snp61Seq}\n+\n${'I'.repeat(120)}`),
    ...Array.from({ length: 2 }, (_, i) => `@ref${i}\n${refSeq}\n+\n${'I'.repeat(120)}`),
    '',
  ].join('\n');
  const subRes = await verifyPlasmidReads(gb, subThreshFq, { circular: false, minDepth: 3, minAltFraction: 0.75 });
  assert.equal(subRes.consensusMatchesRef, false);
  assert.ok(!subRes.verdict.startsWith('PASS'));
  const snp61Res = await verifyPlasmidReads(gb, subThreshFq, { circular: false, minDepth: 3, minAltFraction: 0.25 });
  assert.equal(snp61Res.variants[0].pos, 61);
  assert.ok(!snp61Res.variants[0].features.includes('SplitFlanks'), 'interior gap of compound feature must not match');

  // 3) Q0 insertions are filtered (never AF=2.0); distinct deletions at pos 60 and pos 61 do NOT merge into phantom 2-bp DEL
  const insRead = `${refSeq.slice(0, 60)}CCGT${refSeq.slice(60)}`;
  const q0InsQual = `${'I'.repeat(60)}!!!!${'I'.repeat(60)}`;
  const q0InsFq = [
    ...Array.from({ length: 6 }, (_, i) => `@ins${i}\n${insRead}\n+\n${q0InsQual}`),
    ...Array.from({ length: 3 }, (_, i) => `@ref${i}\n${refSeq}\n+\n${'I'.repeat(120)}`),
    '',
  ].join('\n');
  const q0Res = await verifyPlasmidReads(gb, q0InsFq, { circular: false, minDepth: 3, minAltFraction: 0.25 });
  assert.equal(q0Res.variants.filter((v) => v.type === 'INS').length, 0);

  const del60 = `${refSeq.slice(0, 59)}${refSeq.slice(60)}`;
  const del61 = `${refSeq.slice(0, 60)}${refSeq.slice(61)}`;
  const splitDelFq = [
    ...Array.from({ length: 3 }, (_, i) => `@d60_${i}\n${del60}\n+\n${'I'.repeat(119)}`),
    ...Array.from({ length: 3 }, (_, i) => `@d61_${i}\n${del61}\n+\n${'I'.repeat(119)}`),
    ...Array.from({ length: 4 }, (_, i) => `@r_${i}\n${refSeq}\n+\n${'I'.repeat(120)}`),
    '',
  ].join('\n');
  const splitDelRes = await verifyPlasmidReads(gb, splitDelFq, { circular: false, minDepth: 3, minAltFraction: 0.25 });
  assert.ok(splitDelRes.variants.every((v) => Math.abs(v.lengthDelta) <= 1), 'must not fabricate a 2-bp deletion from disjoint 1-bp deletions');
  // Minority 30% deletions must NOT alter consensus length
  assert.equal(splitDelRes.consensusLength, 120);

  // 4) Explicit circular: false prevents origin-spanning alignments even on circular GenBank
  const wrapRead = refSeq.slice(80, 120) + refSeq.slice(0, 40);
  const linRes = await verifyPlasmidReads(gb, `@w\n${wrapRead}\n+\n${'I'.repeat(80)}\n`, { circular: false, minDepth: 1 });
  assert.equal(linRes.originSpanningReads, 0);
});

test('Wave 4 Round 1 regressions: DE exact limma parity, strict contrast/matrix validation, HTSeq skip, extreme df, and 150k plot', async () => {
  // 1) Exact match against R limma 3.62.2 on Astra's 4-gene homoscedastic reproducer
  const counts4 = 'gene,a,b,c,d\nX,37,65,25,20\nY,25,20,37,65\nZ,65,37,20,25\nW,20,25,65,37\n';
  const design4 = 'sample,condition\na,ctrl\nb,ctrl\nc,trt\nd,trt\n';
  const de4 = await analyzeDifferentialExpression(counts4, design4, {
    normalization: 'cpm', minTotalCount: 0, fdrThreshold: 0.05, lfcThreshold: 0,
  });
  const geneX = de4.genes.find((g) => g.gene === 'X');
  assert.equal(de4.priorDf, Infinity);
  assert.equal(de4.dfTotal, 8);
  assert.ok(Math.abs(de4.priorVar - 0.186633) < 1e-4, `expected priorVar ~0.186633, got ${de4.priorVar}`);
  assert.ok(Math.abs(geneX.stat - (-2.583575)) < 1e-4, `expected t ~-2.583575, got ${geneX.stat}`);
  assert.ok(Math.abs(geneX.padj - 0.032436) < 1e-4, `expected padj ~0.032436, got ${geneX.padj}`);
  assert.equal(geneX.direction, 'DOWN');

  // 2) Extreme df and infinite t precision
  assert.ok(Math.abs(studentTTwoSidedPValue(2, 1e16) - 0.0455002638963584) < 1e-12);
  assert.equal(studentTTwoSidedPValue(Infinity, 10), 0);
  assert.equal(studentTTwoSidedPValue(-Infinity, 10), 0);

  // 3) Trailing tab does not shift sample columns; HTSeq summary rows are skipped with warning
  const fx = generateSyntheticExpressionDe();
  const withTrailAndHtseq = fx.counts.text.replace('\n', '\n__no_feature\t999999\t999999\t999999\t10\t10\t10\n')
    .replace('UP_GENE_01\t', 'UP_GENE_01\t')
    .split('\n')
    .map((line, idx) => (idx === 2 ? `${line}\t` : line))
    .join('\n');
  const cleanRes = await analyzeDifferentialExpression(fx.counts.text, fx.design.text);
  const noisyRes = await analyzeDifferentialExpression(withTrailAndHtseq, fx.design.text);
  assert.equal(noisyRes.genes.some((g) => g.gene === '__no_feature'), false);
  assert.equal(noisyRes.upRegulated, cleanRes.upRegulated);
  assert.equal(noisyRes.downRegulated, cleanRes.downRegulated);
  assert.ok(noisyRes.warnings.some((w) => w.includes('__no_feature')));

  // 4) R-style 6-sample header with short first row keeps all 6 samples and skips only the malformed row
  const rHeaderCounts = [
    'Ctrl_1\tCtrl_2\tCtrl_3\tTreated_1\tTreated_2\tTreated_3',
    'SHORT_ROW\t100\t100\t100\t100\t100',
    ...fx.counts.text.trim().split('\n').slice(1),
    '',
  ].join('\n');
  const rRes = await analyzeDifferentialExpression(rHeaderCounts, fx.design.text);
  assert.equal(rRes.samples.length, 6);
  assert.equal(rRes.testedGeneCount, 120);
  assert.ok(rRes.warnings.some((w) => w.includes('malformed')));

  // 5) Explicit unknown or identical contrast groups/columns throw GenomicsFormatError
  await assert.rejects(
    () => analyzeDifferentialExpression(fx.counts.text, fx.design.text, { treatedGroup: 'Placebo' }),
    (e) => e instanceof GenomicsFormatError,
  );
  await assert.rejects(
    () => analyzeDifferentialExpression(fx.counts.text, fx.design.text, { controlGroup: 'Control', treatedGroup: 'Control' }),
    (e) => e instanceof GenomicsFormatError,
  );
  await assert.rejects(
    () => analyzeDifferentialExpression(fx.counts.text, fx.design.text, { groupColumn: 'nonexistent' }),
    (e) => e instanceof GenomicsFormatError,
  );

  // 6) Large 150,000-gene DE plot with lfcThreshold = 0 never overflows call stack
  const bigGenes = Array.from({ length: 150_000 }, (_, i) => ({
    gene: `G${i}`,
    baseMean: 100 + (i % 500),
    log2FoldChange: ((i % 200) - 100) / 25,
    padj: 0.05,
    direction: 'NS',
  }));
  const canvas = createMockCanvas();
  drawDePlot(canvas, { contrastLabel: 'T vs C', upRegulated: 0, downRegulated: 0, fdrThreshold: 0.05, lfcThreshold: 0, genes: bigGenes }, { mode: 'volcano' });
  drawDePlot(canvas, { contrastLabel: 'T vs C', upRegulated: 0, downRegulated: 0, fdrThreshold: 0.05, lfcThreshold: 0, genes: bigGenes }, { mode: 'ma' });
});

test('Wave 4 Round 2 regressions: strict >50% SNP/indel consensus, origin-spanning deletion, junction insertion depth, R-style design tiebreak, 50kb boundary, and raw FASTQ', async () => {
  const bases = 'ACGT';
  let s = 9001;
  const ref120 = Array.from({ length: 120 }, () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return bases[(s >>> 16) & 3];
  }).join('');
  const refFa = `>p120\n${ref120}\n`;
  const otherBases = (c) => bases.split('').filter((b) => b !== c);

  // 1) 3 ref / 4 alt1 / 3 alt2 -> 40% plurality must NOT replace reference base in consensus
  const [alt1, alt2] = otherBases(ref120[50]);
  const rAlt1 = `${ref120.slice(0, 50)}${alt1}${ref120.slice(51)}`;
  const rAlt2 = `${ref120.slice(0, 50)}${alt2}${ref120.slice(51)}`;
  const plurFq = [
    ...Array.from({ length: 3 }, (_, i) => `@ref${i}\n${ref120}\n+\n${'I'.repeat(120)}`),
    ...Array.from({ length: 4 }, (_, i) => `@a1_${i}\n${rAlt1}\n+\n${'I'.repeat(120)}`),
    ...Array.from({ length: 3 }, (_, i) => `@a2_${i}\n${rAlt2}\n+\n${'I'.repeat(120)}`),
    '',
  ].join('\n');
  const plurRes = await verifyPlasmidReads(refFa, plurFq, { circular: false, minDepth: 3, minAltFraction: 0.45 });
  assert.equal(plurRes.consensusMatchesRef, true, '40% plurality must not overwrite consensus reference base');

  // 2) Majority indels (3 alt vs 2 ref) at minAltFraction=0.75 update consensus & NEVER return PASS — Exact match
  const delRead = `${ref120.slice(0, 55)}${ref120.slice(58)}`;
  const subDelFq = [
    ...Array.from({ length: 3 }, (_, i) => `@d${i}\n${delRead}\n+\n${'I'.repeat(117)}`),
    ...Array.from({ length: 2 }, (_, i) => `@r${i}\n${ref120}\n+\n${'I'.repeat(120)}`),
    '',
  ].join('\n');
  const subDelRes = await verifyPlasmidReads(refFa, subDelFq, { circular: false, minDepth: 3, minAltFraction: 0.75 });
  assert.equal(subDelRes.consensusLength, 117);
  assert.equal(subDelRes.consensusMatchesRef, false);
  assert.ok(!subDelRes.verdict.startsWith('PASS'));

  const insRead = `${ref120.slice(0, 60)}TTGG${ref120.slice(60)}`;
  const subInsFq = [
    ...Array.from({ length: 3 }, (_, i) => `@i${i}\n${insRead}\n+\n${'I'.repeat(124)}`),
    ...Array.from({ length: 2 }, (_, i) => `@r${i}\n${ref120}\n+\n${'I'.repeat(120)}`),
    '',
  ].join('\n');
  const subInsRes = await verifyPlasmidReads(refFa, subInsFq, { circular: false, minDepth: 3, minAltFraction: 0.75 });
  assert.equal(subInsRes.consensusLength, 124);
  assert.equal(subInsRes.consensusMatchesRef, false);
  assert.ok(!subInsRes.verdict.startsWith('PASS'));

  // 3) Circular origin-spanning 3-bp deletion (last base + first 2 bases of 120 bp plasmid -> 117 bp consensus)
  const circDelSeq = ref120.slice(2, 119); // 117 bp (deleted pos 119, 0, 1)
  const circDoubled = circDelSeq + circDelSeq;
  const circReads = Array.from({ length: 12 }, (_, i) => {
    const start = (i * 10) % circDelSeq.length;
    const seq = circDoubled.slice(start, start + 80);
    return `@c${i}\n${seq}\n+\n${'I'.repeat(seq.length)}`;
  }).join('\n') + '\n';
  const circDelRes = await verifyPlasmidReads(refFa, circReads, { circular: true, minDepth: 3, minAltFraction: 0.25 });
  assert.equal(circDelRes.consensusLength, 117, `expected 117 bp consensus for origin-spanning 3-bp deletion, got ${circDelRes.consensusLength}`);
  const totalDelBp = circDelRes.variants.filter((v) => v.type === 'DEL').reduce((sum, v) => sum + (-v.lengthDelta), 0);
  assert.equal(totalDelBp, 3, `expected 3 total deleted bp across VCF records, got ${totalDelBp}`);

  // 4) Insertion denominator counts ONLY reads spanning across the junction (not reads ending at anchorPos)
  const endAtAnchor = ref120.slice(0, 60); // ends at pos 59 (anchorPos)
  const juncFq = [
    ...Array.from({ length: 3 }, (_, i) => `@span${i}\n${insRead}\n+\n${'I'.repeat(124)}`),
    ...Array.from({ length: 12 }, (_, i) => `@end${i}\n${endAtAnchor}\n+\n${'I'.repeat(60)}`),
    '',
  ].join('\n');
  const juncRes = await verifyPlasmidReads(refFa, juncFq, { circular: false, minDepth: 3, minAltFraction: 0.25 });
  const insVar = juncRes.variants.find((v) => v.type === 'INS' && v.pos === 60);
  assert.ok(insVar, 'expected insertion to be called when 3/3 junction-spanning reads carry it');
  assert.equal(insVar.depth, 3);
  assert.equal(insVar.altFraction, 1);

  // 5) R-style 6-sample header with 3 short rows and 2 complete rows uses design sample IDs to keep all 6 samples
  const rAmbigCounts = [
    'a\tb\tc\td\te\tf',
    'SHORT1\t10\t20\t30\t40\t50',
    'SHORT2\t11\t21\t31\t41\t51',
    'SHORT3\t12\t22\t32\t42\t52',
    'G1\t100\t110\t105\t400\t420\t410',
    'G2\t200\t190\t210\t195\t205\t200',
    '',
  ].join('\n');
  const rAmbigDesign = 'sample\tcondition\na\tControl\nb\tControl\nc\tControl\nd\tTreated\ne\tTreated\nf\tTreated\n';
  const rAmbigDe = await analyzeDifferentialExpression(rAmbigCounts, rAmbigDesign, { minTotalCount: 0 });
  assert.equal(rAmbigDe.samples.length, 6);
  assert.equal(rAmbigDe.testedGeneCount, 2);
  assert.ok(rAmbigDe.samples.some((x) => x.sample === 'a'));

  // 6) Exact 50 kb reads at BOTH boundaries of a 62 kb reference map accurately with MAPQ 60
  let sBig = 424242;
  const ref62k = Array.from({ length: 62_000 }, () => {
    sBig = (Math.imul(sBig, 1664525) + 1013904223) >>> 0;
    return bases[(sBig >>> 16) & 3];
  }).join('');
  const boundFa = `>left50k\n${ref62k.slice(0, 50_000)}\n>right50k\n${ref62k.slice(12_000, 62_000)}\n`;
  const boundMap = await mapReadsToReference(`>big62k\n${ref62k}\n`, boundFa, { k: 13, w: 9, circular: false });
  assert.equal(boundMap.mappedReads, 2);
  const leftHit = boundMap.alignments.find((a) => a.name === 'left50k');
  const rightHit = boundMap.alignments.find((a) => a.name === 'right50k');
  assert.equal(leftHit.pos, 0);
  assert.equal(leftHit.cigarStr, '50000M');
  assert.equal(rightHit.pos, 12_000);
  assert.equal(rightHit.cigarStr, '50000M');

  // 7) Raw FASTQ quality lines with leading/trailing spaces or tabs and SAM reserved "*" QNAME are rejected
  await assert.rejects(() => parseReadInputs('@a\nACGT\n+\n !!!!\n'), (e) => e instanceof GenomicsFormatError);
  await assert.rejects(() => parseReadInputs('@a\nACGT\n+\n!!!! \n'), (e) => e instanceof GenomicsFormatError);
  await assert.rejects(() => parseReadInputs('@a\nACGT\n+\n\t!!!!\n'), (e) => e instanceof GenomicsFormatError);
  await assert.rejects(() => parseReadInputs('@*\nACGT\n+\nIIII\n'), (e) => e instanceof GenomicsFormatError);
});
