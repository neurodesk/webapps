import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'fflate';
import { GenomicsLimitError, readBoundedText } from '../src/io.js';
import { encodeBgzf } from '../src/fixtures.js';
import { formatStatusWithNotice } from '../src/report.js';
import {
  analyzeTree,
  parseNewick,
  parseTipMetadata,
  rerootMidpoint,
  rerootOutgroup,
  serializeNewick,
} from '../src/newick.js';
import {
  complementIntervals,
  computeJaccard,
  harmonizeChromBounds,
  harmonizeTrackChroms,
  intersectIntervals,
  parseBed,
  parseBedGraph,
  parseGenomeBounds,
  parseGff3,
  parseIntervalFile,
  parseTrackFile,
  resolveGenomeRegion,
  subtractIntervals,
} from '../src/intervals.js';
import { analyzePafSynteny } from '../src/synteny.js';

function collectCanonicalSplits(root) {
  const tips = [];
  const collectTips = (n) => {
    if (!n.children.length) {
      tips.push(n.name);
      return [n.name];
    }
    const list = [];
    for (const ch of n.children) list.push(...collectTips(ch));
    return list;
  };
  collectTips(root);
  const allTips = [...tips].sort();
  const ref = allTips[0];
  const splits = new Map();

  const walk = (n) => {
    if (!n.children.length) return [n.name];
    const sub = [];
    for (const ch of n.children) sub.push(...walk(ch));
    if (sub.length >= 2 && allTips.length - sub.length >= 2) {
      const subSet = new Set(sub);
      const canon = subSet.has(ref)
        ? allTips.filter((t) => !subSet.has(t)).join(',')
        : [...subSet].sort().join(',');
      const label = n.support !== null && n.support !== undefined
        ? String(n.support)
        : (n.name || null);
      if (label !== null) {
        if (!splits.has(canon)) splits.set(canon, []);
        splits.get(canon).push(label);
      } else if (!splits.has(canon)) {
        splits.set(canon, []);
      }
    }
    return sub;
  };
  walk(root);
  return splits;
}

test('rerooting preserves IQ-TREE a/b supports and GTDB number:taxon labels on exact splits', async () => {
  const iqNewick = '(Frog:0.3,((Human:0.1,Seal:0.15)92.5/87:0.08,(Cow:0.12,Whale:0.11)99.7/100:0.09)100/100:0.2,(Mouse:0.2,Rat:0.18)99.8/100:0.25);';
  const orig = parseNewick(iqNewick);
  const origSplits = collectCanonicalSplits(orig.root);
  assert.equal(origSplits.size, 4);

  for (const rooting of ['outgroup', 'midpoint']) {
    const res = await analyzeTree(iqNewick, { rooting, outgroupTip: 'Human' });
    assert.ok(!res.warnings.some((w) => /Internal node name/i.test(w)), `unexpected warning on IQ-TREE: ${res.warnings}`);
    const reparsed = parseNewick(res.newick);
    const outSplits = collectCanonicalSplits(reparsed.root);
    assert.equal(outSplits.size, origSplits.size);
    for (const [split, labels] of origSplits.entries()) {
      assert.deepEqual(outSplits.get(split), labels, `split ${split} mismatch on ${rooting}: ${res.newick}`);
    }
  }

  // GTDB quoted 'number:taxon' labels must also stay on their splits and re-quote validly
  const gtdb = "((A:0.1,B:0.1)'100.0:p__Firmicutes':0.2,((C:0.1,D:0.1)'95.2:c__Bacilli':0.15,E:0.2)'88.0:d__Bacteria':0.1,F:0.3);";
  const gtdbOrig = parseNewick(gtdb);
  const gtdbSplits = collectCanonicalSplits(gtdbOrig.root);
  const gtdbOut = rerootOutgroup(gtdbOrig, 'C');
  const gtdbSer = serializeNewick(gtdbOut);
  const gtdbReparsed = parseNewick(gtdbSer);
  const gtdbOutSplits = collectCanonicalSplits(gtdbReparsed.root);
  for (const [split, labels] of gtdbSplits.entries()) {
    assert.deepEqual(gtdbOutSplits.get(split), labels, `GTDB split ${split} mismatch: ${gtdbSer}`);
  }

  // Non-support internal node names trigger a warning when rerooted
  const namedRes = await analyzeTree('((A:0.1,B:0.1)CladeX:0.2,C:0.3,D:0.3);', { rooting: 'outgroup', outgroupTip: 'A' });
  assert.ok(namedRes.warnings.some((w) => /Internal node name/i.test(w)));

  // Scientific-notation (1.00e+00, 9.5E-01) and leading-dot (.95, .80) supports stay on their splits
  for (const nwk of [
    '((A:1,B:1)1.00e+00:1,(C:1,D:1)9.5E-01:1,E:1);',
    '((A:1,B:1).95:1,(C:1,D:1).80:1,E:1);',
  ]) {
    const pOrig = parseNewick(nwk);
    const sOrig = collectCanonicalSplits(pOrig.root);
    const rOut = await analyzeTree(nwk, { rooting: 'outgroup', outgroupTip: 'C' });
    assert.equal(rOut.warnings.length, 0);
    const sOut = collectCanonicalSplits(parseNewick(rOut.newick).root);
    for (const [sp, labs] of sOrig.entries()) assert.deepEqual(sOut.get(sp), labs);
  }

  // Non-numeric forms like 95% or /95 emit the internal-name rerooting warning
  for (const nwk of [
    '((A:1,B:1)95%:1,(C:1,D:1)80%:1,E:1);',
    '((A:1,B:1)/95:1,(C:1,D:1)88/:1,E:1);',
  ]) {
    const rWarn = await analyzeTree(nwk, { rooting: 'outgroup', outgroupTip: 'C' });
    assert.ok(rWarn.warnings.some((w) => /Internal node name/i.test(w)));
  }

  // Quoted support-like internal node names keep quotes on serialization so they stay node names on reparse
  const quotedName = "((A:1,B:1)'95/99':1,C:1);";
  const qParsed = parseNewick(quotedName);
  const qSer = serializeNewick(qParsed.root);
  assert.ok(qSer.includes("'95/99'"), `expected quotes preserved in ${qSer}`);
  const qReparsed = parseNewick(qSer);
  assert.equal(qReparsed.root.children[0].name, '95/99');
  assert.equal(qReparsed.root.children[0].support, null);
});

