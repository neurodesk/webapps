import { GenomicsFormatError, streamLines } from './io.js';

const IMPACT_ORDER = ['HIGH', 'MODERATE', 'LOW', 'MODIFIER'];
const IMPACT_RANK = { HIGH: 0, MODERATE: 1, LOW: 2, MODIFIER: 3 };

const DEFAULT_VEP_FIELDS = [
  'Allele', 'Consequence', 'IMPACT', 'SYMBOL', 'Gene', 'Feature_type',
  'Feature', 'BIOTYPE', 'EXON', 'INTRON', 'HGVSc', 'HGVSp',
];

const DEFAULT_SNPEFF_FIELDS = [
  'Allele', 'Annotation', 'Annotation_Impact', 'Gene_Name', 'Gene_ID',
  'Feature_Type', 'Feature_ID', 'Transcript_BioType', 'Rank', 'HGVS.c', 'HGVS.p',
];

// Ensembl VEP + SnpEff Sequence Ontology severity order (unknown terms default to 44.5, above intergenic_variant)
const SO_SEVERITY = new Map([
  ['transcript_ablation', 1],
  ['exon_loss_variant', 2],
  ['splice_acceptor_variant', 3],
  ['splice_donor_variant', 4],
  ['stop_gained', 5],
  ['frameshift_variant', 6],
  ['stop_lost', 7],
  ['start_lost', 8],
  ['transcript_amplification', 9],
  ['feature_elongation', 10],
  ['feature_truncation', 11],
  ['gene_fusion', 12],
  ['bidirectional_gene_fusion', 13],
  ['disruptive_inframe_insertion', 14],
  ['disruptive_inframe_deletion', 15],
  ['inframe_insertion', 16],
  ['inframe_deletion', 17],
  ['conservative_inframe_insertion', 18],
  ['conservative_inframe_deletion', 19],
  ['missense_variant', 20],
  ['protein_altering_variant', 21],
  ['splice_donor_5th_base_variant', 22],
  ['splice_region_variant', 23],
  ['splice_donor_region_variant', 24],
  ['splice_polypyrimidine_tract_variant', 25],
  ['incomplete_terminal_codon_variant', 26],
  ['initiator_codon_variant', 27],
  ['start_retained_variant', 28],
  ['stop_retained_variant', 29],
  ['synonymous_variant', 30],
  ['coding_sequence_variant', 31],
  ['mature_miRNA_variant', 32],
  ['5_prime_UTR_variant', 33],
  ['3_prime_UTR_variant', 34],
  ['non_coding_transcript_exon_variant', 35],
  ['intron_variant', 36],
  ['NMD_transcript_variant', 37],
  ['non_coding_transcript_variant', 38],
  ['upstream_gene_variant', 39],
  ['downstream_gene_variant', 40],
  ['TFBS_ablation', 41],
  ['TFBS_amplification', 42],
  ['TF_binding_site_variant', 43],
  ['regulatory_region_ablation', 44],
  ['regulatory_region_amplification', 45],
  ['regulatory_region_variant', 46],
  ['intragenic_variant', 47],
  ['sequence_feature', 48],
  ['intergenic_variant', 50],
]);

