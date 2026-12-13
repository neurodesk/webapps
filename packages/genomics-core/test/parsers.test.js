import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeFastq } from '../src/fastq.js';
import { analyzeVcf, buildFilteredVcf } from '../src/vcf.js';
import {
  alignSangerToReference,
  callSecondaryPeaks,
  mottQualityTrim,
  parseAb1,
  scoreAffineAlignment,
} from '../src/ab1.js';
import {
  computeGcPercent,
  findOrfs,
  findRestrictionSites,
  parseLocation,
  parseSequenceRecord,
  serializeGenBank,
  simulateDigest,
} from '../src/genbank.js';
import {
  analyzeGwasStream,
  analyzeGwasTable,
  analyzeVolcanoTable,
  escapeTabularCell,
  parseDelimitedTable,
  serializeDelimited,
} from '../src/tables.js';
import {
  generateSyntheticAb1,
  generateSyntheticFastq,
  generateSyntheticGwas,
  generateSyntheticPlasmid,
  generateSyntheticVcf,
  generateSyntheticVolcano,
} from '../src/fixtures.js';

test('analyzeFastq yields exact parity between plain FASTQ and multi-member .fastq.gz', async () => {
  const fx = generateSyntheticFastq();
  const plain = await analyzeFastq(fx.text);
  const gz = await analyzeFastq(fx.gzipped);

  assert.equal(plain.totalReads, fx.truth.readCount);
  assert.equal(gz.totalReads, fx.truth.readCount);
  assert.equal(gz.totalBases, fx.truth.readCount * fx.truth.readLength);
  assert.equal(gz.n50, fx.truth.readLength);
  assert.equal(gz.phredOffset, 33);
  assert.equal(gz.adapters[0].count, fx.truth.adapterReads);
  assert.equal(gz.duplicateReads, 10);
  assert.equal(Math.abs(plain.meanQuality - gz.meanQuality) < 1e-9, true);
  assert.ok(gz.modules.length === 5);
});

test('analyzeFastq Phred offset detection samples across reads regardless of read order', async () => {
  const readHigh = '@r1\nACGT\n+\nLLLL\n';
  const readLow = '@r2\nACGT\n+\n!!!!\n';
  const a = await analyzeFastq(readHigh + readLow);
  const b = await analyzeFastq(readLow + readHigh);
  assert.equal(a.phredOffset, 33);
  assert.equal(b.phredOffset, 33);
  assert.equal(a.meanQuality, b.meanQuality);
  assert.equal(a.q30Rate, b.q30Rate);

  // Regression: 1,000 high-Q 'LLLL' reads (ASCII 76 = Phred+33 Q43) remain Phred+33 with ambiguity warning
  const hifi = '@r\nACGT\n+\nLLLL\n'.repeat(1000);
  const hifiRes = await analyzeFastq(hifi);
  assert.equal(hifiRes.phredOffset, 33);
  assert.equal(hifiRes.phredAmbiguous, true);
});

