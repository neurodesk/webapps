import assert from 'node:assert/strict';
import test from 'node:test';
import { alignSangerToReference, reverseComplement, scoreAffineAlignment } from '../src/ab1.js';
import { findOrfs, findRestrictionSites, parseSequenceRecord, serializeGenBank, simulateDigest } from '../src/genbank.js';
import { analyzeBamCoverage, buildBamAndBaiBytes } from '../src/indexed.js';
import { GenomicsLimitError } from '../src/io.js';
import { mapReadsToReference, parseReadInputs, verifyPlasmidReads } from '../src/mapper.js';
import { analyzeMsaText, detectMsaFormat } from '../src/msa.js';
import { analyzePrimers, reverseComplementDna } from '../src/primers.js';
import { analyzeVariantEffects, parseAnnotationHeaderFormats } from '../src/variants-effects.js';
import { analyzeVcf } from '../src/vcf.js';

function deterministicDna(length, seedInit) {
  const bases = 'ACGT';
  let s = seedInit >>> 0;
  let out = '';
  for (let i = 0; i < length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out += bases[(s >>> 16) & 3];
  }
  return out;
}

function mutateAt(seq, positions) {
  const alt = { A: 'C', C: 'G', G: 'T', T: 'A' };
  const chars = seq.split('');
  for (const idx of positions) {
    if (idx >= 0 && idx < chars.length) chars[idx] = alt[chars[idx]] || 'A';
  }
  return chars.join('');
}

test('verifyPlasmidReads pools noisy long insertions, flags soft-clip breakpoints, and warns on high unmapped rate', async () => {
  const refSeq = deterministicDna(3000, 101);
  const insertSeq = deterministicDna(120, 202);
  const refFa = `>pRef\n${refSeq}\n`;

  // 10 noisy ~2.5 kb long reads carrying the 120 bp insertion at pos 1500 with distinct internal errors (no exact sequence repeats)
  const insReads = [];
  for (let i = 0; i < 10; i++) {
    const noisyIns = mutateAt(insertSeq, [10 + i * 7, 30 + i * 5, 60 + i * 3]);
    const readSeq = `${refSeq.slice(300, 1500)}${noisyIns}${refSeq.slice(1500, 2700)}`;
    insReads.push(`@ins_${i}\n${readSeq}\n+\n${'I'.repeat(readSeq.length)}`);
  }
  // Background coverage across the rest of the plasmid so there are no dropouts
  for (let start = 0; start < 3000; start += 400) {
    const seg = (refSeq + refSeq).slice(start, start + 600);
    for (let r = 0; r < 4; r++) {
      if (start < 1500 && start + 600 > 1500) continue; // keep insertion locus dominated by insertion reads
      insReads.push(`@bg_${start}_${r}\n${seg}\n+\n${'I'.repeat(seg.length)}`);
    }
  }
  // Add 50 unmapped reads (>50% unmapped) to verify unmapped-rate warning
  const unmappedSeq = deterministicDna(300, 999);
  for (let u = 0; u < 50; u++) {
    insReads.push(`@unm_${u}\n${unmappedSeq}\n+\n${'I'.repeat(unmappedSeq.length)}`);
  }

  const res = await verifyPlasmidReads(refFa, `${insReads.join('\n')}\n`, {
    circular: true,
    minDepth: 3,
    minAltFraction: 0.25,
  });
  assert.ok(!res.verdict.startsWith('PASS'), `expected discrepancy verdict, got "${res.verdict}"`);
  const insVar = res.variants.find((v) => v.type === 'INS' && v.lengthDelta >= 100);
  assert.ok(insVar, `expected pooled ~120 bp INS variant, got ${JSON.stringify(res.variants)}`);
  assert.ok(Math.abs(insVar.pos - 1500) <= 15, `expected INS near pos 1500, got ${insVar.pos}`);
  assert.ok(insVar.altCount >= 8, `expected pooled altCount >= 8, got ${insVar.altCount}`);
  assert.ok(res.warnings.some((w) => /did not map/i.test(w)), 'expected high unmapped-rate warning');

  // Control: clean exact reads covering the same reference still return PASS
  const cleanReads = [];
  for (let start = 0; start < 3000; start += 400) {
    const seg = (refSeq + refSeq).slice(start, start + 600);
    for (let r = 0; r < 4; r++) {
      cleanReads.push(`@ok_${start}_${r}\n${seg}\n+\n${'I'.repeat(seg.length)}`);
    }
  }
  const cleanRes = await verifyPlasmidReads(refFa, `${cleanReads.join('\n')}\n`, {
    circular: true,
    minDepth: 3,
    minAltFraction: 0.25,
  });
  assert.match(cleanRes.verdict, /^PASS — Consensus matches reference/);
  assert.equal(cleanRes.variants.length, 0);
  assert.equal(cleanRes.structuralAlerts.length, 0);

  // Soft-clip pile-up: reads clipping >= 40 bp right at pos 1500 (novel foreign tail) refuse PASS
  const foreignTail = deterministicDna(80, 777);
  const clipReads = [...cleanReads];
  for (let c = 0; c < 6; c++) {
    const seq = `${refSeq.slice(1200, 1500)}${foreignTail}`;
    clipReads.push(`@clip_${c}\n${seq}\n+\n${'I'.repeat(seq.length)}`);
  }
  const clipRes = await verifyPlasmidReads(refFa, `${clipReads.join('\n')}\n`, {
    circular: true,
    minDepth: 3,
    minAltFraction: 0.25,
  });
  assert.ok(clipRes.structuralAlerts.length >= 1, 'expected soft-clip structural breakpoint alert');
  assert.ok(!clipRes.verdict.startsWith('PASS'), `expected non-PASS verdict on soft-clip pile-up, got "${clipRes.verdict}"`);
});

