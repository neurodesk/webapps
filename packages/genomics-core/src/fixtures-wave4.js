import { reverseComplement } from './ab1.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomDna(length, rng) {
  const bases = 'ACGT';
  let out = '';
  for (let i = 0; i < length; i++) {
    out += bases[Math.floor(rng() * 4)];
  }
  return out;
}

function wrapFasta(header, seq) {
  const lines = [`>${header}`];
  for (let i = 0; i < seq.length; i += 70) lines.push(seq.slice(i, i + 70));
  return `${lines.join('\n')}\n`;
}

/**
 * Deterministic synthetic amplicon/viral reference FASTA (3,600 bp) + 120 FASTQ reads (120 bp)
 * including 112 true reference reads (with 1 engineered SNP) and 8 unrelated unmapped reads.
 */
export function generateSyntheticReadMapper() {
  const rng = mulberry32(40411);
  const refSeq = randomDna(3600, rng);
  const mutatedSeq = `${refSeq.slice(0, 1200)}${refSeq[1200] === 'A' ? 'G' : 'A'}${refSeq.slice(1201)}`;
  const refFasta = wrapFasta('syn_amplicon_1 Synthetic 3.6 kb amplicon reference', refSeq);

  const fqLines = [];
  let rIdx = 0;
  for (let i = 0; i < 112; i++) {
    const start = Math.floor((i * (3600 - 120)) / 111);
    let seq = mutatedSeq.slice(start, start + 120);
    if (i % 2 === 1) seq = reverseComplement(seq);
    fqLines.push(`@read_${++rIdx}`, seq, '+', 'I'.repeat(seq.length));
  }
  // 8 unrelated random reads (unmapped)
  for (let i = 0; i < 8; i++) {
    const seq = randomDna(120, rng);
    fqLines.push(`@unmapped_${i + 1}`, seq, '+', 'I'.repeat(seq.length));
  }

  return {
    reference: { filename: 'synthetic-amplicon.fasta', text: refFasta },
    reads: { filename: 'synthetic-reads.fastq', text: `${fqLines.join('\n')}\n` },
    truth: {
      refLength: 3600,
      totalReads: 120,
      expectedMapped: 112,
      expectedUnmapped: 8,
    },
  };
}

/**
 * Deterministic 3,200 bp circular synthetic GenBank plasmid (`pSYN_Verify`) with `ori`, `AmpR`, and `GFP`
 * features, plus 64 overlapping reads (including origin-spanning reads across 3150..70) carrying
 * 1 exact SNP at 1-based pos 1051 (inside GFP) and 1 exact 3-bp deletion at 1-based pos 2101..2103.
 */