test('rerooting ASTRAL-III partial-length trees preserves missing terminal lengths and warns on midpoint', async () => {
  // Binary-rooted ASTRAL-III layout where root has internal child with length and lengthless outgroup tip
  const astralRooted = '(((Chimpanzee,Human):0.5,Gorilla):0.25,Chicken);';
  const outRes = await analyzeTree(astralRooted, { rooting: 'outgroup', outgroupTip: 'Chicken' });
  assert.ok(Math.abs(outRes.totalBranchLength - 0.75) < 1e-9, `expected total 0.75, got ${outRes.totalBranchLength}`);
  assert.ok(outRes.tips.every((t) => t.branchLength === null), 'terminal lengths must stay null');
  assert.ok(!/:1(?:[,);]|$)/.test(outRes.newick), `invented :1 branch length in ${outRes.newick}`);
  assert.ok(outRes.warnings.some((w) => /have no length/i.test(w)));

  // Outgroup rerooting onto another tip keeps the exact total measured branch length
  const outHuman = await analyzeTree(astralRooted, { rooting: 'outgroup', outgroupTip: 'Human' });
  assert.ok(Math.abs(outHuman.totalBranchLength - 0.75) < 1e-9, `expected total 0.75, got ${outHuman.totalBranchLength}`);

  // 5-tip ASTRAL-III layout: midpoint matches main (assigns unit length to missing branches) and warns explicitly
  const astralMid = '((((Chimpanzee,Human):0.5,Gorilla):0.25,Orangutan),Chicken);';
  const midRes = await analyzeTree(astralMid, { rooting: 'midpoint' });
  assert.ok(midRes.warnings.some((w) => /Midpoint rooting assigned unit length \(1\) to 5 branch/i.test(w)));

  // Partial-length midpoint rooting places the root at the true midpoint (matching main)
  const partialRoot = await analyzeTree('((A:1,B:1):9,C);', { rooting: 'midpoint' });
  assert.deepEqual(partialRoot.tips.map((t) => t.rootToTipDistance), [5, 5, 5]);
  assert.ok(!partialRoot.warnings.some((w) => /Midpoint rooting assigned unit length/i.test(w)));

  const partialTri = await analyzeTree('(A:0.2,B:0.2,C);', { rooting: 'midpoint' });
  for (const tip of partialTri.tips) {
    assert.ok(Math.abs(tip.rootToTipDistance - 0.6) < 1e-9, `expected 0.6, got ${tip.rootToTipDistance}`);
  }
  assert.ok(partialTri.warnings.some((w) => /Midpoint rooting assigned unit length \(1\) to 1 branch/i.test(w)));

  // Unrooted ASTRAL-III layout (trifurcating root, internal lengths only)
  const unrootedAstral = '((Chimpanzee,Human):0.5,(Gorilla,Orangutan):0.25,Chicken);';
  const unrootedOut = await analyzeTree(unrootedAstral, { rooting: 'outgroup', outgroupTip: 'Chicken' });
  assert.ok(Math.abs(unrootedOut.totalBranchLength - 0.75) < 1e-9);
  assert.ok(unrootedOut.tips.every((t) => t.branchLength === null));

  // Control: normal full-length tree produces no missing-length warnings
  const normal = await analyzeTree('((A:0.1,B:0.2):0.3,C:0.4);', { rooting: 'midpoint' });
  assert.equal(normal.warnings.length, 0);
  assert.ok(Math.abs(normal.totalBranchLength - 1.0) < 1e-9);

  // Midpoint rooting when only one of the two binary root edges has a length uses that known total length (not 1)
  const halfRoot = await analyzeTree('((A:1,B:1),(C:1,D:1):2);', { rooting: 'midpoint' });
  assert.deepEqual(halfRoot.tips.map((t) => t.rootToTipDistance), [2, 2, 2, 2]);
  assert.ok(Math.abs(halfRoot.totalBranchLength - 6) < 1e-9);
  assert.ok(!halfRoot.warnings.some((w) => /Midpoint rooting assigned unit length/i.test(w)));
});