test('verifyPlasmidReads ignores circular dimer ends and untrimmed adapters while catching 50% 400 bp anchor-split indels', async () => {
  const refSeq = deterministicDna(2000, 313);
  const refFa = `>pCirc circular\n${refSeq}\n`;
  const dbl = refSeq + refSeq;
  const tri = dbl + refSeq;

  // 1) Dimer reads (length 2 * L) of a correct circular plasmid must PASS with 0 structural alerts
  const dimerReads = [];
  for (let i = 0; i < 12; i++) {
    const st = (i * 167) % 2000;
    const seq = tri.slice(st, st + 4000);
    dimerReads.push(`@dim_${i}\n${seq}\n+\n${'I'.repeat(seq.length)}`);
  }
  const dimerRes = await verifyPlasmidReads(refFa, `${dimerReads.join('\n')}\n`, { circular: true });
  assert.match(dimerRes.verdict, /^PASS/);
  assert.equal(dimerRes.structuralAlerts.length, 0);

  // 2) Untrimmed 40 bp adapters on random ~400 bp reads must not trigger STRUCTURAL alerts
  const adL = deterministicDna(40, 401);
  const adR = deterministicDna(40, 402);
  const adapterReads = [];
  for (let i = 0; i < 60; i++) {
    const st = (i * 33) % 2000;
    const seq = `${adL}${dbl.slice(st, st + 400)}${adR}`;
    adapterReads.push(`@ad_${i}\n${seq}\n+\n${'I'.repeat(seq.length)}`);
  }
  const adapterRes = await verifyPlasmidReads(refFa, `${adapterReads.join('\n')}\n`, { circular: true });
  assert.equal(adapterRes.structuralAlerts.length, 0);
  assert.ok(!/STRUCTURAL/.test(adapterRes.verdict), `unexpected structural alert: ${adapterRes.verdict}`);

  // 3) 400 bp insertion at 50% allele frequency (> DP band) detected via anchor-diagonal splits
  const ins400 = deterministicDna(400, 403);
  const mutIns = `${refSeq.slice(0, 1000)}${ins400}${refSeq.slice(1000)}`;
  const mixInsReads = [];
  for (let i = 0; i < 12; i++) {
    const st = 300 + i * 25;
    const rRef = dbl.slice(st, st + 1200);
    const rMut = (mutIns + mutIns).slice(st, st + 1500);
    mixInsReads.push(`@ref_${i}\n${rRef}\n+\n${'I'.repeat(rRef.length)}`);
    mixInsReads.push(`@mut_${i}\n${rMut}\n+\n${'I'.repeat(rMut.length)}`);
  }
  for (let st = 0; st < 2000; st += 500) {
    const bg = dbl.slice(st, st + 700);
    for (let r = 0; r < 4; r++) {
      mixInsReads.push(`@bg_${st}_${r}\n${bg}\n+\n${'I'.repeat(bg.length)}`);
    }
  }
  const insRes = await verifyPlasmidReads(refFa, `${mixInsReads.join('\n')}\n`, { circular: true });
  assert.ok(!insRes.verdict.startsWith('PASS'), `expected non-PASS for 50% 400 bp insertion, got "${insRes.verdict}"`);
  assert.ok(insRes.structuralAlerts.some((a) => a.kind === 'ANCHOR_INS' && Math.abs(a.estimatedSize - 400) <= 40));

  assert.ok(insRes.warnings.some((w) => /structural alert.*consensus/i.test(w)));

  // 4) 400 bp deletion at 50% allele frequency (> DP band) detected via anchor-diagonal splits
  const mutDel = `${refSeq.slice(0, 1000)}${refSeq.slice(1400)}`;
  const mixDelReads = [];
  for (let i = 0; i < 12; i++) {
    const st = 400 + i * 25;
    const rRef = dbl.slice(st, st + 1200);
    const rMut = (mutDel + mutDel).slice(st, st + 1000);
    mixDelReads.push(`@dref_${i}\n${rRef}\n+\n${'I'.repeat(rRef.length)}`);
    mixDelReads.push(`@dmut_${i}\n${rMut}\n+\n${'I'.repeat(rMut.length)}`);
  }
  for (let st = 0; st < 2000; st += 500) {
    const bg = dbl.slice(st, st + 700);
    for (let r = 0; r < 4; r++) {
      mixDelReads.push(`@dbg_${st}_${r}\n${bg}\n+\n${'I'.repeat(bg.length)}`);
    }
  }
  const delRes = await verifyPlasmidReads(refFa, `${mixDelReads.join('\n')}\n`, { circular: true });
  assert.ok(!delRes.verdict.startsWith('PASS'), `expected non-PASS for 50% 400 bp deletion, got "${delRes.verdict}"`);
  assert.ok(delRes.structuralAlerts.some((a) => a.kind === 'ANCHOR_DEL' && Math.abs(a.estimatedSize - 400) <= 40));

  // 5) Leading soft-clip >= 25 bp raises a left-side SOFT_CLIP structural alert
  const foreignHead = deterministicDna(80, 405);
  const leftClipReads = [];
  for (let st = 0; st < 2000; st += 250) {
    const seg = dbl.slice(st, st + 500);
    for (let r = 0; r < 3; r++) {
      leftClipReads.push(`@lbg_${st}_${r}\n${seg}\n+\n${'I'.repeat(seg.length)}`);
    }
  }
  for (let c = 0; c < 6; c++) {
    const seq = `${foreignHead}${refSeq.slice(1000, 1400)}`;
    leftClipReads.push(`@lclip_${c}\n${seq}\n+\n${'I'.repeat(seq.length)}`);
  }
  const leftClipRes = await verifyPlasmidReads(refFa, `${leftClipReads.join('\n')}\n`, { circular: true });
  assert.ok(leftClipRes.structuralAlerts.some((a) => a.kind === 'SOFT_CLIP' && a.side === 'left' && Math.abs(a.pos - 1001) <= 3));
  assert.ok(!leftClipRes.verdict.startsWith('PASS'));
});

