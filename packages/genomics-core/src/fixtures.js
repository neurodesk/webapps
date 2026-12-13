import { deflateSync, gzipSync } from 'fflate';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    crc ^= bytes[i];
    for (let k = 0; k < 8; k++) {
      crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Encode bytes into valid HTSlib BGZF blocks (including empty EOF marker block). */
export function encodeBgzf(bytes, blockSize = 16384) {
  const input = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes));
  const blocks = [];

  function makeBlock(slice) {
    const cdata = deflateSync(slice);
    const bsize = 18 + cdata.byteLength + 8 - 1;
    const out = new Uint8Array(bsize + 1);
    out[0] = 0x1f;
    out[1] = 0x8b;
    out[2] = 8;
    out[3] = 4; // FEXTRA
    out[9] = 255;
    out[10] = 6; // XLEN = 6
    out[11] = 0;
    out[12] = 66; // 'B'
    out[13] = 67; // 'C'
    out[14] = 2; // SLEN = 2
    out[15] = 0;
    out[16] = bsize & 0xff;
    out[17] = (bsize >>> 8) & 0xff;
    out.set(cdata, 18);
    const view = new DataView(out.buffer);
    view.setUint32(18 + cdata.byteLength, crc32(slice), true);
    view.setUint32(18 + cdata.byteLength + 4, slice.byteLength >>> 0, true);
    return out;
  }

  for (let offset = 0; offset < input.byteLength; offset += blockSize) {
    blocks.push(makeBlock(input.subarray(offset, Math.min(input.byteLength, offset + blockSize))));
  }
  blocks.push(makeBlock(new Uint8Array(0)));

  const total = blocks.reduce((sum, b) => sum + b.byteLength, 0);
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const b of blocks) {
    merged.set(b, pos);
    pos += b.byteLength;
  }
  return merged;
}