export function generateSyntheticPlasmidVerify() {
  const rng = mulberry32(40422);
  const L = 3200;
  const refSeq = randomDna(L, rng);
  const snpPos0 = 1050; // 1-based 1051 inside GFP (800..1520)
  const snpAlt = refSeq[snpPos0] === 'A' ? 'G' : 'A';
  const delStart0 = 2100; // 3-bp deletion [2100, 2103) inside AmpR (1800..2660)

  // Construct actual sequenced plasmid copy with SNP + 3 bp deletion
  const sampleSeq = `${refSeq.slice(0, snpPos0)}${snpAlt}${refSeq.slice(snpPos0 + 1, delStart0)}${refSeq.slice(delStart0 + 3)}`;
  const doubledSample = sampleSeq + sampleSeq;

  // Format GenBank LOCUS + FEATURES + ORIGIN
  const originLines = [];
  for (let i = 0; i < L; i += 60) {
    const num = String(i + 1).padStart(9, ' ');
    const groups = [];
    for (let j = i; j < Math.min(L, i + 60); j += 10) {
      groups.push(refSeq.slice(j, Math.min(L, j + 10)).toLowerCase());
    }
    originLines.push(`${num} ${groups.join(' ')}`);
  }
  const genbankText = [
    `LOCUS       pSYN_Verify             ${L} bp    DNA     circular SYN 12-DEC-2026`,
    'DEFINITION  Synthetic circular plasmid verification fixture.',
    'ACCESSION   pSYN_Verify',
    'FEATURES             Location/Qualifiers',
    '     rep_origin      100..680',
    '                     /label="ColE1_ori"',
    '     CDS             800..1520',
    '                     /label="sfGFP"',
    '     CDS             complement(1800..2660)',
    '                     /label="AmpR"',
    'ORIGIN',
    ...originLines,
    '//',
    '',
  ].join('\n');

  // Tile 64 250-bp reads across the full circle (stride 50 bp -> ~5x coverage including origin-spanning reads!)
  const fqLines = [];
  for (let i = 0; i < 64; i++) {
    const start = (i * 50) % sampleSeq.length;
    let seq = doubledSample.slice(start, start + 250);
    if (i % 2 === 1) seq = reverseComplement(seq);
    fqLines.push(`@plasmid_read_${i + 1}`, seq, '+', 'I'.repeat(seq.length));
  }

  return {
    reference: { filename: 'pSYN-verify.gb', text: genbankText },
    reads: { filename: 'pSYN-verify-reads.fastq', text: `${fqLines.join('\n')}\n` },
    truth: {
      length: L,
      snpPos1: snpPos0 + 1,
      snpRef: refSeq[snpPos0],
      snpAlt,
      delStart0,
      delLen: 3,
      totalReads: 64,
    },
  };
}

/**
 * Deterministic 120-gene × 6-sample RNA-seq count matrix + sample design table (`Ctrl_1..3` vs `Treated_1..3`)
 * with 10 strongly up-regulated genes (~4x), 10 strongly down-regulated genes (~0.25x), and 100 null genes.
 */
export function generateSyntheticExpressionDe() {
  const rng = mulberry32(40433);
  const samples = ['Ctrl_1', 'Ctrl_2', 'Ctrl_3', 'Treated_1', 'Treated_2', 'Treated_3'];
  const libFactors = [0.92, 1.05, 1.03, 0.96, 1.12, 0.94];

  const designLines = [
    'sample\tcondition\tbatch',
    'Ctrl_1\tControl\tB1',
    'Ctrl_2\tControl\tB1',
    'Ctrl_3\tControl\tB2',
    'Treated_1\tTreated\tB1',
    'Treated_2\tTreated\tB1',
    'Treated_3\tTreated\tB2',
    '',
  ];

  const countLines = [`gene\t${samples.join('\t')}`];
  const upGenes = [];
  const downGenes = [];

  for (let g = 0; g < 120; g++) {
    let name;
    let fc = 1.0;
    if (g < 10) {
      name = `UP_GENE_${String(g + 1).padStart(2, '0')}`;
      fc = 4.2;
      upGenes.push(name);
    } else if (g < 20) {
      name = `DOWN_GENE_${String(g - 9).padStart(2, '0')}`;
      fc = 0.24;
      downGenes.push(name);
    } else {
      name = `NULL_GENE_${String(g - 19).padStart(3, '0')}`;
    }
    const base = 120 + Math.floor(rng() * 680);
    const vals = samples.map((_, sIdx) => {
      const groupMult = sIdx >= 3 ? fc : 1.0;
      const noise = 0.88 + rng() * 0.24;
      return Math.max(1, Math.round(base * groupMult * libFactors[sIdx] * noise));
    });
    countLines.push(`${name}\t${vals.join('\t')}`);
  }

  return {
    counts: { filename: 'synthetic-de-counts.tsv', text: `${countLines.join('\n')}\n` },
    design: { filename: 'synthetic-de-design.tsv', text: designLines.join('\n') },
    truth: {
      nGenes: 120,
      upGenes,
      downGenes,
      contrastLabel: 'Treated vs Control',
    },
  };
}