test('analyzeVcf parses BGZF VCF, computes Ts/Tv=2.0, filters PASS strictly, and exports all >5000 matches', async () => {
  const fx = generateSyntheticVcf();
  const all = await analyzeVcf(fx.bgzf);
  assert.equal(all.totalRecords, fx.truth.totalRecords);
  assert.equal(all.matchedRecords, fx.truth.totalRecords);
  assert.equal(all.sampleCount, fx.truth.samples);

  const pass = await analyzeVcf(fx.bgzf, { passOnly: true });
  assert.equal(pass.matchedRecords, fx.truth.passRecords);
  assert.equal(pass.transitions, fx.truth.passTransitions);
  assert.equal(pass.transversions, fx.truth.passTransversions);
  assert.equal(pass.tsTvRatio, fx.truth.passTsTv);
  assert.equal(pass.typeCounts.snv, fx.truth.passSnv);
  assert.equal(pass.typeCounts.ins, fx.truth.passIns);
  assert.equal(pass.typeCounts.del, fx.truth.passDel);

  const exported = buildFilteredVcf(pass);
  assert.match(exported, /##genomics_inspect_filter=/);
  const reParsed = await analyzeVcf(exported);
  assert.equal(reParsed.totalRecords, fx.truth.passRecords);

  // Regression B2: >5000 matched variants must all be retained in filteredLines (not truncated at preview cap)
  const lines = [
    '##fileformat=VCFv4.2',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1',
  ];
  for (let i = 1; i <= 5005; i++) {
    lines.push(`chr1\t${i * 10}\trs${i}\tA\tG\t99\tPASS\t.\tGT:DP\t0/1:35`);
  }
  const largeVcf = await analyzeVcf(lines.join('\n'), { minDepth: 30, passOnly: true });
  assert.equal(largeVcf.matchedRecords, 5005);
  assert.equal(largeVcf.preview.length, 5000);
  assert.equal(largeVcf.filteredLines.length, 5005);
  assert.equal(largeVcf.dpHistogram.length > 0, true); // FORMAT/DP fallback worked

  // Regression I3: FILTER=. excluded by passOnly, N>G excluded from Ts/Tv, <NON_REF> is other, haploid GT separated
  const edgeVcf = [
    '##fileformat=VCFv4.2',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1',
    'chr1\t10\t.\tN\tG\t50\t.\t.\tGT\t1',
    'chr1\t20\t.\tA\t<NON_REF>\t50\tPASS\t.\tGT\t0/1',
  ].join('\n');
  const edgeAll = await analyzeVcf(edgeVcf);
  assert.equal(edgeAll.transitions, 0);
  assert.equal(edgeAll.transversions, 0);
  assert.equal(edgeAll.typeCounts.other, 1);
  assert.equal(edgeAll.samples[0].haploidAlt, 1);
  assert.equal(edgeAll.samples[0].homAlt, 0);
  const edgePass = await analyzeVcf(edgeVcf, { passOnly: true });
  assert.equal(edgePass.matchedRecords, 1);

  // Sample column mismatch throws
  const badCols = [
    '##fileformat=VCFv4.2',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1\tS2',
    'chr1\t10\t.\tA\tG\t50\tPASS\t.\tGT\t0/1',
  ].join('\n');
  await assert.rejects(() => analyzeVcf(badCols), /sample column mismatch/i);
});

test('parseAb1, Mott trimming, secondary peaks, and 3-state Gotoh alignment match truth and rescore exactly', () => {
  const fx = generateSyntheticAb1();
  const ab1 = parseAb1(fx.bytes);
  assert.equal(ab1.sequence.length, fx.truth.length);
  assert.equal(ab1.sampleName, 'SYN_AMPLICON_01');
  assert.equal(ab1.hasQualities, true);

  const trim = mottQualityTrim(ab1.qualities, 0.05);
  assert.equal(trim.start, fx.truth.trimmedStart);
  assert.equal(trim.end, fx.truth.trimmedEnd);
  assert.equal(trim.trimmedLength, fx.truth.trimmedLength);
  assert.equal(trim.status, 'trimmed');

  const emptyTrim = mottQualityTrim(new Uint8Array([2, 2, 2]), 0.05);
  assert.equal(emptyTrim.trimmedLength, 0);
  assert.equal(emptyTrim.status, 'empty');

  const noQualTrim = mottQualityTrim(new Uint8Array(0), 0.05, { hasQualities: false });
  assert.equal(noQualTrim.status, 'unavailable');
  assert.equal(noQualTrim.meanQuality, null);

  const peaks = callSecondaryPeaks(ab1, { ratioThreshold: 0.33 });
  const mixed = peaks.filter((p) => p.isMixed);
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].index, fx.truth.hetIndex);

  const refSeq = fx.referenceFasta.split('\n').slice(1).join('');
  const aln = alignSangerToReference(ab1.sequence.slice(trim.start, trim.end), refSeq);
  assert.equal(aln.strand, '+');
  assert.equal(aln.mismatches.length, fx.truth.mismatchesAgainstRef);
  assert.equal(aln.score, scoreAffineAlignment(aln.alignedQuery, aln.alignedRef));

  // Regression B6: Astra counterexample (AAAAAC vs AAAA) & Opus 4-bp deletion & IUPAC preservation
  const counter = alignSangerToReference('AAAAAC', 'AAAA', { checkRevComp: false });
  assert.equal(counter.score, scoreAffineAlignment(counter.alignedQuery, counter.alignedRef));

  const del4 = alignSangerToReference('GGATCGTACGTACGT', 'GGATCGAAAATACGTACGT', { checkRevComp: false });
  assert.equal(del4.score, scoreAffineAlignment(del4.alignedQuery, del4.alignedRef));
  assert.match(del4.alignedQuery, /----/);

  const iupac = alignSangerToReference('ACGTRYACGT', 'ACGTAAACGT', { checkRevComp: false });
  assert.equal(iupac.alignedLength, 10);
  assert.equal(iupac.mismatches.every((m) => m.kind === 'ambiguous'), true);

  const nn = alignSangerToReference('NN', 'NN', { checkRevComp: false });
  assert.equal(nn.identity, 0);

  // Randomized Gotoh DP score === rescored alignment invariant across 60 pairs
  let seed = 0x12345678;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const alphabet = 'ACGT';
  for (let trial = 0; trial < 60; trial++) {
    const qLen = 6 + Math.floor(nextRand() * 14);
    const rLen = 6 + Math.floor(nextRand() * 20);
    let q = '';
    let r = '';
    for (let i = 0; i < qLen; i++) q += alphabet[Math.floor(nextRand() * 4)];
    for (let i = 0; i < rLen; i++) r += alphabet[Math.floor(nextRand() * 4)];
    const res = alignSangerToReference(q, r, { checkRevComp: false });
    assert.equal(res.score, scoreAffineAlignment(res.alignedQuery, res.alignedRef), `trial ${trial}`);
  }
});

