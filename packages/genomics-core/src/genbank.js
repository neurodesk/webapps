import { GenomicsFormatError, GenomicsLimitError } from './io.js';
import { reverseComplement } from './ab1.js';

export const MAX_GENBANK_BYTES = 5 * 1024 * 1024;
export const MAX_FEATURES = 20000;

export const RESTRICTION_ENZYMES = [
  { name: 'EcoRI', motif: 'GAATTC', cutOffset: 1, overhang: '5-prime' },
  { name: 'BamHI', motif: 'GGATCC', cutOffset: 1, overhang: '5-prime' },
  { name: 'HindIII', motif: 'AAGCTT', cutOffset: 1, overhang: '5-prime' },
  { name: 'XbaI', motif: 'TCTAGA', cutOffset: 1, overhang: '5-prime' },
  { name: 'SalI', motif: 'GTCGAC', cutOffset: 1, overhang: '5-prime' },
  { name: 'PstI', motif: 'CTGCAG', cutOffset: 5, overhang: '3-prime' },
  { name: 'SphI', motif: 'GCATGC', cutOffset: 5, overhang: '3-prime' },
  { name: 'KpnI', motif: 'GGTACC', cutOffset: 5, overhang: '3-prime' },
  { name: 'SacI', motif: 'GAGCTC', cutOffset: 5, overhang: '3-prime' },
  { name: 'SmaI', motif: 'CCCGGG', cutOffset: 3, overhang: 'blunt' },
  { name: 'XhoI', motif: 'CTCGAG', cutOffset: 1, overhang: '5-prime' },
  { name: 'NotI', motif: 'GCGGCCGC', cutOffset: 2, overhang: '5-prime' },
  { name: 'NcoI', motif: 'CCATGG', cutOffset: 1, overhang: '5-prime' },
  { name: 'NdeI', motif: 'CATATG', cutOffset: 2, overhang: '5-prime' },
  { name: 'BglII', motif: 'AGATCT', cutOffset: 1, overhang: '5-prime' },
  { name: 'EcoRV', motif: 'GATATC', cutOffset: 3, overhang: 'blunt' },
  { name: 'SpeI', motif: 'ACTAGT', cutOffset: 1, overhang: '5-prime' },
  { name: 'NheI', motif: 'GCTAGC', cutOffset: 1, overhang: '5-prime' },
  { name: 'AgeI', motif: 'ACCGGT', cutOffset: 1, overhang: '5-prime' },
  { name: 'BsaI', motif: 'GGTCTC', cutOffset: 7, revCutOffset: -5, overhang: '5-prime' },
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

function splitTopLevelCommas(expr) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(expr.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(expr.slice(start));
  return parts;
}

function parseLocationNode(expr, strand) {
  if (expr.startsWith('complement(') && expr.endsWith(')')) {
    return parseLocationNode(expr.slice('complement('.length, -1), -strand);
  }
  if ((expr.startsWith('join(') || expr.startsWith('order(')) && expr.endsWith(')')) {
    const inner = expr.slice(expr.indexOf('(') + 1, -1);
    const items = splitTopLevelCommas(inner);
    const segments = [];
    for (const item of items) {
      const parsed = parseLocationNode(item, strand);
      if (!parsed) return null;
      segments.push(...parsed);
    }
    return segments;
  }
  // Reject remote accession coordinates (e.g. AF123456:1..100) rather than turning accession digits into positions.
  if (expr.includes(':')) return null;
  const rangeMatch = expr.match(/^<?(\d+)(?:\.\.>?(\d+)|\^(\d+))?$/);
  if (!rangeMatch) return null;
  const start = Number(rangeMatch[1]);
  const end = Number(rangeMatch[2] ?? rangeMatch[3] ?? rangeMatch[1]);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) return null;
  return [{ start, end, strand }];
}