test('BED, bedGraph, and GFF3 accept R scientific-notation integers and reject non-integers', () => {
  const rBed = [
    'chr1\t1e+05\t2e+05\twin1',
    'chr1\t900000\t1e+06\twin2',
    'chr1\t1.5e+05\t2.5e+05\twin3',
    'chr1\t100.5\t200\tbad_float',
    'chr1\t1e-02\t200\tbad_neg_exp',
    'chr1\t1e-400\t200\tbad_underflow',
    'chr1\t1.00000000000000001e5\t200000\tbad_rounding',
    'chr1\t100abc\t200\tbad_suffix',
  ].join('\n');
  const parsedBed = parseBed(rBed, { name: 'windows_R.bed' });
  assert.equal(parsedBed.intervals.length, 3);
  assert.deepEqual(
    parsedBed.intervals.map((iv) => [iv.start, iv.end]),
    [[100000, 200000], [900000, 1000000], [150000, 250000]],
  );
  assert.equal(parsedBed.skipped, 5);
  assert.ok(parsedBed.warnings.some((w) => /scientific-notation/i.test(w)));
  assert.ok(parsedBed.warnings.some((w) => /non-integer coordinates/i.test(w)));

  const rBg = 'chr1\t1e+05\t2e+05\t4.5\nchr1\t100.5\t200\t1.0\n';
  const parsedBg = parseBedGraph(rBg, { name: 'sig_R.bedgraph' });
  assert.equal(parsedBg.bins.length, 1);
  assert.equal(parsedBg.bins[0].start, 100000);
  assert.equal(parsedBg.bins[0].end, 200000);
  assert.equal(parsedBg.skipped, 1);

  const rGff = 'chr1\tsrc\texon\t1e+05\t2e+05\t.\t+\t.\tID=e1\nchr1\tsrc\texon\t100.5\t200\t.\t+\t.\tID=bad\n';
  const parsedGff = parseGff3(rGff, { name: 'ann_R.gff3' });
  assert.equal(parsedGff.features.length, 1);
  assert.equal(parsedGff.features[0].start, 99999);
  assert.equal(parsedGff.features[0].end, 200000);
  assert.equal(parsedGff.skipped, 1);

  // Pandas zero-fraction float coordinates (100000.0) are exact integers and accepted without warnings
  const pandasBed = parseBed('chr1\t100000.0\t200000.0\tp1\nchr2\t5.00\t10.0\tp2\n', { name: 'pandas.bed' });
  assert.deepEqual(pandasBed.intervals.map((iv) => [iv.chrom, iv.start, iv.end]), [
    ['chr1', 100000, 200000],
    ['chr2', 5, 10],
  ]);
  assert.equal(pandasBed.warnings.length, 0);

  const pandasBg = parseBedGraph('chr1\t0.0\t100.0\t1.5\n', { name: 'pandas.bedgraph' });
  assert.equal(pandasBg.bins.length, 1);
  assert.equal(pandasBg.bins[0].start, 0);
  assert.equal(pandasBg.bins[0].end, 100);
  assert.equal(pandasBg.warnings.length, 0);

  const pandasGff = parseGff3('chr1\tsrc\tgene\t11.0\t20.0\t.\t+\t.\tID=g1\n', { name: 'pandas.gff3' });
  assert.equal(pandasGff.features.length, 1);
  assert.equal(pandasGff.features[0].start, 10);
  assert.equal(pandasGff.features[0].end, 20);
  assert.equal(pandasGff.warnings.length, 0);
});

