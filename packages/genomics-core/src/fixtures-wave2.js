import { reverseComplementDna } from './primers.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic synthetic genome tracks fixture (GFF3 genes/exons + BED peaks + bedGraph signal on chr1). */
export function generateSyntheticGenomeTracks() {
  const gff3 = [
    '##gff-version 3',
    'chr1\tsynth\tgene\t401\t2200\t.\t+\t.\tID=gene1;Name=SYN1',
    'chr1\tsynth\tmRNA\t401\t2200\t.\t+\t.\tID=tx1;Parent=gene1;Name=SYN1-201',
    'chr1\tsynth\texon\t401\t750\t.\t+\t.\tID=ex1;Parent=tx1;Name=SYN1_ex1',
    'chr1\tsynth\texon\t1101\t1550\t.\t+\t.\tID=ex2;Parent=tx1;Name=SYN1_ex2',
    'chr1\tsynth\texon\t1901\t2200\t.\t+\t.\tID=ex3;Parent=tx1;Name=SYN1_ex3',
    'chr1\tsynth\tgene\t2801\t4600\t.\t-\t.\tID=gene2;Name=SYN2',
    'chr1\tsynth\texon\t2801\t3300\t.\t-\t.\tID=ex4;Parent=gene2;Name=SYN2_ex2',
    'chr1\tsynth\texon\t4101\t4600\t.\t-\t.\tID=ex5;Parent=gene2;Name=SYN2_ex1',
  ].join('\n') + '\n';

  const bed = [
    'track name="ChIP_Peaks" description="Synthetic regulatory peaks"',
    'chr1\t250\t520\tPromoter_SYN1\t840\t+',
    'chr1\t1120\t1480\tEnhancer_1\t620\t.',
    'chr1\t2650\t2920\tInsulator_1\t510\t.',
    'chr1\t4350\t4720\tPromoter_SYN2\t910\t-',
  ].join('\n') + '\n';

  const bgLines = ['track type=bedGraph name="ATAC_Signal"'];
  for (let pos = 0; pos < 5000; pos += 100) {
    let val = 2.0;
    if (pos >= 300 && pos < 600) val = 18.5;
    else if (pos >= 1100 && pos < 1500) val = 12.0;
    else if (pos >= 4300 && pos < 4700) val = 24.0;
    else val = Number((2.0 + ((pos / 100) % 5) * 0.8).toFixed(1));
    bgLines.push(`chr1\t${pos}\t${pos + 100}\t${val}`);
  }
  const bedgraph = `${bgLines.join('\n')}\n`;

  return {
    gff3: { name: 'synthetic-genes.gff3', text: gff3 },
    bed: { name: 'synthetic-peaks.bed', text: bed },
    bedgraph: { name: 'synthetic-signal.bedgraph', text: bedgraph },
    truth: { chrom: 'chr1', gffFeatures: 8, bedIntervals: 4, bedGraphBins: 50, maxSignal: 24.0 },
  };
}

/** Deterministic synthetic expression count matrix (60 genes × 8 samples, 2 distinct conditions) + sample sheet. */
export function generateSyntheticExpressionMatrix({ seed = 101 } = {}) {
  const rand = mulberry32(seed);
  const samples = ['CTRL_1', 'CTRL_2', 'CTRL_3', 'CTRL_4', 'TREAT_1', 'TREAT_2', 'TREAT_3', 'TREAT_4'];
  const rows = [`gene\t${samples.join('\t')}`];

  for (let g = 1; g <= 60; g++) {
    const gene = g <= 10 ? `UP_${String(g).padStart(2, '0')}`
      : g <= 20 ? `DN_${String(g - 10).padStart(2, '0')}`
      : `HK_${String(g - 20).padStart(2, '0')}`;
    const counts = samples.map((_, sIdx) => {
      const isTreat = sIdx >= 4;
      const noise = 0.88 + rand() * 0.24;
      if (g <= 10) return Math.round((isTreat ? 1200 : 140) * noise);
      if (g <= 20) return Math.round((isTreat ? 110 : 980) * noise);
      return Math.round((400 + (g % 10) * 35) * noise);
    });
    rows.push(`${gene}\t${counts.join('\t')}`);
  }

  const metaRows = [
    'sample\tcondition\tbatch',
    ...samples.map((s, i) => `${s}\t${i < 4 ? 'Control' : 'Treated'}\t${i % 2 === 0 ? 'B1' : 'B2'}`),
  ];

  return {
    matrix: { name: 'synthetic-counts.tsv', text: `${rows.join('\n')}\n` },
    metadata: { name: 'synthetic-samples.tsv', text: `${metaRows.join('\n')}\n` },
    truth: { totalGenes: 60, totalSamples: 8, upGenes: 10, downGenes: 10, groups: ['Control', 'Treated'] },
  };
}

/** Deterministic synthetic Newick tree (10 taxa across 3 clades) + tip metadata TSV. */
export function generateSyntheticNewick() {
  const newick = '((((Human:0.08,Chimp:0.09)99:0.12,(Mouse:0.25,Rat:0.22)96:0.18)95:0.15,((Chicken:0.30,Lizard:0.34)88:0.14,(Frog:0.42,Zebrafish:0.48)84:0.16)91:0.11)97:0.10,(Fruitfly:0.65,Nematode:0.70)100:0.25);\n';
  const metadata = [
    'taxon\tclade\thabitat',
    'Human\tMammal\tTerrestrial',
    'Chimp\tMammal\tTerrestrial',
    'Mouse\tMammal\tTerrestrial',
    'Rat\tMammal\tTerrestrial',
    'Chicken\tVertebrate\tTerrestrial',
    'Lizard\tVertebrate\tTerrestrial',
    'Frog\tVertebrate\tAquatic',
    'Zebrafish\tVertebrate\tAquatic',
    'Fruitfly\tInvertebrate\tTerrestrial',
    'Nematode\tInvertebrate\tSoil',
  ].join('\n') + '\n';

  return {
    tree: { name: 'synthetic-vertebrates.nwk', text: newick },
    metadata: { name: 'synthetic-taxa.tsv', text: metadata },
    truth: { tipCount: 10, clades: 3, outgroupCandidate: 'Nematode' },
  };
}

