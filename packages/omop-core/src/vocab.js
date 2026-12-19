import { tableAccessor } from './loader.js';
import { toCsv } from './privacy.js';

function parseConceptIdList(text, fieldLabel = 'Concept IDs') {
  if (!text) return [];
  const raw = String(text).trim();
  if (!raw) return [];
  const ids = [];
  const invalid = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (!/^\d+$/.test(trimmed)) {
      invalid.push(trimmed);
      continue;
    }
    const n = Number(trimmed);
    if (Number.isSafeInteger(n) && n >= 0) ids.push(n);
    else invalid.push(trimmed);
  }
  if (invalid.length) {
    throw new Error(`${fieldLabel} must contain numeric concept IDs only (invalid: ${invalid.slice(0, 5).join(', ')}). Use Search text for keyword queries.`);
  }
  return [...new Set(ids)];
}

function extractConceptSetExpression(jsonArtifacts) {
  for (const artifact of jsonArtifacts ?? []) {
    const d = artifact.data;
    if (Array.isArray(d?.items)) return { name: artifact.name, items: d.items };
    if (Array.isArray(d?.expression?.items)) return { name: artifact.name, items: d.expression.items };
  }
  return null;
}

export function listVocabDomains(tables) {
  const conceptTable = tableAccessor(tables.concept);
  if (!conceptTable) return [];
  const domIdx = conceptTable.index('domain_id');
  if (domIdx < 0) return [];
  const domains = new Set();
  for (const r of conceptTable.rows) {
    if (r[domIdx]) domains.add(r[domIdx]);
  }
  return [...domains].sort();
}

/**
 * Search an OMOP vocabulary (concept, concept_ancestor, concept_relationship)
 * and/or resolve an ATLAS Concept Set expression (including valid descendants,
 * mapped source concepts, and exclusions).
 */
