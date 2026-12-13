import { buildBamAndBaiBytes, buildBigWigBytes, buildTabixVcfAndIndex, encodeBgzf } from './indexed.js';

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

/**
 * Deterministic synthetic BAM + BAI + BED targets fixture for Coverage QC and Genome Tracks.
 * Two contigs (`chr1` 4000 bp, `chr2` 2000 bp), exact known depth profile (20x plateau in exon targets,
 * 5x background, 2 unmapped reads, 2 duplicate reads).
 */
export function generateSyntheticBamCoverage() {
  const refs = [
    { name: 'chr1', length: 4000 },
    { name: 'chr2', length: 2000 },
  ];
  const reads = [];
  let rId = 0;

  // Target exon 1 on chr1: [400, 1200) -> exact 30x depth using tiled 100 bp reads
  for (let start = 400; start < 1200; start += 100) {
    for (let copy = 0; copy < 30; copy++) {
      reads.push({
        name: `r_ex1_${++rId}`,
        refId: 0,
        pos: start,
        mapq: 60,
        flag: copy % 2 === 0 ? 99 : 147,
        tlen: copy % 2 === 0 ? 250 : -250,
        cigar: [[0, 100]],
      });
    }
  }
  // Target exon 2 on chr1: [2000, 2800) -> exact 15x depth
  for (let start = 2000; start < 2800; start += 100) {
    for (let copy = 0; copy < 15; copy++) {
      reads.push({
        name: `r_ex2_${++rId}`,
        refId: 0,
        pos: start,
        mapq: 50,
        flag: copy % 2 === 0 ? 99 : 147,
        tlen: copy % 2 === 0 ? 280 : -280,
        cigar: [[0, 100]],
      });
    }
  }
  // Target exon 3 on chr2: [500, 1100) -> exact 25x depth
  for (let start = 500; start < 1100; start += 100) {
    for (let copy = 0; copy < 25; copy++) {
      reads.push({
        name: `r_chr2_${++rId}`,
        refId: 1,
        pos: start,
        mapq: 60,
        flag: 99,
        tlen: 260,
        cigar: [[0, 100]],
      });
    }
  }
  // 2 PCR duplicates (flag 0x400) + 2 unmapped reads (flag 0x04)
  reads.push(
    { name: 'dup_1', refId: 0, pos: 400, mapq: 60, flag: 1024, cigar: [[0, 100]] },
    { name: 'dup_2', refId: 0, pos: 500, mapq: 60, flag: 1024, cigar: [[0, 100]] },
    { name: 'unmap_1', refId: -1, pos: -1, mapq: 0, flag: 4, cigar: [] },
    { name: 'unmap_2', refId: -1, pos: -1, mapq: 0, flag: 4, cigar: [] },
  );

  const { bamBytes, baiBytes } = buildBamAndBaiBytes(refs, reads);
  const bedText = [
    'chr1\t400\t1200\tSYN1_exon1\t1000\t+',
    'chr1\t2000\t2800\tSYN1_exon2\t1000\t+',
    'chr2\t500\t1100\tSYN2_exon1\t1000\t+',
    '',
  ].join('\n');

  return {
    bam: { filename: 'synthetic-panel.bam', bytes: bamBytes },
    bai: { filename: 'synthetic-panel.bam.bai', bytes: baiBytes },
    bed: { filename: 'synthetic-targets.bed', text: bedText },
    truth: {
      totalReads: reads.length,
      mappedReads: reads.length - 2,
      unmappedReads: 2,
      duplicateReads: 2,
      // On targets (800 bp @ 30x + 800 bp @ 15x + 600 bp @ 25x) / 2200 bp = 51000 / 2200 = 23.1818...
      targetMeanDepth: (800 * 30 + 800 * 15 + 600 * 25) / 2200,
      targetBreadth20x: ((800 + 600) / 2200) * 100,
    },
  };
}