/** Concatenate two separate gzip members to test multi-member gzip streaming. */
export function encodeMultiMemberGzip(partA, partB) {
  const a = gzipSync(typeof partA === 'string' ? new TextEncoder().encode(partA) : partA, { mtime: 0 });
  const b = gzipSync(typeof partB === 'string' ? new TextEncoder().encode(partB) : partB, { mtime: 0 });
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

/** Deterministic synthetic FASTQ fixture (200 reads, 100 bp, known GC/adapter/duplication). */
export function generateSyntheticFastq({ seed = 42, readCount = 200, readLength = 100 } = {}) {
  const rand = mulberry32(seed);
  const bases = ['A', 'C', 'G', 'T'];
  const adapter = 'AGATCGGAAGAGC';
  const lines = [];
  let adapterReads = 0;

  for (let r = 0; r < readCount; r++) {
    let seq = '';
    let qual = '';
    if (r < 20 && r % 2 === 1) {
      // Plant exact duplicates of read r-1
      seq = lines[(r - 1) * 4 + 1];
      qual = lines[(r - 1) * 4 + 3];
    } else {
      for (let i = 0; i < readLength; i++) {
        seq += bases[Math.floor(rand() * 4)];
        const q = i < 70 ? 36 : i < 90 ? 30 : 22;
        qual += String.fromCharCode(33 + q);
      }
      if (r >= 20 && r < 30) {
        seq = seq.slice(0, readLength - adapter.length) + adapter;
        adapterReads += 1;
      }
    }
    lines.push(`@SYN_READ_${String(r + 1).padStart(4, '0')} length=${readLength}`);
    lines.push(seq);
    lines.push('+');
    lines.push(qual);
  }
  const text = `${lines.join('\n')}\n`;
  const gzipped = encodeMultiMemberGzip(lines.slice(0, (readCount / 2) * 4).join('\n') + '\n', lines.slice((readCount / 2) * 4).join('\n') + '\n');
  return {
    name: 'synthetic-reads.fastq.gz',
    plainName: 'synthetic-reads.fastq',
    text,
    gzipped,
    truth: { readCount, readLength, adapterReads, phredOffset: 33 },
  };
}

/** Deterministic synthetic VCF fixture with exact known Ts/Tv = 2.0, SNV/INS/DEL counts, and 2 samples. */
export function generateSyntheticVcf() {
  const header = [
    '##fileformat=VCFv4.3',
    '##contig=<ID=chr20,length=64444167>',
    '##contig=<ID=chr21,length=46709983>',
    '##FILTER=<ID=PASS,Description="All filters passed">',
    '##FILTER=<ID=LowQual,Description="Low quality">',
    '##INFO=<ID=DP,Number=1,Type=Integer,Description="Total Depth">',
    '##INFO=<ID=AF,Number=A,Type=Float,Description="Allele Frequency">',
    '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
    '##FORMAT=<ID=DP,Number=1,Type=Integer,Description="Sample Depth">',
    '##FORMAT=<ID=GQ,Number=1,Type=Integer,Description="Genotype Quality">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tNA12878_SYN\tHG002_SYN',
  ];
  // 8 SNVs (6 transitions: A>G, G>A, C>T, T>C, A>G, C>T; 3 transversions: A>C, G>T, C>G -> Ts/Tv = 6/3 = 2.0)
  // plus 2 indels (1 ins, 1 del) and 1 LowQual SNV -> 12 total records, 11 PASS.
  const rows = [
    'chr20\t100100\trs1001\tA\tG\t95\tPASS\tDP=48;AF=0.50\tGT:DP:GQ\t0/1:24:99\t0/0:24:99',
    'chr20\t100250\trs1002\tG\tA\t120\tPASS\tDP=52;AF=0.75\tGT:DP:GQ\t1/1:26:99\t0/1:26:95',
    'chr20\t100400\trs1003\tC\tT\t88\tPASS\tDP=40;AF=0.25\tGT:DP:GQ\t0/1:20:90\t0/0:20:92',
    'chr20\t100600\trs1004\tT\tC\t110\tPASS\tDP=44;AF=0.50\tGT:DP:GQ\t0/0:22:99\t1/1:22:99',
    'chr20\t101000\trs1005\tA\tC\t76\tPASS\tDP=36;AF=0.25\tGT:DP:GQ\t0/1:18:85\t0/0:18:88',
    'chr20\t101400\trs1006\tG\tT\t82\tPASS\tDP=38;AF=0.50\tGT:DP:GQ\t0/1:19:91\t0/1:19:89',
    'chr20\t101850\trs1007\tA\tATG\t92\tPASS\tDP=42;AF=0.25\tGT:DP:GQ\t0/1:21:94\t0/0:21:95',
    'chr21\t200100\trs2001\tA\tG\t105\tPASS\tDP=50;AF=0.50\tGT:DP:GQ\t0/1:25:99\t0/1:25:99',
    'chr21\t200300\trs2002\tC\tT\t98\tPASS\tDP=46;AF=0.50\tGT:DP:GQ\t1/1:23:99\t0/0:23:99',
    'chr21\t200550\trs2003\tC\tG\t72\tPASS\tDP=34;AF=0.25\tGT:DP:GQ\t0/1:17:80\t./.:17:0',
    'chr21\t200900\trs2004\tGTTA\tG\t85\tPASS\tDP=41;AF=0.50\tGT:DP:GQ\t0/1:20:92\t0/1:21:91',
    'chr21\t201200\trs2005\tT\tA\t12\tLowQual\tDP=8;AF=0.25\tGT:DP:GQ\t0/1:4:15\t0/0:4:18',
  ];
  const text = `${[...header, ...rows].join('\n')}\n`;
  return {
    name: 'synthetic-chr20-21.vcf.gz',
    plainName: 'synthetic-chr20-21.vcf',
    text,
    bgzf: encodeBgzf(text),
    truth: {
      totalRecords: 12,
      passRecords: 11,
      passTransitions: 6,
      passTransversions: 3,
      passTsTv: 2.0,
      passSnv: 9,
      passIns: 1,
      passDel: 1,
      samples: 2,
    },
  };
}

/** Deterministic synthetic ABIF (.ab1) chromatogram with known trim bounds and 1 heterozygous peak. */
export function generateSyntheticAb1() {
  const coreSeq = 'ATGCGATCGATCGATAGCTAGCTACGATCGATCGTAGCTAGCTAGCATGCATGCTAGCTAGCATCGATCGATCGATCGATCGATCGATCGAT';
  const sequence = `NNNNN${coreSeq}NNNNN`;
  const nBases = sequence.length;
  const spacing = 12;
  const traceLength = nBases * spacing + 40;
  const peakLocations = new Int16Array(nBases);
  const qualities = new Uint8Array(nBases);
  const channels = {
    G: new Int16Array(traceLength),
    A: new Int16Array(traceLength),
    T: new Int16Array(traceLength),
    C: new Int16Array(traceLength),
  };

  const hetIndex = 25; // Plant a secondary C peak at an A position (ratio ~0.6)
  for (let b = 0; b < nBases; b++) {
    const loc = 20 + b * spacing;
    peakLocations[b] = loc;
    const isTrimEdge = b < 5 || b >= nBases - 5;
    qualities[b] = isTrimEdge ? 4 : 42;
    const base = sequence[b];
    const amp = isTrimEdge ? 180 : 1200;
    for (let dx = -5; dx <= 5; dx++) {
      const s = loc + dx;
      const g = Math.round(amp * Math.exp(-(dx * dx) / 6));
      if (base in channels) {
        channels[base][s] = Math.min(32000, channels[base][s] + g);
      } else {
        channels.A[s] += Math.round(g * 0.25);
        channels.C[s] += Math.round(g * 0.25);
      }
      if (b === hetIndex) {
        const sec = Math.round(amp * 0.6 * Math.exp(-(dx * dx) / 6));
        const altBase = base === 'C' ? 'T' : 'C';
        channels[altBase][s] = Math.min(32000, channels[altBase][s] + sec);
      }
    }
  }

  // Build valid big-endian ABIF binary layout
  const entries = [];
  const payloads = [];
  let dataCursor = 128;

  function addTag(name, number, elementType, elementSize, numElements, bytes) {
    const dataSize = bytes.byteLength;
    let dataOffset = 0;
    if (dataSize > 4) {
      dataOffset = dataCursor;
      payloads.push(bytes);
      dataCursor += dataSize;
    }
    entries.push({ name, number, elementType, elementSize, numElements, dataSize, dataOffset, inline: dataSize <= 4 ? bytes : null });
  }

  function encodeInt16BE(arr) {
    const buf = new Uint8Array(arr.length * 2);
    const v = new DataView(buf.buffer);
    for (let i = 0; i < arr.length; i++) v.setInt16(i * 2, arr[i], false);
    return buf;
  }

  addTag('FWO_', 1, 2, 1, 4, new TextEncoder().encode('GATC'));
  addTag('DATA', 9, 4, 2, traceLength, encodeInt16BE(channels.G));
  addTag('DATA', 10, 4, 2, traceLength, encodeInt16BE(channels.A));
  addTag('DATA', 11, 4, 2, traceLength, encodeInt16BE(channels.T));
  addTag('DATA', 12, 4, 2, traceLength, encodeInt16BE(channels.C));
  addTag('PLOC', 2, 4, 2, nBases, encodeInt16BE(peakLocations));
  addTag('PBAS', 2, 2, 1, nBases, new TextEncoder().encode(sequence));
  addTag('PCON', 2, 1, 1, nBases, qualities);
  const smpl = new TextEncoder().encode('SYN_AMPLICON_01');
  const smplPascal = new Uint8Array(smpl.byteLength + 1);
  smplPascal[0] = smpl.byteLength;
  smplPascal.set(smpl, 1);
  addTag('SMPL', 1, 18, 1, smplPascal.byteLength, smplPascal);

  const dirOffset = dataCursor;
  const totalBytes = dirOffset + entries.length * 28;
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  out.set(new TextEncoder().encode('ABIF'), 0);
  view.setInt16(4, 101, false);
  // Root directory entry at offset 6
  out.set(new TextEncoder().encode('tdir'), 6);
  view.setInt32(10, 1, false);
  view.setInt16(14, 1023, false);
  view.setInt16(16, 28, false);
  view.setInt32(18, entries.length, false);
  view.setInt32(22, entries.length * 28, false);
  view.setInt32(26, dirOffset, false);

  let writePos = 128;
  for (const p of payloads) {
    out.set(p, writePos);
    writePos += p.byteLength;
  }

  entries.forEach((e, idx) => {
    const off = dirOffset + idx * 28;
    out.set(new TextEncoder().encode(e.name), off);
    view.setInt32(off + 4, e.number, false);
    view.setInt16(off + 8, e.elementType, false);
    view.setInt16(off + 10, e.elementSize, false);
    view.setInt32(off + 12, e.numElements, false);
    view.setInt32(off + 16, e.dataSize, false);
    if (e.inline) {
      out.set(e.inline, off + 20);
    } else {
      view.setInt32(off + 20, e.dataOffset, false);
    }
  });

  // Reference with 1 planted substitution inside coreSeq
  const refCore = `${coreSeq.slice(0, 40)}${coreSeq[40] === 'A' ? 'G' : 'A'}${coreSeq.slice(41)}`;
  const referenceFasta = `>SYN_REF Synthetic amplicon reference\n${refCore}\n`;

  return {
    name: 'synthetic-sanger.ab1',
    bytes: out,
    referenceFasta,
    truth: {
      length: nBases,
      trimmedStart: 5,
      trimmedEnd: nBases - 5,
      trimmedLength: coreSeq.length,
      hetIndex: hetIndex + 1,
      mismatchesAgainstRef: 1,
    },
  };
}

/** Deterministic synthetic pUC-like circular GenBank plasmid (2,400 bp) with unique EcoRI/BamHI/HindIII sites and 2 CDS features. */
export function generateSyntheticPlasmid() {
  const rand = mulberry32(1999);
  const codons = ['GCT', 'GCC', 'GAA', 'GAG', 'GGT', 'GGC', 'CTG', 'CTC', 'AAA', 'AAG', 'CCT', 'CCG', 'CGT', 'CGC', 'TCT', 'TCC', 'ACT', 'ACC', 'GTT', 'GTC'];
  function makeOrf(aaLen) {
    let s = 'ATG';
    for (let i = 1; i < aaLen; i++) s += codons[Math.floor(rand() * codons.length)];
    return `${s}TAA`;
  }
  const mcs = 'GAATTCGGTACCCGGGGATCCTCTAGAGTCGACCTGCAGGCATGCAAGCTT';
  const spacer = (len) => {
    const b = ['A', 'C', 'G', 'T'];
    let out = '';
    for (let i = 0; i < len; i++) out += b[Math.floor(rand() * 4)];
    return out.replaceAll('GAATTC', 'GATTTC').replaceAll('GGATCC', 'GGTTCC').replaceAll('AAGCTT', 'AACGTT');
  };
  const orf1 = makeOrf(220); // 663 bp
  const orf2 = makeOrf(180); // 543 bp
  const raw = spacer(200) + mcs + spacer(190) + orf1 + spacer(240) + orf2 + spacer(513);
  const seq = raw.slice(0, 2400);
  const mcsStart = 201;
  const mcsEnd = 200 + mcs.length;
  const orf1Start = mcsEnd + 191;
  const orf1End = orf1Start + orf1.length - 1;
  const orf2Start = orf1End + 241;
  const orf2End = orf2Start + orf2.length - 1;

  const lines = [
    `LOCUS       pSYN19                  ${seq.length} bp    DNA     circular SYN 12-DEC-2026`,
    'DEFINITION  Synthetic pUC-like cloning vector for browser verification.',
    'ACCESSION   pSYN19',
    'FEATURES             Location/Qualifiers',
    `     misc_feature    ${mcsStart}..${mcsEnd}`,
    '                     /label="MCS"',
    `     CDS             ${orf1Start}..${orf1End}`,
    '                     /gene="lacZ_syn"',
    '                     /label="lacZ_syn"',
    `     CDS             ${orf2Start}..${orf2End}`,
    '                     /gene="ampR_syn"',
    '                     /label="ampR_syn"',
    'ORIGIN',
  ];
  const lower = seq.toLowerCase();
  for (let i = 0; i < lower.length; i += 60) {
    const groups = [];
    for (let g = 0; g < 60 && i + g < lower.length; g += 10) groups.push(lower.slice(i + g, i + g + 10));
    lines.push(`${String(i + 1).padStart(9)} ${groups.join(' ')}`);
  }
  lines.push('//');
  const text = `${lines.join('\n')}\n`;
  return {
    name: 'pSYN19.gb',
    text,
    truth: {
      name: 'pSYN19',
      length: 2400,
      topology: 'circular',
      featureCount: 3,
      ecoRiPos: 202,
      bamHiPos: 217,
      hindIiiPos: 247,
    },
  };
}

/** Deterministic differential expression results table (400 genes, exact known up/down counts). */
export function generateSyntheticVolcano({ seed = 77, geneCount = 400 } = {}) {
  const rand = mulberry32(seed);
  const rows = ['gene\tbaseMean\tlog2FoldChange\tpadj'];
  const plantedUp = [
    ['DUSP1', 1840.2, 3.12, 1.2e-18],
    ['FKBP5', 2410.5, 4.05, 3.4e-25],
    ['ZBTB16', 980.4, 2.85, 8.1e-14],
    ['TSC22D3', 1520.0, 2.40, 2.5e-11],
    ['PER1', 730.8, 1.95, 4.2e-8],
  ];
  const plantedDown = [
    ['IL6', 640.1, -2.75, 6.0e-13],
    ['CXCL8', 890.3, -3.20, 1.1e-16],
    ['PTGS2', 520.9, -2.10, 9.5e-9],
    ['CCL2', 1120.4, -1.85, 3.3e-7],
  ];
  for (const [g, m, fc, p] of [...plantedUp, ...plantedDown]) {
    rows.push(`${g}\t${m}\t${fc}\t${p}`);
  }
  const remaining = geneCount - plantedUp.length - plantedDown.length;
  for (let i = 0; i < remaining; i++) {
    const fc = (rand() - 0.5) * 1.4; // strictly inside (-0.7, 0.7) -> ns at |LFC|>=1
    const p = 0.08 + rand() * 0.92; // strictly > 0.05
    const mean = (10 + rand() * 5000).toFixed(1);
    rows.push(`GENE_${String(i + 1).padStart(4, '0')}\t${mean}\t${fc.toFixed(4)}\t${p.toFixed(5)}`);
  }
  const text = `${rows.join('\n')}\n`;
  return {
    name: 'synthetic-de-results.tsv',
    text,
    truth: {
      totalRows: geneCount,
      upCount: plantedUp.length,
      downCount: plantedDown.length,
      nsCount: remaining,
      topGene: 'FKBP5',
    },
  };
}

/** Deterministic GWAS summary statistics table (3,000 SNPs across 6 chromosomes, 2 planted genome-wide peaks). */
export function generateSyntheticGwas({ seed = 101, snpsPerChrom = 500 } = {}) {
  const rand = mulberry32(seed);
  const rows = ['SNP\tCHR\tBP\tP'];
  let idx = 0;
  let gwCount = 0;
  for (let chr = 1; chr <= 6; chr++) {
    for (let s = 0; s < snpsPerChrom; s++) {
      idx += 1;
      const bp = (s + 1) * 20000;
      let p = 0.0005 + rand() * 0.9995;
      if (chr === 2 && s >= 248 && s <= 252) {
        p = s === 250 ? 2.4e-14 : 1.5e-9;
        gwCount += 1;
      } else if (chr === 5 && s >= 149 && s <= 151) {
        p = s === 150 ? 8.0e-11 : 2.0e-8;
        gwCount += 1;
      }
      rows.push(`rs${100000 + idx}\t${chr}\t${bp}\t${p.toExponential(3)}`);
    }
  }
  const text = `${rows.join('\n')}\n`;
  return {
    name: 'synthetic-gwas-summary.tsv',
    text,
    truth: {
      totalRows: 6 * snpsPerChrom,
      chromosomes: 6,
      genomeWideCount: gwCount,
      leadSnp: 'rs100751',
    },
  };
}
