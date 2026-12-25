/**
 * OMOP Vocabulary Upgrade Auditor
 *
 * Audits clinical OMOP CDM tables (and optional ATLAS Concept Set or Circe
 * Cohort JSON definitions) against loaded OMOP vocabulary tables (`concept`,
 * `concept_relationship`, `vocabulary`). Flags unmapped (0), missing-in-vocab,
 * deprecated/upgraded (`invalid_reason` D/U), non-standard (`standard_concept` != 'S'),
 * and domain-mismatched concepts, resolves active replacement chains via
 * `Maps to` / `Concept replaced by`, and emits an upgraded Concept Set JSON
 * when a JSON input is provided.
 */

import { tableAccessor } from './loader.js';
import {
  csvSafe,
  isSuppressedCount,
  normalizeId,
  suppressSmallCell,
  toCsv,
} from './privacy.js';

const AUDIT_TARGETS = [
  { table: 'visit_occurrence', col: 'visit_concept_id', domain: 'Visit' },
  { table: 'visit_detail', col: 'visit_detail_concept_id', domain: 'Visit' },
  { table: 'condition_occurrence', col: 'condition_concept_id', domain: 'Condition' },
  { table: 'drug_exposure', col: 'drug_concept_id', domain: 'Drug' },
  { table: 'procedure_occurrence', col: 'procedure_concept_id', domain: 'Procedure' },
  { table: 'device_exposure', col: 'device_concept_id', domain: 'Device' },
  { table: 'measurement', col: 'measurement_concept_id', domain: 'Measurement' },
  { table: 'observation', col: 'observation_concept_id', domain: 'Observation' },
  { table: 'specimen', col: 'specimen_concept_id', domain: 'Specimen' },
  { table: 'drug_era', col: 'drug_concept_id', domain: 'Drug' },
  { table: 'dose_era', col: 'drug_concept_id', domain: 'Drug' },
  { table: 'condition_era', col: 'condition_concept_id', domain: 'Condition' },
  { table: 'episode', col: 'episode_concept_id', domain: 'Episode' },
];

const REPLACEMENT_RELS = new Set([
  'maps to',
  'concept replaced by',
  'concept same_as to',
  'concept alt_to to',
  'concept was_a to',
]);

const ISSUE_PRIORITY = {
  DEPRECATED: 1,
  NON_STANDARD: 2,
  DOMAIN_MISMATCH: 3,
  MISSING_IN_VOCAB: 4,
  UNMAPPED: 5,
};

function suppressPartition(values, minCellCount, forceSuppressed = new Set()) {
  const sup = new Set();
  if (minCellCount <= 0) return { sup, hideTotal: false };
  for (let i = 0; i < values.length; i += 1) {
    const v = Number(values[i] ?? 0);
    if (forceSuppressed.has(i) || isSuppressedCount(v, minCellCount)) {
      sup.add(i);
    }
  }
  const posIndices = values
    .map((v, i) => ({ v: Number(v ?? 0), i }))
    .filter(x => x.v > 0);

  const countSupPos = () => posIndices.filter(x => sup.has(x.i));
  let supPos = countSupPos();
  if (supPos.length === 0) return { sup, hideTotal: false };

  const candidates = posIndices
    .filter(x => !sup.has(x.i))
    .sort((a, b) => a.v - b.v);

  let supSum = supPos.reduce((acc, x) => acc + x.v, 0);
  while (
    candidates.length > 0
    && (supPos.length < 2 || supSum < minCellCount + supPos.length - 1)
  ) {
    const next = candidates.shift();
    sup.add(next.i);
    supPos.push(next);
    supSum += next.v;
  }

  const hideTotal = supPos.length < 2 || supSum < minCellCount + supPos.length - 1;
  return { sup, hideTotal };
}

function coupleSuppression(recVals, perVals, minCellCount) {
  if (minCellCount <= 0) {
    return { sup: new Set(), hideRecTotal: false, hidePerTotal: false };
  }
  let forced = new Set();
  let recRes = { sup: new Set(), hideTotal: false };
  let perRes = { sup: new Set(), hideTotal: false };
  for (let iter = 0; iter < 6; iter += 1) {
    perRes = suppressPartition(perVals, minCellCount, forced);
    recRes = suppressPartition(recVals, minCellCount, perRes.sup);
    const merged = new Set([...perRes.sup, ...recRes.sup]);
    if (merged.size === forced.size) {
      return {
        sup: merged,
        hideRecTotal: recRes.hideTotal,
        hidePerTotal: perRes.hideTotal,
      };
    }
    forced = merged;
  }
  return {
    sup: forced,
    hideRecTotal: true,
    hidePerTotal: true,
  };
}

