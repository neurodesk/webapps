import assert from 'node:assert/strict';
import test from 'node:test';
import {
  complementIntervals,
  computeJaccard,
  detectTrackFormat,
  intersectIntervals,
  mergeIntervals,
  parseBed,
  parseBedGraph,
  parseFastaTracks,
  parseGff3,
  parseRegionString,
  serializeBed,
  subtractIntervals,
} from '../src/intervals.js';
import { analyzeExpressionMap, hierarchicalCluster, symmetricEigen } from '../src/expression.js';
import { analyzeTree, parseNewick, rerootMidpoint, rerootOutgroup, serializeNewick } from '../src/newick.js';
import { analyzePrimers, calculatePrimerTm, reverseComplementDna, screenDimer, screenHairpin } from '../src/primers.js';
import { analyzeMsaText } from '../src/msa.js';
import {
  generateSyntheticExpressionMatrix,
  generateSyntheticGenomeTracks,
  generateSyntheticIntervals,
  generateSyntheticMsa,
  generateSyntheticNewick,
  generateSyntheticPcrTemplate,
} from '../src/fixtures-wave2.js';

test('BED, bedGraph, GFF3, and FASTA parsers preserve exact coordinates and detect formats', () => {
  const fx = generateSyntheticGenomeTracks();
  assert.equal(detectTrackFormat('foo.gff3', fx.gff3.text), 'gff');
  assert.equal(detectTrackFormat('foo.bed', fx.bed.text), 'bed');
  assert.equal(detectTrackFormat('foo.bedgraph', fx.bedgraph.text), 'bedgraph');

  const gff = parseGff3(fx.gff3.text);
  assert.equal(gff.features.length, fx.truth.gffFeatures);
  // 1-based GFF3 [401, 2200] -> 0-based half-open [400, 2200)
  assert.equal(gff.features[0].start, 400);
  assert.equal(gff.features[0].end, 2200);
  assert.equal(gff.features[0].name, 'SYN1');

  const bed = parseBed(fx.bed.text);
  assert.equal(bed.intervals.length, fx.truth.bedIntervals);
  assert.equal(bed.intervals[0].start, 250);
  assert.equal(bed.intervals[0].end, 520);

  const bg = parseBedGraph(fx.bedgraph.text);
  assert.equal(bg.bins.length, fx.truth.bedGraphBins);
  assert.equal(bg.maxValue, fx.truth.maxSignal);

  const fa = parseFastaTracks('>chr1 demo\nACGTACGT\nTTAA\n');
  assert.equal(fa.records[0].chrom, 'chr1');
  assert.equal(fa.records[0].length, 12);
  assert.equal(fa.records[0].sequence, 'ACGTACGTTTAA');

  const reg = parseRegionString('chr1:1,001-2,500');
  assert.deepEqual(reg, { chrom: 'chr1', start: 1000, end: 2500 });
  assert.throws(() => parseRegionString('chr1:0-100'), /Invalid region coordinates/);
});

