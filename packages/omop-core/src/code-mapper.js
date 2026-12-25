import { tableAccessor } from './loader.js';
import {
  formatPercent,
  formatSuppressedPercent,
  isSuppressedCount,
  suppressSmallCell,
  toCsv,
} from './privacy.js';
import { isKnownOmopTable } from './schema.js';

const SOURCE_VALUE_TABLES = [
  { table: 'condition_occurrence', domain: 'Condition', conceptCol: 'condition_concept_id', sourceCol: 'condition_source_value' },
  { table: 'drug_exposure', domain: 'Drug', conceptCol: 'drug_concept_id', sourceCol: 'drug_source_value' },
  { table: 'procedure_occurrence', domain: 'Procedure', conceptCol: 'procedure_concept_id', sourceCol: 'procedure_source_value' },
  { table: 'measurement', domain: 'Measurement', conceptCol: 'measurement_concept_id', sourceCol: 'measurement_source_value' },
  { table: 'observation', domain: 'Observation', conceptCol: 'observation_concept_id', sourceCol: 'observation_source_value' },
  { table: 'device_exposure', domain: 'Device', conceptCol: 'device_concept_id', sourceCol: 'device_source_value' },
  { table: 'visit_occurrence', domain: 'Visit', conceptCol: 'visit_concept_id', sourceCol: 'visit_source_value' },
];

const STOP_WORDS = new Set(['of', 'the', 'and', 'or', 'in', 'with', 'without', 'for', 'to', 'by', 'on', 'a', 'an', 'nos', 'unspecified']);

// Specimen and assay qualifier words that alone are never sufficient to link two unrelated clinical concepts
const SPECIMEN_QUALIFIERS = new Set([
  'blood', 'serum', 'plasma', 'urine', 'fluid', 'csf', 'body', 'stool', 'tissue', 'specimen',
  'arterial', 'venous', 'capillary', 'whole', 'total', 'mass', 'volume', 'presence', 'substance',
  'moles', 'quantitative', 'qualitative', 'panel', 'test', 'level', 'count', 'ratio', 'rate',
  'point', 'time', 'random', 'timed', 'other', 'misc', 'chemistry', 'hematology',
]);

function tokenize(text) {
  if (!text) return [];
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(tok => tok.length >= 2 && !STOP_WORDS.has(tok));
}

/**
 * Preserve punctuation (like LOINC hyphens `2345-7` or ICD-10 dots `K92.2`) so distinct
 * coding systems never collide by stripping delimiters.
 */
function normalizeCode(code) {
  return String(code ?? '').trim().toLowerCase();
}

function parseFrequency(raw) {
  if (raw === null || raw === undefined) return { value: 1, invalid: false };
  const trimmed = String(raw).trim();
  if (!trimmed) return { value: 1, invalid: false };
  const normalized = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(trimmed)
    ? trimmed.replace(/,/g, '')
    : (/^[+-]?\d{1,3}(?: \d{3})+(?:\.\d+)?$/.test(trimmed) ? trimmed.replace(/ /g, '') : trimmed);
  const num = Number(normalized);
  if (Number.isFinite(num) && num >= 0) {
    return { value: Math.max(1, num), invalid: false };
  }
  return { value: 1, invalid: true };
}