function buildConceptIndex(tables) {
  const concepts = new Map();
  const cAcc = tableAccessor(tables.concept);
  if (cAcc) {
    const iId = cAcc.index('concept_id');
    const iName = cAcc.index('concept_name');
    const iDom = cAcc.index('domain_id');
    const iVoc = cAcc.index('vocabulary_id');
    const iCls = cAcc.index('concept_class_id');
    const iStd = cAcc.index('standard_concept');
    const iCode = cAcc.index('concept_code');
    const iInv = cAcc.index('invalid_reason');
    const iEnd = cAcc.index('valid_end_date');
    for (const r of cAcc.rows) {
      const id = iId >= 0 ? normalizeId(r[iId]) : null;
      if (!id) continue;
      concepts.set(id, {
        concept_id: id,
        concept_name: iName >= 0 ? String(r[iName] ?? '') : '',
        domain_id: iDom >= 0 ? String(r[iDom] ?? '') : '',
        vocabulary_id: iVoc >= 0 ? String(r[iVoc] ?? '') : '',
        concept_class_id: iCls >= 0 ? String(r[iCls] ?? '') : '',
        standard_concept: iStd >= 0 ? String(r[iStd] ?? '').trim().toUpperCase() : '',
        concept_code: iCode >= 0 ? String(r[iCode] ?? '') : '',
        invalid_reason: iInv >= 0 ? String(r[iInv] ?? '').trim().toUpperCase() : '',
        valid_end_date: iEnd >= 0 ? String(r[iEnd] ?? '') : '',
      });
    }
  }

  const rels = new Map();
  const rAcc = tableAccessor(tables.concept_relationship);
  if (rAcc) {
    const i1 = rAcc.index('concept_id_1');
    const i2 = rAcc.index('concept_id_2');
    const iRel = rAcc.index('relationship_id');
    const iInv = rAcc.index('invalid_reason');
    for (const r of rAcc.rows) {
      const inv = iInv >= 0 ? String(r[iInv] ?? '').trim() : '';
      if (inv) continue;
      const rel = iRel >= 0 ? String(r[iRel] ?? '').trim() : '';
      const relLower = rel.toLowerCase();
      if (!REPLACEMENT_RELS.has(relLower)) continue;
      const c1 = i1 >= 0 ? normalizeId(r[i1]) : null;
      const c2 = i2 >= 0 ? normalizeId(r[i2]) : null;
      if (!c1 || !c2 || c1 === c2) continue;
      let list = rels.get(c1);
      if (!list) {
        list = [];
        rels.set(c1, list);
      }
      list.push({ targetId: c2, relationship: rel, priority: relLower === 'maps to' ? 1 : (relLower === 'concept replaced by' ? 2 : 3) });
    }
  }

  const vocabVersions = [];
  const vAcc = tableAccessor(tables.vocabulary);
  if (vAcc) {
    const iId = vAcc.index('vocabulary_id');
    const iVer = vAcc.index('vocabulary_version');
    for (const r of vAcc.rows) {
      const vid = iId >= 0 ? String(r[iId] ?? '').trim() : '';
      const ver = iVer >= 0 ? String(r[iVer] ?? '').trim() : '';
      if (vid && ver) vocabVersions.push(`${vid}: ${ver}`);
    }
  }

  return { concepts, rels, vocabVersions, hasConceptTable: Boolean(cAcc && cAcc.rows.length > 0) };
}

function resolveStandardReplacements(conceptId, concepts, rels) {
  const queue = [{ id: conceptId, depth: 0, via: [] }];
  const visited = new Set([conceptId]);
  const targets = new Map();

  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur.depth >= 5) continue;
    const edges = (rels.get(cur.id) ?? []).slice().sort((a, b) => a.priority - b.priority);
    for (const edge of edges) {
      if (visited.has(edge.targetId)) continue;
      visited.add(edge.targetId);
      const nextVia = [...cur.via, edge.relationship];
      const meta = concepts.get(edge.targetId);
      if (meta && meta.standard_concept === 'S' && !meta.invalid_reason) {
        targets.set(edge.targetId, {
          concept_id: edge.targetId,
          concept_name: meta.concept_name,
          domain_id: meta.domain_id,
          vocabulary_id: meta.vocabulary_id,
          via: nextVia.join(' -> '),
        });
      } else {
        queue.push({ id: edge.targetId, depth: cur.depth + 1, via: nextVia });
      }
    }
  }

  return [...targets.values()];
}

function classifyConcept(conceptId, expectedDomain, { concepts, hasConceptTable }) {
  if (!conceptId || conceptId === '0') {
    return { issueType: 'UNMAPPED', meta: null };
  }
  const meta = concepts.get(conceptId) ?? null;
  if (!meta) {
    if (!hasConceptTable) return { issueType: null, meta: null };
    return { issueType: 'MISSING_IN_VOCAB', meta: null };
  }
  if (meta.invalid_reason === 'D' || meta.invalid_reason === 'U') {
    return { issueType: 'DEPRECATED', meta };
  }
  if (meta.standard_concept !== 'S') {
    return { issueType: 'NON_STANDARD', meta };
  }
  if (expectedDomain && meta.domain_id && meta.domain_id.toLowerCase() !== expectedDomain.toLowerCase()) {
    return { issueType: 'DOMAIN_MISMATCH', meta };
  }
  return { issueType: null, meta };
}

function recommendedAction(issueType, expectedDomain, replacements) {
  if (issueType === 'UNMAPPED') return 'MAP_SOURCE_VALUE';
  if (issueType === 'MISSING_IN_VOCAB') return 'LOAD_ATHENA_VOCAB';
  if (replacements.length === 0) {
    return issueType === 'DOMAIN_MISMATCH' ? 'MOVE_DOMAIN_TABLE' : 'MANUAL_REVIEW';
  }
  if (replacements.length > 1) return 'MULTI_TARGET_REVIEW';
  const target = replacements[0];
  if (expectedDomain && target.domain_id && target.domain_id.toLowerCase() !== expectedDomain.toLowerCase()) {
    return `MOVE_TO_${target.domain_id.toUpperCase()}`;
  }
  return 'REMAP_IN_PLACE';
}