/** Deterministic synthetic BigWig + Tabix VCF indexed tracks for Genome Tracks Wave 3 upgrade. */
export function generateSyntheticIndexedTracks() {
  const chromSizes = { chr1: 5000 };
  const bwIntervals = [];
  for (let p = 0; p < 5000; p += 100) {
    const val = Math.round((Math.exp(-(((p - 1200) / 450) ** 2)) * 42 + Math.exp(-(((p - 3100) / 350) ** 2)) * 28 + 2) * 10) / 10;
    bwIntervals.push({ chrom: 'chr1', start: p, end: p + 100, value: val });
  }
  const bwBytes = buildBigWigBytes(chromSizes, bwIntervals);

  const vcfLines = [
    '##fileformat=VCFv4.2',
    '##contig=<ID=chr1,length=5000>',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    'chr1\t450\trs1001\tA\tG\t95\tPASS\tDP=40',
    'chr1\t1220\trs1002\tC\tT\t99\tPASS\tDP=55',
    'chr1\t1850\trs1003\tG\tA\t80\tPASS\tDP=32',
    'chr1\t3080\trs1004\tT\tC\t92\tPASS\tDP=48',
    'chr1\t4210\trs1005\tA\tT\t70\tPASS\tDP=28',
    '',
  ].join('\n');
  const { vcfGzBytes, tbiBytes } = buildTabixVcfAndIndex(vcfLines);

  return {
    bigwig: { filename: 'synthetic-chip.bw', bytes: bwBytes },
    vcfGz: { filename: 'synthetic-variants.vcf.gz', bytes: vcfGzBytes },
    tbi: { filename: 'synthetic-variants.vcf.gz.tbi', bytes: tbiBytes },
    truth: { bwCount: bwIntervals.length, vcfCount: 5 },
  };
}

/**
 * Deterministic synthetic 10x MatrixMarket single-cell dataset (120 cells × 24 genes, 3 clusters:
 * T_cells [CD3D/IL7R], B_cells [MS4A1/CD79A], Monocytes [LYZ/S100A8]) + UMAP embeddings.
 */
export function generateSyntheticSingleCell() {
  const rng = mulberry32(20261212);
  const genes = [
    'CD3D', 'CD3E', 'IL7R', 'CCR7',
    'MS4A1', 'CD79A', 'CD79B', 'HLA-DRA',
    'LYZ', 'S100A8', 'S100A9', 'FCN1',
    'ACTB', 'GAPDH', 'RPL13', 'RPS18',
    'B2M', 'MALAT1', 'EEF1A1', 'TMSB4X',
    'MT-CO1', 'MT-ND4', 'FTL', 'FTH1',
  ];
  const clusterDefs = [
    { name: 'T_cells', count: 40, cx: -4.2, cy: 2.1, markers: [0, 1, 2, 3] },
    { name: 'B_cells', count: 40, cx: 3.8, cy: 2.6, markers: [4, 5, 6, 7] },
    { name: 'Monocytes', count: 40, cx: 0.4, cy: -3.5, markers: [8, 9, 10, 11] },
  ];

  const barcodes = [];
  const embedLines = ['barcode\tumap_1\tumap_2\tcluster'];
  const entries = [];
  let cellIdx = 0;

  for (const cl of clusterDefs) {
    for (let i = 0; i < cl.count; i++) {
      cellIdx += 1;
      const bc = `CELL_${String(cellIdx).padStart(4, '0')}-1`;
      barcodes.push(bc);
      const u1 = cl.cx + (rng() + rng() - 1) * 1.1;
      const u2 = cl.cy + (rng() + rng() - 1) * 1.1;
      embedLines.push(`${bc}\t${u1.toFixed(4)}\t${u2.toFixed(4)}\t${cl.name}`);

      for (let g = 0; g < genes.length; g++) {
        let count = 0;
        if (cl.markers.includes(g)) {
          count = 18 + Math.floor(rng() * 25);
        } else if (g >= 12 && g < 20) {
          count = 6 + Math.floor(rng() * 10); // housekeeping
        } else if (g === 20 || g === 21) {
          count = 1 + Math.floor(rng() * 3); // low mito
        } else if (rng() < 0.08) {
          count = 1;
        }
        if (count > 0) entries.push(`${g + 1} ${cellIdx} ${count}`);
      }
    }
  }

  const mtxText = [
    '%%MatrixMarket matrix coordinate integer general',
    '% Synthetic 10x single-cell PBMC-like reference (research demonstration)',
    `${genes.length} ${barcodes.length} ${entries.length}`,
    ...entries,
    '',
  ].join('\n');
  const mtxGzBytes = encodeBgzf(new TextEncoder().encode(mtxText));
  const barcodesText = `${barcodes.join('\n')}\n`;
  const featuresText = `${genes.map((g, i) => `ENSG00000${String(i + 1).padStart(6, '0')}\t${g}\tGene Expression`).join('\n')}\n`;
  const embeddingsText = `${embedLines.join('\n')}\n`;

  return {
    matrixGz: { filename: 'matrix.mtx.gz', bytes: mtxGzBytes },
    barcodes: { filename: 'barcodes.tsv', text: barcodesText },
    features: { filename: 'features.tsv', text: featuresText },
    embeddings: { filename: 'embeddings.tsv', text: embeddingsText },
    truth: { nCells: 120, nGenes: 24, clusters: ['B_cells', 'Monocytes', 'T_cells'] },
  };
}