// Official Ensembl VEP / SnpEff Sequence Ontology consequence-to-IMPACT mapping
// Used when the annotation schema omits IMPACT or leaves the IMPACT field empty.
const SO_IMPACT = new Map([
  // HIGH
  ['transcript_ablation', 'HIGH'],
  ['exon_loss_variant', 'HIGH'],
  ['exon_loss', 'HIGH'],
  ['splice_acceptor_variant', 'HIGH'],
  ['splice_donor_variant', 'HIGH'],
  ['stop_gained', 'HIGH'],
  ['frameshift_variant', 'HIGH'],
  ['stop_lost', 'HIGH'],
  ['start_lost', 'HIGH'],
  ['transcript_amplification', 'HIGH'],
  ['feature_elongation', 'HIGH'],
  ['feature_truncation', 'HIGH'],
  ['gene_fusion', 'HIGH'],
  ['bidirectional_gene_fusion', 'HIGH'],
  ['rare_amino_acid_variant', 'HIGH'],
  ['chromosome_number_variation', 'HIGH'],
  // MODERATE
  ['disruptive_inframe_insertion', 'MODERATE'],
  ['disruptive_inframe_deletion', 'MODERATE'],
  ['inframe_insertion', 'MODERATE'],
  ['inframe_deletion', 'MODERATE'],
  ['conservative_inframe_insertion', 'MODERATE'],
  ['conservative_inframe_deletion', 'MODERATE'],
  ['missense_variant', 'MODERATE'],
  ['protein_altering_variant', 'MODERATE'],
  ['regulatory_region_ablation', 'MODERATE'],
  ['tfbs_ablation', 'MODERATE'],
  ['5_prime_utr_truncation', 'MODERATE'],
  ['3_prime_utr_truncation', 'MODERATE'],
  // LOW
  ['splice_donor_5th_base_variant', 'LOW'],
  ['splice_region_variant', 'LOW'],
  ['splice_donor_region_variant', 'LOW'],
  ['splice_polypyrimidine_tract_variant', 'LOW'],
  ['incomplete_terminal_codon_variant', 'LOW'],
  ['initiator_codon_variant', 'LOW'],
  ['start_retained_variant', 'LOW'],
  ['stop_retained_variant', 'LOW'],
  ['synonymous_variant', 'LOW'],
  ['5_prime_utr_premature_start_codon_gain_variant', 'LOW'],
]);