function extractSourceEntries(tables, { includeMappedSources = true } = {}) {
  // Mode A: Dedicated raw source code CSV (ONLY non-OMOP tables — never CDM metadata/vocabulary tables!)
  for (const [name, tbl] of Object.entries(tables)) {
    if (isKnownOmopTable(name)) continue;
    const acc = tableAccessor(tbl);
    const codeCol = ['source_code', 'code', 'local_code', 'icd_code', 'source_value'].find(c => acc.has(c));
    const descCol = ['source_code_description', 'source_name', 'description', 'name', 'label', 'term'].find(c => acc.has(c));
    const freqCol = ['frequency', 'count', 'n', 'rows'].find(c => acc.has(c));
    const domCol = ['domain_id', 'domain'].find(c => acc.has(c));
    const vocCol = ['source_vocabulary_id', 'vocabulary_id', 'vocabulary', 'coding_system'].find(c => acc.has(c));
    if (!codeCol && !descCol) continue;

    const cIdx = codeCol ? acc.index(codeCol) : -1;
    const dIdx = descCol ? acc.index(descCol) : -1;
    const fIdx = freqCol ? acc.index(freqCol) : -1;
    const domIdx = domCol ? acc.index(domCol) : -1;
    const vocIdx = vocCol ? acc.index(vocCol) : -1;
    const entries = [];
    let invalidFrequencyCount = 0;
    for (const r of acc.rows) {
      const code = cIdx >= 0 && r[cIdx] !== null ? String(r[cIdx]).trim() : '';
      const desc = dIdx >= 0 && r[dIdx] !== null ? String(r[dIdx]).trim() : '';
      if (!code && !desc) continue;
      const parsedFreq = fIdx >= 0 ? parseFrequency(r[fIdx]) : { value: 1, invalid: false };
      if (parsedFreq.invalid) invalidFrequencyCount += 1;
      const freq = parsedFreq.value;
      const dom = domIdx >= 0 && r[domIdx] ? String(r[domIdx]).trim() : '';
      const voc = vocIdx >= 0 && r[vocIdx] ? String(r[vocIdx]).trim() : '';
      entries.push({
        sourceTable: name,
        sourceCode: code || desc,
        sourceDescription: desc || code,
        sourceDomain: dom,
        sourceVocabulary: voc,
        frequency: freq,
        existingConceptId: 0,
      });
    }
    if (entries.length) return { mode: 'source-code-list', entries, invalidFrequencyCount };
  }

  // Mode B: Extract distinct *_source_value codes from OMOP clinical tables
  const agg = new Map();
  for (const cfg of SOURCE_VALUE_TABLES) {
    const acc = tableAccessor(tables[cfg.table]);
    if (!acc) continue;
    const sIdx = acc.index(cfg.sourceCol);
    const cIdx = acc.index(cfg.conceptCol);
    if (sIdx < 0) continue;
    for (const r of acc.rows) {
      const rawVal = r[sIdx];
      if (rawVal === null || rawVal === '') continue;
      const cid = cIdx >= 0 && r[cIdx] !== null ? Number(r[cIdx]) : 0;
      if (!includeMappedSources && cid > 0) continue;
      const code = String(rawVal).trim();
      if (!code) continue;
      const key = `${cfg.domain}\t${code}`;
      let entry = agg.get(key);
      if (!entry) {
        entry = {
          sourceTable: cfg.table,
          sourceCode: code,
          sourceDescription: code,
          sourceDomain: cfg.domain,
          frequency: 0,
          unmappedFrequency: 0,
          existingConceptId: cid > 0 ? cid : 0,
        };
        agg.set(key, entry);
      }
      entry.frequency += 1;
      if (!cid) entry.unmappedFrequency += 1;
      if (!entry.existingConceptId && cid > 0) entry.existingConceptId = cid;
    }
  }
  return { mode: 'omop-source-values', entries: [...agg.values()], invalidFrequencyCount: 0 };
}

/**
 * Usagi-style local lexical (TF-IDF cosine + Jaccard) and domain-checked exact concept_code matcher.
 * All automated candidates are marked SUGGESTED / NEEDS_REVIEW (never silently human-approved)
 * and exported as a draft OMOP CDM `source_to_concept_map.csv` for human review before ETL.
 */
