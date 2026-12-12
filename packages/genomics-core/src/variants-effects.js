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

const SO_SEVERITY = new Map([
  ['transcript_ablation', 1],
  ['splice_acceptor_variant', 2],
  ['splice_donor_variant', 3],
  ['stop_gained', 4],
  ['frameshift_variant', 5],
  ['stop_lost', 6],
  ['start_lost', 7],
  ['inframe_insertion', 8],
  ['inframe_deletion', 9],
  ['missense_variant', 10],
  ['protein_altering_variant', 11],
  ['splice_region_variant', 12],
  ['incomplete_terminal_codon_variant', 13],
  ['start_retained_variant', 14],
  ['stop_retained_variant', 15],
  ['synonymous_variant', 16],
  ['coding_sequence_variant', 17],
  ['5_prime_UTR_variant', 18],
  ['3_prime_UTR_variant', 19],
  ['non_coding_transcript_exon_variant', 20],
  ['intron_variant', 21],
  ['upstream_gene_variant', 22],
  ['downstream_gene_variant', 23],
  ['regulatory_region_variant', 24],
  ['intergenic_variant', 25],
]);

function soRank(consequence) {
  const terms = String(consequence || '').split('&');
  let best = 999;
  for (const t of terms) {
    const r = SO_SEVERITY.get(t.trim()) ?? 500;
    if (r < best) best = r;
  }
  return best;
}