function parseMaybeJsonObj(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { obj: parsed, wasString: true };
        }
      } catch {
        return { obj: null, wasString: false };
      }
    }
    return { obj: null, wasString: false };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { obj: raw, wasString: false };
  }
  return { obj: null, wasString: false };
}

function classifyConceptSetJson(fileName, obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (Array.isArray(obj.items)) {
    return { fileName, kind: 'concept_set', root: obj, expressionWasString: false, sets: [{ name: obj.name ?? fileName, expression: obj }] };
  }
  const { obj: expr, wasString: expressionWasString } = parseMaybeJsonObj(obj.expression);
  if (Array.isArray(expr?.items)) {
    return { fileName, kind: 'concept_set_wrapped', root: obj, expressionWasString, sets: [{ name: obj.name ?? fileName, expression: expr }] };
  }
  if (Array.isArray(obj.ConceptSets)) {
    return {
      fileName,
      kind: 'circe_cohort',
      root: obj,
      expressionWasString: false,
      sets: obj.ConceptSets.map(cs => {
        const parsed = parseMaybeJsonObj(cs?.expression);
        return { name: cs?.name ?? `ConceptSet ${cs?.id ?? ''}`, expression: parsed.obj ?? { items: [] } };
      }),
    };
  }
  if (Array.isArray(expr?.ConceptSets)) {
    return {
      fileName,
      kind: 'circe_cohort_wrapped',
      root: obj,
      expressionWasString,
      sets: expr.ConceptSets.map(cs => {
        const parsed = parseMaybeJsonObj(cs?.expression);
        return { name: cs?.name ?? `ConceptSet ${cs?.id ?? ''}`, expression: parsed.obj ?? { items: [] } };
      }),
    };
  }
  return null;
}

function extractConceptSetObjects(dataset) {
  const parsed = [];
  const seenNames = new Set();

  for (const art of dataset.jsonArtifacts ?? []) {
    const fileName = art?.name ?? 'concept_set.json';
    const entry = classifyConceptSetJson(fileName, art?.data);
    if (entry) {
      parsed.push(entry);
      if (art?.name) seenNames.add(art.name);
    }
  }

  for (const f of dataset.extraFiles ?? []) {
    if (!/\.json$/i.test(f.name ?? '')) continue;
    if (f.name && seenNames.has(f.name)) continue;
    try {
      const obj = f.data !== undefined ? f.data : JSON.parse(new TextDecoder().decode(f.bytes));
      const entry = classifyConceptSetJson(f.name, obj);
      if (entry) {
        parsed.push(entry);
        if (f.name) seenNames.add(f.name);
      }
    } catch {
      // Ignore unrelated non-concept-set JSON files
    }
  }
  return parsed;
}