function normalizeSoTerm(term) {
  return String(term || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function deriveImpactFromConsequence(consequence) {
  const terms = String(consequence || '').split('&');
  let bestImpact = 'MODIFIER';
  let bestRank = IMPACT_RANK.MODIFIER;
  for (const raw of terms) {
    const norm = normalizeSoTerm(raw);
    if (!norm) continue;
    const imp = SO_IMPACT.get(norm);
    if (imp && IMPACT_RANK[imp] < bestRank) {
      bestImpact = imp;
      bestRank = IMPACT_RANK[imp];
    }
  }
  return bestImpact;
}

const UNKNOWN_SO_RANK = 49;

function soRank(consequence) {
  const terms = String(consequence || '').split('&');
  let best = 999;
  for (const t of terms) {
    const trimmed = t.trim();
    if (!trimmed) continue;
    const r = SO_SEVERITY.get(trimmed) ?? SO_SEVERITY.get(normalizeSoTerm(trimmed)) ?? UNKNOWN_SO_RANK;
    if (r < best) best = r;
  }
  return best;
}

function primaryConsequence(consequence) {
  const terms = String(consequence || 'unknown').split('&').map((s) => s.trim()).filter(Boolean);
  if (!terms.length) return 'unknown';
  terms.sort((a, b) => (
    (SO_SEVERITY.get(a) ?? SO_SEVERITY.get(normalizeSoTerm(a)) ?? UNKNOWN_SO_RANK)
    - (SO_SEVERITY.get(b) ?? SO_SEVERITY.get(normalizeSoTerm(b)) ?? UNKNOWN_SO_RANK)
  ));
  return terms[0];
}

function parseInfoField(infoStr) {
  const map = Object.create(null);
  if (!infoStr || infoStr === '.') return map;
  for (const part of infoStr.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) map[part.slice(0, eq)] = part.slice(eq + 1);
    else if (part) map[part] = true;
  }
  return map;
}

/**
 * Resolve an annotation's allele to its 0-based index in `alts`.
 * Honors authoritative VEP `ALLELE_NUM` (1-based) first, then checks the union of exact VCF ALT
 * matches and VEP minimal trimmed-allele matches — returning -1 on any collision/ambiguity.
 */
function resolveAltIndex(ref, alts, annAllele, alleleNum = null) {
  if (!alts.length) return -1;
  if (Number.isInteger(alleleNum) && alleleNum >= 1 && alleleNum <= alts.length) {
    return alleleNum - 1;
  }
  const raw = String(annAllele ?? '').trim();
  if (!raw) return alts.length === 1 ? 0 : -1;
  const target = raw.toUpperCase();
  const refUp = String(ref ?? '').toUpperCase();

  const candidates = new Set();
  for (let i = 0; i < alts.length; i++) {
    const altUp = alts[i].toUpperCase();
    if (altUp === target) candidates.add(i);
    if (refUp.length > 0 && altUp.length > 0 && refUp[0] === altUp[0] && (refUp.length > 1 || altUp.length > 1)) {
      const trimmed = altUp.slice(1) || '-';
      if (trimmed === target) candidates.add(i);
    }
  }
  if (candidates.size === 1) return [...candidates][0];
  return -1;
}

/** Parse VEP `CSQ` / `vep` or SnpEff `ANN` field schema from VCF `##INFO` header lines. */
export function parseAnnotationHeaderFormats(headerLines) {
  let csqFields = null;
  let vepFields = null;
  let annFields = null;
  for (const line of headerLines) {
    if (!line.startsWith('##INFO=<')) continue;
    if (/ID=CSQ\b/.test(line)) {
      const m = line.match(/Format\s*[:=]\s*'?([^'">]+)'?/i);
      if (m) csqFields = m[1].split('|').map((s) => s.trim());
    } else if (/ID=vep\b/i.test(line)) {
      const m = line.match(/Format\s*[:=]\s*'?([^'">]+)'?/i);
      if (m) vepFields = m[1].split('|').map((s) => s.trim());
    } else if (/ID=ANN\b/.test(line)) {
      const m = line.match(/Functional annotations\s*[:=]\s*'?([^'">]+)'?/i);
      if (m) annFields = m[1].split('|').map((s) => s.trim());
    }
  }
  return { csqFields, vepFields, annFields };
}

function extractAnnotations(infoMap, csqFields, annFields, vepFields = null) {
  const out = [];
  let derivedImpact = false;
  const rawCsq = typeof infoMap.CSQ === 'string' ? infoMap.CSQ.trim() : '';
  const rawVep = !rawCsq && typeof infoMap.vep === 'string' ? infoMap.vep.trim() : '';
  const rawVepBlock = rawCsq || rawVep;
  if (rawVepBlock && rawVepBlock !== '.') {
    const fields = (rawCsq ? csqFields : vepFields) || DEFAULT_VEP_FIELDS;
    const idxConseq = fields.findIndex((f) => /^consequence$/i.test(f));
    const idxImpact = fields.findIndex((f) => /^impact$/i.test(f));
    const idxSymbol = fields.findIndex((f) => /^(?:symbol|gene_name)$/i.test(f));
    const idxGene = fields.findIndex((f) => /^gene$/i.test(f));
    const idxFeature = fields.findIndex((f) => /^(?:feature|transcript)$/i.test(f));
    const idxBiotype = fields.findIndex((f) => /^biotype$/i.test(f));
    const idxHgvsc = fields.findIndex((f) => /^hgvsc$/i.test(f));
    const idxHgvsp = fields.findIndex((f) => /^hgvsp$/i.test(f));
    const idxAllele = fields.findIndex((f) => /^allele$/i.test(f));
    const idxAlleleNum = fields.findIndex((f) => /^allele_num$/i.test(f));
    const idxAf = fields.findIndex((f) => /^(?:max_af|gnomad_?af|af)$/i.test(f));

    for (const entry of rawVepBlock.split(',')) {
      const trimmed = entry.trim();
      if (!trimmed || trimmed === '.' || !trimmed.includes('|')) continue;
      const cols = trimmed.split('|');
      const conseq = (idxConseq >= 0 ? cols[idxConseq] : '') || 'unknown';
      const impactRaw = (idxImpact >= 0 ? (cols[idxImpact] || '').trim().toUpperCase() : '');
      let impact;
      if (IMPACT_ORDER.includes(impactRaw)) {
        impact = impactRaw;
      } else {
        impact = deriveImpactFromConsequence(conseq);
        derivedImpact = true;
      }
      const afStr = idxAf >= 0 ? cols[idxAf] : '';
      const afVal = afStr && afStr !== '.' && Number.isFinite(Number(afStr)) ? Number(afStr) : null;
      const alleleNumStr = idxAlleleNum >= 0 ? (cols[idxAlleleNum] || '').trim() : '';
      const alleleNum = /^\d+$/.test(alleleNumStr) ? Number(alleleNumStr) : null;
      out.push({
        source: 'VEP',
        allele: idxAllele >= 0 ? cols[idxAllele] || '' : '',
        alleleNum,
        consequence: primaryConsequence(conseq),
        rawConsequence: conseq,
        impact,
        gene: (idxSymbol >= 0 && cols[idxSymbol]) || (idxGene >= 0 && cols[idxGene]) || '—',
        feature: idxFeature >= 0 ? cols[idxFeature] || '' : '',
        biotype: idxBiotype >= 0 ? cols[idxBiotype] || '' : '',
        hgvsc: idxHgvsc >= 0 ? cols[idxHgvsc] || '' : '',
        hgvsp: idxHgvsp >= 0 ? cols[idxHgvsp] || '' : '',
        af: afVal,
      });
    }
  }

  const rawAnn = typeof infoMap.ANN === 'string' ? infoMap.ANN.trim() : '';
  if (rawAnn && rawAnn !== '.' && out.length === 0) {
    const fields = annFields || DEFAULT_SNPEFF_FIELDS;
    const idxConseq = fields.findIndex((f) => /^annotation$/i.test(f));
    const idxImpact = fields.findIndex((f) => /^(?:annotation_impact|impact)$/i.test(f));
    const idxSymbol = fields.findIndex((f) => /^(?:gene_name|symbol)$/i.test(f));
    const idxGene = fields.findIndex((f) => /^gene_id$/i.test(f));
    const idxFeature = fields.findIndex((f) => /^(?:feature_id|feature)$/i.test(f));
    const idxBiotype = fields.findIndex((f) => /^(?:transcript_biotype|biotype)$/i.test(f));
    const idxHgvsc = fields.findIndex((f) => /^hgvs\.?c$/i.test(f));
    const idxHgvsp = fields.findIndex((f) => /^hgvs\.?p$/i.test(f));
    const idxAllele = fields.findIndex((f) => /^allele$/i.test(f));

    for (const entry of rawAnn.split(',')) {
      const trimmed = entry.trim();
      if (!trimmed || trimmed === '.' || !trimmed.includes('|')) continue;
      const cols = trimmed.split('|');
      const conseq = (idxConseq >= 0 ? cols[idxConseq] : '') || 'unknown';
      const impactRaw = (idxImpact >= 0 ? (cols[idxImpact] || '').trim().toUpperCase() : '');
      let impact;
      if (IMPACT_ORDER.includes(impactRaw)) {
        impact = impactRaw;
      } else {
        impact = deriveImpactFromConsequence(conseq);
        derivedImpact = true;
      }
      out.push({
        source: 'SnpEff',
        allele: idxAllele >= 0 ? cols[idxAllele] || '' : '',
        consequence: primaryConsequence(conseq),
        rawConsequence: conseq,
        impact,
        gene: (idxSymbol >= 0 && cols[idxSymbol]) || (idxGene >= 0 && cols[idxGene]) || '—',
        feature: idxFeature >= 0 ? cols[idxFeature] || '' : '',
        biotype: idxBiotype >= 0 ? cols[idxBiotype] || '' : '',
        hgvsc: idxHgvsc >= 0 ? cols[idxHgvsc] || '' : '',
        hgvsp: idxHgvsp >= 0 ? cols[idxHgvsp] || '' : '',
        af: null,
      });
    }
  }
  return { annotations: out, derivedImpact };
}

/**
 * Stream and analyze VEP (`INFO/CSQ`) or SnpEff (`INFO/ANN`) functional variant annotations from a VCF/VCF.GZ file.
 * Strictly for research exploration; makes no clinical ACMG, PGx, or diagnostic claims.
 */
export async function analyzeVariantEffects(vcfSource, {
  impactFilter = 'ALL',
  geneQuery = '',
  consequenceQuery = '',
  passOnly = false,
  includeUnfiltered = false,
  pickWorst = true,
  maxRecords = 200_000,
  maxExport = 100_000,
  maxDecompressedBytes = Infinity,
  signal,
} = {}) {
  const headerLines = [];
  let sawHeader = false;
  let csqFields = null;
  let vepFields = null;
  let annFields = null;

  const geneFilter = String(geneQuery ?? '').trim().toLowerCase();
  const conseqFilter = String(consequenceQuery ?? '').trim().toLowerCase();

  let totalVariants = 0;
  let annotatedVariants = 0;
  let unannotatedVariants = 0;
  let detectedSource = null;
  let truncated = false;
  let truncatedByBytes = false;
  let anyDerivedImpact = false;
  const warnings = [];

  const impactCounts = { HIGH: 0, MODERATE: 0, LOW: 0, MODIFIER: 0 };
  const consequenceCounts = new Map();
  const geneCounts = new Map();
  const biotypeCounts = new Map();
  const records = [];

  function matchesImpact(impact) {
    if (impactFilter === 'ALL') return true;
    if (impactFilter === 'HIGH_MODERATE') return impact === 'HIGH' || impact === 'MODERATE';
    return impact === impactFilter;
  }

  for await (const line of streamLines(vcfSource, {
    maxDecompressedBytes,
    truncateAtLimit: Number.isFinite(maxDecompressedBytes),
    onTruncated: () => { truncatedByBytes = true; },
    signal,
  })) {
    if (!line) continue;
    if (line.startsWith('##')) {
      headerLines.push(line);
      continue;
    }
    if (line.startsWith('#CHROM')) {
      sawHeader = true;
      const parsed = parseAnnotationHeaderFormats(headerLines);
      csqFields = parsed.csqFields;
      vepFields = parsed.vepFields;
      annFields = parsed.annFields;
      continue;
    }
    if (!sawHeader) {
      throw new GenomicsFormatError('Invalid VCF: missing #CHROM header line.');
    }

    const cols = line.split('\t');
    if (cols.length < 8) continue;
    if (totalVariants >= maxRecords) {
      truncated = true;
      warnings.push(`Stopped after ${maxRecords.toLocaleString()} VCF variants to protect browser memory.`);
      break;
    }
    totalVariants += 1;

    const filter = cols[6];
    if (passOnly) {
      const okFilter = filter === 'PASS' || (includeUnfiltered && filter === '.');
      if (!okFilter) continue;
    }

    const infoMap = parseInfoField(cols[7]);
    const extracted = extractAnnotations(infoMap, csqFields, annFields, vepFields);
    const anns = extracted.annotations;
    if (!anns.length) {
      unannotatedVariants += 1;
      continue;
    }
    if (extracted.derivedImpact) anyDerivedImpact = true;
    annotatedVariants += 1;
    if (!detectedSource) detectedSource = anns[0].source;

    // Filter BEFORE pickWorst so gene/impact/consequence queries find matching transcripts even when
    // another overlapping gene/transcript on the same variant has higher severity.
    const matching = anns.filter((ann) => {
      if (!matchesImpact(ann.impact)) return false;
      if (geneFilter && !ann.gene.toLowerCase().includes(geneFilter)) return false;
      if (conseqFilter && !ann.rawConsequence.toLowerCase().includes(conseqFilter)) return false;
      return true;
    });
    if (!matching.length) continue;

    matching.sort((a, b) => (IMPACT_RANK[a.impact] - IMPACT_RANK[b.impact]) || (soRank(a.rawConsequence) - soRank(b.rawConsequence)));
    const selected = pickWorst ? [matching[0]] : matching;

    const pos = Number.parseInt(cols[1], 10);
    const qual = cols[5] === '.' ? null : Number(cols[5]);
    const ref = cols[3];
    const alts = cols[4].split(',');
    const infoAfList = typeof infoMap.AF === 'string' && infoMap.AF !== '.'
      ? infoMap.AF.split(',').map((s) => (s && s !== '.' && Number.isFinite(Number(s)) ? Number(s) : null))
      : null;

    for (const ann of selected) {
      let resolvedAf = ann.af;
      if (resolvedAf === null && infoAfList) {
        const altIdx = resolveAltIndex(ref, alts, ann.allele, ann.alleleNum ?? null);
        if (altIdx >= 0 && altIdx < infoAfList.length) {
          resolvedAf = infoAfList[altIdx];
        }
      }

      impactCounts[ann.impact] += 1;
      let cEntry = consequenceCounts.get(ann.consequence);
      if (!cEntry) {
        cEntry = { consequence: ann.consequence, total: 0, HIGH: 0, MODERATE: 0, LOW: 0, MODIFIER: 0 };
        consequenceCounts.set(ann.consequence, cEntry);
      }
      cEntry.total += 1;
      cEntry[ann.impact] += 1;

      if (ann.gene && ann.gene !== '—') {
        let gEntry = geneCounts.get(ann.gene);
        if (!gEntry) {
          gEntry = { gene: ann.gene, total: 0, HIGH: 0, MODERATE: 0, LOW: 0, MODIFIER: 0, bestRank: 999, topConsequence: ann.consequence };
          geneCounts.set(ann.gene, gEntry);
        }
        gEntry.total += 1;
        gEntry[ann.impact] += 1;
        const r = IMPACT_RANK[ann.impact] * 100 + soRank(ann.consequence);
        if (r < gEntry.bestRank) {
          gEntry.bestRank = r;
          gEntry.topConsequence = ann.consequence;
        }
      }

      if (ann.biotype) {
        biotypeCounts.set(ann.biotype, (biotypeCounts.get(ann.biotype) || 0) + 1);
      }

      if (records.length < maxExport) {
        records.push({
          chrom: cols[0],
          pos,
          id: cols[2] === '.' ? '' : cols[2],
          ref,
          alt: cols[4],
          allele: ann.allele,
          qual: Number.isFinite(qual) ? qual : null,
          filter,
          source: ann.source,
          impact: ann.impact,
          consequence: ann.consequence,
          gene: ann.gene,
          feature: ann.feature,
          biotype: ann.biotype,
          hgvsc: ann.hgvsc,
          hgvsp: ann.hgvsp,
          af: resolvedAf,
        });
      }
    }
  }

  if (!sawHeader) throw new GenomicsFormatError('Invalid VCF: missing #CHROM header line.');
  if (truncatedByBytes && !truncated) {
    truncated = true;
    warnings.push(
      `Stopped after reaching the ${maxDecompressedBytes.toLocaleString()}-byte decompressed stream limit (${totalVariants.toLocaleString()} variants scanned).`,
    );
  }
  if (anyDerivedImpact) {
    warnings.push(
      'IMPACT column was absent or empty in the annotation schema; VEP/SO impact levels (HIGH, MODERATE, LOW, MODIFIER) were derived from consequence terms.',
    );
  }
  if (annotatedVariants === 0) {
    warnings.push('No VEP (INFO/CSQ or INFO/vep) or SnpEff (INFO/ANN) functional annotations found in this VCF.');
  }

  const consequences = [...consequenceCounts.values()].sort((a, b) => b.total - a.total || soRank(a.consequence) - soRank(b.consequence));
  const topGenes = [...geneCounts.values()]
    .sort((a, b) => (b.HIGH - a.HIGH) || (b.MODERATE - a.MODERATE) || (b.total - a.total) || a.gene.localeCompare(b.gene))
    .slice(0, 50)
    .map(({ bestRank: _drop, ...rest }) => rest);
  const biotypes = [...biotypeCounts.entries()]
    .map(([biotype, count]) => ({ biotype, count }))
    .sort((a, b) => b.count - a.count);

  records.sort((a, b) => (IMPACT_RANK[a.impact] - IMPACT_RANK[b.impact]) || a.chrom.localeCompare(b.chrom) || (a.pos - b.pos));

  return {
    annotationSource: detectedSource || 'None',
    totalVariants,
    annotatedVariants,
    unannotatedVariants,
    matchedCount: impactCounts.HIGH + impactCounts.MODERATE + impactCounts.LOW + impactCounts.MODIFIER,
    impactCounts,
    consequences,
    topGenes,
    biotypes,
    records,
    truncated,
    warnings,
  };
}