test('parseIntervalFile and parseTrackFile stream past byte limit when interval cap stops early, and byte-limit errors report MB', async () => {
  // Build a gzipped BED whose total unpacked size (~60 KB) is well above maxDecompressedBytes (8 KB),
  // but whose first 10 intervals fit within 1 KB. Streaming must stop at 10 intervals instead of throwing.
  const lines = Array.from({ length: 2000 }, (_, i) => `chr1\t${i * 100}\t${i * 100 + 50}\tpeak_${i}`);
  const gz = gzipSync(new TextEncoder().encode(`${lines.join('\n')}\n`), { mtime: 0 });
  const file = new File([gz], 'large.bed.gz');

  const ivRes = await parseIntervalFile(file, { maxIntervals: 10, maxDecompressedBytes: 8192 });
  assert.equal(ivRes.intervals.length, 10);
  assert.equal(ivRes.truncated, true);
  assert.ok(ivRes.warnings.some((w) => /capped at 10 intervals/i.test(w)));

  const trackRes = await parseTrackFile(file, { maxIntervals: 10, maxDecompressedBytes: 8192 });
  assert.equal(trackRes.intervals.length, 10);
  assert.equal(trackRes.truncated, true);

  // Highly compressible plain, gzip, and BGZF inputs whose first decoded chunk crosses maxDecompressedBytes
  // must all return the exact same capped intervals and warning without throwing.
  const repetitive = 'chr1\t0\t10\n'.repeat(2000);
  const repetitivePlain = new Blob([repetitive]);
  const repetitiveGz = new Blob([gzipSync(new TextEncoder().encode(repetitive), { mtime: 0 })]);
  const repetitiveBgz = new Blob([encodeBgzf(repetitive, 60_000)]);
  const expectedIvs = Array.from({ length: 10 }, () => ['chr1', 0, 10]);
  for (const src of [repetitivePlain, repetitiveGz, repetitiveBgz]) {
    const ivOut = await parseIntervalFile(src, { name: 'rep.bed', maxIntervals: 10, maxDecompressedBytes: 8192 });
    assert.deepEqual(ivOut.intervals.map((x) => [x.chrom, x.start, x.end]), expectedIvs);
    assert.equal(ivOut.truncated, true);
    assert.deepEqual(ivOut.warnings, ['rep.bed: capped at 10 intervals.']);
    const trOut = await parseTrackFile(src, { name: 'rep.bed', maxIntervals: 10, maxDecompressedBytes: 8192 });
    assert.deepEqual(trOut.intervals.map((x) => [x.chrom, x.start, x.end]), expectedIvs);
    assert.deepEqual(trOut.warnings, ['rep.bed: capped at 10 intervals.']);
  }
  // When byte budget is genuinely exhausted before the interval cap, all three formats throw the same limit error
  for (const src of [repetitivePlain, repetitiveGz, repetitiveBgz]) {
    await assert.rejects(
      () => parseIntervalFile(src, { name: 'rep.bed', maxIntervals: 5000, maxDecompressedBytes: 8192 }),
      (err) => err instanceof GenomicsLimitError && /8 KB unpacked/i.test(err.message),
    );
  }

  // Unwrapped >16 MiB single-line FASTA streams cleanly and caps at maxBp instead of hitting the line limit
  const bigFasta = new File([`>chr1\n${'A'.repeat(20 * 1024 * 1024)}\n`], 'unwrapped.fa');
  const fastaRes = await parseTrackFile(bigFasta, { name: 'unwrapped.fa' });
  assert.equal(fastaRes.format, 'fasta');
  assert.equal(fastaRes.records.length, 1);
  assert.equal(fastaRes.records[0].length, 5_000_000);
  assert.equal(fastaRes.truncated, true);
  assert.ok(fastaRes.warnings.some((w) => /5,000,000 bp/i.test(w)));

  // When readBoundedText actually hits its byte budget, plain and BGZF both report the full total MB limit
  const bigRaw = new Uint8Array(1024 * 1024 + 1024).fill(65);
  await assert.rejects(
    () => readBoundedText(bigRaw, { maxDecompressedBytes: 1024 * 1024 }),
    (err) => err instanceof GenomicsLimitError && /1 MB unpacked/i.test(err.message) && /filter/i.test(err.message),
  );
  const bigBgzf = encodeBgzf('A'.repeat(1024 * 1024 + 8192), 60_000);
  await assert.rejects(
    () => readBoundedText(bigBgzf, { maxDecompressedBytes: 1024 * 1024 }),
    (err) => err instanceof GenomicsLimitError && /1 MB unpacked/i.test(err.message) && !/remaining/i.test(err.message),
  );
});

