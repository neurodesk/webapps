import { GenomicsFormatError, GenomicsLimitError } from './io.js';
import { reverseComplement } from './ab1.js';

export const MAX_GENBANK_BYTES = 5 * 1024 * 1024;
export const MAX_FEATURES = 20000;

export const RESTRICTION_ENZYMES = [
  { name: 'EcoRI', site: 'GAATTC', cutOffset: 1, overhang: '5-prime' },
  { name: 'BamHI', site: 'GGATCC', cutOffset: 1, overhang: '5-prime' },
  { name: 'HindIII', site: 'AAGCTT', cutOffset: 1, overhang: '5-prime' },
  { name: 'XbaI', site: 'TCTAGA', cutOffset: 1, overhang: '5-prime' },
  { name: 'SalI', site: 'GTCGAC', cutOffset: 1, overhang: '5-prime' },
  { name: 'PstI', site: 'CTGCAG', cutOffset: 5, overhang: '3-prime' },
  { name: 'SphI', site: 'GCATGC', cutOffset: 5, overhang: '3-prime' },
  { name: 'KpnI', site: 'GGTACC', cutOffset: 5, overhang: '3-prime' },
  { name: 'SacI', site: 'GAGCTC', cutOffset: 5, overhang: '3-prime' },
  { name: 'SmaI', site: 'CCCGGG', cutOffset: 3, overhang: 'blunt' },
  { name: 'XhoI', site: 'CTCGAG', cutOffset: 1, overhang: '5-prime' },
  { name: 'NotI', site: 'GCGGCCGC', cutOffset: 2, overhang: '5-prime' },
  { name: 'NcoI', site: 'CCATGG', cutOffset: 1, overhang: '5-prime' },
  { name: 'NdeI', site: 'CATATG', cutOffset: 2, overhang: '5-prime' },
  { name: 'BglII', site: 'AGATCT', cutOffset: 1, overhang: '5-prime' },
  { name: 'EcoRV', site: 'GATATC', cutOffset: 3, overhang: 'blunt' },
  { name: 'SpeI', site: 'ACTAGT', cutOffset: 1, overhang: '5-prime' },
  { name: 'NheI', site: 'GCTAGC', cutOffset: 1, overhang: '5-prime' },
  { name: 'AgeI', site: 'ACCGGT', cutOffset: 1, overhang: '5-prime' },
  { name: 'BsaI', site: 'GGTCTC', cutOffset: 7, overhang: '5-prime' },
];

const CODON_TABLE_1 = {
  TTT: 'F', TTC: 'F', TTA: 'L', TTG: 'L', CTT: 'L', CTC: 'L', CTA: 'L', CTG: 'L',
  ATT: 'I', ATC: 'I', ATA: 'I', ATG: 'M', GTT: 'V', GTC: 'V', GTA: 'V', GTG: 'V',
  TCT: 'S', TCC: 'S', TCA: 'S', TCG: 'S', CCT: 'P', CCC: 'P', CCA: 'P', CCG: 'P',
  ACT: 'T', ACC: 'T', ACA: 'T', ACG: 'T', GCT: 'A', GCC: 'A', GCA: 'A', GCG: 'A',
  TAT: 'Y', TAC: 'Y', TAA: '*', TAG: '*', CAT: 'H', CAC: 'H', CAA: 'Q', CAG: 'Q',
  AAT: 'N', AAC: 'N', AAA: 'K', AAG: 'K', GAT: 'D', GAC: 'D', GAA: 'E', GAG: 'E',
  TGT: 'C', TGC: 'C', TGA: '*', TGG: 'W', CGT: 'R', CGC: 'R', CGA: 'R', CGG: 'R',
  AGT: 'S', AGC: 'S', AGA: 'R', AGG: 'R', GGT: 'G', GGC: 'G', GGA: 'G', GGG: 'G',
};

const START_CODONS = {
  1: new Set(['ATG']),
  11: new Set(['ATG', 'GTG', 'TTG']),
};

function parseLocation(locationStr) {
  const clean = locationStr.replace(/\s+/g, '');
  const strand = clean.startsWith('complement(') ? -1 : 1;
  const matches = [...clean.matchAll(/(\d+)(?:\.\.(\d+))?/g)];
  if (!matches.length) return null;
  const starts = matches.map((m) => Number(m[1]));
  const ends = matches.map((m) => Number(m[2] ?? m[1]));
  return {
    start: Math.min(...starts),
    end: Math.max(...ends),
    strand,
    rawLocation: clean,
  };
}

/**
 * Parse a GenBank (.gb/.gbk) or FASTA (.fa/.fasta) sequence record.
 */