/** Deterministic synthetic interval tracks A & B with exact hand-verifiable intersect/merge/subtract/Jaccard truth. */
export function generateSyntheticIntervals() {
  // chr1 Track A: [100,300) (200bp), [250,450) (overlaps -> merged [100,450)=350bp), [800,1000) (200bp) -> total merged A chr1 = 550bp
  // chr1 Track B: [200,350) (150bp), [900,1200) (300bp) -> total merged B chr1 = 450bp
  // chr1 Intersection of merged A & B: [200,350) (150bp) + [900,1000) (100bp) = 250bp; Union = 550 + 450 - 250 = 750bp
  // chr2 Track A: [0,500) (500bp)
  // chr2 Track B: [400,700) (300bp) -> Intersect [400,500) (100bp); Union = 700bp
  // Global merged A = 1050bp, merged B = 750bp, intersection = 350bp, union = 1450bp, Jaccard = 350/1450
  const trackA = [
    'chr1\t100\t300\tA1\t100\t+',
    'chr1\t250\t450\tA2\t120\t+',
    'chr1\t800\t1000\tA3\t90\t-',
    'chr2\t0\t500\tA4\t150\t+',
  ].join('\n') + '\n';

  const trackB = [
    'chr1\t200\t350\tB1\t200\t+',
    'chr1\t900\t1200\tB2\t180\t-',
    'chr2\t400\t700\tB3\t160\t+',
  ].join('\n') + '\n';

  return {
    trackA: { name: 'synthetic-track-a.bed', text: trackA },
    trackB: { name: 'synthetic-track-b.bed', text: trackB },
    truth: {
      mergedABp: 1050,
      mergedBBp: 750,
      intersectionBp: 350,
      unionBp: 1450,
      jaccard: 350 / 1450,
    },
  };
}

/** Deterministic synthetic PCR template FASTA + clean forward/reverse primer pair predicting an exact 420 bp amplicon. */
export function generateSyntheticPcrTemplate({ seed = 77 } = {}) {
  const rand = mulberry32(seed);
  const bases = ['A', 'C', 'G', 'T'];
  const randomSeq = (len) => {
    let s = '';
    for (let i = 0; i < len; i++) s += bases[Math.floor(rand() * 4)];
    return s;
  };
  const forwardPrimer = 'GCTAGCATGCTAGCATGCAT'; // 20 nt, 50% GC
  const reversePrimer = 'CGTACGATCGATCGATGCTA'; // 20 nt, 50% GC
  const revBinding = reverseComplementDna(reversePrimer);
  const prefix = randomSeq(200);
  const insert = randomSeq(420 - forwardPrimer.length - revBinding.length);
  const suffix = randomSeq(280);
  const fullSeq = prefix + forwardPrimer + insert + revBinding + suffix;

  const fastaLines = ['>SYN_AMPLICON_TEMPLATE Synthetic 900 bp PCR target'];
  for (let i = 0; i < fullSeq.length; i += 60) {
    fastaLines.push(fullSeq.slice(i, i + 60));
  }

  return {
    template: { name: 'synthetic-pcr-template.fasta', text: `${fastaLines.join('\n')}\n` },
    forwardPrimer,
    reversePrimer,
    truth: { templateLength: fullSeq.length, ampliconLength: 420, ampliconStart: 200 },
  };
}

/** Deterministic synthetic multiple sequence alignment (6 homologous protein sequences, 60 columns, known conserved motifs). */
export function generateSyntheticMsa() {
  const records = [
    ['Human_KIN1', 'MKTLLVFGVAGL-GKSSTVQRLVEAARERGKPVVVDTPGFTAGQEEYDRLRPLSYPDTDV'],
    ['Mouse_KIN1', 'MKTLLVFGVAGL-GKSSTVQRLVEAARERGKPVVVDTPGFTAGQEEYDRLRPLSYPDTDV'],
    ['Zebrafish_KIN1', 'MKTLLIFGVAGL-GKSSTVQRLVEAARDKGKPVVVDTPGFTAGQEEYDRLRPLSYPDTDV'],
    ['Fruitfly_KIN1', 'MKVLLVFGVAGL-GKSSTIQRLVEAARQKGKPVIIDTPGFTAGQEEYDRLRPLSYPDTDL'],
    ['Yeast_KIN1', 'MKVVLIFGVAGL-GKSSLVQRLVEAAKEKGKPVLIDTPGFTSGQEEYDRLRPLSYPDTEV'],
    ['Ecoli_GTP1', 'MKVVLIMGVAGLGGKSSLVQRLIEAAKEKGRPVLIDTPGFTSGQEEYDRLRPLSYPDTEI'],
  ];
  const fasta = records.map(([id, seq]) => `>${id}\n${seq}`).join('\n') + '\n';
  return {
    alignment: { name: 'synthetic-kinase-msa.afa', text: fasta },
    truth: { sequenceCount: 6, columnCount: 60, alphabet: 'protein' },
  };
}