test('interval operations harmonize chr-prefix styles with notice and warn on disjoint chromosomes', () => {
  const trackA = parseBed('22\t100\t500\tg1\nMT\t10\t50\tmt1\n').intervals;
  const trackB = parseBed('chr22\t200\t400\tcpg1\nchrM\t20\t40\tm1\n').intervals;

  const harm = harmonizeTrackChroms(trackA, trackB);
  assert.equal(harm.remapped.length, 2);
  assert.ok(harm.warnings.some((w) => /chr/i.test(w) && /22/.test(w) && /chr22/.test(w)));

  const inter = intersectIntervals(trackA, harm.trackB);
  assert.deepEqual(inter.map((iv) => [iv.chrom, iv.start, iv.end]), [
    ['22', 200, 400],
    ['MT', 20, 40],
  ]);

  const sub = subtractIntervals(trackA, harm.trackB);
  assert.deepEqual(sub.map((iv) => [iv.chrom, iv.start, iv.end]), [
    ['22', 100, 200],
    ['22', 400, 500],
    ['MT', 10, 20],
    ['MT', 40, 50],
  ]);

  const jac = computeJaccard(trackA, trackB);
  assert.equal(jac.intersectionBp, 220);

  // Truly disjoint chromosome sets produce a disjoint notice
  const disjointA = parseBed('chr1\t100\t200\ta\n').intervals;
  const disjointB = parseBed('chr2\t100\t200\tb\n').intervals;
  const disjointHarm = harmonizeTrackChroms(disjointA, disjointB);
  assert.equal(disjointHarm.sharedCount, 0);
  assert.ok(disjointHarm.warnings.some((w) => /share no chromosome names/i.test(w)));

  // Control: matching chromosome names emit 0 warnings
  const sameHarm = harmonizeTrackChroms(disjointA, parseBed('chr1\t150\t250\tc\n').intervals);
  assert.equal(sameHarm.warnings.length, 0);
  assert.equal(sameHarm.remapped.length, 0);

  // complementIntervals and harmonizeChromBounds also match chr-prefix styles
  const compTrack = [{ chrom: '22', start: 10, end: 20, strand: '.' }];
  const rawBounds = parseGenomeBounds('chr21\t50\nchr22\t100\n');
  const hb = harmonizeChromBounds(compTrack, rawBounds);
  assert.equal(hb.remapped.length, 1);
  assert.ok(hb.warnings.some((w) => /22/.test(w) && /chr22/.test(w)));
  const comp = complementIntervals(compTrack, { chromBounds: rawBounds });
  assert.deepEqual(comp.map((x) => `${x.chrom}:${x.start}-${x.end}`), ['chr21:0-50', '22:0-10', '22:20-100']);

  // Ambiguous alias groups (e.g. M and MT both present alongside chrM) must NOT merge; Jaccard stays symmetric
  const trackChrM = [{ chrom: 'chrM', start: 0, end: 10, strand: '.' }];
  const trackMAndMt = [
    { chrom: 'M', start: 0, end: 10, strand: '.' },
    { chrom: 'MT', start: 0, end: 10, strand: '.' },
  ];
  assert.equal(computeJaccard(trackChrM, trackMAndMt).jaccard, 0);
  assert.equal(computeJaccard(trackMAndMt, trackChrM).jaccard, 0);
  const ambigHarm = harmonizeTrackChroms(trackChrM, trackMAndMt);
  assert.equal(ambigHarm.remapped.length, 0);
  assert.ok(ambigHarm.warnings.some((w) => /ambiguous chromosome alias/i.test(w)));

  // Genome bounds with both M and MT keep both contigs regardless of key order and warn
  const ambigBounds1 = harmonizeChromBounds(trackChrM, { M: 100, MT: 200 });
  const ambigBounds2 = harmonizeChromBounds(trackChrM, { MT: 200, M: 100 });
  assert.deepEqual(ambigBounds1.chromBounds, { M: 100, MT: 200 });
  assert.deepEqual(ambigBounds2.chromBounds, { MT: 200, M: 100 });
  assert.ok(ambigBounds1.warnings.some((w) => /ambiguous chromosome alias/i.test(w)));
});