export function parseSequenceRecord(text, { maxBytes = MAX_GENBANK_BYTES } = {}) {
  if (text.length > maxBytes) {
    throw new GenomicsLimitError(`Sequence file (${text.length} chars) exceeds ${maxBytes} limit`);
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new GenomicsFormatError('Empty sequence file', 'EMPTY_SEQUENCE');
  }
  if (trimmed.startsWith('>')) {
    return parseFastaSingle(trimmed);
  }
  if (trimmed.startsWith('LOCUS')) {
    return parseGenBank(trimmed);
  }
  throw new GenomicsFormatError('Expected a GenBank (LOCUS) or FASTA (>) sequence file');
}

function parseFastaSingle(text) {
  const lines = text.split(/\r?\n/);
  let name = 'Unnamed';
  let definition = '';
  const seqParts = [];
  let sawHeader = false;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('>')) {
      if (sawHeader) break;
      sawHeader = true;
      const body = t.slice(1).trim();
      const space = body.indexOf(' ');
      if (space === -1) {
        name = body || 'Unnamed';
      } else {
        name = body.slice(0, space);
        definition = body.slice(space + 1).trim();
      }
      continue;
    }
    seqParts.push(t.replace(/[^A-Za-z]/g, '').toUpperCase());
  }
  const sequence = seqParts.join('');
  if (!sequence.length) {
    throw new GenomicsFormatError('FASTA record contains no bases', 'EMPTY_SEQUENCE');
  }
  return {
    format: 'fasta',
    name,
    definition: definition || name,
    accession: name,
    topology: /circular/i.test(definition) ? 'circular' : 'linear',
    length: sequence.length,
    sequence,
    features: [],
  };
}

function parseGenBank(text) {
  const lines = text.split(/\r?\n/);
  const locusMatch = lines[0].match(/^LOCUS\s+(\S+)\s+(\d+)\s+bp\s+\S+\s+(circular|linear)?/i);
  const name = locusMatch ? locusMatch[1] : 'Unnamed';
  const topology = locusMatch?.[3]?.toLowerCase() === 'circular' ? 'circular' : 'linear';
  let definition = '';
  let accession = name;
  let inFeatures = false;
  let inOrigin = false;
  const features = [];
  let currentFeature = null;
  let currentQualifier = null;
  const seqParts = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('//')) break;
    if (inOrigin) {
      seqParts.push(line.replace(/[^A-Za-z]/g, '').toUpperCase());
      continue;
    }
    if (line.startsWith('ORIGIN')) {
      inOrigin = true;
      inFeatures = false;
      continue;
    }
    if (line.startsWith('FEATURES')) {
      inFeatures = true;
      continue;
    }
    if (!inFeatures) {
      if (line.startsWith('DEFINITION')) definition = line.slice(10).trim();
      else if (line.startsWith('ACCESSION')) accession = line.slice(9).trim().split(/\s+/)[0] || name;
      continue;
    }

    const featureStart = line.match(/^ {5}(\S+)\s+(\S.*)$/);
    if (featureStart) {
      if (features.length >= MAX_FEATURES) {
        throw new GenomicsLimitError(`GenBank record exceeds ${MAX_FEATURES} feature cap`);
      }
      const loc = parseLocation(featureStart[2]);
      currentQualifier = null;
      if (loc) {
        currentFeature = {
          type: featureStart[1],
          start: loc.start,
          end: loc.end,
          strand: loc.strand,
          label: featureStart[1],
          qualifiers: {},
        };
        features.push(currentFeature);
      } else {
        currentFeature = null;
      }
      continue;
    }

    if (currentFeature && line.startsWith('                     ')) {
      const content = line.slice(21);
      if (content.startsWith('/')) {
        const eq = content.indexOf('=');
        if (eq === -1) {
          const key = content.slice(1).trim();
          currentFeature.qualifiers[key] = 'true';
          currentQualifier = key;
        } else {
          const key = content.slice(1, eq).trim();
          const val = content.slice(eq + 1).replace(/^"/, '').replace(/"$/, '');
          currentFeature.qualifiers[key] = val;
          currentQualifier = key;
        }
      } else if (currentQualifier) {
        currentFeature.qualifiers[currentQualifier] += ` ${content.replace(/"$/, '').trim()}`;
      }
      currentFeature.label = (
        currentFeature.qualifiers.label
        || currentFeature.qualifiers.gene
        || currentFeature.qualifiers.product
        || currentFeature.qualifiers.note
        || currentFeature.type
      );
    }
  }

  const sequence = seqParts.join('');
  if (!sequence.length) {
    throw new GenomicsFormatError('GenBank file has no ORIGIN sequence', 'EMPTY_SEQUENCE');
  }
  return {
    format: 'genbank',
    name,
    definition: definition || name,
    accession,
    topology,
    length: sequence.length,
    sequence,
    features,
  };
}

export function computeGcPercent(sequence) {
  if (!sequence.length) return 0;
  let gc = 0;
  for (let i = 0; i < sequence.length; i++) {
    const c = sequence.charCodeAt(i);
    if (c === 67 || c === 71 || c === 99 || c === 103) gc += 1;
  }
  return (gc / sequence.length) * 100;
}