test('parseSequenceRecord, findOrfs, findRestrictionSites, and serializeGenBank preserve compound origin-spanning features and qualifiers', () => {
  const fx = generateSyntheticPlasmid();
  const rec = parseSequenceRecord(fx.text);
  assert.equal(rec.name, fx.truth.name);
  assert.equal(rec.length, fx.truth.length);
  assert.equal(rec.topology, 'circular');
  assert.equal(rec.features.length, fx.truth.featureCount);
  assert.ok(computeGcPercent(rec.sequence) > 35 && computeGcPercent(rec.sequence) < 65);

  const orfs = findOrfs(rec.sequence, { minAminoAcids: 150, geneticCode: 11, circular: true });
  assert.ok(orfs.length >= 2);

  const sites = findRestrictionSites(rec.sequence, { circular: true, uniqueOnly: true });
  const eco = sites.find((s) => s.enzyme === 'EcoRI');
  const bam = sites.find((s) => s.enzyme === 'BamHI');
  const hind = sites.find((s) => s.enzyme === 'HindIII');
  assert.equal(eco.cutPos, fx.truth.ecoRiPos);
  assert.equal(bam.cutPos, fx.truth.bamHiPos);
  assert.equal(hind.cutPos, fx.truth.hindIiiPos);

  const frags = simulateDigest(rec.length, [eco.cutPos, hind.cutPos], true);
  assert.equal(frags.reduce((a, b) => a + b, 0), rec.length);

  // Regression B7: origin-spanning join(2301..2400,1..100), multiline location, and qualifier round-trip
  const originGb = [
    'LOCUS       pWRAP           2400 bp    DNA     circular SYN',
    'DEFINITION  Origin wrapping test.',
    'ACCESSION   pWRAP',
    'FEATURES             Location/Qualifiers',
    '     CDS             join(2301..2400,',
    '                     1..100)',
    '                     /gene="wrapA"',
    '                     /product="Quoted ""alpha"" protein"',
    '     misc_feature    join(complement(50..80),complement(10..30))',
    '                     /note="rev join"',
    'ORIGIN',
    `        1 ${'a'.repeat(2400)}`,
    '//',
  ].join('\n');
  const parsedWrap = parseSequenceRecord(originGb);
  assert.equal(parsedWrap.features.length, 2);
  assert.equal(parsedWrap.features[0].isOriginSpanning, true);
  assert.equal(parsedWrap.features[0].rawLocation, 'join(2301..2400,1..100)');
  assert.equal(parsedWrap.features[0].spanBp, 200);
  assert.equal(parsedWrap.features[0].qualifiers.gene, 'wrapA');
  assert.equal(parsedWrap.features[0].qualifiers.product, 'Quoted "alpha" protein');
  assert.equal(parsedWrap.features[1].strand, -1);

  const exportedWrap = serializeGenBank(parsedWrap);
  assert.match(exportedWrap, /join\(2301\.\.2400,1\.\.100\)/);
  assert.match(exportedWrap, /\/gene="wrapA"/);
  const reparsedWrap = parseSequenceRecord(exportedWrap);
  assert.equal(reparsedWrap.features[0].rawLocation, 'join(2301..2400,1..100)');
  assert.equal(reparsedWrap.features[0].qualifiers.product, 'Quoted "alpha" protein');

  // Remote accessions rejected safely
  assert.equal(parseLocation('AF123456:1..100'), null);

  // Non-palindromic BsaI detected on reverse strand (GAGACC cuts 5 bp upstream on top strand) and linear does not wrap
  const bsaiRev = findRestrictionSites('AAAAAAGAGACCAAAAA', { circular: false });
  const bsaiHit = bsaiRev.find((h) => h.enzyme === 'BsaI' && h.strand === '-');
  assert.ok(bsaiHit);
  assert.equal(bsaiHit.cutPos, 2);
});