export function mapSourceCodes(bundle, params = {}) {
  const { tables } = bundle;
  const conceptTable = tableAccessor(tables.concept);
  if (!conceptTable || !conceptTable.rows.length) {
    throw new Error('OMOP concept table is required to match source codes.');
  }

  const domainFilter = String(params.domain ?? 'all').trim();
  const minScore = Math.max(0, Math.min(1, Number(params.minScore ?? 0.6)));
  const unmappedOnly = Boolean(params.unmappedOnly);
  const sourceVocabularyId = String(params.sourceVocabularyId ?? 'LOCAL_SOURCE').trim() || 'LOCAL_SOURCE';
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 0));

  const idIdx = conceptTable.index('concept_id');
  const nameIdx = conceptTable.index('concept_name');
  const domIdx = conceptTable.index('domain_id');
  const vocIdx = conceptTable.index('vocabulary_id');
  const stdIdx = conceptTable.index('standard_concept');
  const codeIdx = conceptTable.index('concept_code');
  const invIdx = conceptTable.index('invalid_reason');

  const mapsTo = new Map();
  const relTable = tableAccessor(tables.concept_relationship);
  if (relTable) {
    const c1 = relTable.index('concept_id_1');
    const c2 = relTable.index('concept_id_2');
    const rIdx = relTable.index('relationship_id');
    const rInv = relTable.index('invalid_reason');
    if (c1 >= 0 && c2 >= 0 && rIdx >= 0) {
      for (const r of relTable.rows) {
        if (r[rIdx] !== 'Maps to') continue;
        if (rInv >= 0 && r[rInv]) continue;
        const src = Number(r[c1]);
        const dst = Number(r[c2]);
        if (Number.isFinite(src) && Number.isFinite(dst)) {
          let list = mapsTo.get(src);
          if (!list) {
            list = [];
            mapsTo.set(src, list);
          }
          if (!list.includes(dst)) list.push(dst);
        }
      }
    }
  }

  const byId = new Map();
  const byExactCode = new Map();
  const knownVocabularies = new Set();
  const standardConcepts = [];

  for (const r of conceptTable.rows) {
    const cid = Number(r[idIdx]);
    if (!Number.isFinite(cid)) continue;
    const inv = invIdx >= 0 ? (r[invIdx] ?? '') : '';
    const c = {
      concept_id: cid,
      concept_name: nameIdx >= 0 ? (r[nameIdx] ?? '') : '',
      domain_id: domIdx >= 0 ? (r[domIdx] ?? '') : '',
      vocabulary_id: vocIdx >= 0 ? (r[vocIdx] ?? '') : '',
      standard_concept: stdIdx >= 0 ? (r[stdIdx] ?? '') : '',
      concept_code: codeIdx >= 0 ? (r[codeIdx] ?? '') : '',
      invalid_reason: inv,
    };
    byId.set(cid, c);
    if (c.vocabulary_id) knownVocabularies.add(c.vocabulary_id.toLowerCase());
    if (c.concept_code) {
      const norm = normalizeCode(c.concept_code);
      if (norm) {
        let list = byExactCode.get(norm);
        if (!list) {
          list = [];
          byExactCode.set(norm, list);
        }
        list.push(c);
      }
    }
    if (c.standard_concept === 'S' && !inv) {
      if (domainFilter !== 'all' && c.domain_id.toLowerCase() !== domainFilter.toLowerCase()) continue;
      standardConcepts.push(c);
    }
  }

  // Inverted TF-IDF index over valid standard concept names
  const docFreq = new Map();
  const conceptVecs = standardConcepts.map(c => {
    const toks = tokenize(c.concept_name);
    const tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of tf.keys()) docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
    return { concept: c, tf, norm: 0 };
  });

  const N = Math.max(1, standardConcepts.length);
  const inverted = new Map();
  for (let i = 0; i < conceptVecs.length; i += 1) {
    const entry = conceptVecs[i];
    let sumSq = 0;
    for (const [tok, count] of entry.tf.entries()) {
      const idf = Math.log((N + 1) / ((docFreq.get(tok) ?? 0) + 1)) + 1;
      const w = count * idf;
      entry.tf.set(tok, w);
      sumSq += w * w;
      let postings = inverted.get(tok);
      if (!postings) {
        postings = [];
        inverted.set(tok, postings);
      }
      postings.push(i);
    }
    entry.norm = Math.sqrt(sumSq) || 1;
  }

  const extracted = extractSourceEntries(tables, { includeMappedSources: !unmappedOnly });
  let entries = extracted.entries;
  if (domainFilter !== 'all') {
    entries = entries.filter(e => !e.sourceDomain || e.sourceDomain.toLowerCase() === domainFilter.toLowerCase());
  }
  entries.sort((a, b) => b.frequency - a.frequency || a.sourceCode.localeCompare(b.sourceCode));

  if (!entries.length) {
    throw new Error(unmappedOnly
      ? 'No unmapped source codes (concept_id = 0) found in the selected domain. Uncheck "Unmapped codes only" to audit all source codes.'
      : 'No source codes found. Load an OMOP dataset with *_source_value columns or a CSV with source_code / description alongside concept.csv.');
  }

  const scored = [];
  let suggestedCount = 0;
  let reviewCount = 0;
  let unmappedOutCount = 0;
  let exactCodeMatches = 0;
  let suppressedRareCount = 0;

  for (const item of entries) {
    // When small-cell suppression is enabled, redact rare raw source values so unique/rare free-text identifiers never leak
    const isRareSource = isSuppressedCount(item.frequency, minCellCount);
    if (isRareSource) suppressedRareCount += 1;

    let bestTargets = [];
    let bestScore = 0;
    let matchMethod = 'none';

    // When a source string is rare and redacted for privacy, do not run target matching on it:
    // publishing a suggested target for "[redacted rare value]" both leaks what the rare string meant
    // and creates a discrepancy between the Suggested count and draft source_to_concept_map.csv.
    if (!isRareSource) {
      const domainMatches = target => (
        (!item.sourceDomain || target.domain_id.toLowerCase() === item.sourceDomain.toLowerCase())
        && (domainFilter === 'all' || target.domain_id.toLowerCase() === domainFilter.toLowerCase())
      );

      // 1. Exact concept_code lookup (preserving punctuation, enforcing vocabulary/domain/description agreement!)
      const normCode = normalizeCode(item.sourceCode);
      const codeHits = byExactCode.get(normCode) ?? [];
      const declaredVocab = (
        item.sourceVocabulary
        || (knownVocabularies.has(sourceVocabularyId.toLowerCase()) ? sourceVocabularyId : '')
      ).toLowerCase();
      const hasIndependentDesc = Boolean(
        item.sourceDescription
        && normalizeCode(item.sourceDescription) !== normCode
        && /[a-z]{2,}/i.test(item.sourceDescription),
      );
      const descTokens = hasIndependentDesc ? new Set(tokenize(item.sourceDescription)) : null;

      for (const hit of codeHits) {
        // If a source vocabulary is declared (or sourceVocabularyId is a real OMOP vocabulary), never cross vocabularies
        if (declaredVocab && hit.vocabulary_id.toLowerCase() !== declaredVocab) continue;

        let candidates = [];
        let via = 'exact_code';
        if (hit.standard_concept === 'S') {
          candidates = [hit];
        } else {
          const mappedIds = mapsTo.get(hit.concept_id) ?? [];
          for (const mappedId of mappedIds) {
            const resolved = byId.get(mappedId);
            if (resolved) candidates.push(resolved);
          }
          via = 'code_maps_to';
        }

        const validTargets = [];
        const seenTargetIds = new Set();
        for (const target of candidates) {
          if (target.standard_concept !== 'S' || target.invalid_reason || !domainMatches(target)) continue;

          // When no vocabulary was declared and an independent textual description exists, require lexical agreement
          // so a local code like "23457" ("serum glucose") cannot cross vocabularies onto an unrelated SNOMED condition.
          if (!declaredVocab && descTokens && descTokens.size > 0) {
            const candToks = new Set([...tokenize(hit.concept_name), ...tokenize(target.concept_name)]);
            let shared = 0;
            for (const tok of descTokens) {
              if (candToks.has(tok)) shared += 1;
            }
            if (shared === 0) continue;
          }

          if (!seenTargetIds.has(target.concept_id)) {
            seenTargetIds.add(target.concept_id);
            validTargets.push(target);
          }
        }
        if (!validTargets.length) continue;

        // Without vocabulary, domain, OR description evidence, an exact code match is ambiguous -> NEEDS_REVIEW only
        const hasContext = Boolean(declaredVocab || item.sourceDomain || domainFilter !== 'all' || hasIndependentDesc);
        const score = hasContext ? 1.0 : 0.5;
        if (score > bestScore) {
          bestTargets = validTargets;
          bestScore = score;
          matchMethod = via;
        }
      }

      // 2. Lexical TF-IDF cosine + Jaccard similarity over source description/name (domain-enforced)
      const existingName = item.existingConceptId > 0 ? byId.get(item.existingConceptId)?.concept_name : '';
      const queryText = item.sourceDescription !== item.sourceCode
        ? item.sourceDescription
        : (existingName || item.sourceCode);
      const qToks = tokenize(queryText);
      const hasSubstantiveQueryTok = qToks.some(t => !SPECIMEN_QUALIFIERS.has(t));
      if (bestScore < 0.95 && qToks.length && hasSubstantiveQueryTok) {
        const qTf = new Map();
        for (const t of qToks) qTf.set(t, (qTf.get(t) ?? 0) + 1);
        let qNormSq = 0;
        const candDots = new Map();
        for (const [tok, cnt] of qTf.entries()) {
          const idf = Math.log((N + 1) / ((docFreq.get(tok) ?? 0) + 1)) + 1;
          const qw = cnt * idf;
          qTf.set(tok, qw);
          qNormSq += qw * qw;
          for (const cIdx of inverted.get(tok) ?? []) {
            const cw = conceptVecs[cIdx].tf.get(tok) ?? 0;
            candDots.set(cIdx, (candDots.get(cIdx) ?? 0) + qw * cw);
          }
        }
        const qNorm = Math.sqrt(qNormSq) || 1;
        for (const [cIdx, dot] of candDots.entries()) {
          const entry = conceptVecs[cIdx];
          if (!domainMatches(entry.concept)) continue;
          let inter = 0;
          let substantiveInter = 0;
          for (const tok of qTf.keys()) {
            if (entry.tf.has(tok)) {
              inter += 1;
              if (!SPECIMEN_QUALIFIERS.has(tok)) substantiveInter += 1;
            }
          }
          // Never match purely on shared specimen/assay qualifiers (e.g. "H (Blood)" -> "Bilirubin.total in Blood")
          if (substantiveInter === 0) continue;
          const cosine = dot / (qNorm * entry.norm);
          const jaccard = inter / (qTf.size + entry.tf.size - inter);
          const combined = Math.min(0.99, 0.7 * cosine + 0.3 * jaccard);
          if (combined > bestScore) {
            bestTargets = [entry.concept];
            bestScore = combined;
            matchMethod = 'tfidf_lexical';
          }
        }
      }
    }

    if (matchMethod === 'exact_code' || matchMethod === 'code_maps_to') {
      exactCodeMatches += 1;
    }

    const roundedScore = Number(bestScore.toFixed(3));
    let status = 'UNMAPPED';
    if (!isRareSource && bestTargets.length && roundedScore >= minScore) {
      status = 'SUGGESTED';
      suggestedCount += 1;
    } else if (!isRareSource && bestTargets.length && roundedScore >= Math.max(0.25, minScore * 0.5)) {
      status = 'NEEDS_REVIEW';
      reviewCount += 1;
    } else {
      unmappedOutCount += 1;
    }

    const emittedTargets = status === 'UNMAPPED' ? [] : bestTargets;
    const emittedScore = status === 'UNMAPPED' ? 0 : roundedScore;
    const emittedMethod = isRareSource ? 'redacted_rare' : (status === 'UNMAPPED' ? 'none' : matchMethod);

    scored.push({
      ...item,
      safeSourceCode: isRareSource ? '[redacted rare value]' : item.sourceCode,
      safeSourceDescription: isRareSource ? '[redacted rare value]' : item.sourceDescription,
      isRareSource,
      status,
      score: emittedScore,
      matchMethod: emittedMethod,
      targets: emittedTargets,
      target: emittedTargets[0] ?? null,
    });
  }

  const headers = [
    'source_code',
    'source_description',
    'source_table',
    'frequency',
    'status',
    'match_score',
    'match_method',
    'target_concept_id',
    'target_concept_name',
    'target_domain',
    'target_vocabulary',
  ];

  const rows = [];
  let multiTargetCodes = 0;
  let multiTargetRows = 0;
  for (const s of scored) {
    if (s.targets.length > 1) {
      multiTargetCodes += 1;
      multiTargetRows += s.targets.length;
    }
    const rowTargets = s.targets.length ? s.targets : [null];
    for (const target of rowTargets) {
      rows.push([
        s.safeSourceCode,
        s.safeSourceDescription,
        s.sourceTable,
        suppressSmallCell(s.frequency, minCellCount),
        s.status,
        s.score,
        s.matchMethod,
        target ? target.concept_id : 0,
        target ? target.concept_name : 'No matching concept',
        target ? target.domain_id : '—',
        target ? target.vocabulary_id : '—',
      ]);
    }
  }

  // Draft OMOP CDM source_to_concept_map CSV (human review required before ETL!)
  const stcmHeaders = [
    'source_code',
    'source_concept_id',
    'source_vocabulary_id',
    'source_code_description',
    'target_concept_id',
    'target_vocabulary_id',
    'valid_start_date',
    'valid_end_date',
    'invalid_reason',
  ];
  const stcmRows = [];
  for (const s of scored) {
    if (s.status !== 'SUGGESTED' || !s.targets.length || s.isRareSource) continue;
    const rowVocabId = s.sourceVocabulary || sourceVocabularyId;
    for (const target of s.targets) {
      stcmRows.push([
        s.sourceCode,
        0,
        rowVocabId,
        s.sourceDescription,
        target.concept_id,
        target.vocabulary_id,
        '1970-01-01',
        '2099-12-31',
        '',
      ]);
    }
  }

  // Complementary suppression with residual-slack check on status buckets so neither
  // Total - visible buckets nor minimum positive bounds (supSum < minCellCount + supCount - 1)
  // can pin or recover a suppressed bucket count (e.g. [1, 1, 10] at k=5).
  const rawBuckets = [
    { label: `Suggested (>= ${minScore})`, value: suggestedCount },
    { label: 'Needs review', value: reviewCount },
    { label: 'Unmapped', value: unmappedOutCount },
  ];
  const bucketSup = rawBuckets.map(b => isSuppressedCount(b.value, minCellCount));
  let suppressTotalCodes = isSuppressedCount(scored.length, minCellCount);
  if (minCellCount > 0 && bucketSup.some(Boolean)) {
    const supStats = () => {
      let supCount = 0;
      let supSum = 0;
      rawBuckets.forEach((b, idx) => {
        if (bucketSup[idx] && b.value > 0) {
          supCount += 1;
          supSum += b.value;
        }
      });
      return { supCount, supSum };
    };
    const isUnsafe = () => {
      const { supCount, supSum } = supStats();
      return supCount > 0 && (supCount === 1 || supSum < minCellCount + supCount - 1);
    };
    while (isUnsafe()) {
      let minVal = Infinity;
      let minIdx = -1;
      rawBuckets.forEach((b, idx) => {
        if (!bucketSup[idx] && b.value > 0 && b.value < minVal) {
          minVal = b.value;
          minIdx = idx;
        }
      });
      if (minIdx < 0) break;
      bucketSup[minIdx] = true;
    }
    if (isUnsafe()) {
      suppressTotalCodes = true;
    }
  }
  const statusBuckets = rawBuckets.filter((_, idx) => !bucketSup[idx]);
  const anyBucketSup = bucketSup.some(Boolean);
  const totalCodesDisplay = suppressTotalCodes ? '[suppressed]' : suppressSmallCell(scored.length, minCellCount);
  const exactHitsSup = anyBucketSup
    || suppressTotalCodes
    || isSuppressedCount(exactCodeMatches, minCellCount)
    || isSuppressedCount(scored.length - exactCodeMatches, minCellCount)
    || (suggestedCount > 0 && isSuppressedCount(suggestedCount - exactCodeMatches, minCellCount));
  const multiTargetExtraRows = Math.max(0, multiTargetRows - multiTargetCodes);
  const multiTargetSup = minCellCount > 0 && (
    anyBucketSup
    || suppressTotalCodes
    || isSuppressedCount(multiTargetCodes, minCellCount)
    || isSuppressedCount(scored.length - multiTargetCodes, minCellCount)
    || isSuppressedCount(multiTargetExtraRows, minCellCount)
  );
  const stcmCountDisplay = (anyBucketSup || multiTargetSup) ? '[suppressed]' : stcmRows.length;
  const outputRowCountDisplay = (anyBucketSup || multiTargetSup) ? '[suppressed]' : rows.length;
  const rareSourcesDisplay = anyBucketSup
    ? '[suppressed]'
    : (minCellCount > 0 ? suppressSmallCell(suppressedRareCount, minCellCount) : suppressedRareCount);

  const invalidFrequencyCount = extracted.invalidFrequencyCount ?? 0;
  const freqWarnSup = minCellCount > 0 && (
    anyBucketSup
    || suppressTotalCodes
    || isSuppressedCount(invalidFrequencyCount, minCellCount)
    || isSuppressedCount(extracted.entries.length - invalidFrequencyCount, minCellCount)
  );
  const warnings = invalidFrequencyCount > 0
    ? [freqWarnSup
      ? 'Some source row(s) had an unreadable frequency value and defaulted to 1.'
      : `${invalidFrequencyCount} source row(s) had an unreadable frequency value and defaulted to 1.`]
    : [];

  const multiTargetNote = multiTargetCodes > 0 && !multiTargetSup
    ? ` ${multiTargetCodes} source code(s) mapped to multiple standard concepts (${multiTargetRows} target rows emitted).`
    : '';
  const warningNote = warnings.length ? ` Warning: ${warnings.join(' ')}` : '';

  return {
    headers,
    rows: rows.slice(0, 500),
    count: outputRowCountDisplay,
    provenanceOutputRows: totalCodesDisplay,
    csv: toCsv(headers, rows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, rows, { spreadsheetSafe: false }),
    stcmCsv: toCsv(stcmHeaders, stcmRows, { spreadsheetSafe: true }),
    stats: {
      'Source Codes': totalCodesDisplay,
      'Suggested': bucketSup[0] ? `[suppressed]` : String(suggestedCount),
      'Needs Review': bucketSup[1] ? `[suppressed]` : String(reviewCount),
      'Unmapped': bucketSup[2] ? `[suppressed]` : String(unmappedOutCount),
      'Match Rate': anyBucketSup
        ? '—'
        : (minCellCount > 0
          ? formatSuppressedPercent(suggestedCount, scored.length, minCellCount)
          : formatPercent(suggestedCount, scored.length)),
      'Exact Code Hits': exactHitsSup ? '[suppressed]' : suppressSmallCell(exactCodeMatches, minCellCount),
    },
    details: {
      mode: extracted.mode,
      totalCodes: totalCodesDisplay,
      suggestedCount: bucketSup[0] ? '[suppressed]' : String(suggestedCount),
      reviewCount: bucketSup[1] ? '[suppressed]' : String(reviewCount),
      unmappedCount: bucketSup[2] ? '[suppressed]' : String(unmappedOutCount),
      exactCodeMatches: exactHitsSup ? '[suppressed]' : suppressSmallCell(exactCodeMatches, minCellCount),
      suppressedRareSources: rareSourcesDisplay,
      stcmCount: stcmCountDisplay,
      multiTargetCodes: multiTargetSup ? '[suppressed]' : multiTargetCodes,
      minScore,
      domainFilter,
      minCellCount,
      warnings,
    },
    plot: statusBuckets.length
      ? {
          kind: 'hbar',
          title: 'Usagi-style source code mapping suggestions',
          xLabel: 'Source codes',
          items: statusBuckets,
        }
      : null,
    note: `Matched ${totalCodesDisplay} source codes against ${standardConcepts.length.toLocaleString('en-US')} standard concepts (${bucketSup[0] ? '[suppressed]' : suggestedCount} suggested at score >= ${minScore}).${multiTargetNote} Review all suggested mappings in draft source_to_concept_map.csv before loading into ETL.${warningNote}`,
  };
}