function auditConceptSets(csEntries, vocabIdx) {
  const csFindings = [];
  let totalItems = 0;
  let upgradedCount = 0;
  const upgradedOutputs = [];

  for (const entry of csEntries) {
    const clone = JSON.parse(JSON.stringify(entry.root));
    let parsedCloneExpr = null;
    if (entry.expressionWasString && typeof clone.expression === 'string') {
      parsedCloneExpr = JSON.parse(clone.expression);
      clone.expression = parsedCloneExpr;
    }
    let fileUpgradedCount = 0;
    const nestedStringExprHolders = [];
    const extractCloneConceptSets = list => (list ?? []).map(cs => {
      const parsed = parseMaybeJsonObj(cs?.expression);
      if (parsed.wasString && parsed.obj && cs && typeof cs === 'object') {
        cs.expression = parsed.obj;
        nestedStringExprHolders.push({ holder: cs, exprObj: parsed.obj });
      }
      return { name: cs?.name ?? `ConceptSet ${cs?.id ?? ''}`, expression: parsed.obj ?? { items: [] } };
    });
    const cloneSets = entry.kind === 'circe_cohort'
      ? extractCloneConceptSets(clone.ConceptSets)
      : entry.kind === 'circe_cohort_wrapped'
        ? extractCloneConceptSets(clone.expression?.ConceptSets)
        : (entry.kind === 'concept_set_wrapped'
            ? [{ name: clone.name ?? entry.fileName, expression: clone.expression }]
            : [{ name: clone.name ?? entry.fileName, expression: clone }]);

    for (const setObj of cloneSets) {
      const items = setObj.expression?.items ?? [];
      for (const item of items) {
        totalItems += 1;
        const cObj = item?.concept ?? item?.CONCEPT ?? {};
        const cid = normalizeId(cObj.CONCEPT_ID ?? cObj.concept_id ?? cObj.conceptId);
        if (!cid) continue;
        const { issueType, meta } = classifyConcept(cid, null, vocabIdx);
        if (!issueType) continue;
        const replacements = resolveStandardReplacements(cid, vocabIdx.concepts, vocabIdx.rels);
        const action = recommendedAction(issueType, null, replacements);
        csFindings.push({
          source: `ConceptSet: ${setObj.name}`,
          conceptId: cid,
          conceptName: meta?.concept_name || cObj.CONCEPT_NAME || cObj.concept_name || cObj.conceptName || `Concept ${cid}`,
          vocabularyId: meta?.vocabulary_id || cObj.VOCABULARY_ID || cObj.vocabulary_id || cObj.vocabularyId || '—',
          issueType,
          invalidReason: meta?.invalid_reason || '—',
          currentDomain: meta?.domain_id || cObj.DOMAIN_ID || cObj.domain_id || cObj.domainId || '—',
          expectedDomain: 'Any (Concept Set)',
          records: null,
          persons: null,
          isMetadataOnly: true,
          replacements,
          action,
        });
        if (replacements.length === 1 && (issueType === 'DEPRECATED' || issueType === 'NON_STANDARD')) {
          const rep = replacements[0];
          const repMeta = vocabIdx.concepts.get(rep.concept_id);
          const targetObj = item.concept ?? item.CONCEPT;
          if (targetObj && typeof targetObj === 'object') {
            const camelCaseKeys = !('CONCEPT_ID' in targetObj) && !('concept_id' in targetObj) && ('conceptId' in targetObj);
            const lowerCaseKeys = !('CONCEPT_ID' in targetObj) && ('concept_id' in targetObj);
            if (camelCaseKeys) {
              targetObj.conceptId = Number(rep.concept_id);
              targetObj.conceptName = rep.concept_name;
              targetObj.domainId = rep.domain_id;
              targetObj.vocabularyId = rep.vocabulary_id;
              targetObj.standardConcept = 'S';
              targetObj.invalidReason = null;
              if (repMeta?.concept_code) targetObj.conceptCode = repMeta.concept_code;
              if (repMeta?.concept_class_id) targetObj.conceptClassId = repMeta.concept_class_id;
            } else if (lowerCaseKeys) {
              targetObj.concept_id = Number(rep.concept_id);
              targetObj.concept_name = rep.concept_name;
              targetObj.domain_id = rep.domain_id;
              targetObj.vocabulary_id = rep.vocabulary_id;
              targetObj.standard_concept = 'S';
              targetObj.invalid_reason = null;
              if (repMeta?.concept_code) targetObj.concept_code = repMeta.concept_code;
              if (repMeta?.concept_class_id) targetObj.concept_class_id = repMeta.concept_class_id;
            } else {
              targetObj.CONCEPT_ID = Number(rep.concept_id);
              targetObj.CONCEPT_NAME = rep.concept_name;
              targetObj.DOMAIN_ID = rep.domain_id;
              targetObj.VOCABULARY_ID = rep.vocabulary_id;
              targetObj.STANDARD_CONCEPT = 'S';
              targetObj.INVALID_REASON = null;
              if (repMeta?.concept_code) targetObj.CONCEPT_CODE = repMeta.concept_code;
              if (repMeta?.concept_class_id) targetObj.CONCEPT_CLASS_ID = repMeta.concept_class_id;
            }
            upgradedCount += 1;
            fileUpgradedCount += 1;
          }
        }
      }
    }
    for (const { holder, exprObj } of nestedStringExprHolders) {
      holder.expression = JSON.stringify(exprObj);
    }
    if (entry.expressionWasString && parsedCloneExpr !== null) {
      clone.expression = JSON.stringify(parsedCloneExpr);
    }
    upgradedOutputs.push({ fileName: entry.fileName, upgraded: clone, replacedCount: fileUpgradedCount });
  }

  return { csFindings, totalItems, upgradedCount, upgradedOutputs };
}

