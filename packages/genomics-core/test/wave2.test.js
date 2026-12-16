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
  parseGenomeBounds,
  parseGff3,
  parseRegionString,
  serializeBed,
  subtractIntervals,
  summarizeIntervalsByChrom,
} from '../src/intervals.js';
import { analyzeExpressionMap, hierarchicalCluster, parseExpressionMatrix, parseSampleMetadata, symmetricEigen } from '../src/expression.js';
import { analyzeTree, parseNewick, rerootMidpoint, rerootOutgroup, serializeNewick } from '../src/newick.js';
import { analyzePrimers, calculatePrimerTm, reverseComplementDna, runInSilicoPcr, screenDimer, screenHairpin } from '../src/primers.js';
import { analyzeMsaText } from '../src/msa.js';
import { drawMsaAlignment } from '../src/plots-wave2.js';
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

test('Wave 2 review regressions: R headers, skipped NA negative rows, and scale-invariant Jacobi PCA', async () => {
  // R write.table(..., row.names=TRUE) omits the gene column header
  const rTable = 'S1\tS2\tS3\nG1\t10\t200\t300\nG2\t300\t20\t10\nG_BAD\t-5\tNA\t10\n';
  const res = await analyzeExpressionMap(rTable, { normalization: 'log2cpm' });
  assert.deepEqual(res.sampleNames, ['S1', 'S2', 'S3']);
  assert.equal(res.totalGenes, 2);
  assert.equal(res.skippedRows, 1);
  // Rejected row G_BAD (-5, NA) must NOT trigger negative fallback to raw values
  assert.equal(res.normalization, 'log2cpm');

  // Scale-invariant Jacobi PCA on 1e-8 scaled rank-1 matrix
  const tiny = 'gene\tS1\tS2\tS3\nG1\t1e-8\t2e-8\t3e-8\nG2\t2e-8\t4e-8\t6e-8\n';
  const tinyRes = await analyzeExpressionMap(tiny, { normalization: 'none', scaleRows: 'none' });
  assert.ok(tinyRes.pca.varianceExplained[0] > 99.9, `expected ~100% PC1 on rank-1 tiny matrix, got ${tinyRes.pca.varianceExplained[0]}`);
});

test('Wave 2 review regressions: strand-specific chrom summary, genome bounds complement, empty BED, and output cap', () => {
  const a = parseBed('chr1\t100\t200\tA1\t0\t+\n').intervals;
  const b = parseBed('chr1\t100\t200\tB1\t0\t-\n').intervals;
  const globalJac = computeJaccard(a, b, { strandSpecific: true });
  const chromSum = summarizeIntervalsByChrom(a, b, [], { strandSpecific: true });
  assert.equal(globalJac.jaccard, 0);
  assert.equal(chromSum[0].jaccard, 0);

  // Full chromosome bounds via .genome/.fai
  const bounds = parseGenomeBounds('chr1\t500\nchr2\t300\n');
  const comp = complementIntervals(a, { chromBounds: bounds });
  assert.deepEqual(comp.map((x) => [x.chrom, x.start, x.end]), [
    ['chr1', 0, 100],
    ['chr1', 200, 500],
    ['chr2', 0, 300],
  ]);

  // Valid non-empty empty-BED header round-trips to 0 intervals
  const emptyBed = serializeBed([], { includeEmptyHeader: true });
  assert.ok(emptyBed.length > 0);
  assert.equal(parseBed(emptyBed).intervals.length, 0);

  // Dense overlap cap
  const denseA = Array.from({ length: 100 }, (_, i) => ({ chrom: 'chr1', start: 0, end: 1000, name: `a${i}`, strand: '.' }));
  const denseB = Array.from({ length: 100 }, (_, i) => ({ chrom: 'chr1', start: 0, end: 1000, name: `b${i}`, strand: '.' }));
  let cappedAt = null;
  const capped = intersectIntervals(denseA, denseB, { maxOutput: 50, onTruncate: (n) => { cappedAt = n; } });
  assert.equal(capped.length, 50);
  assert.equal(cappedAt, 50);
});