/** Deterministic synthetic VEP-annotated VCF.GZ fixture for Variant Effects (strictly research use). */
export function generateSyntheticVariantEffects() {
  const lines = [
    '##fileformat=VCFv4.2',
    '##contig=<ID=chr1,length=250000000>',
    '##contig=<ID=chr7,length=159000000>',
    '##contig=<ID=chr17,length=83000000>',
    '##INFO=<ID=AF,Number=A,Type=Float,Description="Allele frequency">',
    '##INFO=<ID=CSQ,Number=.,Type=String,Description="Consequence annotations from Ensembl VEP. Format: Allele|Consequence|IMPACT|SYMBOL|Gene|Feature_type|Feature|BIOTYPE|EXON|INTRON|HGVSc|HGVSp">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
    'chr17\t7674220\tsyn_v01\tC\tT\t99\tPASS\tAF=0.0002;CSQ=T|stop_gained|HIGH|TP53|ENSG00000141510|Transcript|ENST00000269305|protein_coding|7/11||c.742C>T|p.Arg248Ter,T|upstream_gene_variant|MODIFIER|WRAP53|ENSG00000141499|Transcript|ENST00000316024|protein_coding||||',
    'chr17\t7675088\tsyn_v02\tC\tT\t98\tPASS\tAF=0.0004;CSQ=T|missense_variant|MODERATE|TP53|ENSG00000141510|Transcript|ENST00000269305|protein_coding|5/11||c.524G>A|p.Arg175His',
    'chr17\t43094464\tsyn_v03\tCA\tC\t96\tPASS\tAF=0.0001;CSQ=-|frameshift_variant|HIGH|BRCA1|ENSG00000012048|Transcript|ENST00000357654|protein_coding|10/23||c.68_69del|p.Glu23ValfsTer17',
    'chr17\t43092919\tsyn_v04\tG\tA\t94\tPASS\tAF=0.0011;CSQ=A|missense_variant|MODERATE|BRCA1|ENSG00000012048|Transcript|ENST00000357654|protein_coding|10/23||c.2612C>T|p.Pro871Leu',
    'chr7\t55181378\tsyn_v05\tC\tT\t97\tPASS\tAF=0.0005;CSQ=T|missense_variant|MODERATE|EGFR|ENSG00000146648|Transcript|ENST00000275493|protein_coding|20/28||c.2369C>T|p.Thr790Met',
    'chr7\t55191822\tsyn_v06\tT\tG\t95\tPASS\tAF=0.0003;CSQ=G|missense_variant|MODERATE|EGFR|ENSG00000146648|Transcript|ENST00000275493|protein_coding|21/28||c.2573T>G|p.Leu858Arg',
    'chr7\t55174772\tsyn_v07\tG\tA\t91\tPASS\tAF=0.0001;CSQ=A|splice_donor_variant|HIGH|EGFR|ENSG00000146648|Transcript|ENST00000275493|protein_coding||18/27|c.2184+1G>A|',
    'chr7\t140753336\tsyn_v08\tA\tT\t99\tPASS\tAF=0.0006;CSQ=T|missense_variant|MODERATE|BRAF|ENSG00000157764|Transcript|ENST00000288602|protein_coding|15/18||c.1799T>A|p.Val600Glu',
    'chr1\t114716126\tsyn_v09\tC\tT\t93\tPASS\tAF=0.0008;CSQ=T|missense_variant|MODERATE|NRAS|ENSG00000213281|Transcript|ENST00000369535|protein_coding|2/7||c.35G>A|p.Gly12Asp',
    'chr1\t114713908\tsyn_v10\tT\tC\t88\tPASS\tAF=0.045;CSQ=C|synonymous_variant|LOW|NRAS|ENSG00000213281|Transcript|ENST00000369535|protein_coding|3/7||c.183A>G|p.Gln61=',
    'chr1\t114712000\tsyn_v11\tG\tA\t85\tPASS\tAF=0.12;CSQ=A|intron_variant|MODIFIER|NRAS|ENSG00000213281|Transcript|ENST00000369535|protein_coding||4/6|c.290-120C>T|',
    'chr1\t156104700\tsyn_v12\tC\tT\t89\tPASS\tAF=0.08;CSQ=T|synonymous_variant|LOW|LMNA|ENSG00000160789|Transcript|ENST00000368300|protein_coding|6/12||c.1158C>T|p.Ala386=',
    'chr1\t156108500\tsyn_v13\tA\tG\t84\tPASS\tAF=0.22;CSQ=G|3_prime_UTR_variant|MODIFIER|LMNA|ENSG00000160789|Transcript|ENST00000368300|protein_coding|12/12||c.*142A>G|',
    'chr17\t7676500\tsyn_v14\tG\tC\t76\tPASS\tAF=0.18;CSQ=C|5_prime_UTR_variant|MODIFIER|TP53|ENSG00000141510|Transcript|ENST00000269305|protein_coding|2/11||c.-28C>G|',
    'chr17\t43115000\tsyn_v15\tT\tA\t82\tPASS\tAF=0.09;CSQ=A|synonymous_variant|LOW|BRCA1|ENSG00000012048|Transcript|ENST00000357654|protein_coding|8/23||c.540A>T|p.Gly180=',
    'chr7\t55160000\tsyn_v16\tC\tG\t42\tLowQual\tAF=0.01;CSQ=G|intron_variant|MODIFIER|EGFR|ENSG00000146648|Transcript|ENST00000275493|protein_coding||12/27|c.1498+420C>G|',
    '',
  ].join('\n');
  const vcfGzBytes = encodeBgzf(new TextEncoder().encode(lines));
  return {
    vcfGz: { filename: 'synthetic-vep.vcf.gz', bytes: vcfGzBytes },
    text: lines,
    truth: { totalVariants: 16, high: 3, moderate: 6, low: 3, modifier: 4 },
  };
}