test('analyzePafSynteny primaryOnly keeps minimap2 primary inversions (tp:A:I) and excludes secondary alignments', async () => {
  const paf = [
    'q1\t10000\t0\t2000\t+\tt1\t10000\t0\t2000\t1950\t2000\t60\ttp:A:P',
    'q1\t10000\t2000\t4000\t-\tt1\t10000\t2000\t4000\t1900\t2000\t60\ttp:A:I',
    'q1\t10000\t4000\t6000\t+\tt1\t10000\t4000\t6000\t1800\t2000\t30\ttp:A:S',
    'q1\t10000\t6000\t8000\t-\tt1\t10000\t6000\t8000\t1800\t2000\t30\ttp:A:i',
    'q1\t10000\t8000\t9500\t+\tt1\t10000\t8000\t9500\t1450\t1500\t60',
  ].join('\n');
  const res = await analyzePafSynteny(new TextEncoder().encode(paf), { primaryOnly: true, minBlockLen: 100 });
  assert.equal(res.keptBlocks, 3);
  assert.deepEqual(res.blocks.map((b) => b.tp).sort(), ['', 'I', 'P']);
  assert.equal(res.invertedBp, 2000);
});

test('parseNewick reports exact tree count when multiple trees appear in one file', () => {
  const multi = '(A:0.1,B:0.2);\n(A:0.3,B:0.4);\n(A:0.5,B:0.6);\n';
  const parsed = parseNewick(multi);
  assert.equal(parsed.treeCount, 3);
  assert.equal(parsed.root.children[0].length, 0.1);
  assert.ok(parsed.warnings.some((w) => /3 trees; showing the first/i.test(w)));

  // Control: single tree with trailing comment, whitespace, or # comment line produces no multi-tree warning
  const single = '(A:0.1,B:0.2); [trailing comment]\n  \n';
  const parsedSingle = parseNewick(single);
  assert.equal(parsedSingle.treeCount, 1);
  assert.equal(parsedSingle.warnings.length, 0);

  const hashComment = '((A:1,B:1):1,C:1);\n# written by tool\n';
  const parsedHash = parseNewick(hashComment);
  assert.equal(parsedHash.treeCount, 1);
  assert.equal(parsedHash.warnings.length, 0);
});

test('NEXUS mixed TAXLABELS distinguish literal tips from positional indices', () => {
  const tree = (labels, tips) => parseNewick(
    '#NEXUS\nbegin taxa; taxlabels ' + labels + '; end;\nbegin trees; tree t = (' + tips + '); end;',
  ).tips;
  assert.deepEqual(tree('Oak 1 Elm', '1,2,3'), ['Oak', '1', 'Elm']);
  assert.deepEqual(tree('Oak 1 Elm', 'Oak,1,Elm'), ['Oak', '1', 'Elm']);
  assert.deepEqual(tree('Oak 1 Elm', 'Oak,1,3'), ['Oak', '1', 'Elm']);
  assert.throws(() => tree('Oak Ash Elm', 'Oak,1,Elm'), /ambiguous.*TRANSLATE/i);
  assert.deepEqual(tree('Oak Ash Elm', 'Oak,2,3'), ['Oak', 'Ash', 'Elm']);
});