/**
 * Find open reading frames (ORFs) on both strands using NCBI genetic code 1 or 11.
 */
export function findOrfs(sequence, { minAminoAcids = 50, geneticCode = 1 } = {}) {
  const starts = START_CODONS[geneticCode] ?? START_CODONS[1];
  const upper = sequence.toUpperCase();
  const n = upper.length;
  const orfs = [];

  function scanStrand(seq, strand) {
    for (let frame = 0; frame < 3; frame++) {
      let openStart = -1;
      for (let pos = frame; pos + 3 <= n; pos += 3) {
        const codon = seq.slice(pos, pos + 3);
        const aa = CODON_TABLE_1[codon];
        if (openStart === -1) {
          if (starts.has(codon)) openStart = pos;
        } else if (aa === '*') {
          const lengthBp = pos + 3 - openStart;
          const lengthAa = lengthBp / 3 - 1;
          if (lengthAa >= minAminoAcids) {
            const start = strand === 1 ? openStart + 1 : n - (pos + 2);
            const end = strand === 1 ? pos + 3 : n - openStart;
            orfs.push({
              start,
              end,
              strand,
              frame: strand === 1 ? frame + 1 : -(frame + 1),
              lengthBp,
              lengthAa,
              startCodon: seq.slice(openStart, openStart + 3),
            });
          }
          openStart = -1;
        }
      }
    }
  }

  scanStrand(upper, 1);
  scanStrand(reverseComplement(upper), -1);
  orfs.sort((a, b) => b.lengthBp - a.lengthBp);
  return orfs;
}

/**
 * Locate Type II restriction sites and compute virtual digest fragment sizes.
 */
export function findRestrictionSites(
  sequence,
  { enzymes = RESTRICTION_ENZYMES, circular = true, uniqueOnly = false } = {},
) {
  const upper = sequence.toUpperCase();
  const n = upper.length;
  const searchSeq = circular && n > 16 ? upper + upper.slice(0, 16) : upper;
  const hits = [];

  for (const enzyme of enzymes) {
    const site = enzyme.site.toUpperCase();
    const positions = [];
    let from = 0;
    while (from < n) {
      const idx = searchSeq.indexOf(site, from);
      if (idx === -1 || idx >= n) break;
      const cutPos = ((idx + enzyme.cutOffset) % n) + 1;
      positions.push({ start: idx + 1, cutPos });
      from = idx + 1;
    }
    if (uniqueOnly && positions.length !== 1) continue;
    for (const p of positions) {
      hits.push({
        enzyme: enzyme.name,
        site: enzyme.site,
        start: p.start,
        cutPos: p.cutPos,
        overhang: enzyme.overhang,
        cutCount: positions.length,
      });
    }
  }

  hits.sort((a, b) => a.cutPos - b.cutPos);
  return hits;
}

export function simulateDigest(length, cutPositions, circular = true) {
  const cuts = [...new Set(cutPositions)].filter((p) => p >= 1 && p <= length).sort((a, b) => a - b);
  if (!cuts.length) return [length];
  const fragments = [];
  if (circular) {
    for (let i = 0; i < cuts.length; i++) {
      const next = i + 1 < cuts.length ? cuts[i + 1] : cuts[0] + length;
      fragments.push(next - cuts[i]);
    }
  } else {
    let prev = 1;
    for (const cut of cuts) {
      fragments.push(cut - prev);
      prev = cut;
    }
    fragments.push(length - prev + 1);
  }
  return fragments.filter((f) => f > 0).sort((a, b) => b - a);
}

/** Serialize a parsed sequence record (optionally with discovered ORFs) back to GenBank. */
export function serializeGenBank(record, extraFeatures = []) {
  const lines = [];
  const topo = record.topology === 'circular' ? 'circular' : 'linear';
  lines.push(`LOCUS       ${record.name.padEnd(16)} ${String(record.length).padStart(7)} bp    DNA     ${topo}   SYN`);
  lines.push(`DEFINITION  ${record.definition || record.name}.`);
  lines.push(`ACCESSION   ${record.accession || record.name}`);
  lines.push('FEATURES             Location/Qualifiers');
  for (const f of [...record.features, ...extraFeatures]) {
    const loc = f.strand === -1 ? `complement(${f.start}..${f.end})` : `${f.start}..${f.end}`;
    lines.push(`     ${(f.type || 'misc_feature').padEnd(16)}${loc}`);
    if (f.label) lines.push(`                     /label="${f.label}"`);
  }
  lines.push('ORIGIN');
  const lower = record.sequence.toLowerCase();
  for (let i = 0; i < lower.length; i += 60) {
    const num = String(i + 1).padStart(9);
    const groups = [];
    for (let g = 0; g < 60 && i + g < lower.length; g += 10) {
      groups.push(lower.slice(i + g, i + g + 10));
    }
    lines.push(`${num} ${groups.join(' ')}`);
  }
  lines.push('//');
  return `${lines.join('\n')}\n`;
}