/** Deterministic synthetic PAF comparative synteny fixture (3 target × 3 query chromosomes with 1 inversion & 1 translocation). */
export function generateSyntheticPafSynteny() {
  const rows = [
    // Collinear chr1 <-> qry1 with a 250 kb central inversion
    'qry1\t1000000\t20000\t360000\t+\tchr1\t1000000\t20000\t360000\t334900\t340000\t60\ttp:A:P\tdv:f:0.015',
    'qry1\t1000000\t370000\t620000\t-\tchr1\t1000000\t370000\t620000\t245000\t250000\t60\ttp:A:P\tdv:f:0.020',
    'qry1\t1000000\t630000\t980000\t+\tchr1\t1000000\t630000\t980000\t344750\t350000\t60\ttp:A:P\tdv:f:0.015',
    // Collinear chr2 <-> qry2 + reciprocal translocation segment from chr3
    'qry2\t800000\t10000\t540000\t+\tchr2\t800000\t10000\t540000\t521520\t530000\t60\ttp:A:P\tdv:f:0.016',
    'qry2\t800000\t560000\t780000\t+\tchr3\t700000\t460000\t680000\t215600\t220000\t58\ttp:A:P\tdv:f:0.020',
    // Collinear chr3 <-> qry3 + reciprocal segment from chr2
    'qry3\t700000\t15000\t445000\t+\tchr3\t700000\t15000\t445000\t421400\t430000\t60\ttp:A:P\tdv:f:0.020',
    'qry3\t700000\t460000\t680000\t-\tchr2\t800000\t560000\t780000\t213400\t220000\t55\ttp:A:P\tdv:f:0.030',
    // Secondary repeat alignment (tp:A:S, low MAPQ)
    'qry1\t1000000\t100000\t120000\t+\tchr2\t800000\t200000\t220000\t18000\t20000\t5\ttp:A:S\tdv:f:0.100',
    '',
  ].join('\n');

  return {
    paf: { filename: 'synthetic-synteny.paf', text: rows },
    truth: { totalBlocks: 8, primaryBlocks: 7, invertedPrimaryBlocks: 2 },
  };
}