test('parseNewick reads NEXUS TREES with TRANSLATE, TREES-first, TAXLABELS, missing semicolon, and rejects tree-less NEXUS', () => {
  const nexus = [
    '#NEXUS',
    'Begin taxa;',
    '  Dimensions ntax=3;',
    "  Taxlabels 'Homo sapiens' Pan_troglodytes Gorilla;",
    'End;',
    'Begin trees;',
    '  Translate',
    "    1 'Homo sapiens',",
    '    2 Pan_troglodytes,',
    '    3 Gorilla',
    '    ;',
    '  tree TREE1 = [&R] ((1[&height=0]:0.1,2:0.12)[&posterior=0.99]:0.08,3:0.2);',
    '  tree TREE2 = [&R] ((1:0.2,3:0.2):0.1,2:0.3);',
    'End;',
  ].join('\n');
  const parsed = parseNewick(nexus);
  assert.equal(parsed.format, 'nexus');
  assert.deepEqual(parsed.tips, ['Homo sapiens', 'Pan_troglodytes', 'Gorilla']);
  assert.equal(parsed.treeCount, 2);
  assert.ok(parsed.warnings.some((w) => /NEXUS file contains 2 trees; showing the first/i.test(w)));

  // PAUP/MrBayes layout where TREES is the very first block (no TAXA block)
  const treesFirst = '#NEXUS\nbegin trees;\ntree t=(A:1,B:1,C:1);\nend;';
  const parsedFirst = parseNewick(treesFirst);
  assert.equal(parsedFirst.format, 'nexus');
  assert.deepEqual(parsedFirst.tips, ['A', 'B', 'C']);
  assert.equal(parsedFirst.warnings.length, 0);

  // Missing final semicolon
  const noFinalSemi = '#NEXUS\nbegin trees;\ntree t=(A:1,B:1,C:1)';
  assert.deepEqual(parseNewick(noFinalSemi).tips, ['A', 'B', 'C']);

  // Numeric tip indices resolved via TAXLABELS when no TRANSLATE block is present
  const taxaOnly = '#NEXUS\nbegin taxa;\n dimensions ntax=3;\n taxlabels Hs Pt Gg;\nend;\nbegin trees;\n tree a = ((1:1,2:1):1,3:1);\nend;';
  assert.deepEqual(parseNewick(taxaOnly).tips, ['Hs', 'Pt', 'Gg']);

  // Numeric TAXLABELS themselves must not be swapped by 1-based position
  const numericTaxLabels = '#NEXUS\nbegin taxa;\n dimensions ntax=3;\n taxlabels 3 1 2;\nend;\nbegin trees;\n tree a = ((1:1,2:1):1,3:2);\nend;';
  assert.deepEqual(parseNewick(numericTaxLabels).tips, ['1', '2', '3']);

  // Unquoted TRANSLATE names with spaces preserve full names and warn
  const spacedTranslate = '#NEXUS\nbegin trees;\ntranslate 1 Homo sapiens,2 Pan paniscus,3 Gorilla;\ntree t=(1:1,2:1,3:1);\nend;';
  const parsedSpaced = parseNewick(spacedTranslate);
  assert.deepEqual(parsedSpaced.tips, ['Homo sapiens', 'Pan paniscus', 'Gorilla']);
  assert.ok(parsedSpaced.warnings.some((w) => /unquoted taxon name/i.test(w)));

  // Separate BEGIN TREES blocks keep their own TRANSLATE maps without later blocks overwriting earlier ones
  const multiBlocks = [
    '#NEXUS',
    'BEGIN TREES;',
    '  TRANSLATE 1 Human, 2 Cow;',
    '  TREE first = (1:1,2:1);',
    'END;',
    'BEGIN TREES;',
    '  TRANSLATE 1 Frog, 2 Dog;',
    '  TREE second = (1:1,2:1);',
    'END;',
  ].join('\n');
  const parsedMultiBlocks = parseNewick(multiBlocks);
  assert.deepEqual(parsedMultiBlocks.tips, ['Human', 'Cow']);
  assert.equal(parsedMultiBlocks.treeCount, 2);

  const noTreesNexus = '#NEXUS\nBegin data;\n  Dimensions ntax=2 nchar=4;\n  Matrix A ACGT B ACGA;\nEnd;\n';
  assert.throws(() => parseNewick(noTreesNexus), /NEXUS file has no TREES block/i);
});