test('verifyPlasmidReads keeps distinct same-length insertions separate in mixed samples while pooling noisy copies of one allele', async () => {
  let seed = 41;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const bases = 'ACGT';
  const rseq = (n) => Array.from({ length: n }, () => bases[Math.floor(rnd() * 4)]).join('');
  const noisy = (seq, errRate) => {
    let out = '';
    for (let i = 0; i < seq.length; i++) {
      const r = rnd();
      if (r < errRate * 0.6) out += bases[Math.floor(rnd() * 4)];
      else if (r < errRate * 0.8) continue;
      else if (r < errRate) out += `${seq[i]}${rseq(1)}`;
      else out += seq[i];
    }
    return out;
  };
  const sampleReads = (mol, depth, errRate) => {
    const L = mol.length;
    const reads = [];
    let total = 0;
    while (total < depth * L) {
      const st = Math.floor(rnd() * L);
      const len = Math.max(350, Math.round(1000 * (0.5 + rnd())));
      let c = mol;
      while (c.length < st + len) c += mol;
      let s = noisy(c.slice(st, st + len), errRate);
      if (rnd() < 0.5) s = reverseComplement(s);
      reads.push(s);
      total += s.length;
    }
    return reads;
  };
  const toFastq = (reads) => reads.map((r, i) => `@r${i}\n${r}\n+\n${'I'.repeat(r.length)}\n`).join('');

  const refSeq = rseq(2000);
  const insA = rseq(20);
  const insB = rseq(20);
  const molA = `${refSeq.slice(0, 1000)}${insA}${refSeq.slice(1000)}`;
  const molB = `${refSeq.slice(0, 1000)}${insB}${refSeq.slice(1000)}`;
  const refFa = `>pMix circular\n${refSeq}\n`;
  const matchesMolecule = (v, mol) => `${refSeq.slice(0, v.start + 1)}${v.alt.slice(1)}${refSeq.slice(v.start + 1)}` === mol;

  for (const [depthA, depthB, errRate, label] of [
    [30, 30, 0.005, '50/50 at 0.5%'],
    [30, 30, 0.04, '50/50 at 4%'],
    [36, 24, 0.005, '60/40 at 0.5%'],
    [36, 24, 0.04, '60/40 at 4%'],
  ]) {
    const reads = [...sampleReads(molA, depthA, errRate), ...sampleReads(molB, depthB, errRate)];
    const res = await verifyPlasmidReads(refFa, toFastq(reads), { circular: true });
    const insVars = res.variants.filter((v) => v.type === 'INS' && Math.abs(v.pos - 1000) <= 15);
    assert.equal(insVars.length, 2, `${label}: expected 2 distinct INS alleles, got ${JSON.stringify(insVars)}`);
    assert.ok(insVars.some((v) => matchesMolecule(v, molA)), `${label}: missing exact allele A`);
    assert.ok(insVars.some((v) => matchesMolecule(v, molB)), `${label}: missing exact allele B`);
    const consSeq = res.consensusFasta.split('\n').slice(1).join('');
    const maxAf = Math.max(...insVars.map((v) => v.altFraction));
    if (maxAf <= 0.5) {
      assert.equal(consSeq.length, refSeq.length, `${label}: sub-50% alleles must not enter plasmid consensus`);
    }
  }

  // Single 20 nt insertion at 4% error stays pooled into one allele with exact consensus sequence
  const singleReads = sampleReads(molA, 60, 0.04);
  const singleRes = await verifyPlasmidReads(refFa, toFastq(singleReads), { circular: true });
  const singleIns = singleRes.variants.filter((v) => v.type === 'INS' && Math.abs(v.pos - 1000) <= 15);
  assert.equal(singleIns.length, 1, `single 4%: expected 1 pooled INS allele, got ${JSON.stringify(singleIns)}`);
  assert.ok(matchesMolecule(singleIns[0], molA), 'single 4%: consensus insertion must match exact allele A');
  assert.ok(singleIns[0].altFraction >= 0.75, `single 4%: expected high pooled fraction, got ${singleIns[0].altFraction}`);
  assert.equal(singleRes.consensusFasta.split('\n').slice(1).join(''), molA);

  // Closely related 12 nt insertions differing by 2 bases (50/50) stay separate without forming a chimeric consensus
  const closeA = 'CAACCACTTATC';
  const closeB = 'CAACAGCTTATC';
  const molCloseA = `${refSeq.slice(0, 1000)}${closeA}${refSeq.slice(1000)}`;
  const molCloseB = `${refSeq.slice(0, 1000)}${closeB}${refSeq.slice(1000)}`;
  const closeReads = [];
  for (let i = 0; i < 6; i++) {
    closeReads.push(molCloseA.slice(700, 1300));
    closeReads.push(molCloseB.slice(700, 1300));
  }
  for (let st = 0; st < 2000; st += 400) {
    if (st < 1000 && st + 600 > 1000) continue;
    for (let r = 0; r < 4; r++) {
      closeReads.push((refSeq + refSeq).slice(st, st + 600));
    }
  }
  const closeRes = await verifyPlasmidReads(refFa, toFastq(closeReads), { circular: true });
  const closeIns = closeRes.variants.filter((v) => v.type === 'INS' && Math.abs(v.pos - 1000) <= 15);
  assert.equal(closeIns.length, 2, `expected 2 closely related alleles, got ${JSON.stringify(closeIns)}`);
  assert.ok(closeIns.some((v) => matchesMolecule(v, molCloseA)), 'missing exact closeA allele');
  assert.ok(closeIns.some((v) => matchesMolecule(v, molCloseB)), 'missing exact closeB allele');
  assert.equal(closeRes.consensusLength, refSeq.length, '50/50 closely related alleles must not alter consensus');

  // Multiple sub-threshold alleles at one locus (3 x 20% + 40% WT = 60% total) raise MIXED_INS alert without altering consensus
  const tag1 = rseq(21);
  const tag2 = rseq(21);
  const tag3 = rseq(21);
  const mT1 = `${refSeq.slice(0, 1000)}${tag1}${refSeq.slice(1000)}`;
  const mT2 = `${refSeq.slice(0, 1000)}${tag2}${refSeq.slice(1000)}`;
  const mT3 = `${refSeq.slice(0, 1000)}${tag3}${refSeq.slice(1000)}`;
  const subMixReads = [];
  for (let i = 0; i < 4; i++) {
    subMixReads.push(mT1.slice(700, 1300));
    subMixReads.push(mT2.slice(700, 1300));
    subMixReads.push(mT3.slice(700, 1300));
  }
  for (let i = 0; i < 8; i++) {
    subMixReads.push(refSeq.slice(700, 1300));
  }
  for (let st = 0; st < 2000; st += 400) {
    if (st < 1000 && st + 600 > 1000) continue;
    for (let r = 0; r < 4; r++) {
      subMixReads.push((refSeq + refSeq).slice(st, st + 600));
    }
  }
  const subMixRes = await verifyPlasmidReads(refFa, toFastq(subMixReads), { circular: true });
  assert.ok(!subMixRes.verdict.startsWith('PASS'), `expected non-PASS for 60% mixed sub-threshold insertions, got "${subMixRes.verdict}"`);
  assert.ok(subMixRes.structuralAlerts.some((a) => a.kind === 'MIXED_INS' && a.clipCount === 12));
  assert.equal(subMixRes.consensusLength, refSeq.length, 'sub-threshold mixed insertions must not alter consensus');

  // Nearby non-overlapping 8 bp deletions (at 400 and 412) must not merge into one phantom deletion
  const molDel400 = `${refSeq.slice(0, 400)}${refSeq.slice(408)}`;
  const molDel412 = `${refSeq.slice(0, 412)}${refSeq.slice(420)}`;
  const nearDelReads = [];
  for (let i = 0; i < 4; i++) {
    nearDelReads.push(molDel400.slice(150, 750));
    nearDelReads.push(molDel412.slice(150, 750));
    nearDelReads.push(refSeq.slice(150, 750));
  }
  for (let st = 0; st < 2000; st += 400) {
    if (st < 420 && st + 600 > 400) continue;
    for (let r = 0; r < 4; r++) {
      nearDelReads.push((refSeq + refSeq).slice(st, st + 600));
    }
  }
  const nearDelRes = await verifyPlasmidReads(refFa, toFastq(nearDelReads), { circular: true });
  const nearDels = nearDelRes.variants.filter((v) => v.type === 'DEL' && v.pos >= 390 && v.pos <= 425);
  assert.equal(nearDels.length, 2, `expected 2 separate non-overlapping deletions, got ${JSON.stringify(nearDels)}`);
  assert.ok(nearDels.every((v) => v.altCount === 4), `each deletion must retain its own count of 4, got ${JSON.stringify(nearDels)}`);

  // 300 bp inversion at 35% share is detected (not PASS) while untrimmed adapters on a correct plasmid stay alert-free
  const invMol = `${refSeq.slice(0, 900)}${reverseComplement(refSeq.slice(900, 1200))}${refSeq.slice(1200)}`;
  const invMixReads = [...sampleReads(invMol, 18, 0.015), ...sampleReads(refSeq, 32, 0.015)];
  const invRes = await verifyPlasmidReads(refFa, toFastq(invMixReads), { circular: true });
  assert.ok(!invRes.verdict.startsWith('PASS'), `expected non-PASS for 35% 300 bp inversion, got "${invRes.verdict}"`);

  // Homopolymer-containing 36 nt insert (A8 + T7) with 30% run-shortened copies stays pooled and enters plasmid consensus
  const hpFull = 'CGATAAAAAAAAGTCGCTTTTTTTCGATACGTCGAT';
  const hpShortA = 'CGATAAAAAAAGTCGCTTTTTTTCGATACGTCGAT';
  const hpShortT = 'CGATAAAAAAAAGTCGCTTTTTTCGATACGTCGAT';
  const hpShortBoth = 'CGATAAAAAAAGTCGCTTTTTTCGATACGTCGAT';
  const molHpFull = `${refSeq.slice(0, 1000)}${hpFull}${refSeq.slice(1000)}`;
  const molHpShortA = `${refSeq.slice(0, 1000)}${hpShortA}${refSeq.slice(1000)}`;
  const molHpShortT = `${refSeq.slice(0, 1000)}${hpShortT}${refSeq.slice(1000)}`;
  const molHpShortBoth = `${refSeq.slice(0, 1000)}${hpShortBoth}${refSeq.slice(1000)}`;
  const hpReads = [];
  for (let i = 0; i < 12; i++) {
    hpReads.push(molHpFull.slice(700, 1336));
  }
  for (let i = 0; i < 6; i++) {
    hpReads.push(molHpShortA.slice(700, 1335));
    hpReads.push(molHpShortT.slice(700, 1335));
  }
  for (let i = 0; i < 4; i++) {
    hpReads.push(molHpShortBoth.slice(700, 1334));
  }
  for (let st = 0; st < 2000; st += 400) {
    if (st < 1000 && st + 600 > 1000) continue;
    for (let r = 0; r < 4; r++) {
      hpReads.push((refSeq + refSeq).slice(st, st + 600));
    }
  }
  const hpRes = await verifyPlasmidReads(refFa, toFastq(hpReads), { circular: true });
  const hpIns = hpRes.variants.filter((v) => v.type === 'INS' && Math.abs(v.pos - 1000) <= 15);
  assert.ok(hpRes.warnings.some((w) => /homopolymer.*uncertain/i.test(w)));
  assert.equal(hpIns.length, 1, `expected 1 pooled homopolymer INS allele, got ${JSON.stringify(hpIns)}`);
  assert.ok(hpIns[0].altFraction >= 0.9, `expected pooled homopolymer fraction >= 0.9, got ${hpIns[0].altFraction}`);
  assert.ok(matchesMolecule(hpIns[0], molHpFull), 'pooled homopolymer allele must use most frequent exact sequence');
  assert.equal(hpRes.consensusFasta.split('\n').slice(1).join(''), molHpFull);

  // Equal-length alleles differing by a substitution at a 2 bp run boundary (CAACCACTTATC vs CAAACACTTATC) stay separate
  const boundA = 'CAACCACTTATC';
  const boundB = 'CAAACACTTATC';
  const molBoundA = `${refSeq.slice(0, 1000)}${boundA}${refSeq.slice(1000)}`;
  const molBoundB = `${refSeq.slice(0, 1000)}${boundB}${refSeq.slice(1000)}`;
  const boundReads = [];
  for (let i = 0; i < 6; i++) {
    boundReads.push(molBoundA.slice(700, 1300));
    boundReads.push(molBoundB.slice(700, 1300));
  }
  for (let st = 0; st < 2000; st += 400) {
    if (st <= 1000 && st + 600 >= 1000) continue;
    for (let r = 0; r < 4; r++) {
      boundReads.push((refSeq + refSeq).slice(st, st + 600));
    }
  }
  const boundRes = await verifyPlasmidReads(refFa, toFastq(boundReads), { circular: true });
  const boundIns = boundRes.variants.filter((v) => v.type === 'INS' && Math.abs(v.pos - 1000) <= 15);
  assert.equal(boundIns.length, 2, `expected 2 boundary-sub alleles, got ${JSON.stringify(boundIns)}`);
  assert.ok(boundIns.some((v) => matchesMolecule(v, molBoundA)), 'missing exact boundA allele');
  assert.ok(boundIns.some((v) => matchesMolecule(v, molBoundB)), 'missing exact boundB allele');
  assert.equal(boundRes.consensusLength, refSeq.length, '50/50 boundary-sub alleles must not alter consensus');

  // Higher minDepth (10x) must not disable exact-haplotype seeding on 6+6 split reads (total depth 12x)
  const highMinDepthRes = await verifyPlasmidReads(refFa, toFastq(closeReads), { circular: true, minDepth: 10 });
  const highMinDepthIns = highMinDepthRes.variants.filter((v) => v.type === 'INS' && Math.abs(v.pos - 1000) <= 15);
  assert.equal(highMinDepthIns.length, 2, `minDepth=10: expected 2 alleles, got ${JSON.stringify(highMinDepthIns)}`);
  assert.ok(highMinDepthIns.some((v) => matchesMolecule(v, molCloseA)), 'minDepth=10: missing exact closeA allele');
  assert.ok(highMinDepthIns.some((v) => matchesMolecule(v, molCloseB)), 'minDepth=10: missing exact closeB allele');
  assert.equal(highMinDepthRes.consensusLength, refSeq.length, 'minDepth=10: 50/50 alleles must not alter consensus');

  // Low depth (8 reads of one 36 nt insert at 2% errors across several seeds) stays pooled into one allele
  const lowDepthBg = [];
  for (let st = 0; st < 2000; st += 400) {
    if (st <= 1000 && st + 600 >= 1000) continue;
    for (let r = 0; r < 4; r++) {
      lowDepthBg.push((refSeq + refSeq).slice(st, st + 600));
    }
  }
  for (let s = 1; s <= 5; s++) {
    const ins36 = rseq(36);
    const mol36 = `${refSeq.slice(0, 1000)}${ins36}${refSeq.slice(1000)}`;
    const lowReads = [...lowDepthBg];
    for (let i = 0; i < 8; i++) {
      lowReads.push(noisy(mol36.slice(700, 1336), 0.02));
    }
    const lowRes = await verifyPlasmidReads(refFa, toFastq(lowReads), { circular: true });
    const lowIns = lowRes.variants.filter((v) => v.type === 'INS' && Math.abs(v.pos - 1000) <= 15);
    assert.equal(lowIns.length, 1, `low-depth seed ${s}: expected 1 pooled allele, got ${JSON.stringify(lowIns)}`);
    assert.ok(lowIns[0].altFraction > 0.5, `low-depth seed ${s}: expected >50% pooled fraction, got ${lowIns[0].altFraction}`);
    assert.equal(lowRes.consensusLength, mol36.length, `low-depth seed ${s}: pooled 36 nt insert must enter consensus`);
  }
});