test('analyzeVolcanoTable enables MA by default, supports fcThreshold=0, and rejects unrecognized headers', async () => {
  const vFx = generateSyntheticVolcano();
  const vTable = await parseDelimitedTable(vFx.text);
  const vRes = analyzeVolcanoTable(vTable, { fcThreshold: 1, pThreshold: 0.05 });
  assert.equal(vRes.validRows, vFx.truth.totalRows);
  assert.equal(vRes.upCount, vFx.truth.upCount);
  assert.equal(vRes.downCount, vFx.truth.downCount);
  assert.equal(vRes.nsCount, vFx.truth.nsCount);
  assert.equal(vRes.topHits[0].gene, vFx.truth.topGene);
  assert.equal(vRes.hasBaseMean, true);
  assert.equal(vRes.columns.baseMean, 'baseMean');
  assert.equal(vRes.baseMeanScale, 'linear');

  // fcThreshold = 0 must not revert to 1
  const zeroFc = analyzeVolcanoTable(vTable, { fcThreshold: 0, pThreshold: 0.05 });
  assert.equal(zeroFc.fcThreshold, 0);

  // Already-log AveExpr recognized without double-logging
  const limma = await parseDelimitedTable('gene\tlogFC\tAveExpr\tadj.P.Val\nG1\t2.0\t6.5\t0.001\nG2\t-1.5\t4.2\t0\n');
  const limmaRes = analyzeVolcanoTable(limma);
  assert.equal(limmaRes.hasBaseMean, true);
  assert.equal(limmaRes.baseMeanScale, 'log');
  assert.equal(limmaRes.points[0].log10Mean, 6.5);
  assert.ok(limmaRes.points[1].negLog10P < 10); // p=0 clamped near 0.0001 instead of 300

  // Unrecognized header rejected rather than falling back by position
  const badTable = await parseDelimitedTable('gene,log2FC,other\nA,2.0,0.001\n');
  assert.throws(() => analyzeVolcanoTable(badTable), /Could not identify/);
});