test('Wave 2 review regressions: Newick support preservation, 6000-tip ladder tree, lossless quoting, and cladogram export', async () => {
  // Rerooting must NEVER duplicate or invent bootstrap support values
  const collectSupports = (node, out = []) => {
    const stack = [node];
    while (stack.length) {
      const n = stack.pop();
      if (n.support !== null) out.push(n.support);
      for (const ch of n.children) stack.push(ch);
    }
    return out.sort((a, b) => a - b);
  };
  const t1 = parseNewick('((A:1,B:1)90:2,C:1,D:1);');
  assert.deepEqual(collectSupports(rerootOutgroup(t1, 'A')), [90]);
  const t2 = parseNewick('((A:1,B:1)90:1,((C:1,D:1):1,E:1)80:1);');
  // In t2, both 90 and 80 sit on the single unrooted split {A,B}|{C,D,E} incident to the binary root.
  // Collapsing the binary root retains one support on that split and never invents/duplicates it elsewhere.
  assert.deepEqual(collectSupports(rerootOutgroup(t2, 'C')), [90]);
  const t3 = parseNewick('(((A:1,B:1)90:1,C:1):1,(D:1,E:1)80:1);');
  assert.deepEqual(collectSupports(rerootOutgroup(t3, 'C')), [80, 90]);

  // Quoted semicolon, literal underscore, and tiny branch length 3e-7 must round-trip losslessly
  const special = parseNewick("('A;B':3e-7,Homo_sapiens:0.0000005);");
  assert.deepEqual(special.tips, ['A;B', 'Homo_sapiens']);
  const ser = serializeNewick(special.root);
  assert.ok(!ser.includes(':0,') && !ser.includes(':0)'), `tiny branch length rounded to 0: ${ser}`);
  const reparsed = parseNewick(ser);
  assert.deepEqual(reparsed.tips, ['A;B', 'Homo_sapiens']);

  // Cladogram display mode must NOT alter exported true root-to-tip distances
  const clad = await analyzeTree('(A:0.1,B:0.2);', { showBranchLengths: false });
  assert.equal(clad.useBranchLengths, false);
  assert.ok(Math.abs(clad.tips[0].rootToTipDistance - 0.1) < 1e-9);
  assert.ok(Math.abs(clad.tips[1].rootToTipDistance - 0.2) < 1e-9);

  // 6,000-tip deep ladder tree must parse, layout, and serialize iteratively without stack overflow
  const nLadder = 6000;
  let ladder = 'T0:0.01';
  for (let i = 1; i < nLadder; i++) ladder = `(${ladder},T${i}:0.01):0.01`;
  const deep = parseNewick(`${ladder};`);
  assert.equal(deep.tipCount, nLadder);
  const deepSer = serializeNewick(deep.root);
  assert.ok(deepSer.endsWith(';\n'));
});

test('Wave 2 review regressions: Primer IUPAC rejection, exact Tm pin, circular GenBank PCR, repeat cap, and invalid template', async () => {
  // Degenerate IUPAC R and RNA U must be rejected, never silently deleted
  assert.throws(() => calculatePrimerTm('ACGTTGCARGCTTGACCTGAGG'), /non-ACGT/);
  assert.throws(() => calculatePrimerTm('ACGTTGCUAGCUUGACCUGAGG'), /non-ACGT/);

  // Pin exact SantaLucia 1998 + Owczarzy 2008 Eq. 18-20 reference Tm (50 mM Na+, 1.5 mM Mg2+, 0.2 mM dNTP, 250 nM):
  // dH = -156.30 kcal/mol, dS = -422.00 cal/(mol*K), Tm(1M) = 70.394 C, Owczarzy mixed regime => 61.198 C.
  const refTm = calculatePrimerTm('GCTAGCATGCTAGCATGCAT', { naMm: 50, mgMm: 1.5, dntpMm: 0.2, primerNm: 250 });
  assert.ok(Math.abs(refTm.dH - (-156.3)) < 1e-6, `expected dH -156.3, got ${refTm.dH}`);
  assert.ok(Math.abs(refTm.dS - (-422.0)) < 1e-6, `expected dS -422.0, got ${refTm.dS}`);
  assert.ok(Math.abs(refTm.tmC - 61.198) < 0.05, `expected ~61.198 C, got ${refTm.tmC.toFixed(3)} C`);

  // Circular GenBank template origin-spanning amplicon
  const fwd = 'GCTAGCATGCTAGCATGCAT';
  const rev = 'CGTACGATCGATCGATGCTA';
  const revBind = reverseComplementDna(rev);
  const seq = `${'A'.repeat(40)}${revBind}${'T'.repeat(200)}${fwd}${'C'.repeat(40)}`;
  const gb = `LOCUS       pCIRC      ${seq.length} bp    DNA     circular SYN 12-DEC-2026\nORIGIN\n        1 ${seq.toLowerCase()}\n//\n`;
  const circRes = await analyzePrimers(gb, { forwardPrimer: fwd, reversePrimer: rev });
  assert.equal(circRes.templates[0].isCircular, true);
  assert.equal(circRes.amplicons.length, 1);
  // Origin-spanning amplicon: 20 (fwd) + 40 (C) + 40 (A) + 20 (revBind) = 120 bp
  assert.equal(circRes.amplicons[0].length, 120);

  // Repetitive template must stay bounded and fast without OOM
  const repeat = `>REP\n${'ACGT'.repeat(500)}\n`;
  const repRes = await analyzePrimers(repeat, { forwardPrimer: 'ACGTACGTACGTAC', reversePrimer: 'ACGTACGTACGTAC', maxMismatches: 0 });
  assert.ok(repRes.amplicons.length <= 500);
  assert.ok(repRes.warnings.some((w) => /capped output/i.test(w)));

  // Empty/invalid template must throw instead of silently passing
  await assert.rejects(() => analyzePrimers('not a fasta file\n', { forwardPrimer: fwd, reversePrimer: rev }), /No valid FASTA/);
});