test('analyzeVariantEffects parses Ensembl Format= headers and derives VEP impact when IMPACT is absent', async () => {
  const ensemblVcf = [
    '##fileformat=VCFv4.2',
    '##INFO=<ID=CSQ,Number=.,Type=String,Description="Consequence type as predicted by VEP. Format=Allele|Consequence|Feature_type|Feature|Amino_acids|SIFT">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    'I\t100\trs1\tC\tT\t.\t.\tCSQ=T|stop_gained|Transcript|YAL001C_mRNA|Q/*|',
    'I\t200\trs2\tG\tA\t.\t.\tCSQ=A|missense_variant|Transcript|YAL002W_mRNA|R/H|deleterious(0.01)',
    'I\t300\trs3\tA\tG\t.\t.\tCSQ=G|synonymous_variant|Transcript|YAL003W_mRNA|L|',
    'I\t400\trs4\tT\tC\t.\t.\tCSQ=C|upstream_gene_variant|Transcript|YAL004W_mRNA||',
    '',
  ].join('\n');

  const hdr = parseAnnotationHeaderFormats(ensemblVcf.split('\n'));
  assert.deepEqual(hdr.csqFields, ['Allele', 'Consequence', 'Feature_type', 'Feature', 'Amino_acids', 'SIFT']);

  const res = await analyzeVariantEffects(new TextEncoder().encode(ensemblVcf));
  assert.equal(res.impactCounts.HIGH, 1);
  assert.equal(res.impactCounts.MODERATE, 1);
  assert.equal(res.impactCounts.LOW, 1);
  assert.equal(res.impactCounts.MODIFIER, 1);
  // Gene must NOT be populated with the transcript ID when SYMBOL/Gene columns are absent
  assert.equal(res.records[0].gene, '—');
  assert.equal(res.records[0].feature, 'YAL001C_mRNA');
  assert.ok(res.warnings.some((w) => /derived from consequence/i.test(w)));

  // HIGH_MODERATE filter works on derived impacts
  const hm = await analyzeVariantEffects(new TextEncoder().encode(ensemblVcf), { impactFilter: 'HIGH_MODERATE' });
  assert.equal(hm.matchedCount, 2);

  // Space-separated CIViC-style consequence term ("Stop Gained") without IMPACT also derives HIGH
  const civicVcf = [
    '##fileformat=VCFv4.2',
    '##INFO=<ID=CSQ,Number=.,Type=String,Description="Consequence annotations. Format: Allele|Consequence|SYMBOL">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    '7\t140753336\tcivic1\tA\tT\t.\t.\tCSQ=T|Stop Gained|BRAF',
    '',
  ].join('\n');
  const civicRes = await analyzeVariantEffects(new TextEncoder().encode(civicVcf));
  assert.equal(civicRes.impactCounts.HIGH, 1);
  assert.equal(civicRes.records[0].gene, 'BRAF');
});

test('parseSequenceRecord reads Benchling 29-column indented GenBank qualifiers, multi-word feature keys, and multiline quoted values', () => {
  const benchlingGb = [
    'LOCUS       Benchling-export         300 bp    DNA     linear   SYN 01-JAN-2025',
    'DEFINITION  Benchling export format.',
    'ACCESSION   Benchling-export',
    'FEATURES             Location/Qualifiers',
    '     CDS                     1..180',
    '                             /label="Pfu DNA polymerase"',
    '                             /note="line one',
    '                             /not-a-qualifier still note"',
    '     DNA binding domain      181..240',
    '                             /label="Sso7d DNA binding domain"',
    '     Peptide Si Purification complement(241..290)',
    '                             /label="R5 (1x)"',
    'ORIGIN',
    `        1 ${'acgt'.repeat(75)}`,
    '//',
  ].join('\n');

  const rec = parseSequenceRecord(benchlingGb);
  assert.equal(rec.skippedFeatures, 0);
  assert.equal(rec.features.length, 3);
  assert.equal(rec.features[0].label, 'Pfu DNA polymerase');
  assert.equal(rec.features[0].qualifiers.note, 'line one /not-a-qualifier still note');
  assert.equal(rec.features[1].type, 'DNA binding domain');
  assert.equal(rec.features[1].label, 'Sso7d DNA binding domain');
  assert.equal(rec.features[2].type, 'Peptide Si Purification');
  assert.equal(rec.features[2].label, 'R5 (1x)');
  assert.equal(rec.features[2].strand, -1);

  // Unescaped inner quotes ending a quoted value must not swallow the following /gene qualifier
  const Q = '                     ';
  const unescapedQuoteGb = [
    'LOCUS       quote_test               120 bp    DNA     circular SYN 01-JAN-2025',
    'FEATURES             Location/Qualifiers',
    '     CDS             10..60',
    `${Q}/note="promoter "T7""`,
    `${Q}/gene="g1"`,
    '     CDS             65..110',
    `${Q}/note="size 5""`,
    `${Q}/gene="g2"`,
    'ORIGIN',
    `        1 ${'acgt'.repeat(30)}`,
    '//',
  ].join('\n');
  const qRec = parseSequenceRecord(unescapedQuoteGb);
  assert.equal(qRec.features[0].qualifiers.gene, 'g1');
  assert.equal(qRec.features[0].qualifiers.note, 'promoter "T7"');
  assert.equal(qRec.features[1].qualifiers.gene, 'g2');
  assert.equal(qRec.features[1].qualifiers.note, 'size 5"');
});

test('serializeGenBank writes standard fixed-column LOCUS line with topology and date', () => {
  const seq = 'acgt'.repeat(1346) + 'ac'; // 5386 bp like PhiX174
  const gb = serializeGenBank({
    name: 'NC_001422',
    definition: 'Enterobacteria phage phiX174',
    accession: 'NC_001422',
    topology: 'circular',
    length: seq.length,
    sequence: seq.toUpperCase(),
    features: [],
  });
  const locusLine = gb.split('\n')[0];
  // Fixed NCBI GenBank columns: length right-aligned ending at col 40, ' bp ' at 40..44, 'DNA' at 47..50, topology at 55..63, division at 64..67, date at 68..79
  assert.equal(locusLine.slice(0, 12), 'LOCUS       ');
  assert.equal(locusLine.slice(29, 40).trim(), '5386');
  assert.equal(locusLine.slice(40, 44), ' bp ');
  assert.equal(locusLine.slice(47, 50), 'DNA');
  assert.equal(locusLine.slice(55, 63), 'circular');
  assert.equal(locusLine.slice(64, 67), 'SYN');
  assert.match(locusLine.slice(68), /^\d{2}-[A-Z]{3}-\d{4}$/);

  const reparsed = parseSequenceRecord(gb);
  assert.equal(reparsed.topology, 'circular');
  assert.equal(reparsed.length, 5386);
});

test('analyzePrimers reports max product limit and over-limit candidate size, and predicts long products when raised', async () => {
  const tpl = deterministicDna(10_000, 505);
  const fwd = tpl.slice(1000, 1020);
  const rev = reverseComplementDna(tpl.slice(7480, 7500)); // 6,500 bp product
  const fa = `>chrM\n${tpl}\n`;

  const capped = await analyzePrimers(fa, { forwardPrimer: fwd, reversePrimer: rev, maxAmpliconBp: 5000 });
  assert.equal(capped.amplicons.length, 0);
  assert.equal(capped.overLimitAmpliconCount, 1);
  assert.equal(capped.shortestOverLimit.length, 6500);
  const failFlag = capped.flags.find((f) => f.severity === 'fail');
  assert.ok(failFlag, 'expected fail flag when product exceeds maxAmpliconBp');
  assert.match(failFlag.message, /5,000 bp/);
  assert.match(failFlag.message, /6,500 bp/);

  const raised = await analyzePrimers(fa, { forwardPrimer: fwd, reversePrimer: rev, maxAmpliconBp: 10000 });
  assert.equal(raised.amplicons.length, 1);
  assert.equal(raised.amplicons[0].length, 6500);
});

test('analyzeVcf keeps unfiltered FILTER="." when includeUnfiltered is true and warns when filters hide all records', async () => {
  const vcf = [
    '##fileformat=VCFv4.2',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    'chr1\t100\trs1\tA\tG\t50\t.\tDP=20',
    'chr1\t200\trs2\tC\tT\t50\t.\tDP=25',
    'chr1\t300\trs3\tG\tA\t10\tLowQual\tDP=5',
    '',
  ].join('\n');

  const kept = await analyzeVcf(vcf, { passOnly: true, includeUnfiltered: true });
  assert.equal(kept.matchedRecords, 2);
  assert.equal(kept.unfilteredRecords, 2);
  assert.ok(kept.warnings.some((w) => /FILTER "\."/i.test(w)));

  const strict = await analyzeVcf(vcf, { passOnly: true, includeUnfiltered: false });
  assert.equal(strict.matchedRecords, 0);
  assert.ok(strict.warnings.some((w) => /FILTER "\."/i.test(w) && /disable PASS only/i.test(w)));
});

test('topology override enables circular origin-spanning PCR and circular restriction digests on FASTA plasmids', async () => {
  const body = deterministicDna(1000, 707);
  // Put a single EcoRI site at index 400 and origin-spanning primer binding sites
  const plasmid = `${body.slice(0, 400)}GAATTC${body.slice(406)}`;
  const fa = `>pUC_demo\n${plasmid}\n`;

  const fwd = plasmid.slice(940, 960);
  const rev = reverseComplementDna(plasmid.slice(80, 100)); // origin-spanning amplicon = (1000 - 940) + 100 = 160 bp

  const linPcr = await analyzePrimers(fa, { forwardPrimer: fwd, reversePrimer: rev, topology: 'auto' });
  assert.equal(linPcr.templates[0].isCircular, false);
  assert.equal(linPcr.amplicons.length, 0);

  const circPcr = await analyzePrimers(fa, { forwardPrimer: fwd, reversePrimer: rev, topology: 'circular' });
  assert.equal(circPcr.templates[0].isCircular, true);
  assert.equal(circPcr.amplicons.length, 1);
  assert.equal(circPcr.amplicons[0].length, 160);

  // Restriction digest of single EcoRI cut: circular = 1 fragment of 1000 bp, linear = 2 fragments
  const ecoSites = findRestrictionSites(plasmid, { circular: true }).filter((s) => s.enzyme === 'EcoRI');
  assert.equal(ecoSites.length, 1);
  assert.deepEqual(simulateDigest(plasmid.length, [ecoSites[0].cutPos], true), [1000]);
  assert.equal(simulateDigest(plasmid.length, [ecoSites[0].cutPos], false).length, 2);

  // Negated or circular-RNA FASTA headers must stay linear in both GenBank/FASTA parsing and primer-check
  for (const hdr of ['>chr1 non-circular linear fragment', '>hsa_circ_0001 circular RNA back-splice junction']) {
    const faNeg = `${hdr}\n${plasmid}\n`;
    assert.equal(parseSequenceRecord(faNeg).topology, 'linear');
    const pcNeg = await analyzePrimers(faNeg, { forwardPrimer: fwd, reversePrimer: rev, topology: 'auto' });
    assert.equal(pcNeg.templates[0].isCircular, false);
  }
});

test('analyzeBamCoverage targeted BAI+BED streams spans larger than 128 MiB without hitting a per-chunk byte limit', async () => {
  // Build a single ~90 KiB uncompressed BAM read (~400 B compressed), then repeat its BGZF blocks 1,550x (~139 MiB uncompressed)
  const { bamBytes: oneBam } = buildBamAndBaiBytes(
    [{ name: 'chr1', length: 60_000 }],
    [{ name: 'r', refId: 0, pos: 0, mapq: 60, flag: 0, cigar: [[0, 60_000]], seq: 'A'.repeat(60_000) }],
    { blockBytes: 65_000 },
  );
  const hdrLen = (oneBam[16] | (oneBam[17] << 8)) + 1;
  const eofBlock = oneBam.subarray(oneBam.byteLength - 28);
  const readBlocks = oneBam.subarray(hdrLen, oneBam.byteLength - 28);
  const repeats = 1550;
  const totalLen = hdrLen + repeats * readBlocks.byteLength + eofBlock.byteLength;
  const bigBam = new Uint8Array(totalLen);
  bigBam.set(oneBam.subarray(0, hdrLen), 0);
  let pos = hdrLen;
  for (let i = 0; i < repeats; i++) {
    bigBam.set(readBlocks, pos);
    pos += readBlocks.byteLength;
  }
  bigBam.set(eofBlock, pos);

  // Minimal parsed BAI pointing to the entire 139 MiB virtual span on chr1 bin 0
  const fakeBai = {
    nRef: 1,
    unplacedUnmapped: 0,
    refs: [{
      bins: new Map([[0, [{ beg: BigInt(hdrLen) << 16n, end: BigInt(pos) << 16n }]]]),
      ioff: [BigInt(hdrLen) << 16n],
      pseudoStats: null,
    }],
  };
  const bed = new File(['chr1\t0\t60000\tCHR1_ALL\n'], 'chr1.bed');
  const cov = await analyzeBamCoverage(bigBam, { baiSource: fakeBai, bedSource: bed, targetDepth: 20 });
  assert.equal(cov.mappedReads, repeats);
  assert.equal(cov.meanDepth, repeats);
  assert.equal(cov.breadth20x, 100);
});

test('alignSangerToReference aligns 1 kb read to 6 kb plasmid reference on both strands with exact affine score', () => {
  const plasmid = deterministicDna(6000, 909);
  const readFwd = mutateAt(plasmid.slice(2400, 3450), [100, 400, 750]); // 1,050 bp -> 6.3M cells > 4M cap
  const alnFwd = alignSangerToReference(readFwd, plasmid);
  assert.ok(alnFwd, 'expected seeded alignment to plasmid-sized reference');
  assert.equal(alnFwd.strand, '+');
  assert.equal(alnFwd.refStart, 2401);
  assert.equal(alnFwd.refEnd, 3450);
  assert.equal(alnFwd.mismatches.length, 3);
  assert.equal(alnFwd.score, scoreAffineAlignment(alnFwd.alignedQuery, alnFwd.alignedRef));

  const readRev = reverseComplement(mutateAt(plasmid.slice(4100, 5150), [250, 600]));
  const alnRev = alignSangerToReference(readRev, plasmid);
  assert.ok(alnRev);
  assert.equal(alnRev.strand, '-');
  assert.equal(alnRev.refStart, 4101);
  assert.equal(alnRev.refEnd, 5150);
  assert.equal(alnRev.mismatches.length, 2);
  assert.equal(alnRev.score, scoreAffineAlignment(alnRev.alignedQuery, alnRev.alignedRef));

  // Reference with no shared k-mers throws GenomicsLimitError explaining no matching seed region
  const noSeedRef = 'G'.repeat(6000);
  const atOnlyRead = 'AT'.repeat(525);
  assert.throws(() => alignSangerToReference(atOnlyRead, noSeedRef), (e) => e instanceof GenomicsLimitError);

  // 900 bp read spanning a 600 bp deletion on an 8 kb reference aligns both flanks cleanly with 0 substitutions
  const ref8k = deterministicDna(8000, 910);
  const readDel600 = `${ref8k.slice(3000, 3450)}${ref8k.slice(4050, 4500)}`;
  const alnDel600 = alignSangerToReference(readDel600, ref8k);
  assert.equal(alnDel600.refStart, 3001);
  assert.equal(alnDel600.refEnd, 4500);
  assert.equal(alnDel600.mismatches.filter((m) => m.kind === 'substitution').length, 0);
  assert.equal(alnDel600.mismatches.filter((m) => m.kind === 'deletion').length, 600);

  // 900 bp read spanning a 5 kb deletion exceeding the 4M cell budget notes partial alignment
  const ref16k = deterministicDna(16000, 911);
  const readDel5k = `${ref16k.slice(2000, 2450)}${ref16k.slice(7450, 7900)}`;
  const alnDel5k = alignSangerToReference(readDel5k, ref16k);
  assert.equal(alnDel5k.partialAlignment, true);
  assert.match(alnDel5k.alignmentNote, /Only part of the read was aligned/i);

  // Origin-spanning read on a circular reference aligns across the doubled origin junction
  const ref12k = deterministicDna(12000, 912);
  const readOrigin = `${ref12k.slice(-400)}${ref12k.slice(0, 500)}`;
  const alnOrigin = alignSangerToReference(readOrigin, ref12k);
  assert.equal(alnOrigin.refStart, 11601);
  assert.equal(alnOrigin.refEnd, 500);
  assert.equal(alnOrigin.identity, 1);
  assert.equal(alnOrigin.wrapsOrigin, true);
  assert.match(alnOrigin.alignmentNote, /circular origin/i);
});

test('parseReadInputs and mapReadsToReference skip over-long reads and truncate at total base cap with warnings', async () => {
  const ref = deterministicDna(1500, 1111);
  const goodRead = ref.slice(200, 500); // 300 bp
  const overLongRead = 'A'.repeat(600); // > custom maxReadBases=500
  const fq = [
    `@long1\n${overLongRead}\n+\n${'I'.repeat(overLongRead.length)}`,
    `@ok1\n${goodRead}\n+\n${'I'.repeat(goodRead.length)}`,
    `@ok2\n${goodRead}\n+\n${'I'.repeat(goodRead.length)}`,
    `@ok3\n${goodRead}\n+\n${'I'.repeat(goodRead.length)}`,
    '',
  ].join('\n');

  const parsed = await parseReadInputs(fq, { maxReadBases: 500, maxTotalReadBases: 700 });
  assert.deepEqual(parsed.reads.map((r) => r.name), ['ok1', 'ok2']); // ok1 + ok2 = 600 bp <= 700; ok3 would be 900 > 700
  assert.equal(parsed.skippedLongReads, 1);
  assert.equal(parsed.truncated, true);
  assert.ok(parsed.warnings.some((w) => /Skipped 1 read/i.test(w)));
  assert.ok(parsed.warnings.some((w) => /processed the first 2 reads/i.test(w)));

  // File exceeding the default 20 Mb total base cap uses the first reads and reports their count
  const bigRead = 'ACGT'.repeat(11_250); // 45,000 bp (under 50 kb per-read cap; 444 * 45 kb = 19.98 Mb)
  const overCapParts = [];
  for (let i = 0; i < 460; i++) {
    overCapParts.push(`>r_${i}\n${bigRead}\n`);
  }
  const overCapFile = new File(overCapParts, 'over_20mb.fasta');
  const overCap = await parseReadInputs([overCapFile]);
  assert.equal(overCap.reads.length, 444);
  assert.equal(overCap.reads[0].name, 'r_0');
  assert.equal(overCap.reads[443].name, 'r_443');
  assert.equal(overCap.truncated, true);
  assert.ok(overCap.warnings.some((w) => /20 Mb.*processed the first 444 reads/i.test(w)));

  // FASTA with one >50 kb read + one valid read maps the valid read cleanly
  const bigFasta = `>too_long\n${'A'.repeat(55_000)}\n>good\n${goodRead}\n`;
  const mapped = await mapReadsToReference(`>ref\n${ref}\n`, bigFasta);
  assert.equal(mapped.totalReads, 1);
  assert.equal(mapped.mappedReads, 1);
  assert.ok(mapped.warnings.some((w) => /Skipped 1 read/i.test(w)));
});

test('analyzeVariantEffects truncates cleanly with notice at byte limit and uses unbounded default stream', async () => {
  const lines = [
    '##fileformat=VCFv4.2',
    '##INFO=<ID=CSQ,Number=.,Type=String,Description="Format: Allele|Consequence|IMPACT|SYMBOL">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
  ];
  for (let i = 1; i <= 50; i++) {
    lines.push(`chr1\t${i * 100}\trs${i}\tA\tG\t99\tPASS\tCSQ=G|missense_variant|MODERATE|GENE${i}`);
  }
  const vcfBytes = new TextEncoder().encode(`${lines.join('\n')}\n`);

  const truncated = await analyzeVariantEffects(vcfBytes, { maxDecompressedBytes: 900 });
  assert.equal(truncated.truncated, true);
  assert.ok(truncated.totalVariants > 0 && truncated.totalVariants < 50);
  assert.ok(truncated.warnings.some((w) => /decompressed stream limit/i.test(w)));

  // Also supports gnomAD-style INFO/vep tag
  const vepVcf = [
    '##fileformat=VCFv4.2',
    '##INFO=<ID=vep,Number=.,Type=String,Description="Consequence annotations from Ensembl VEP. Format: Allele|Consequence|IMPACT|SYMBOL">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    'chrY\t1000\t.\tG\tA\t99\tPASS\tvep=A|stop_gained|HIGH|SRY',
    '',
  ].join('\n');
  const vepRes = await analyzeVariantEffects(new TextEncoder().encode(vepVcf));
  assert.equal(vepRes.annotationSource, 'VEP');
  assert.equal(vepRes.impactCounts.HIGH, 1);
  assert.equal(vepRes.records[0].gene, 'SRY');
});

test('findOrfs emits each circular origin-spanning ORF only once (never a truncated duplicate)', () => {
  // Construct a 600 bp circular sequence with one forward origin-spanning ORF:
  // ATG at 0-based 480 (1-based 481), internal ATG at 0-based 30 (1-based 31), stop TAA at 0-based 240 (1-based 241..243).
  // Total length = (600 - 480) + 243 = 363 bp = 120 aa; truncated tail would be 213 bp = 70 aa.
  const filler = 'GCT'.repeat(200); // 600 bp of Ala codons (no start/stop in frame 0, or on reverse)
  const chars = filler.split('');
  // Place ATG at 480, internal ATG at 30, stop TAA at 240
  chars.splice(480, 3, 'A', 'T', 'G');
  chars.splice(30, 3, 'A', 'T', 'G');
  chars.splice(240, 3, 'T', 'A', 'A');
  const seq = chars.join('');

  const orfs = findOrfs(seq, { minAminoAcids: 50, geneticCode: 1, circular: true });
  const fwdTo243 = orfs.filter((o) => o.strand === 1 && o.end === 243);
  assert.equal(fwdTo243.length, 1, `expected 1 ORF ending at 243, got ${JSON.stringify(fwdTo243)}`);
  assert.equal(fwdTo243[0].start, 481);
  assert.equal(fwdTo243[0].lengthAa, 120);
  assert.equal(fwdTo243[0].isOriginSpanning, true);
});

test('detectMsaFormat and analyzeMsaText accept PROBCONS, MSAProbs, Kalign, and ClustalW headers', () => {
  const headers = [
    'PROBCONS version 1.12 multiple sequence alignment',
    'MSAPROBS version 0.9.7 multiple sequence alignment',
    'Kalign (2.0) alignment in ClustalW format',
    '\nCustomAligner 3.0 multiple sequence alignment',
  ];
  for (const header of headers) {
    const aln = [
      header,
      '',
      'seqA   ACGTACGT',
      'seqB   ACGTTCGT',
      '       **** ***',
      '',
    ].join('\n');
    assert.equal(detectMsaFormat(aln), 'clustal', `failed on header: ${header}`);
    const parsed = analyzeMsaText(aln);
    assert.equal(parsed.format, 'clustal');
    assert.equal(parsed.sequenceCount, 2);
    assert.equal(parsed.columnCount, 8);
    assert.equal(parsed.invariantSites, 7);
  }
  // FASTA header ending in "multiple sequence alignment" must still be detected as FASTA
  assert.equal(detectMsaFormat('>seqA multiple sequence alignment\nACGT\n>seqB\nACGT\n'), 'fasta');
});