export function exploreVocabulary(bundle, {
  query = '',
  domain = 'all',
  vocabulary = 'all',
  standardOnly = false,
  seedConceptIds = '',
  includeDescendants = true,
  includeMapped = true,
  excludeConceptIds = '',
  excludeDescendants = false,
  maxResults = 500,
} = {}) {
  const conceptTable = tableAccessor(bundle.tables.concept);
  const ancestorTable = tableAccessor(bundle.tables.concept_ancestor);
  const relTable = tableAccessor(bundle.tables.concept_relationship);
  const importedSet = extractConceptSetExpression(bundle.jsonArtifacts);

  if (!conceptTable && !importedSet) {
    throw new Error('Load an OMOP dataset containing a concept table (e.g. CONCEPT.csv or concept.parquet) or an ATLAS Concept Set JSON.');
  }

  const byId = new Map();
  const domains = new Set();
  const vocabularies = new Set();

  if (conceptTable) {
    const idIdx = conceptTable.index('concept_id');
    const nameIdx = conceptTable.index('concept_name');
    const domIdx = conceptTable.index('domain_id');
    const vocIdx = conceptTable.index('vocabulary_id');
    const clsIdx = conceptTable.index('concept_class_id');
    const stdIdx = conceptTable.index('standard_concept');
    const codeIdx = conceptTable.index('concept_code');
    const invIdx = conceptTable.index('invalid_reason');
    if (idIdx < 0 || nameIdx < 0) {
      throw new Error('The concept table must contain concept_id and concept_name columns.');
    }
    for (const r of conceptTable.rows) {
      const id = Number(r[idIdx]);
      if (!Number.isFinite(id)) continue;
      const dom = domIdx >= 0 ? (r[domIdx] ?? '') : '';
      const voc = vocIdx >= 0 ? (r[vocIdx] ?? '') : '';
      if (dom) domains.add(dom);
      if (voc) vocabularies.add(voc);
      byId.set(id, {
        concept_id: id,
        concept_name: r[nameIdx] ?? '',
        domain_id: dom,
        vocabulary_id: voc,
        concept_class_id: clsIdx >= 0 ? (r[clsIdx] ?? '') : '',
        standard_concept: stdIdx >= 0 ? (r[stdIdx] ?? '') : '',
        concept_code: codeIdx >= 0 ? (r[codeIdx] ?? '') : '',
        invalid_reason: invIdx >= 0 ? (r[invIdx] ?? '') : '',
      });
    }
  }

  const descendantsOf = new Map();
  if (ancestorTable) {
    const ancIdx = ancestorTable.index('ancestor_concept_id');
    const descIdx = ancestorTable.index('descendant_concept_id');
    const minIdx = ancestorTable.index('min_levels_of_separation');
    if (ancIdx >= 0 && descIdx >= 0) {
      for (const r of ancestorTable.rows) {
        const anc = Number(r[ancIdx]);
        const desc = Number(r[descIdx]);
        const minSep = minIdx >= 0 && r[minIdx] !== null ? Number(r[minIdx]) : 0;
        if (!Number.isFinite(anc) || !Number.isFinite(desc)) continue;
        let list = descendantsOf.get(anc);
        if (!list) {
          list = [];
          descendantsOf.set(anc, list);
        }
        list.push({ id: desc, minSep });
      }
    }
  }

  const mappedToStandard = new Map();
  if (relTable) {
    const c1Idx = relTable.index('concept_id_1');
    const c2Idx = relTable.index('concept_id_2');
    const relIdx = relTable.index('relationship_id');
    const invIdx = relTable.index('invalid_reason');
    if (c1Idx >= 0 && c2Idx >= 0 && relIdx >= 0) {
      for (const r of relTable.rows) {
        if (r[relIdx] !== 'Maps to') continue;
        if (invIdx >= 0 && r[invIdx]) continue;
        const src = Number(r[c1Idx]);
        const dst = Number(r[c2Idx]);
        if (!Number.isFinite(src) || !Number.isFinite(dst)) continue;
        let list = mappedToStandard.get(dst);
        if (!list) {
          list = [];
          mappedToStandard.set(dst, list);
        }
        list.push(src);
      }
    }
  }

  const seeds = parseConceptIdList(seedConceptIds, 'Seed concept IDs');
  const excludes = parseConceptIdList(excludeConceptIds, 'Exclude concept IDs');
  const expressionItems = [];
  const warnings = [];
  const mode = (seeds.length > 0 || importedSet) ? 'concept-set' : 'search';

  if (seeds.length > 0) {
    if (importedSet) {
      warnings.push(`Loaded Concept Set JSON "${importedSet.name}" was ignored because Seed concept IDs were provided. Clear Seed concept IDs to resolve the JSON.`);
    }
    const missingSeeds = [];
    let validSeedCount = 0;
    for (const id of seeds) {
      const c = byId.get(id);
      if (byId.size > 0 && !c) {
        missingSeeds.push(id);
        continue;
      }
      validSeedCount += 1;
      expressionItems.push({
        concept: {
          CONCEPT_ID: id,
          CONCEPT_NAME: c?.concept_name ?? `Concept ${id}`,
          DOMAIN_ID: c?.domain_id ?? '',
          VOCABULARY_ID: c?.vocabulary_id ?? '',
          CONCEPT_CLASS_ID: c?.concept_class_id ?? '',
          STANDARD_CONCEPT: c?.standard_concept ?? '',
          CONCEPT_CODE: c?.concept_code ?? '',
        },
        isExcluded: false,
        includeDescendants: Boolean(includeDescendants),
        includeMapped: Boolean(includeMapped),
      });
    }
    if (missingSeeds.length) {
      warnings.push(`Seed concept ID(s) not found in loaded concept table: ${missingSeeds.join(', ')}.`);
      if (validSeedCount === 0) {
        throw new Error(`None of the requested seed concept ID(s) (${missingSeeds.join(', ')}) exist in the loaded concept table.`);
      }
    }
    for (const id of excludes) {
      const c = byId.get(id);
      if (byId.size > 0 && !c) {
        warnings.push(`Excluded concept ID ${id} was not found in loaded concept table.`);
        continue;
      }
      expressionItems.push({
        concept: {
          CONCEPT_ID: id,
          CONCEPT_NAME: c?.concept_name ?? `Concept ${id}`,
          DOMAIN_ID: c?.domain_id ?? '',
          VOCABULARY_ID: c?.vocabulary_id ?? '',
          CONCEPT_CLASS_ID: c?.concept_class_id ?? '',
          STANDARD_CONCEPT: c?.standard_concept ?? '',
          CONCEPT_CODE: c?.concept_code ?? '',
        },
        isExcluded: true,
        includeDescendants: Boolean(excludeDescendants),
        includeMapped: Boolean(includeMapped),
      });
    }
  } else if (importedSet) {
    for (const item of importedSet.items) {
      const id = Number(item.concept?.CONCEPT_ID ?? item.concept?.concept_id ?? item.conceptId);
      if (!Number.isFinite(id)) continue;
      const c = byId.get(id);
      expressionItems.push({
        concept: {
          CONCEPT_ID: id,
          CONCEPT_NAME: item.concept?.CONCEPT_NAME ?? c?.concept_name ?? `Concept ${id}`,
          DOMAIN_ID: item.concept?.DOMAIN_ID ?? c?.domain_id ?? '',
          VOCABULARY_ID: item.concept?.VOCABULARY_ID ?? c?.vocabulary_id ?? '',
          CONCEPT_CLASS_ID: item.concept?.CONCEPT_CLASS_ID ?? c?.concept_class_id ?? '',
          STANDARD_CONCEPT: item.concept?.STANDARD_CONCEPT ?? c?.standard_concept ?? '',
          CONCEPT_CODE: item.concept?.CONCEPT_CODE ?? c?.concept_code ?? '',
        },
        isExcluded: Boolean(item.isExcluded),
        includeDescendants: Boolean(item.includeDescendants),
        includeMapped: Boolean(item.includeMapped),
      });
    }
  }

  let resolved = [];
  if (mode === 'concept-set') {
    const expandBase = item => {
      const rootId = Number(item.concept.CONCEPT_ID);
      const ids = new Map([[rootId, { source: 'seed', separation: 0 }]]);
      if (item.includeDescendants) {
        for (const { id, minSep } of descendantsOf.get(rootId) ?? []) {
          // Match OHDSI ATLAS: drop deprecated/invalid descendants (invalid_reason IS NOT NULL).
          const meta = byId.get(id);
          if (meta?.invalid_reason) continue;
          if (!ids.has(id)) ids.set(id, { source: 'descendant', separation: minSep });
        }
      }
      return ids;
    };

    // Phase 1: resolve included and excluded base/descendant sets (OHDSI ATLAS semantics).
    const includedEntries = [];
    const includedMap = new Map();
    const excludedBase = new Set();
    const excludedMapped = new Set();
    for (const item of expressionItems) {
      const base = expandBase(item);
      if (item.isExcluded) {
        for (const id of base.keys()) excludedBase.add(id);
        if (item.includeMapped) {
          for (const id of base.keys()) {
            for (const mappedId of mappedToStandard.get(id) ?? []) excludedMapped.add(mappedId);
          }
        }
      } else {
        includedEntries.push({ item, base });
        for (const [id, meta] of base.entries()) {
          if (!includedMap.has(id)) includedMap.set(id, meta);
        }
      }
    }
    for (const id of excludedBase) includedMap.delete(id);

    // Phase 2: attach 'Maps to' source codes only for surviving (non-excluded) standard concepts.
    for (const { item, base } of includedEntries) {
      if (!item.includeMapped) continue;
      for (const stdId of base.keys()) {
        if (!includedMap.has(stdId)) continue;
        for (const mappedId of mappedToStandard.get(stdId) ?? []) {
          if (excludedBase.has(mappedId) || excludedMapped.has(mappedId)) continue;
          if (!includedMap.has(mappedId)) includedMap.set(mappedId, { source: 'mapped', separation: 0 });
        }
      }
    }
    for (const id of excludedMapped) includedMap.delete(id);

    for (const [id, meta] of includedMap.entries()) {
      const c = byId.get(id);
      const itemSeed = expressionItems.find(it => Number(it.concept.CONCEPT_ID) === id);
      resolved.push({
        concept_id: id,
        concept_name: c?.concept_name ?? itemSeed?.concept?.CONCEPT_NAME ?? `Concept ${id}`,
        domain_id: c?.domain_id ?? itemSeed?.concept?.DOMAIN_ID ?? '',
        vocabulary_id: c?.vocabulary_id ?? itemSeed?.concept?.VOCABULARY_ID ?? '',
        concept_class_id: c?.concept_class_id ?? itemSeed?.concept?.CONCEPT_CLASS_ID ?? '',
        standard_concept: c?.standard_concept ?? itemSeed?.concept?.STANDARD_CONCEPT ?? '',
        concept_code: c?.concept_code ?? itemSeed?.concept?.CONCEPT_CODE ?? '',
        invalid_reason: c?.invalid_reason ?? '',
        resolution: meta.source,
        min_separation: meta.separation,
      });
    }
    resolved.sort((a, b) => a.min_separation - b.min_separation || a.concept_id - b.concept_id);
  } else {
    const q = String(query ?? '').trim().toLowerCase();
    for (const c of byId.values()) {
      if (domain !== 'all' && c.domain_id.toLowerCase() !== domain.toLowerCase()) continue;
      if (vocabulary !== 'all' && c.vocabulary_id.toLowerCase() !== vocabulary.toLowerCase()) continue;
      if (standardOnly && c.standard_concept !== 'S') continue;
      if (q) {
        const hay = `${c.concept_id} ${c.concept_name} ${c.concept_code} ${c.vocabulary_id} ${c.domain_id}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      resolved.push({ ...c, resolution: 'match', min_separation: '' });
    }
    resolved.sort((a, b) => a.concept_id - b.concept_id);
  }

  const domCounts = new Map();
  for (const r of resolved) {
    const d = r.domain_id || 'Unspecified';
    domCounts.set(d, (domCounts.get(d) ?? 0) + 1);
  }
  const chartItems = [...domCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([label, value]) => ({ label, value }));

  const exportedExpression = {
    items: expressionItems.length
      ? expressionItems
      : resolved.slice(0, 50).map(c => ({
          concept: {
            CONCEPT_ID: c.concept_id,
            CONCEPT_NAME: c.concept_name,
            DOMAIN_ID: c.domain_id,
            VOCABULARY_ID: c.vocabulary_id,
            CONCEPT_CLASS_ID: c.concept_class_id,
            STANDARD_CONCEPT: c.standard_concept,
            CONCEPT_CODE: c.concept_code,
          },
          isExcluded: false,
          includeDescendants: Boolean(includeDescendants),
          includeMapped: Boolean(includeMapped),
        })),
  };

  const limited = resolved.slice(0, Math.max(1, Number(maxResults) || 500));
  const headers = [
    'concept_id',
    'concept_name',
    'domain_id',
    'vocabulary_id',
    'concept_class_id',
    'standard_concept',
    'concept_code',
    'invalid_reason',
    'resolution',
    'min_separation',
  ];
  const allRows = resolved.map(r => [
    r.concept_id,
    r.concept_name,
    r.domain_id,
    r.vocabulary_id,
    r.concept_class_id,
    r.standard_concept,
    r.concept_code,
    r.invalid_reason,
    r.resolution,
    r.min_separation,
  ]);

  return {
    headers,
    rows: allRows.slice(0, limited.length),
    count: resolved.length,
    csv: toCsv(headers, allRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, allRows, { spreadsheetSafe: false }),
    conceptSetJson: exportedExpression,
    stats: {
      'Mode': mode === 'concept-set' ? 'Concept Set' : 'Vocabulary Search',
      'Loaded Concepts': byId.size,
      'Resolved Concepts': resolved.length,
      'Domains': domCounts.size,
      'Ancestor Links': ancestorTable ? ancestorTable.rows.length : 0,
    },
    details: {
      mode,
      loadedConcepts: byId.size,
      resolvedCount: resolved.length,
      truncatedTo: limited.length,
      availableDomains: [...domains].sort(),
      availableVocabularies: [...vocabularies].sort(),
      warnings,
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: 'Resolved concepts by OMOP domain',
          xLabel: 'Concepts',
          items: chartItems,
        }
      : null,
    note: mode === 'concept-set'
      ? `Resolved ${resolved.length} valid concepts from ${expressionItems.length} expression item(s). Download the ATLAS Concept Set JSON or resolved CSV.${warnings.length ? ` Note: ${warnings.join(' ')}` : ''}`
      : `Matched ${resolved.length} of ${byId.size} loaded concepts. Enter seed concept IDs to expand descendants via concept_ancestor.`,
  };
}
