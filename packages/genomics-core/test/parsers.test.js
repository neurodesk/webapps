import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeFastq } from '../src/fastq.js';
import { analyzeVcf, buildFilteredVcf } from '../src/vcf.js';
import { alignSangerToReference, callSecondaryPeaks, mottQualityTrim, parseAb1 } from '../src/ab1.js';
import { computeGcPercent, findOrfs, findRestrictionSites, parseSequenceRecord, serializeGenBank, simulateDigest } from '../src/genbank.js';
import { analyzeGwasTable, analyzeVolcanoTable, escapeTabularCell, parseDelimitedTable, serializeDelimited } from '../src/tables.js';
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

test('analyzeVcf parses BGZF VCF, computes Ts/Tv=2.0, filters PASS, and exports valid VCF', async () => {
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
  const reParsed = await analyzeVcf(exported);
  assert.equal(reParsed.totalRecords, fx.truth.passRecords);
});

test('parseAb1, Mott trimming, secondary peaks, and Gotoh reference alignment match synthetic truth', () => {
  const fx = generateSyntheticAb1();
  const ab1 = parseAb1(fx.bytes);
  assert.equal(ab1.sequence.length, fx.truth.length);
  assert.equal(ab1.sampleName, 'SYN_AMPLICON_01');

  const trim = mottQualityTrim(ab1.qualities, 0.05);
  assert.equal(trim.start, fx.truth.trimmedStart);
  assert.equal(trim.end, fx.truth.trimmedEnd);
  assert.equal(trim.trimmedLength, fx.truth.trimmedLength);

  const peaks = callSecondaryPeaks(ab1, { ratioThreshold: 0.33 });
  const mixed = peaks.filter((p) => p.isMixed);
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].index, fx.truth.hetIndex);

  const refSeq = fx.referenceFasta.split('\n').slice(1).join('');
  const aln = alignSangerToReference(ab1.sequence.slice(trim.start, trim.end), refSeq);
  assert.equal(aln.strand, '+');
  assert.equal(aln.mismatches.length, fx.truth.mismatchesAgainstRef);
});

test('parseSequenceRecord, findOrfs, findRestrictionSites, and serializeGenBank match plasmid truth', () => {
  const fx = generateSyntheticPlasmid();
  const rec = parseSequenceRecord(fx.text);
  assert.equal(rec.name, fx.truth.name);
  assert.equal(rec.length, fx.truth.length);
  assert.equal(rec.topology, 'circular');
  assert.equal(rec.features.length, fx.truth.featureCount);
  assert.ok(computeGcPercent(rec.sequence) > 35 && computeGcPercent(rec.sequence) < 65);

  const orfs = findOrfs(rec.sequence, { minAminoAcids: 150, geneticCode: 11 });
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

  const roundTrip = parseSequenceRecord(serializeGenBank(rec));
  assert.equal(roundTrip.length, rec.length);
  assert.equal(roundTrip.features.length, rec.features.length);
});

test('analyzeVolcanoTable and analyzeGwasTable match planted truth and escape spreadsheet formulas', async () => {
  const vFx = generateSyntheticVolcano();
  const vTable = await parseDelimitedTable(vFx.text);
  const vRes = analyzeVolcanoTable(vTable, { fcThreshold: 1, pThreshold: 0.05 });
  assert.equal(vRes.validRows, vFx.truth.totalRows);
  assert.equal(vRes.upCount, vFx.truth.upCount);
  assert.equal(vRes.downCount, vFx.truth.downCount);
  assert.equal(vRes.nsCount, vFx.truth.nsCount);
  assert.equal(vRes.topHits[0].gene, vFx.truth.topGene);

  const gFx = generateSyntheticGwas();
  const gTable = await parseDelimitedTable(gFx.text);
  const gRes = analyzeGwasTable(gTable);
  assert.equal(gRes.validRows, gFx.truth.totalRows);
  assert.equal(gRes.chromosomes.length, gFx.truth.chromosomes);
  assert.equal(gRes.genomeWideCount, gFx.truth.genomeWideCount);
  assert.equal(gRes.topHits[0].snp, gFx.truth.leadSnp);
  assert.ok(gRes.lambdaGc > 0.7 && gRes.lambdaGc < 1.3);

  assert.equal(escapeTabularCell('=HYPERLINK("http://x")'), "'=HYPERLINK(\"http://x\")".includes(',') ? '' : `"'=HYPERLINK(""http://x"")"` );
  assert.equal(escapeTabularCell('-2.45'), '-2.45');
  assert.match(serializeDelimited(['gene', 'note'], [['=CMD()', '-1.5']]), /'=CMD\(\),-1\.5/);
});