export function runVocabAudit(dataset, params = {}) {
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));
  const includeUnmapped = params.includeUnmapped !== false && params.includeUnmapped !== 'false';
  const focusTable = String(params.focusTable ?? 'all').trim().toLowerCase();

  const vocabIdx = buildConceptIndex(dataset.tables ?? {});
  const conceptSets = extractConceptSetObjects(dataset);
  const { csFindings, totalItems: csTotalItems, upgradedCount, upgradedOutputs } = auditConceptSets(conceptSets, vocabIdx);

  const clinicalFindings = [];
  const tableSummaries = [];
  let totalClinicalRows = 0;
  let totalCleanRows = 0;
  let totalIssueRows = 0;
  let totalDistinctConceptsAudited = 0;

  for (const target of AUDIT_TARGETS) {
    if (focusTable !== 'all' && focusTable !== target.table) continue;
    const acc = tableAccessor(dataset.tables?.[target.table]);
    if (!acc || acc.rows.length === 0) continue;
    const iCol = acc.index(target.col);
    if (iCol < 0) continue;
    const iPid = acc.index('person_id');

    const byConcept = new Map();
    for (const r of acc.rows) {
      const cid = normalizeId(r[iCol]) ?? '0';
      let bucket = byConcept.get(cid);
      if (!bucket) {
        bucket = { records: 0, persons: new Set() };
        byConcept.set(cid, bucket);
      }
      bucket.records += 1;
      if (iPid >= 0) {
        const pid = normalizeId(r[iPid]);
        if (pid) bucket.persons.add(pid);
      }
    }

    totalDistinctConceptsAudited += byConcept.size;
    let tableRows = 0;
    let tableClean = 0;
    let tableIssues = 0;

    for (const [cid, bucket] of byConcept.entries()) {
      tableRows += bucket.records;
      const { issueType, meta } = classifyConcept(cid, target.domain, vocabIdx);
      if (!issueType) {
        tableClean += bucket.records;
        continue;
      }
      if (issueType === 'UNMAPPED' && !includeUnmapped) {
        tableClean += bucket.records;
        continue;
      }
      tableIssues += bucket.records;
      const replacements = issueType === 'UNMAPPED' || issueType === 'MISSING_IN_VOCAB'
        ? []
        : resolveStandardReplacements(cid, vocabIdx.concepts, vocabIdx.rels);
      const action = recommendedAction(issueType, target.domain, replacements);
      clinicalFindings.push({
        source: target.table,
        conceptId: cid,
        conceptName: cid === '0' ? 'No matching concept (0)' : (meta?.concept_name || `Unknown concept ${cid}`),
        vocabularyId: meta?.vocabulary_id || '—',
        issueType,
        invalidReason: meta?.invalid_reason || '—',
        currentDomain: meta?.domain_id || '—',
        expectedDomain: target.domain,
        records: bucket.records,
        persons: iPid >= 0 ? bucket.persons.size : bucket.records,
        isMetadataOnly: false,
        replacements,
        action,
      });
    }

    totalClinicalRows += tableRows;
    totalCleanRows += tableClean;
    totalIssueRows += tableIssues;
    tableSummaries.push({
      table: target.table,
      totalRows: tableRows,
      cleanRows: tableClean,
      issueRows: tableIssues,
    });
  }

  if (totalClinicalRows === 0 && csTotalItems === 0) {
    throw new Error('No OMOP clinical tables or Concept Set JSON found to audit. Load an OMOP CDM ZIP/CSVs or an ATLAS Concept Set JSON.');
  }

  // Sort clinical findings by priority then records descending
  clinicalFindings.sort((a, b) => {
    const pDiff = (ISSUE_PRIORITY[a.issueType] ?? 9) - (ISSUE_PRIORITY[b.issueType] ?? 9);
    if (pDiff !== 0) return pDiff;
    if (b.records !== a.records) return b.records - a.records;
    return String(a.conceptId).localeCompare(String(b.conceptId));
  });

  // 1) Coupled complementary suppression across all clinical findings (records & persons)
  const recVals = clinicalFindings.map(f => f.records);
  const perVals = clinicalFindings.map(f => f.persons);
  const { sup: globalSup, hideRecTotal: globalHideRec } = coupleSuppression(recVals, perVals, minCellCount);

  // 2) Per-issue-type complementary suppression so issue-type bar totals cannot reconstruct a single hidden finding
  const supSet = new Set(globalSup);
  const issueTypesOrder = ['DEPRECATED', 'NON_STANDARD', 'DOMAIN_MISMATCH', 'MISSING_IN_VOCAB', 'UNMAPPED'];
  const issueTypeHiddenTotals = new Set();

  for (const itype of issueTypesOrder) {
    const idxs = [];
    clinicalFindings.forEach((f, idx) => {
      if (f.issueType === itype) idxs.push(idx);
    });
    if (idxs.length === 0) continue;
    const subRec = idxs.map(i => clinicalFindings[i].records);
    const subPer = idxs.map(i => clinicalFindings[i].persons);
    const subForce = new Set();
    idxs.forEach((globalIdx, localIdx) => {
      if (supSet.has(globalIdx)) subForce.add(localIdx);
    });
    const rRes = suppressPartition(subRec, minCellCount, subForce);
    const pRes = suppressPartition(subPer, minCellCount, rRes.sup);
    const mergedLocal = new Set([...rRes.sup, ...pRes.sup]);
    for (const localIdx of mergedLocal) {
      supSet.add(idxs[localIdx]);
    }
    if (rRes.hideTotal || pRes.hideTotal) {
      issueTypeHiddenTotals.add(itype);
    }
  }

  // Final check on the expanded supSet (both records and persons)
  const finalSupRecPos = clinicalFindings.filter((f, i) => supSet.has(i) && f.records > 0);
  const finalSupPerPos = clinicalFindings.filter((f, i) => supSet.has(i) && f.persons > 0);
  const finalRecSum = finalSupRecPos.reduce((s, f) => s + f.records, 0);
  const finalPerSum = finalSupPerPos.reduce((s, f) => s + f.persons, 0);
  const finalRecUnsafe = finalSupRecPos.length > 0 && (
    finalSupRecPos.length < 2 || finalRecSum < minCellCount + finalSupRecPos.length - 1
  );
  const finalPerUnsafe = finalSupPerPos.length > 0 && (
    finalSupPerPos.length < 2 || finalPerSum < minCellCount + finalSupPerPos.length - 1
  );

  // 3) Check whether totalIssueRows / totalClinicalRows + visible issue-type bars could reveal any hidden finding.
  // An issue type whose findings are ALL visible in the table adds zero protection when its bar is hidden!
  // Only issue types that ACTUALLY contain suppressed findings protect the residual sum of hidden bars.
  const issueTotalsByType = issueTypesOrder.map(itype => {
    const members = [];
    clinicalFindings.forEach((f, idx) => {
      if (f.issueType === itype) members.push({ f, sup: supSet.has(idx) });
    });
    const supMembers = members.filter(m => m.sup && m.f.records > 0);
    return {
      itype,
      rows: members.reduce((s, m) => s + m.f.records, 0),
      concepts: members.length,
      hiddenCount: supMembers.length,
      hiddenRecSum: supMembers.reduce((s, m) => s + m.f.records, 0),
      hiddenPerSum: supMembers.reduce((s, m) => s + m.f.persons, 0),
    };
  });

  const hiddenBarSet = new Set();
  issueTotalsByType.forEach((entry, idx) => {
    if (issueTypeHiddenTotals.has(entry.itype) || isSuppressedCount(entry.rows, minCellCount)) {
      hiddenBarSet.add(idx);
    }
  });

  let typeHideTotal = false;
  if (minCellCount > 0 && hiddenBarSet.size > 0) {
    // Ensure hidden bars collectively contain >= 2 suppressed positive findings with safe sum
    const hiddenStats = () => {
      let cnt = 0;
      let recSum = 0;
      let perSum = 0;
      for (const idx of hiddenBarSet) {
        cnt += issueTotalsByType[idx].hiddenCount;
        recSum += issueTotalsByType[idx].hiddenRecSum;
        perSum += issueTotalsByType[idx].hiddenPerSum;
      }
      return { cnt, recSum, perSum };
    };
    const isResidualSafe = ({ cnt, recSum, perSum }) => (
      cnt === 0
      || (cnt >= 2 && recSum >= minCellCount + cnt - 1 && perSum >= minCellCount + cnt - 1)
    );

    // Only absorb other issue types that actually contain suppressed findings!
    const extraCandidates = issueTotalsByType
      .map((entry, idx) => ({ entry, idx }))
      .filter(({ entry, idx }) => !hiddenBarSet.has(idx) && entry.hiddenCount > 0)
      .sort((a, b) => a.entry.hiddenRecSum - b.entry.hiddenRecSum);

    let st = hiddenStats();
    while (!isResidualSafe(st) && extraCandidates.length > 0) {
      const next = extraCandidates.shift();
      hiddenBarSet.add(next.idx);
      st = hiddenStats();
    }
    if (!isResidualSafe(st)) {
      typeHideTotal = true;
    }
  }

  const typePart = { sup: hiddenBarSet, hideTotal: typeHideTotal };
  const hideIssueTotals = globalHideRec || finalRecUnsafe || finalPerUnsafe || typePart.hideTotal || (minCellCount > 0 && isSuppressedCount(totalCleanRows, minCellCount));
  const hideAllIssueRowStats = hideIssueTotals || isSuppressedCount(totalIssueRows, minCellCount);

  // Build published rows (clinical findings first, then metadata-only concept-set findings)
  const headers = [
    'source_table',
    'concept_id',
    'concept_name',
    'vocabulary',
    'issue_type',
    'invalid_reason',
    'current_domain',
    'expected_domain',
    'records',
    'persons',
    'replacement_id',
    'replacement_name',
    'replacement_domain',
    'recommended_action',
  ];

  const publishedRows = [];
  const replacementRows = [];
  const seenRemap = new Set();

  clinicalFindings.forEach((f, idx) => {
    const isSup = supSet.has(idx);
    const rep = f.replacements[0] ?? null;
    const repId = f.replacements.length === 1 ? rep.concept_id : (f.replacements.length > 1 ? f.replacements.map(x => x.concept_id).join('|') : '—');
    const repName = f.replacements.length === 1 ? rep.concept_name : (f.replacements.length > 1 ? `${f.replacements.length} standard targets` : '—');
    const repDom = f.replacements.length === 1 ? rep.domain_id : (f.replacements.length > 1 ? [...new Set(f.replacements.map(x => x.domain_id))].join('|') : '—');
    publishedRows.push([
      f.source,
      f.conceptId,
      f.conceptName,
      f.vocabularyId,
      f.issueType,
      f.invalidReason,
      f.currentDomain,
      f.expectedDomain,
      isSup ? '[suppressed]' : suppressSmallCell(f.records, minCellCount),
      isSup ? '[suppressed]' : suppressSmallCell(f.persons, minCellCount),
      repId,
      repName,
      repDom,
      f.action,
    ]);

    if (f.replacements.length > 0) {
      for (const r of f.replacements) {
        const key = `${f.source}|${f.conceptId}|${r.concept_id}`;
        if (seenRemap.has(key)) continue;
        seenRemap.add(key);
        replacementRows.push([
          f.source,
          f.conceptId,
          f.conceptName,
          f.issueType,
          r.concept_id,
          r.concept_name,
          r.domain_id,
          r.vocabulary_id,
          r.via,
          f.action,
        ]);
      }
    }
  });

  for (const f of csFindings) {
    const rep = f.replacements[0] ?? null;
    const repId = f.replacements.length === 1 ? rep.concept_id : (f.replacements.length > 1 ? f.replacements.map(x => x.concept_id).join('|') : '—');
    const repName = f.replacements.length === 1 ? rep.concept_name : (f.replacements.length > 1 ? `${f.replacements.length} standard targets` : '—');
    const repDom = f.replacements.length === 1 ? rep.domain_id : (f.replacements.length > 1 ? [...new Set(f.replacements.map(x => x.domain_id))].join('|') : '—');
    publishedRows.push([
      f.source,
      f.conceptId,
      f.conceptName,
      f.vocabularyId,
      f.issueType,
      f.invalidReason,
      f.currentDomain,
      f.expectedDomain,
      '—',
      '—',
      repId,
      repName,
      repDom,
      f.action,
    ]);
    if (f.replacements.length > 0) {
      for (const r of f.replacements) {
        const key = `${f.source}|${f.conceptId}|${r.concept_id}`;
        if (seenRemap.has(key)) continue;
        seenRemap.add(key);
        replacementRows.push([
          f.source,
          f.conceptId,
          f.conceptName,
          f.issueType,
          r.concept_id,
          r.concept_name,
          r.domain_id,
          r.vocabulary_id,
          r.via,
          f.action,
        ]);
      }
    }
  }

  // Build plot (horizontal bar by issue type, hiding suppressed issue types)
  const plotItems = [];
  issueTotalsByType.forEach((entry, idx) => {
    if (entry.rows <= 0) return;
    if (typePart.sup.has(idx) || hideAllIssueRowStats) return;
    plotItems.push({
      label: `${entry.itype} (${entry.concepts} concepts)`,
      value: entry.rows,
      displayValue: entry.rows.toLocaleString('en-US'),
    });
  });

  if (plotItems.length === 0 && vocabIdx.hasConceptTable && !hideAllIssueRowStats && totalClinicalRows > 0) {
    plotItems.push({
      label: 'Standard & domain-valid rows',
      value: totalCleanRows,
      displayValue: totalCleanRows.toLocaleString('en-US'),
    });
  }

  const countByType = Object.fromEntries(issueTypesOrder.map(t => [t, 0]));
  for (const f of [...clinicalFindings, ...csFindings]) {
    countByType[f.issueType] = (countByType[f.issueType] ?? 0) + 1;
  }

  const autoRemappable = [...clinicalFindings, ...csFindings].filter(f => f.replacements.length === 1).length;
  const cleanPct = !vocabIdx.hasConceptTable
    ? (totalClinicalRows > 0 ? 'Not assessable' : '—')
    : ((!hideAllIssueRowStats && totalClinicalRows > 0)
      ? `${((totalCleanRows / totalClinicalRows) * 100).toFixed(2)}%`
      : (totalClinicalRows > 0 ? '[suppressed]' : '—'));

  const stats = {
    'Clinical Rows Audited': hideAllIssueRowStats ? '[suppressed]' : totalClinicalRows,
    'Standard & Valid': cleanPct,
    'Flagged Concepts': clinicalFindings.length + csFindings.length,
    'Deprecated (D/U)': countByType.DEPRECATED,
    'Non-Standard': countByType.NON_STANDARD,
    'Domain Mismatches': countByType.DOMAIN_MISMATCH,
    'Unmapped (0)': countByType.UNMAPPED,
    'Auto-Remappable': autoRemappable,
  };
  if (csTotalItems > 0) {
    stats['Concept Set Items'] = csTotalItems;
    stats['Upgraded in JSON'] = upgradedCount;
  }

  const remapHeaders = [
    'source_table',
    'source_concept_id',
    'source_concept_name',
    'issue_type',
    'target_concept_id',
    'target_concept_name',
    'target_domain_id',
    'target_vocabulary_id',
    'relationship_chain',
    'recommended_action',
  ];

  const noConceptNoticeRow = [
    'ALL_TABLES',
    '—',
    includeUnmapped
      ? 'Concept table not loaded — standard/valid status not assessable (only unmapped 0 checked)'
      : 'Concept table not loaded and unmapped (0) check disabled — no vocabulary checks evaluated',
    '—',
    'NOT_ASSESSABLE',
    '—',
    '—',
    '—',
    hideAllIssueRowStats ? '[suppressed]' : totalClinicalRows,
    '—',
    '—',
    '—',
    '—',
    'LOAD_ATHENA_VOCAB',
  ];
  const csvRows = (!vocabIdx.hasConceptTable && publishedRows.length === 0)
    ? [noConceptNoticeRow]
    : publishedRows;
  const findingsCsv = toCsv(headers, csvRows, { spreadsheetSafe: true });
  const remapCsv = toCsv(remapHeaders, replacementRows, { spreadsheetSafe: true });
  const summaryJson = JSON.stringify({
    cdmVersion: dataset.cdmVersion ?? 'unknown',
    hasConceptTable: vocabIdx.hasConceptTable,
    warning: !vocabIdx.hasConceptTable
      ? (includeUnmapped
        ? 'No concept table was loaded; standard status, deprecation, and domain alignment were not assessed.'
        : 'No concept table was loaded and unmapped (0) checks were disabled; no vocabulary checks could be evaluated.')
      : null,
    vocabVersions: vocabIdx.vocabVersions.slice(0, 20),
    tablesAudited: tableSummaries.map(t => t.table),
    distinctConceptsAudited: totalDistinctConceptsAudited,
    stats,
    suppressedFindingCount: supSet.size,
  }, null, 2);

  const artifacts = [
    {
      name: 'vocab_audit_findings.csv',
      mime: 'text/csv',
      content: findingsCsv,
      label: 'Vocabulary audit findings CSV',
    },
    {
      name: 'vocab_replacement_map.csv',
      mime: 'text/csv',
      content: remapCsv,
      label: 'Standard replacement mapping CSV',
    },
    {
      name: 'vocab_audit_summary.json',
      mime: 'application/json',
      content: summaryJson,
      label: 'Audit summary JSON',
    },
  ];

  upgradedOutputs.forEach((entry, idx) => {
    const safeStem = String(entry.fileName ?? `concept_set_${idx + 1}`).replace(/\.json$/i, '').replace(/[^A-Za-z0-9._-]+/g, '_');
    const artifactName = idx === 0 ? 'upgraded_concept_set.json' : `upgraded_${idx + 1}_${safeStem}.json`;
    const label = upgradedOutputs.length === 1
      ? `Upgraded JSON (${entry.replacedCount} replaced)`
      : `Upgraded JSON · ${entry.fileName} (${entry.replacedCount} replaced)`;
    artifacts.push({
      name: artifactName,
      mime: 'application/json',
      content: JSON.stringify(entry.upgraded, null, 2),
      label,
    });
  });

  const vocabNote = !vocabIdx.hasConceptTable
    ? (includeUnmapped
      ? ' Warning: no `concept` table was loaded, so only unmapped (0) concepts could be checked.'
      : ' Warning: no `concept` table was loaded and unmapped (0) checks are disabled, so no vocabulary checks could be evaluated.')
    : (vocabIdx.vocabVersions.length > 0 ? ` Vocabularies: ${vocabIdx.vocabVersions.slice(0, 3).join('; ')}.` : '');

  const note = tableSummaries.length === 0 && csTotalItems > 0
    ? (csFindings.length === 0
      ? (!vocabIdx.hasConceptTable
        ? (includeUnmapped
          ? `Audited ${csTotalItems} Concept Set item(s) for unmapped (0) concepts only; load an OMOP concept table to verify standard status, deprecation, and domain alignment.`
          : `No vocabulary checks could be evaluated for ${csTotalItems} Concept Set item(s) (no concept table loaded and unmapped (0) check disabled). Load an OMOP concept table to verify standard status, deprecation, and domain alignment.`)
        : `Audited ${csTotalItems} Concept Set item(s) with no vocabulary upgrade issues found.${vocabNote}`)
      : `Audited ${csTotalItems} Concept Set item(s) (${csFindings.length} concept-set issues; ${autoRemappable} with unique active standard replacements; ${upgradedCount} upgraded in JSON).${vocabNote}`)
    : (clinicalFindings.length + csFindings.length === 0
      ? (!vocabIdx.hasConceptTable
        ? (includeUnmapped
          ? `Checked ${totalDistinctConceptsAudited} distinct concepts across ${tableSummaries.length} clinical table(s) for unmapped (0) concepts only (0 unmapped found). Load an OMOP concept table to assess standard status, deprecation, and domain alignment.`
          : `No vocabulary checks could be evaluated across ${tableSummaries.length} clinical table(s) (no concept table loaded and unmapped (0) check disabled). Load an OMOP concept table to assess standard status, deprecation, and domain alignment.`)
        : `All ${totalDistinctConceptsAudited} distinct concepts across ${tableSummaries.length} clinical tables are active, standard, and domain-aligned.${vocabNote}`)
      : `Audited ${totalDistinctConceptsAudited} distinct concepts across ${tableSummaries.length} tables (${clinicalFindings.length} clinical issues, ${csFindings.length} concept-set issues; ${autoRemappable} with unique active standard replacements).${supSet.size > 0 ? ` Small-cell suppression (<${minCellCount}) applied to ${supSet.size} findings.` : ''}${vocabNote}`);

  // Clean display fallback if 0 issues
  const displayRows = publishedRows.length > 0
    ? publishedRows
    : (!vocabIdx.hasConceptTable
      ? [noConceptNoticeRow]
      : [['ALL_TABLES', '—', 'No vocabulary upgrade issues found', '—', 'PASS', '—', '—', '—', hideAllIssueRowStats ? '[suppressed]' : totalClinicalRows, '—', '—', '—', '—', 'KEEP_STANDARD']]);

  return {
    headers,
    rows: displayRows.slice(0, 500),
    count: publishedRows.length,
    csv: findingsCsv,
    transferCsv: toCsv(headers, csvRows, { spreadsheetSafe: false }),
    stats,
    plot: plotItems.length > 0
      ? {
        kind: 'hbar',
        title: 'Flagged Clinical Rows by Vocabulary Issue',
        xLabel: 'Clinical rows',
        items: plotItems,
      }
      : null,
    note,
    artifacts,
    details: {
      tablesAudited: tableSummaries.length,
      distinctConceptsAudited: totalDistinctConceptsAudited,
      clinicalIssues: clinicalFindings.length,
      conceptSetIssues: csFindings.length,
      autoRemappable,
      upgradedCount,
      suppressedFindingCount: supSet.size,
      hideAllIssueRowStats,
      hasConceptTable: vocabIdx.hasConceptTable,
    },
  };
}