/**
 * Deterministic synthetic 2D spatial transcriptomics tissue section (12×12 hexagonal tissue grid = 144 spots
 * across 3 anatomical domains: Cortex_L1, Cortex_L2, White_Matter, with strong spatial autocorrelation Moran's I > 0.7).
 */
export function generateSyntheticSpatial() {
  const rng = mulberry32(20261231);
  const coordLines = ['spot_id\tx\ty\tin_tissue\tdomain'];
  const genes = ['MOBP', 'SLC17A7', 'GFAP', 'SNAP25', 'MBP', 'GAD1'];
  const countLines = [`spot_id\t${genes.join('\t')}`];
  let idx = 0;

  for (let row = 0; row < 12; row++) {
    for (let col = 0; col < 12; col++) {
      idx += 1;
      const spotId = `SPOT_${String(idx).padStart(3, '0')}`;
      const x = col * 100 + (row % 2 === 1 ? 50 : 0);
      const y = row * 86.6;
      const domain = row < 4 ? 'Cortex_L1' : (row < 8 ? 'Cortex_L2' : 'White_Matter');
      coordLines.push(`${spotId}\t${x.toFixed(1)}\t${y.toFixed(1)}\t1\t${domain}`);

      const mobp = domain === 'White_Matter' ? (4.5 + rng() * 1.2) : (0.1 + rng() * 0.25);
      const slc17 = domain === 'Cortex_L2' ? (4.2 + rng() * 1.0) : (0.3 + rng() * 0.35);
      const gfap = domain === 'Cortex_L1' ? (3.8 + rng() * 1.1) : (0.4 + rng() * 0.3);
      const snap25 = domain !== 'White_Matter' ? (3.5 + rng() * 0.8) : (0.5 + rng() * 0.3);
      const mbp = domain === 'White_Matter' ? (5.0 + rng() * 1.0) : (0.2 + rng() * 0.2);
      const gad1 = 1.0 + rng() * 0.8; // uniform (low Moran's I)
      countLines.push(`${spotId}\t${[mobp, slc17, gfap, snap25, mbp, gad1].map((v) => v.toFixed(3)).join('\t')}`);
    }
  }

  return {
    coords: { filename: 'synthetic-tissue-spots.tsv', text: `${coordLines.join('\n')}\n` },
    counts: { filename: 'synthetic-tissue-expr.tsv', text: `${countLines.join('\n')}\n` },
    truth: { nSpots: 144, domains: ['Cortex_L1', 'Cortex_L2', 'White_Matter'], topSpatialGene: 'MBP' },
  };
}