test('Interval algebra matches exact bedtools merge, intersect, subtract, complement, and jaccard semantics', () => {
  const fx = generateSyntheticIntervals();
  const a = parseBed(fx.trackA.text).intervals;
  const b = parseBed(fx.trackB.text).intervals;

  const mergedA = mergeIntervals(a);
  assert.equal(mergedA.length, 3);
  assert.deepEqual(mergedA.map((x) => [x.chrom, x.start, x.end]), [
    ['chr1', 100, 450],
    ['chr1', 800, 1000],
    ['chr2', 0, 500],
  ]);

  const inter = intersectIntervals(mergedA, b);
  assert.deepEqual(inter.map((x) => [x.chrom, x.start, x.end]), [
    ['chr1', 200, 350],
    ['chr1', 900, 1000],
    ['chr2', 400, 500],
  ]);

  const sub = subtractIntervals(mergedA, b);
  assert.deepEqual(sub.map((x) => [x.chrom, x.start, x.end]), [
    ['chr1', 100, 200],
    ['chr1', 350, 450],
    ['chr1', 800, 900],
    ['chr2', 0, 400],
  ]);

  const comp = complementIntervals(mergedA);
  assert.deepEqual(comp.map((x) => [x.chrom, x.start, x.end]), [
    ['chr1', 0, 100],
    ['chr1', 450, 800],
  ]);

  const jac = computeJaccard(a, b);
  assert.equal(jac.mergedABp, fx.truth.mergedABp);
  assert.equal(jac.mergedBBp, fx.truth.mergedBBp);
  assert.equal(jac.intersectionBp, fx.truth.intersectionBp);
  assert.equal(jac.unionBp, fx.truth.unionBp);
  assert.ok(Math.abs(jac.jaccard - fx.truth.jaccard) < 1e-12);
  assert.match(serializeBed(inter), /^chr1\t200\t350\t/);
});

test('Expression map separates Control and Treated samples cleanly on PC1 and clusters them', async () => {
  const fx = generateSyntheticExpressionMatrix();
  const res = await analyzeExpressionMap(fx.matrix.text, {
    metadataFile: fx.metadata.text,
    normalization: 'log2cpm',
    topGenes: 30,
    scaleRows: 'zscore',
    linkage: 'average',
  });
  assert.equal(res.totalGenes, fx.truth.totalGenes);
  assert.equal(res.totalSamples, fx.truth.totalSamples);
  assert.equal(res.metadata.matchedCount, 8);
  assert.equal(res.heatmap.genes.length, 30);
  // PC1 must explain the dominant Control-vs-Treated axis (> 70% variance)
  assert.ok(res.pca.varianceExplained[0] > 70, `expected PC1 > 70%, got ${res.pca.varianceExplained[0]}`);
  const ctrlSign = Math.sign(res.pca.scores[0].pc1);
  for (let i = 0; i < 4; i++) assert.equal(Math.sign(res.pca.scores[i].pc1), ctrlSign);
  for (let i = 4; i < 8; i++) assert.equal(Math.sign(res.pca.scores[i].pc1), -ctrlSign);

  // Verify Jacobi eigen accuracy on known symmetric 2x2 matrix [[3, 1], [1, 3]] -> eigenvalues 4 and 2
  const eig = symmetricEigen(new Float64Array([3, 1, 1, 3]), 2);
  assert.ok(Math.abs(eig[0].value - 4) < 1e-10);
  assert.ok(Math.abs(eig[1].value - 2) < 1e-10);

  // Verify UPGMA clustering produces deterministic full leaf permutation
  const cl = hierarchicalCluster([new Float64Array([0, 0]), new Float64Array([10, 10]), new Float64Array([0.1, 0.1])]);
  assert.deepEqual([...cl.order].sort((a, b) => a - b), [0, 1, 2]);
});

test('Newick parser, midpoint rooting, outgroup rooting, and metadata join are exact', async () => {
  const fx = generateSyntheticNewick();
  const parsed = parseNewick(fx.tree.text);
  assert.equal(parsed.tipCount, fx.truth.tipCount);
  assert.equal(parsed.hasBranchLengths, true);

  // Quoted labels & nested comments
  const quoted = parseNewick("('Homo sapiens'[&note=1]:0.1,'Pan troglodytes':0.2);");
  assert.deepEqual(quoted.tips, ['Homo sapiens', 'Pan troglodytes']);

  const mid = rerootMidpoint(parsed);
  const midNewick = serializeNewick(mid);
  const reparsedMid = parseNewick(midNewick);
  assert.equal(reparsedMid.tipCount, fx.truth.tipCount);

  const out = rerootOutgroup(parsed, 'Nematode');
  assert.equal(out.children.some((c) => c.name === 'Nematode'), true);

  const full = await analyzeTree(fx.tree.text, {
    metadataFile: fx.metadata.text,
    rooting: 'midpoint',
  });
  assert.equal(full.metadata.matchedCount, 10);
  assert.equal(full.groups.length, 3);
  assert.throws(() => parseNewick('(A:0.1,B:0.2'), /Expected/);
});