export function parseLocation(locationStr) {
  const clean = locationStr.replace(/\s+/g, '');
  const segments = parseLocationNode(clean, 1);
  if (!segments || !segments.length) return null;
  const strand = segments.every((s) => s.strand === -1) ? -1 : 1;
  const isCompound = segments.length > 1;
  const isOriginSpanning = isCompound && segments.some((seg, i) => i > 0 && seg.start < segments[i - 1].start);
  const start = segments[0].start;
  const end = segments[segments.length - 1].end;
  const spanBp = segments.reduce((sum, s) => sum + (s.end - s.start + 1), 0);
  return {
    start,
    end,
    strand,
    segments,
    spanBp,
    isCompound,
    isOriginSpanning,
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

export function inferFastaTopology(headerText) {
  const text = String(headerText || '');
  const explicit = text.match(/\btopology\s*=\s*(circular|linear)\b/i);
  if (explicit) {
    return explicit[1].toLowerCase() === 'circular' ? 'circular' : 'linear';
  }
  if (/\b(?:non[-\s]?circular|not\s+circular|linear(?:ized|ised)?|circular\s+rna|circrna)\b/i.test(text)) {
    return 'linear';
  }
  if (/\bcircular\b/i.test(text)) {
    return 'circular';
  }
  return 'linear';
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
    topology: inferFastaTopology(definition),
    length: sequence.length,
    sequence,
    features: [],
    skippedFeatures: 0,
  };
}

function endsWithClosingQuote(str, startIdx = 0) {
  let trailing = 0;
  for (let i = str.length - 1; i >= startIdx && str[i] === '"'; i--) {
    trailing += 1;
  }
  return trailing % 2 === 1;
}

const GENBANK_MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

function formatGenBankDate(date = new Date()) {
  const day = String(date.getUTCDate()).padStart(2, '0');
  const mon = GENBANK_MONTHS[date.getUTCMonth()];
  const year = date.getUTCFullYear();
  return `${day}-${mon}-${year}`;
}

function parseGenBank(text) {
  const lines = text.split(/\r?\n/);
  const locusMatch = lines[0].match(/^LOCUS\s+(\S+)\s+(\d+)\s+bp\s+\S+\s+(circular|linear)?/i);
  const name = locusMatch ? locusMatch[1] : 'Unnamed';
  const topology = locusMatch?.[3]?.toLowerCase() === 'circular' ? 'circular' : 'linear';
  const divDateMatch = lines[0].match(/\b([A-Z]{3})\s+(\d{2}-[A-Z]{3}-\d{4})\s*$/);
  const division = divDateMatch ? divDateMatch[1] : null;
  const date = divDateMatch ? divDateMatch[2] : null;
  let definition = '';
  let accession = name;
  let inFeatures = false;
  let inOrigin = false;
  const rawFeatures = [];
  let current = null;
  let currentQualifier = null;
  let currentQualifierIndex = -1;
  let inOpenQuote = false;
  let lastLineEndedWithQuote = false;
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

    const featureStart = line.match(/^ {5}(\S.*?)\s+((?:complement|join|order)\(.*|<?\d[\d.,^<>()]*.*)$/)
      || line.match(/^ {5}(\S+)\s+(\S.*)$/);
    if (featureStart) {
      if (rawFeatures.length >= MAX_FEATURES) {
        throw new GenomicsLimitError(`GenBank record exceeds ${MAX_FEATURES} feature cap`);
      }
      current = {
        type: featureStart[1],
        locationText: featureStart[2].trim(),
        qualifiers: {},
        qualifierList: [],
      };
      rawFeatures.push(current);
      currentQualifier = null;
      currentQualifierIndex = -1;
      inOpenQuote = false;
      lastLineEndedWithQuote = false;
      continue;
    }

    if (current && line.startsWith('                     ')) {
      const content = line.slice(21);
      const trimmed = content.trimStart();
      const startsNewQualifier = trimmed.startsWith('/') && (
        !inOpenQuote
        || (lastLineEndedWithQuote && /^\/[A-Za-z][A-Za-z0-9_-]*(?:=|\s*$)/.test(trimmed))
      );
      if (startsNewQualifier) {
        const eq = trimmed.indexOf('=');
        if (eq === -1) {
          const key = trimmed.slice(1).trim();
          current.qualifiers[key] = 'true';
          current.qualifierList.push({ key, value: null, quoted: false });
          currentQualifier = key;
          currentQualifierIndex = current.qualifierList.length - 1;
          inOpenQuote = false;
          lastLineEndedWithQuote = false;
        } else {
          const key = trimmed.slice(1, eq).trim();
          const rawVal = trimmed.slice(eq + 1).trimEnd();
          const quoted = rawVal.startsWith('"');
          let unquoted;
          if (quoted) {
            const closesHere = rawVal.length >= 2 && endsWithClosingQuote(rawVal, 1);
            inOpenQuote = !closesHere;
            lastLineEndedWithQuote = rawVal.length >= 2 && rawVal.endsWith('"');
            const inner = closesHere ? rawVal.slice(1, -1) : rawVal.slice(1);
            unquoted = inner.replaceAll('""', '"');
          } else {
            inOpenQuote = false;
            lastLineEndedWithQuote = false;
            unquoted = rawVal.trim();
          }
          current.qualifiers[key] = unquoted;
          current.qualifierList.push({ key, value: unquoted, quoted });
          currentQualifier = key;
          currentQualifierIndex = current.qualifierList.length - 1;
        }
      } else if (currentQualifier === null) {
        // Multiline feature location continuation
        current.locationText += content.trim();
      } else {
        const entry = current.qualifierList[currentQualifierIndex];
        const contRaw = content.trimEnd();
        let cont;
        if (inOpenQuote) {
          const closesHere = endsWithClosingQuote(contRaw, 0);
          inOpenQuote = !closesHere;
          lastLineEndedWithQuote = contRaw.endsWith('"');
          cont = (closesHere ? contRaw.slice(0, -1) : contRaw).replaceAll('""', '"');
        } else {
          lastLineEndedWithQuote = false;
          cont = contRaw.replace(/"$/, '').replaceAll('""', '"');
        }
        const joiner = currentQualifier === 'translation' ? '' : ' ';
        const nextVal = `${entry.value ?? ''}${joiner}${cont.trim()}`;
        entry.value = nextVal;
        current.qualifiers[currentQualifier] = nextVal;
      }
    }
  }

  const features = [];
  let skippedFeatures = 0;
  for (const rf of rawFeatures) {
    const loc = parseLocation(rf.locationText);
    if (!loc) {
      skippedFeatures += 1;
      continue;
    }
    const label = (
      rf.qualifiers.label
      || rf.qualifiers.gene
      || rf.qualifiers.product
      || rf.qualifiers.note
      || rf.type
    );
    features.push({
      type: rf.type,
      start: loc.start,
      end: loc.end,
      strand: loc.strand,
      segments: loc.segments,
      spanBp: loc.spanBp,
      isCompound: loc.isCompound,
      isOriginSpanning: loc.isOriginSpanning,
      rawLocation: loc.rawLocation,
      label,
      qualifiers: rf.qualifiers,
      qualifierList: rf.qualifierList,
    });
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
    division,
    date,
    length: sequence.length,
    sequence,
    features,
    skippedFeatures,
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
 * Find open reading frames (ORFs) on both strands using NCBI genetic code 1 or 11,
 * supporting origin-spanning ORFs when `circular: true`.
 */
export function findOrfs(sequence, { minAminoAcids = 50, geneticCode = 1, circular = false } = {}) {
  const starts = START_CODONS[geneticCode] ?? START_CODONS[1];
  const upper = sequence.toUpperCase();
  const n = upper.length;
  // Key by (strand, stop coordinate) so origin-spanning ORFs never emit a second truncated tail
  const bestByStop = new Map();

  function scanStrand(seq, strand) {
    const scanLen = circular ? 2 * n : n;
    const ext = circular ? seq + seq : seq;
    for (let frame = 0; frame < 3; frame++) {
      let openStart = -1;
      for (let pos = frame; pos + 3 <= scanLen; pos += 3) {
        if (openStart === -1 && pos >= n) break;
        const codon = ext.slice(pos, pos + 3);
        const aa = CODON_TABLE_1[codon];
        if (openStart === -1) {
          if (starts.has(codon)) openStart = pos;
        } else if (aa === '*') {
          const lengthBp = pos + 3 - openStart;
          const lengthAa = lengthBp / 3 - 1;
          if (lengthBp <= n && lengthAa >= minAminoAcids) {
            const wraps = pos + 3 > n;
            let start;
            let end;
            let segments;
            if (strand === 1) {
              start = openStart + 1;
              end = wraps ? ((pos + 2) % n) + 1 : pos + 3;
              segments = wraps
                ? [{ start, end: n, strand: 1 }, { start: 1, end, strand: 1 }]
                : [{ start, end, strand: 1 }];
            } else {
              // On reverse strand, index k corresponds to 1-based forward coordinate (n - k)
              const endRev = pos + 2;
              if (!wraps) {
                start = n - endRev;
                end = n - openStart;
                segments = [{ start, end, strand: -1 }];
              } else {
                const wrapEndCoord = n - (endRev % n);
                const startCoord = n - openStart;
                start = wrapEndCoord;
                end = startCoord;
                segments = [
                  { start: wrapEndCoord, end: n, strand: -1 },
                  { start: 1, end: startCoord, strand: -1 },
                ];
              }
            }
            const stopCoord = strand === 1 ? end : start;
            const stopKey = `${strand}:${stopCoord}`;
            const prev = bestByStop.get(stopKey);
            if (!prev || lengthBp > prev.lengthBp) {
              bestByStop.set(stopKey, {
                start,
                end,
                strand,
                frame: strand === 1 ? frame + 1 : -(frame + 1),
                lengthBp,
                lengthAa,
                isOriginSpanning: wraps,
                segments,
                startCodon: ext.slice(openStart, openStart + 3),
              });
            }
          }
          openStart = -1;
        }
      }
    }
  }

  scanStrand(upper, 1);
  scanStrand(reverseComplement(upper), -1);
  const orfs = [...bestByStop.values()];
  orfs.sort((a, b) => b.lengthBp - a.lengthBp);
  return orfs;
}

/**
 * Locate Type II restriction sites on both strands (handling non-palindromic enzymes
 * like BsaI and linear boundary constraints).
 */
export function findRestrictionSites(
  sequence,
  { enzymes = RESTRICTION_ENZYMES, circular = true, uniqueOnly = false } = {},
) {
  const upper = sequence.toUpperCase();
  const n = upper.length;
  const padLen = Math.min(16, n);
  const searchSeq = circular && n > 1 ? upper + upper.slice(0, padLen) : upper;
  const hits = [];

  for (const enzyme of enzymes) {
    const motif = enzyme.motif.toUpperCase();
    const rcMotif = reverseComplement(motif);
    const isPalindrome = motif === rcMotif;
    const positions = [];
    const seenCuts = new Set();

    function scanOrientation(pattern, strand) {
      let from = 0;
      const maxStart = circular ? n : n - pattern.length + 1;
      while (from < maxStart) {
        const idx = searchSeq.indexOf(pattern, from);
        if (idx === -1 || idx >= maxStart) break;
        const rawCut = strand === '+'
          ? idx + enzyme.cutOffset
          : (enzyme.revCutOffset !== undefined ? idx + enzyme.revCutOffset : idx + pattern.length - enzyme.cutOffset);
        let cutPos;
        if (circular) {
          cutPos = (((rawCut % n) + n) % n) + 1;
        } else {
          if (rawCut < 1 || rawCut >= n) {
            from = idx + 1;
            continue;
          }
          cutPos = rawCut + 1;
        }
        const key = `${strand}:${idx}:${cutPos}`;
        if (!seenCuts.has(key)) {
          seenCuts.add(key);
          positions.push({ start: idx + 1, cutPos, strand });
        }
        from = idx + 1;
      }
    }

    scanOrientation(motif, '+');
    if (!isPalindrome) {
      scanOrientation(rcMotif, '-');
    }

    if (uniqueOnly && positions.length !== 1) continue;
    for (const p of positions) {
      hits.push({
        enzyme: enzyme.name,
        motif: enzyme.motif,
        start: p.start,
        cutPos: p.cutPos,
        strand: p.strand,
        overhang: enzyme.overhang,
        cutCount: positions.length,
      });
    }
  }

  hits.sort((a, b) => a.cutPos - b.cutPos || a.enzyme.localeCompare(b.enzyme));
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

function formatFeatureLocation(f) {
  if (f.rawLocation) return f.rawLocation;
  if (Array.isArray(f.segments) && f.segments.length > 1) {
    const inner = f.segments.map((s) => `${s.start}..${s.end}`).join(',');
    return f.strand === -1 ? `complement(join(${inner}))` : `join(${inner})`;
  }
  return f.strand === -1 ? `complement(${f.start}..${f.end})` : `${f.start}..${f.end}`;
}

function escapeGenBankValue(value) {
  return String(value ?? '').replaceAll('"', '""');
}

/**
 * Serialize a parsed sequence record (optionally with extra features such as ORFs)
 * back to GenBank, preserving structured locations and all original qualifiers.
 */
export function serializeGenBank(record, extraFeatures = []) {
  const lines = [];
  const locusName = String(record.name || 'Unnamed').replace(/\s+/g, '_');
  const lenStr = String(record.length);
  // Standard GenBank Release 127+ fixed-column LOCUS line:
  // cols 13-28 name, 30-40 length, 42-43 bp, 48-53 moltype, 56-63 topology, 65-67 division, 69-79 date
  const nameAndLen = locusName.length + 1 + lenStr.length <= 28
    ? `${locusName}${' '.repeat(28 - locusName.length - lenStr.length)}${lenStr}`
    : `${locusName} ${lenStr}`;
  const topo = record.topology === 'circular' ? 'circular' : 'linear  ';
  const division = /^[A-Z]{3}$/.test(record.division || '') ? record.division : 'SYN';
  const dateStr = /^\d{2}-[A-Z]{3}-\d{4}$/.test(record.date || '') ? record.date : formatGenBankDate();
  lines.push(`LOCUS       ${nameAndLen} bp    DNA     ${topo} ${division} ${dateStr}`);
  lines.push(`DEFINITION  ${record.definition || record.name}.`);
  lines.push(`ACCESSION   ${record.accession || record.name}`);
  lines.push('FEATURES             Location/Qualifiers');
  for (const f of [...record.features, ...extraFeatures]) {
    const loc = formatFeatureLocation(f);
    const fType = String(f.type || 'misc_feature');
    const typeField = fType.length < 16 ? fType.padEnd(16) : `${fType} `;
    lines.push(`     ${typeField}${loc}`);
    if (Array.isArray(f.qualifierList) && f.qualifierList.length > 0) {
      for (const q of f.qualifierList) {
        if (q.value === null) {
          lines.push(`                     /${q.key}`);
        } else if (q.quoted === false) {
          lines.push(`                     /${q.key}=${q.value}`);
        } else {
          lines.push(`                     /${q.key}="${escapeGenBankValue(q.value)}"`);
        }
      }
    } else if (f.qualifiers && Object.keys(f.qualifiers).length > 0) {
      for (const [key, val] of Object.entries(f.qualifiers)) {
        lines.push(`                     /${key}="${escapeGenBankValue(val)}"`);
      }
    } else if (f.label) {
      lines.push(`                     /label="${escapeGenBankValue(f.label)}"`);
    }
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