test('Wave 2 review regressions: drawMsaAlignment renders finite coordinates for short 5-col alignments and clamped near-end windows', () => {
  const texts = [];
  const rects = [];
  const mockCanvas = {
    width: 600,
    height: 300,
    getContext: () => ({
      setTransform() {},
      fillRect(x, y, w, h) { rects.push([x, y, w, h]); },
      strokeRect() {},
      fillText(text, x, y) { texts.push({ text: String(text), x, y }); },
      beginPath() {},
      moveTo() {},
      lineTo() {},
      stroke() {},
      save() {},
      restore() {},
    }),
  };

  const shortMsa = analyzeMsaText('>s1\nACGTA\n>s2\nACGTT\n');
  drawMsaAlignment(mockCanvas, shortMsa, { windowStart: 1, windowWidth: 60 });
  assert.ok(texts.some((t) => t.text.includes('cols 1–5')), 'short alignment header reports cols 1–5');
  assert.ok(rects.length > 1 && rects.every((r) => r.every(Number.isFinite)), 'all drawn rects have finite geometry');
  assert.ok(texts.every((t) => Number.isFinite(t.x) && Number.isFinite(t.y)), 'all drawn labels have finite coordinates');

  texts.length = 0;
  rects.length = 0;
  const fx = generateSyntheticMsa();
  const fullMsa = analyzeMsaText(fx.alignment.text);
  drawMsaAlignment(mockCanvas, fullMsa, { windowStart: fullMsa.columnCount - 1, windowWidth: 60 });
  assert.ok(texts.some((t) => t.text.includes(`cols ${fullMsa.columnCount - 1}–${fullMsa.columnCount}`)), 'near-end window clamps to alignment length');
  assert.ok(rects.length > 1 && rects.every((r) => r.every(Number.isFinite)), 'clamped near-end rects have finite geometry');
  assert.ok(texts.every((t) => Number.isFinite(t.x) && Number.isFinite(t.y)), 'clamped near-end labels have finite coordinates');
});