test('parseTipMetadata reads R write.table() row-name headers and semicolon delimiters without breaking normal tables', () => {
  const tips = ['Human', 'Cow', 'Frog'];
  // R write.table() omits row-name header cell
  const rMeta = '"aquatic"\t"clade"\n"Human"\t"no"\t"mammal"\n"Cow"\t"no"\t"mammal"\n"Frog"\t"yes"\t"amphibian"\n';
  const rParsed = parseTipMetadata(rMeta, tips);
  assert.equal(rParsed.matchedCount, 3);
  assert.equal(rParsed.colorColumn, 'clade');
  assert.deepEqual(rParsed.columns, ['aquatic', 'clade']);
  assert.equal(rParsed.byTip.Human.aquatic, 'no');
  assert.equal(rParsed.byTip.Human.clade, 'mammal');
  assert.equal(rParsed.byTip.Frog.clade, 'amphibian');
  assert.ok(rParsed.warnings.some((w) => /R-style row-name column/i.test(w)));

  // 1-column R write.table() where header line has no delimiter
  const rOneCol = '"clade"\n"Human"\t"mammal"\n"Cow"\t"mammal"\n"Frog"\t"amphibian"\n';
  const rOneParsed = parseTipMetadata(rOneCol, tips);
  assert.equal(rOneParsed.matchedCount, 3);
  assert.equal(rOneParsed.byTip.Human.clade, 'mammal');
  assert.ok(rOneParsed.warnings.some((w) => /R-style row-name column/i.test(w)));

  // Semicolon-delimited metadata
  const semiMeta = 'taxon;clade;aquatic\nHuman;mammal;no\nCow;mammal;no\nFrog;amphibian;yes\n';
  const semiParsed = parseTipMetadata(semiMeta, tips);
  assert.equal(semiParsed.matchedCount, 3);
  assert.equal(semiParsed.byTip.Frog.clade, 'amphibian');
  assert.equal(semiParsed.warnings.length, 0);

  // Control 1: trailing empty cell must NOT trigger R-header shift
  const trailingTab = 'taxon\tclade\nHuman\tmammal\t\nCow\tmammal\t\nFrog\tamphibian\t\n';
  const trailParsed = parseTipMetadata(trailingTab, tips);
  assert.equal(trailParsed.matchedCount, 3);
  assert.equal(trailParsed.byTip.Human.clade, 'mammal');
  assert.equal(trailParsed.warnings.length, 0);

  // Control 2: short row must NOT trigger R-header shift
  const shortRow = 'taxon\tclade\tnote\nHuman\tmammal\nCow\tmammal\truminant\nFrog\tamphibian\tpond\n';
  const shortParsed = parseTipMetadata(shortRow, tips);
  assert.equal(shortParsed.matchedCount, 3);
  assert.equal(shortParsed.byTip.Human.clade, 'mammal');
  assert.equal(shortParsed.byTip.Cow.note, 'ruminant');
  assert.equal(shortParsed.warnings.length, 0);

  // Control 3: one stray comma in a text column must NOT trigger R-header shift
  const strayComma = 'taxon,clade,note\nHuman,mammal,great ape, large\nCow,mammal,ruminant\nFrog,amphibian,pond\n';
  const strayParsed = parseTipMetadata(strayComma, tips);
  assert.equal(strayParsed.matchedCount, 3);
  assert.equal(strayParsed.byTip.Human.clade, 'mammal');
  assert.equal(strayParsed.byTip.Cow.clade, 'mammal');
  assert.equal(strayParsed.warnings.length, 0);

  // R write.table() with numeric row names and an explicit taxon column
  const rWithTaxon = 'taxon\tclade\n1\tA\tx\n2\tB\ty\n';
  const rTaxonParsed = parseTipMetadata(rWithTaxon, ['A', 'B']);
  assert.equal(rTaxonParsed.idColumn, 'taxon');
  assert.equal(rTaxonParsed.matchedCount, 2);
  assert.equal(rTaxonParsed.byTip.A.clade, 'x');
  assert.equal(rTaxonParsed.byTip.B.clade, 'y');
  assert.ok(rTaxonParsed.warnings.some((w) => /R-style row-name column/i.test(w)));

  // Header with taxon/species column and an extra data column keeps the ordinary reading on a tie and warns
  const extraCol = 'taxon\tclade\nA\tx\tnote1\nB\ty\tnote2\n';
  const extraParsed = parseTipMetadata(extraCol, ['A', 'B']);
  assert.equal(extraParsed.idColumn, 'taxon');
  assert.equal(extraParsed.matchedCount, 2);
  assert.equal(extraParsed.byTip.A.clade, 'x');
  assert.equal(extraParsed.byTip.B.clade, 'y');
  assert.ok(extraParsed.warnings.some((w) => /1 fewer column than data rows/i.test(w)));

  const speciesAmbig = 'species\tclade\nA\tHuman\tMammal\nB\tFrog\tAmphibian\n';
  const speciesParsed = parseTipMetadata(speciesAmbig, ['A', 'B']);
  assert.equal(speciesParsed.idColumn, 'species');
  assert.equal(speciesParsed.matchedCount, 2);
  assert.equal(speciesParsed.byTip.A.clade, 'Human');
  assert.equal(speciesParsed.byTip.B.clade, 'Frog');
  assert.ok(speciesParsed.warnings.some((w) => /1 fewer column than data rows/i.test(w)));

  // Header containing commas or semicolons in column descriptions must still pick the consistent data delimiter
  const commaHeader = parseTipMetadata('taxon\tdescription, long, very\nA\tx\nB\ty\n', ['A', 'B']);
  assert.equal(commaHeader.matchedCount, 2);
  assert.equal(commaHeader.byTip.A['description, long, very'], 'x');
  const semiHeader = parseTipMetadata('taxon,desc;x;y\nA,1\nB,2\n', ['A', 'B']);
  assert.equal(semiHeader.matchedCount, 2);
  assert.equal(semiHeader.byTip.A['desc;x;y'], '1');
});

test('formatStatusWithNotice appends first warning to ready status and leaves warning-free status clean', () => {
  const resolved = resolveGenomeRegion({ I: 230218 }, ['I'], 'chr99:1-100');
  assert.equal(resolved.region.chrom, 'I');
  const trackStatus = formatStatusWithNotice('Tracks ready · 1 tracks · 504 features in view', resolved.warnings);
  assert.match(trackStatus, /Tracks ready · 1 tracks · 504 features in view · Notice: Contig "chr99" was not found/);

  const parsedNeg = parseNewick('(A:-0.1,B:-0.2,C:0.3);');
  const treeStatus = formatStatusWithNotice('Tree ready · 3 tips · as-is rooting', parsedNeg.warnings);
  assert.match(treeStatus, /Notice: Clamped 2 negative branch length\(s\) to 0/);

  assert.equal(formatStatusWithNotice('Tracks ready · 1 tracks · 12 features in view', []), 'Tracks ready · 1 tracks · 12 features in view');
});