test('Primer Check SantaLucia/Owczarzy Tm, dimer/hairpin screening, and in-silico PCR are accurate', async () => {
  const fx = generateSyntheticPcrTemplate();
  const tm = calculatePrimerTm(fx.forwardPrimer, { naMm: 50, mgMm: 1.5, dntpMm: 0.2, primerNm: 250 });
  // 20-mer 50% GC primer under 50 mM Na+, 1.3 mM free Mg2+ should melt around 57–64 C
  assert.ok(tm.tmC > 55 && tm.tmC < 66, `unexpected Tm: ${tm.tmC}`);
  assert.equal(tm.gcPercent, 50);

  // Increasing Mg2+ must increase Tm (Owczarzy 2008 stabilization)
  const tmHighMg = calculatePrimerTm(fx.forwardPrimer, { naMm: 50, mgMm: 3.0, dntpMm: 0.2, primerNm: 250 });
  assert.ok(tmHighMg.tmC > tm.tmC);

  // Strong 3'-extensible self-dimer must be flagged
  const dimer = screenDimer('AAAAAAAAAAGGCGCGCC', 'AAAAAAAAAAGGCGCGCC');
  assert.ok(dimer.dG37 < -5, `expected strong dimer dG, got ${dimer.dG37}`);
  assert.equal(dimer.involves3Prime, true);

  // Strong stem-loop hairpin must be detected
  const hp = screenHairpin('GCGCGCAAAAGCGCGC');
  assert.ok(hp.stemLength >= 6 && hp.dG37 < -2);

  // In-silico PCR on synthetic 900 bp template must find exact 420 bp amplicon at start 200
  const res = await analyzePrimers(fx.template.text, {
    forwardPrimer: fx.forwardPrimer,
    reversePrimer: fx.reversePrimer,
  });
  assert.equal(res.amplicons.length, 1);
  assert.equal(res.amplicons[0].length, fx.truth.ampliconLength);
  assert.equal(res.amplicons[0].start, fx.truth.ampliconStart);
  assert.equal(res.amplicons[0].mismatches, 0);
  assert.equal(reverseComplementDna('ACGT'), 'ACGT');
});

test('MSA parser handles aligned FASTA and Clustal, computes conservation and identity, and rejects unequal lengths', () => {
  const fx = generateSyntheticMsa();
  const res = analyzeMsaText(fx.alignment.text);
  assert.equal(res.format, 'fasta');
  assert.equal(res.alphabet, 'protein');
  assert.equal(res.sequenceCount, fx.truth.sequenceCount);
  assert.equal(res.columnCount, fx.truth.columnCount);
  assert.equal(res.identityMatrix.values[0][1], 100);
  assert.ok(res.meanConservation > 0.7);
  assert.ok(res.invariantSites > 35);

  const clustal = [
    'CLUSTAL W (1.83) multiple sequence alignment',
    '',
    'seq1   ACGTACGT 8',
    'seq2   ACGTTCGT 8',
    '       **** ***',
    '',
    'seq1   AAAA 12',
    'seq2   AAAA 12',
    '       ****',
  ].join('\n');
  const cres = analyzeMsaText(clustal);
  assert.equal(cres.format, 'clustal');
  assert.equal(cres.alphabet, 'dna');
  assert.equal(cres.columnCount, 12);
  assert.equal(cres.invariantSites, 11);
  assert.ok(Math.abs(cres.identityMatrix.values[0][1] - (11 / 12) * 100) < 1e-9);

  assert.throws(() => analyzeMsaText('>a\nACGT\n>b\nACG\n'), /Unequal aligned sequence lengths/);
});