test('Wave 2 Round 2 regressions: exact large Jaccard, strict genome bounds + complement clamp, MessageChannel ladder transfer, lossless Newick, quoted/trailing TSV, and best-K PCR', async () => {
  // 1. Exact Jaccard above 250k overlaps (never silently corrupted by export cap)
  const nLarge = 260_000;
  const bigA = [];
  const bigB = [];
  for (let i = 0; i < nLarge; i++) {
    const base = i * 4;
    bigA.push({ chrom: 'chr1', start: base, end: base + 2, name: '', strand: '.' });
    bigB.push({ chrom: 'chr1', start: base + 1, end: base + 3, name: '', strand: '.' });
  }
  let jacCapped = null;
  const jac = computeJaccard(bigA, bigB, { maxOutput: 5000, onTruncate: (cap) => { jacCapped = cap; } });
  assert.equal(jac.intersectionBp, nLarge);
  assert.equal(jac.unionBp, nLarge * 3);
  assert.equal(jac.nIntersections, nLarge);
  assert.ok(Math.abs(jac.jaccard - (1 / 3)) < 1e-12);
  assert.equal(jac.intersections.length, 5000);
  assert.equal(jacCapped, 5000);

  // 2. Strict parseGenomeBounds rejects BED lines, numeric BED5 when allowFai=false, and duplicate contigs;
  // complementIntervals clamps to supplied bounds
  assert.deepEqual(parseGenomeBounds('chr1\t100\t200\tpeak1\n'), {});
  assert.deepEqual(parseGenomeBounds('chr1\t500\nchr1\t600\n'), {});
  assert.deepEqual(parseGenomeBounds('chr1\t500\t6\t60\t61\n', { allowFai: false }), {});
  assert.deepEqual(parseGenomeBounds('chr1\t500\nchr2\t300\n'), { chr1: 500, chr2: 300 });
  assert.deepEqual(parseGenomeBounds('chr1\t500\t6\t60\t61\n', { allowFai: true }), { chr1: 500 });
  const clamped = complementIntervals([{ chrom: 'chr1', start: 100, end: 200 }], { chromBounds: { chr1: 50 } });
  assert.deepEqual(clamped.map((c) => [c.start, c.end]), [[0, 50]]);

  // 3. 6,000-tip ladder tree transfers cleanly over MessageChannel when `root` is stripped
  let ladder = 'T0:0.01';
  for (let i = 1; i < 6000; i++) ladder = `(${ladder},T${i}:0.01):0.01`;
  const treeRes = await analyzeTree(`${ladder};`);
  const { root: _dropRoot, ...workerPayload } = treeRes;
  const { port1, port2 } = new MessageChannel();
  const received = await new Promise((resolve, reject) => {
    port2.onmessage = (ev) => resolve(ev.data);
    port2.onmessageerror = reject;
    port1.postMessage(workerPayload);
  });
  port1.close();
  port2.close();
  assert.equal(received.tipCount, 6000);
  assert.equal(received.layout.nodes.length, treeRes.layout.nodes.length);

  // 4. Quoted numeric internal Newick label stays name (not support) & full-precision branch length survives
  const numLabelTree = parseNewick("((A:0.1234567890123,B:1)'95':0.5,C:1);");
  const serNum = serializeNewick(numLabelTree.root);
  assert.ok(serNum.includes("'95'"), `expected quoted internal label '95', got ${serNum}`);
  assert.ok(serNum.includes('0.1234567890123'), `expected full-precision branch length, got ${serNum}`);
  const reparsedNum = parseNewick(serNum);
  const clade = reparsedNum.root.children[0];
  assert.equal(clade.name, '95');
  assert.equal(clade.support, null);
  assert.equal(clade.children[0].length, 0.1234567890123);

  // 5. Quoted R-style TSV matches unquoted metadata, and trailing tab does NOT mis-shift header
  const rQuotedTsv = '"S1"\t"S2"\n"G1"\t10\t20\n"G2"\t30\t40\n';
  const parsedQuoted = parseExpressionMatrix(rQuotedTsv);
  assert.deepEqual(parsedQuoted.sampleNames, ['S1', 'S2']);
  assert.deepEqual(parsedQuoted.genes, ['G1', 'G2']);
  const metaMatch = parseSampleMetadata('sample\tgroup\nS1\tCtrl\nS2\tTreat\n', parsedQuoted.sampleNames);
  assert.equal(metaMatch.matchedCount, 2);

  const trailingTabTsv = 'gene\tS1\tS2\nG1\t1\t2\t\nG2\t3\t4\t\n';
  const parsedTrailing = parseExpressionMatrix(trailingTabTsv);
  assert.deepEqual(parsedTrailing.sampleNames, ['S1', 'S2']);
  assert.deepEqual(parsedTrailing.genes, ['G1', 'G2']);

  // R-style shifted header where row 1 has a missing final value must still detect R-shift and skip row 1
  const rMissingFirst = 'S1\tS2\tS3\nG1\t10\t20\t\nG2\t30\t40\t50\nG3\t60\t70\t80\n';
  const parsedRMissing = parseExpressionMatrix(rMissingFirst);
  assert.deepEqual(parsedRMissing.sampleNames, ['S1', 'S2', 'S3']);
  assert.deepEqual(parsedRMissing.genes, ['G2', 'G3']);
  assert.equal(parsedRMissing.skippedRows, 1);

  // Stray quote inside unquoted gene ID must not swallow the rest of the TSV row
  const strayQuoteTsv = 'gene\tS1\tS2\nG1"x\t10\t20\nG2\t30\t40\n';
  const parsedStray = parseExpressionMatrix(strayQuoteTsv);
  assert.deepEqual(parsedStray.genes, ['G1"x', 'G2']);

  // 6. Capped in-silico PCR retains best (0-mismatch) amplicon even when it occurs after many 1-mismatch hits
  const fwd = 'GCTAGCATGCTAGCATGCAT';
  const fwd1mm = 'ACTAGCATGCTAGCATGCAT';
  const rev = 'CGTACGATCGATCGATGCTA';
  const revBind = reverseComplementDna(rev);
  const noisy = Array.from({ length: 12 }, () => `${fwd1mm}${'A'.repeat(30)}${revBind}${'T'.repeat(20)}`).join('');
  const tplSeq = `${noisy}${fwd}${'G'.repeat(40)}${revBind}`;
  const pcr = runInSilicoPcr(
    [{ chrom: 'chr1', sequence: tplSeq, isCircular: false }],
    fwd,
    rev,
    { maxMismatches: 1, maxAmpliconBp: 500, maxAmplicons: 5 },
  );
  assert.equal(pcr.amplicons.length, 5);
  assert.equal(pcr.truncatedAmplicons, true);
  assert.equal(pcr.amplicons[0].mismatches, 0);
});