test('analyzeGwasTable and analyzeGwasStream compute exact lambdaGc, handle p=0/LOG10P/BOLT, and reject BP=0', async () => {
  const gFx = generateSyntheticGwas();
  const gTable = await parseDelimitedTable(gFx.text);
  const gRes = analyzeGwasTable(gTable);
  const streamed = await analyzeGwasStream(gFx.text);
  assert.equal(gRes.validRows, gFx.truth.totalRows);
  assert.equal(streamed.validRows, gFx.truth.totalRows);
  assert.equal(streamed.lambdaGc, gRes.lambdaGc);
  assert.equal(gRes.chromosomes.length, gFx.truth.chromosomes);
  assert.equal(gRes.genomeWideCount, gFx.truth.genomeWideCount);
  assert.equal(gRes.topHits[0].snp, gFx.truth.leadSnp);

  // Regression I1: even-N lambdaGc and tiny p-value stability
  const even = await analyzeGwasStream('SNP\tCHR\tBP\tP\nrs1\t1\t100\t0.1\nrs2\t1\t200\t0.9\n');
  assert.ok(Math.abs(even.lambdaGc - 2.991) < 0.01, `expected ~2.991, got ${even.lambdaGc}`);

  const tiny = await analyzeGwasStream('SNP\tCHR\tBP\tP\nrs1\t1\t100\t1e-20\n');
  assert.equal(Number.isFinite(tiny.lambdaGc), true);
  assert.ok(tiny.lambdaGc > 100);

  // Regression: underflowed p=0 / 1e-400 MUST count as genome-wide significant and keep raw p=0 in topHits
  const underflow = await analyzeGwasStream('SNP\tCHR\tGENPOS\tP_BOLT_LMM\nrsLead\t1\t1000\t1e-400\nrs2\t1\t2000\t0.2\nrsBad\t2\t0\t0.5\n');
  assert.equal(underflow.validRows, 2);
  assert.equal(underflow.skippedRows, 1);
  assert.equal(underflow.underflowCount, 1);
  assert.equal(underflow.genomeWideCount, 1);
  assert.equal(underflow.suggestiveCount, 1);
  assert.equal(underflow.topHits[0].snp, 'rsLead');
  assert.equal(underflow.topHits[0].p, 0);
  assert.ok(underflow.topHits[0].negLog10P > -Math.log10(5e-8));
  assert.equal(Number.isFinite(underflow.xCoords[0]), true);

  // Regression: subnormal p = 5e-324 yields finite lambdaGc
  const subnormal = await analyzeGwasStream('SNP\tCHR\tBP\tP\nrsSub\t1\t100\t5e-324\n');
  assert.equal(Number.isFinite(subnormal.lambdaGc), true);
  assert.equal(subnormal.genomeWideCount, 1);

  // Regression: LOG10P = 400 (which underflows 10**-400 to 0) counts as genome-wide significant with negLog10P=400 in both Manhattan & QQ
  const regenieBig = await analyzeGwasStream('ID\tCHROM\tGENPOS\tLOG10P\nrsHuge\t1\t500\t400\nrsBg\t1\t900\t1\n');
  assert.equal(regenieBig.genomeWideCount, 1);
  assert.equal(regenieBig.topHits[0].negLog10P, 400);
  assert.equal(regenieBig.qqPoints[0].observed, 400);

  const regenie = await analyzeGwasStream('ID\tCHROM\tGENPOS\tLOG10P\nrsR\t1\t500\t12.5\n');
  assert.equal(regenie.genomeWideCount, 1);
  assert.equal(regenie.columns.isLog10P, true);

  // Contradictory thresholds rejected
  await assert.rejects(
    () => analyzeGwasStream('SNP\tCHR\tBP\tP\nrs1\t1\t100\t0.5\n', { genomeWideP: 1e-5, suggestiveP: 5e-8 }),
    /Suggestive p-value/,
  );

  // Formula-injection escaping (including leading space & NBSP)
  assert.equal(escapeTabularCell('=HYPERLINK("http://x")'), `"'=HYPERLINK(""http://x"")"`);
  assert.equal(escapeTabularCell(' =1+1'), "' =1+1");
  assert.equal(escapeTabularCell('\u00a0+CMD()'), "'\u00a0+CMD()");
  assert.equal(escapeTabularCell('-2.45'), '-2.45');
  for (const cell of ['+2', '-.5', '-1.', '+.8E-3']) assert.equal(escapeTabularCell(cell), cell);
  for (const cell of ['+2+3', '-.5+2', '-1.@x', '+.8E-3/2']) assert.equal(escapeTabularCell(cell), "'" + cell);
  assert.match(serializeDelimited(['gene', 'note'], [['=CMD()', '-1.5']]), /'=CMD\(\),-1\.5/);
});