function primaryConsequence(consequence) {
  const terms = String(consequence || 'unknown').split('&').map((s) => s.trim()).filter(Boolean);
  if (!terms.length) return 'unknown';
  terms.sort((a, b) => (SO_SEVERITY.get(a) ?? 500) - (SO_SEVERITY.get(b) ?? 500));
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

/** Parse VEP `CSQ` or SnpEff `ANN` field schema from VCF `##INFO` header lines. */
export function parseAnnotationHeaderFormats(headerLines) {
  let csqFields = null;
  let annFields = null;
  for (const line of headerLines) {
    if (!line.startsWith('##INFO=<')) continue;
    if (/ID=CSQ\b/.test(line)) {
      const m = line.match(/Format:\s*([^">]+)["'>]/i);
      if (m) csqFields = m[1].split('|').map((s) => s.trim());
    } else if (/ID=ANN\b/.test(line)) {
      const m = line.match(/Functional annotations:\s*'?([^'">]+)'?/i);
      if (m) annFields = m[1].split('|').map((s) => s.trim());
    }
  }
  return { csqFields, annFields };
}

function extractAnnotations(infoMap, csqFields, annFields) {
  const out = [];
  if (typeof infoMap.CSQ === 'string') {
    const fields = csqFields || DEFAULT_VEP_FIELDS;
    const idxConseq = fields.findIndex((f) => /^consequence$/i.test(f));
    const idxImpact = fields.findIndex((f) => /^impact$/i.test(f));
    const idxSymbol = fields.findIndex((f) => /^(?:symbol|gene_name)$/i.test(f));
    const idxGene = fields.findIndex((f) => /^gene$/i.test(f));
    const idxFeature = fields.findIndex((f) => /^(?:feature|transcript)$/i.test(f));
    const idxBiotype = fields.findIndex((f) => /^biotype$/i.test(f));
    const idxHgvsc = fields.findIndex((f) => /^hgvsc$/i.test(f));
    const idxHgvsp = fields.findIndex((f) => /^hgvsp$/i.test(f));
    const idxAllele = fields.findIndex((f) => /^allele$/i.test(f));
    const idxAf = fields.findIndex((f) => /^(?:max_af|gnomad_?af|af)$/i.test(f));

    for (const entry of infoMap.CSQ.split(',')) {
      const cols = entry.split('|');
      const impactRaw = (idxImpact >= 0 ? cols[idxImpact] : '') || 'MODIFIER';
      const impact = IMPACT_ORDER.includes(impactRaw.toUpperCase()) ? impactRaw.toUpperCase() : 'MODIFIER';
      const conseq = (idxConseq >= 0 ? cols[idxConseq] : '') || 'unknown';
      const afStr = idxAf >= 0 ? cols[idxAf] : '';
      const afVal = afStr && Number.isFinite(Number(afStr)) ? Number(afStr) : null;
      out.push({
        source: 'VEP',
        allele: idxAllele >= 0 ? cols[idxAllele] || '' : '',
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

  if (typeof infoMap.ANN === 'string' && out.length === 0) {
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

    for (const entry of infoMap.ANN.split(',')) {
      const cols = entry.split('|');
      const impactRaw = (idxImpact >= 0 ? cols[idxImpact] : '') || 'MODIFIER';
      const impact = IMPACT_ORDER.includes(impactRaw.toUpperCase()) ? impactRaw.toUpperCase() : 'MODIFIER';
      const conseq = (idxConseq >= 0 ? cols[idxConseq] : '') || 'unknown';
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
  return out;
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
  pickWorst = true,
  maxRecords = 200_000,
  maxExport = 100_000,
  signal,
} = {}) {
  const headerLines = [];
  let sawHeader = false;
  let csqFields = null;
  let annFields = null;

  const geneFilter = String(geneQuery ?? '').trim().toLowerCase();
  const conseqFilter = String(consequenceQuery ?? '').trim().toLowerCase();

  let totalVariants = 0;
  let annotatedVariants = 0;
  let unannotatedVariants = 0;
  let detectedSource = null;
  let truncated = false;
  const warnings = [];

  const impactCounts = { HIGH: 0, MODERATE: 0, LOW: 0, MODIFIER: 0 };
  const consequenceCounts = new Map(); // term -> { consequence, total, HIGH, MODERATE, LOW, MODIFIER }
  const geneCounts = new Map(); // gene -> { gene, total, HIGH, MODERATE, LOW, MODIFIER, topConsequence }
  const biotypeCounts = new Map();
  const records = [];

  function matchesImpact(impact) {
    if (impactFilter === 'ALL') return true;
    if (impactFilter === 'HIGH_MODERATE') return impact === 'HIGH' || impact === 'MODERATE';
    return impact === impactFilter;
  }

  for await (const line of streamLines(vcfSource, { signal })) {
    if (!line) continue;
    if (line.startsWith('##')) {
      headerLines.push(line);
      continue;
    }
    if (line.startsWith('#CHROM')) {
      sawHeader = true;
      const parsed = parseAnnotationHeaderFormats(headerLines);
      csqFields = parsed.csqFields;
      annFields = parsed.annFields;
      continue;
    }
    if (!sawHeader) {
      throw new GenomicsFormatError('Invalid VCF: missing #CHROM header line.');
    }

    const cols = line.split('\t');
    if (cols.length < 8) continue;
    totalVariants += 1;
    if (totalVariants > maxRecords) {
      truncated = true;
      warnings.push(`Stopped after ${maxRecords.toLocaleString()} VCF variants to protect browser memory.`);
      break;
    }

    const filter = cols[6];
    if (passOnly && filter !== 'PASS' && filter !== '.') continue;

    const infoMap = parseInfoField(cols[7]);
    const anns = extractAnnotations(infoMap, csqFields, annFields);
    if (!anns.length) {
      unannotatedVariants += 1;
      continue;
    }
    annotatedVariants += 1;
    if (!detectedSource) detectedSource = anns[0].source;

    // Sort annotations from most severe to least severe
    anns.sort((a, b) => (IMPACT_RANK[a.impact] - IMPACT_RANK[b.impact]) || (soRank(a.rawConsequence) - soRank(b.rawConsequence)));
    const selected = pickWorst ? [anns[0]] : anns;

    const pos = Number.parseInt(cols[1], 10);
    const qual = cols[5] === '.' ? null : Number(cols[5]);
    const infoAf = infoMap.AF !== undefined && Number.isFinite(Number(String(infoMap.AF).split(',')[0]))
      ? Number(String(infoMap.AF).split(',')[0])
      : null;

    for (const ann of selected) {
      if (!matchesImpact(ann.impact)) continue;
      if (geneFilter && !ann.gene.toLowerCase().includes(geneFilter)) continue;
      if (conseqFilter && !ann.rawConsequence.toLowerCase().includes(conseqFilter)) continue;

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
          ref: cols[3],
          alt: cols[4],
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
          af: ann.af ?? infoAf,
        });
      }
    }
  }

  if (!sawHeader) throw new GenomicsFormatError('Invalid VCF: missing #CHROM header line.');
  if (annotatedVariants === 0) {
    warnings.push('No VEP (INFO/CSQ) or SnpEff (INFO/ANN) functional annotations found in this VCF.');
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
