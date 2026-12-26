import { toCsv } from './privacy.js';

const KNOWN_STRATEGUS_MODULES = [
  'CohortGeneratorModule',
  'CohortDiagnosticsModule',
  'CharacterizationModule',
  'CohortIncidenceModule',
  'TreatmentPatternsModule',
  'CohortMethodModule',
  'SelfControlledCaseSeriesModule',
  'PatientLevelPredictionModule',
  'PheValuatorModule',
];

const COHORT_REF_KEYS = new Set([
  'targetId',
  'comparatorId',
  'outcomeId',
  'targetCohortId',
  'outcomeCohortId',
  'cohortId',
  'targetIds',
  'outcomeIds',
  'cohortIds',
  'targetCohortIds',
  'outcomeCohortIds',
  'exposureId',
  'indicationId',
  'nestingCohortId',
]);

const PRIVACY_FLOOR_KEYS = [
  'minCellCount',
  'minCovariateCount',
  'minTargetSize',
  'minCaseSize',
  'minSubjectCount',
];

function stripControlChars(text, replacement = ' ') {
  return Array.from(String(text ?? ''), ch => {
    const code = ch.charCodeAt(0);
    return (code <= 31 || code === 127 || code === 0x2028 || code === 0x2029) ? replacement : ch;
  }).join('');
}

function safeRString(text, fallback = 'strategus_study') {
  const cleaned = stripControlChars(text, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

function safeFileStem(text, fallback = 'strategus_spec') {
  const normalized = stripControlChars(text, '').replace(/[^\p{L}\p{N}_.-]+/gu, '_');
  let start = 0;
  while (start < normalized.length && normalized[start] === '_') start += 1;
  let end = normalized.length;
  while (end > start && normalized[end - 1] === '_') end -= 1;
  const cleaned = normalized.slice(start, end).slice(0, 80);
  return cleaned || fallback;
}

function normalizeTarAnchor(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) return '';
  if (text === 'start' || text === 'cohort_start' || text === 'cohort_start_date') return 'start';
  if (text === 'end' || text === 'cohort_end' || text === 'cohort_end_date') return 'end';
  return text;
}

function collectCohortIncidenceChecks(irDesign, refs, tarIssues) {
  if (!irDesign || typeof irDesign !== 'object') return;
  const hasTargetDefs = Array.isArray(irDesign.targetDefs);
  const targetDefIds = new Set();
  if (hasTargetDefs) {
    for (const td of irDesign.targetDefs) {
      const id = Number(td?.id);
      if (Number.isInteger(id) && id > 0) {
        refs.add(id);
        targetDefIds.add(id);
      }
    }
  }
  const hasOutcomeDefs = Array.isArray(irDesign.outcomeDefs);
  const outcomeDefIds = new Set();
  if (hasOutcomeDefs) {
    for (const od of irDesign.outcomeDefs) {
      const id = Number(od?.id);
      if (Number.isInteger(id) && id >= 0) outcomeDefIds.add(id);
    }
  }
  const hasTarDefs = Array.isArray(irDesign.timeAtRiskDefs);
  const tarDefIds = new Set();
  if (hasTarDefs) {
    for (let i = 0; i < irDesign.timeAtRiskDefs.length; i += 1) {
      const def = irDesign.timeAtRiskDefs[i];
      if (!def || typeof def !== 'object') continue;
      const defId = Number(def.id);
      if (Number.isInteger(defId) && defId >= 0) tarDefIds.add(defId);
      const startOffset = Number(def.start?.offset);
      const endOffset = Number(def.end?.offset);
      if (!Number.isFinite(startOffset) || !Number.isFinite(endOffset)) continue;
      const startAnchor = normalizeTarAnchor(def.start?.dateField);
      const endAnchor = normalizeTarAnchor(def.end?.dateField);
      if ((startAnchor === endAnchor || (startAnchor === 'end' && endAnchor === 'start')) && endOffset < startOffset) {
        const label = def.id !== undefined ? `timeAtRiskDefs[${def.id}]` : `timeAtRiskDefs[${i}]`;
        tarIssues.push(`${label} ends before it starts (end offset ${endOffset} < start offset ${startOffset})`);
      }
    }
  }
  if (Array.isArray(irDesign.analysisList)) {
    for (const analysis of irDesign.analysisList) {
      const targets = Array.isArray(analysis?.targets) ? analysis.targets : [];
      for (const t of targets) {
        const id = Number(t);
        if (Number.isInteger(id) && id > 0) {
          refs.add(id);
          if (hasTargetDefs && !targetDefIds.has(id)) {
            tarIssues.push(`CohortIncidence analysisList target (${id}) is not in irDesign.targetDefs`);
          }
        }
      }
      if (hasOutcomeDefs) {
        const outcomes = Array.isArray(analysis?.outcomes) ? analysis.outcomes : [];
        for (const o of outcomes) {
          const id = Number(o);
          if (Number.isInteger(id) && id >= 0 && !outcomeDefIds.has(id)) {
            tarIssues.push(`CohortIncidence analysisList outcome (${id}) is not in irDesign.outcomeDefs`);
          }
        }
      }
      if (hasTarDefs) {
        const tars = Array.isArray(analysis?.tars) ? analysis.tars : [];
        for (const tar of tars) {
          const id = Number(tar);
          if (Number.isInteger(id) && id >= 0 && !tarDefIds.has(id)) {
            tarIssues.push(`CohortIncidence analysisList TAR (${id}) is not in irDesign.timeAtRiskDefs`);
          }
        }
      }
    }
  }
}

function collectCohortRefsAndFloors(obj, refs = new Set(), floors = [], tarIssues = [], pathStack = []) {
  if (obj === null || obj === undefined || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i += 1) {
      collectCohortRefsAndFloors(obj[i], refs, floors, tarIssues, pathStack);
    }
    return;
  }

  if (obj.irDesign && typeof obj.irDesign === 'object') {
    collectCohortIncidenceChecks(obj.irDesign, refs, tarIssues);
  }

  // Check time-at-risk ordering when start & end share the same anchor
  if (
    typeof obj.riskWindowStart === 'number'
    && typeof obj.riskWindowEnd === 'number'
    && (obj.startAnchor === obj.endAnchor || (!obj.startAnchor && !obj.endAnchor))
    && obj.riskWindowEnd < obj.riskWindowStart
  ) {
    tarIssues.push(`riskWindowEnd (${obj.riskWindowEnd}) < riskWindowStart (${obj.riskWindowStart})`);
  }
  if (typeof obj.washoutPeriod === 'number' && obj.washoutPeriod < 0) {
    tarIssues.push(`negative washoutPeriod (${obj.washoutPeriod})`);
  }
  if (typeof obj.minPriorObservation === 'number' && obj.minPriorObservation < 0) {
    tarIssues.push(`negative minPriorObservation (${obj.minPriorObservation})`);
  }
  if (typeof obj.maxRatio === 'number' && obj.maxRatio < 1) {
    tarIssues.push(`invalid PS matching maxRatio (${obj.maxRatio}; must be >= 1)`);
  }

  for (const [k, v] of Object.entries(obj)) {
    if (COHORT_REF_KEYS.has(k)) {
      const vals = Array.isArray(v) ? v : [v];
      for (const item of vals) {
        const n = Number(item);
        if (Number.isInteger(n) && n > 0) refs.add(n);
      }
    }
    if (PRIVACY_FLOOR_KEYS.includes(k)) {
      const parsed = (v === null || v === undefined || v === '') ? null : Number(v);
      floors.push({ key: k, value: (parsed !== null && Number.isFinite(parsed)) ? parsed : null });
    }
    if (v && typeof v === 'object') {
      collectCohortRefsAndFloors(v, refs, floors, tarIssues, [...pathStack, k]);
    }
  }
}

function patchGovernanceFloor(obj, minFloor) {
  if (obj === null || obj === undefined || typeof obj !== 'object') return 0;
  let patched = 0;
  if (Array.isArray(obj)) {
    for (const item of obj) patched += patchGovernanceFloor(item, minFloor);
    return patched;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (PRIVACY_FLOOR_KEYS.includes(k)) {
      const parsed = (v === null || v === undefined || v === '') ? null : Number(v);
      if (parsed === null || !Number.isFinite(parsed) || parsed < minFloor) {
        obj[k] = minFloor;
        patched += 1;
      } else if (typeof v !== 'number') {
        obj[k] = parsed;
      }
    } else if (v && typeof v === 'object') {
      patched += patchGovernanceFloor(v, minFloor);
    }
  }
  return patched;
}

function buildStrategusFromCirce(jsonArtifacts, governanceFloor) {
  const cohortDefinitions = jsonArtifacts.map((art, idx) => {
    const raw = art.data ?? {};
    const name = stripControlChars(raw.name ?? art.name.replace(/\.json$/i, ''), ' ').trim() || `Cohort ${idx + 1}`;
    // M5: Unwrap ATLAS WebAPI cohort export wrapper ({id, name, createdBy, expression: object | JSON string})
    // so Circe expression is top-level and author PII (createdBy/modifiedBy) is never copied into governed JSON.
    let cohortDefinition;
    if (raw.expression && typeof raw.expression === 'object' && !Array.isArray(raw.expression)) {
      cohortDefinition = JSON.stringify(raw.expression);
    } else if (typeof raw.expression === 'string' && raw.expression.trim()) {
      try {
        const parsed = JSON.parse(raw.expression);
        cohortDefinition = (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
          ? JSON.stringify(parsed)
          : raw.expression;
      } catch {
        cohortDefinition = raw.expression;
      }
    } else {
      cohortDefinition = JSON.stringify(raw);
    }
    return {
      cohortId: idx + 1,
      cohortName: name,
      cohortDefinition,
    };
  });
  const cohortIds = cohortDefinitions.map(c => c.cohortId);
  return {
    strategusVersion: '1.6.0',
    sharedResources: [
      {
        cohortDefinitions,
        subsetDefs: [],
        cohortSubsets: [],
        attr_class: ['CohortDefinitionSharedResources', 'SharedResources'],
      },
      {
        negativeControlOutcomes: [],
        attr_class: ['NegativeControlOutcomeSharedResources', 'SharedResources'],
      },
    ],
    moduleSpecifications: [
      {
        module: 'CohortGeneratorModule',
        settings: { generateStats: true },
        attr_class: ['CohortGeneratorModuleSpecifications', 'ModuleSpecifications'],
      },
      {
        module: 'CohortDiagnosticsModule',
        settings: {
          runInclusionStatistics: true,
          runIncludedSourceConcepts: true,
          runOrphanConcepts: true,
          runTimeSeries: false,
          runVisitContext: true,
          runBreakdownIndexEvents: true,
          runIncidenceRate: true,
          runCohortRelationship: cohortIds.length >= 2,
          runTemporalCohortCharacterization: true,
          minCharacterizationMean: 0.01,
          irWashoutPeriod: 0,
        },
        attr_class: ['CohortDiagnosticsModuleSpecifications', 'ModuleSpecifications'],
      },
      {
        module: 'CharacterizationModule',
        settings: {
          analysis: {
            targetIds: cohortIds,
            outcomeIds: [],
          },
          minCovariateCount: governanceFloor,
          minTargetSize: Math.max(governanceFloor, 10),
          minCaseSize: governanceFloor,
          minCharacterizationMean: 0.01,
        },
        attr_class: ['CharacterizationModuleSpecifications', 'ModuleSpecifications'],
      },
    ],
    attr_class: 'AnalysisSpecifications',
  };
}

function countSharedResources(sharedResources) {
  let cohortCount = 0;
  let subsetCount = 0;
  let negativeControlCount = 0;
  for (const res of Array.isArray(sharedResources) ? sharedResources : []) {
    if (Array.isArray(res?.cohortDefinitions)) {
      cohortCount += res.cohortDefinitions.length;
    }
    if (Array.isArray(res?.cohortSubsets)) {
      subsetCount += res.cohortSubsets.length;
    }
    const ncArrays = [
      Array.isArray(res?.negativeControlOutcomes) ? res.negativeControlOutcomes : null,
      Array.isArray(res?.negativeControlOutcomes?.negativeControlOutcomeCohortSet)
        ? res.negativeControlOutcomes.negativeControlOutcomeCohortSet
        : null,
      Array.isArray(res?.negativeControlOutcomeCohortSet) ? res.negativeControlOutcomeCohortSet : null,
    ].filter(Boolean);
    for (const ncList of ncArrays) negativeControlCount += ncList.length;
  }
  return { cohortCount, subsetCount, negativeControlCount };
}

/**
 * Build a rich pre-run preview for OHDSI Strategus AnalysisSpecification JSONs
 * or ATLAS Circe Cohort JSONs so the Tables tab immediately summarizes modules,
 * cohorts and negative controls before running validation.
 */
export function previewStrategusBundle(bundle) {
  const jsonArtifacts = bundle.jsonArtifacts ?? [];
  const tableNames = bundle.tableNames ?? [];
  const headers = ['component', 'category', 'items_or_settings', 'source'];

  const specArt = jsonArtifacts.find(
    art => art?.data && (Array.isArray(art.data.moduleSpecifications) || Array.isArray(art.data.sharedResources)),
  );
  if (specArt) {
    const spec = specArt.data;
    const strategusVersion = stripControlChars(spec.strategusVersion ?? '1.6.0', '').trim() || '1.6.0';
    const modules = Array.isArray(spec.moduleSpecifications) ? spec.moduleSpecifications : [];
    const { cohortCount, subsetCount, negativeControlCount } = countSharedResources(spec.sharedResources);
    const rows = [
      ['CohortDefinitions', 'Shared resource', cohortCount, specArt.name],
      ['NegativeControlOutcomes', 'Shared resource', negativeControlCount, specArt.name],
    ];
    if (subsetCount > 0) {
      rows.push(['CohortSubsets', 'Shared resource', subsetCount, specArt.name]);
    }
    for (const mod of modules) {
      const modName = stripControlChars(mod?.module ?? 'UnknownModule', ' ').trim() || 'UnknownModule';
      const settingsCount = mod?.settings && typeof mod.settings === 'object' ? Object.keys(mod.settings).length : 0;
      const category = KNOWN_STRATEGUS_MODULES.includes(modName) ? 'HADES module' : 'Custom module';
      rows.push([modName, category, settingsCount, specArt.name]);
    }
    return {
      headers,
      rows,
      count: rows.length,
      cdmVersion: `Strategus v${strategusVersion}`,
      tableNames,
      totalRows: modules.length + cohortCount + negativeControlCount + subsetCount,
      jsonArtifacts: jsonArtifacts.map(j => j.name),
      warnings: bundle.warnings ?? [],
      previewCards: [
        { label: 'Strategus Version', value: `v${strategusVersion}` },
        { label: 'Modules', value: modules.length },
        { label: 'Cohorts', value: cohortCount },
        { label: 'Negative Controls', value: negativeControlCount },
      ],
      captionSummary: `${modules.length} module(s) · ${cohortCount} cohort(s) · Strategus v${strategusVersion}`,
    };
  }

  const circeArts = jsonArtifacts.filter(
    art => art?.data && (art.data.PrimaryCriteria || art.data.ConceptSets || art.data.expression),
  );
  if (circeArts.length) {
    let totalConceptSets = 0;
    const rows = circeArts.map((art, idx) => {
      const raw = art.data;
      const name = stripControlChars(raw.name ?? art.name.replace(/\.json$/i, ''), ' ').trim() || `Cohort ${idx + 1}`;
      let expr = raw;
      if (raw.expression && typeof raw.expression === 'object' && !Array.isArray(raw.expression)) {
        expr = raw.expression;
      } else if (typeof raw.expression === 'string' && raw.expression.trim()) {
        try {
          const parsed = JSON.parse(raw.expression);
          if (parsed && typeof parsed === 'object') expr = parsed;
        } catch {
          // keep raw fallback
        }
      }
      const conceptSets = Array.isArray(expr?.ConceptSets) ? expr.ConceptSets.length : 0;
      totalConceptSets += conceptSets;
      return [name, 'ATLAS Circe cohort', conceptSets, art.name];
    });
    return {
      headers,
      rows,
      count: rows.length,
      cdmVersion: 'ATLAS Circe JSON',
      tableNames,
      totalRows: circeArts.length,
      jsonArtifacts: jsonArtifacts.map(j => j.name),
      warnings: bundle.warnings ?? [],
      previewCards: [
        { label: 'Input Format', value: 'ATLAS Circe JSON' },
        { label: 'Cohorts', value: circeArts.length },
        { label: 'Modules (auto)', value: 3 },
        { label: 'Concept Sets', value: totalConceptSets },
      ],
      captionSummary: `${circeArts.length} Circe cohort(s) · ATLAS Circe JSON`,
    };
  }

  const fallbackRows = [
    ...jsonArtifacts.map(j => [j.name, 'JSON artifact', j.data && typeof j.data === 'object' ? Object.keys(j.data).length : 0, 'json']),
    ...tableNames.map(name => [name, 'Table', bundle.tables?.[name]?.rows?.length ?? 0, bundle.tables?.[name]?.format ?? 'csv']),
  ];
  return {
    headers,
    rows: fallbackRows,
    count: fallbackRows.length,
    cdmVersion: bundle.cdmVersion ?? 'v5.x (unverified)',
    inputFormat: 'JSON',
    showCdmVersion: false,
    tableNames,
    totalRows: (bundle.totalRows ?? 0) + jsonArtifacts.length,
    jsonArtifacts: jsonArtifacts.map(j => j.name),
    warnings: bundle.warnings ?? [],
  };
}

/**
 * OHDSI Strategus Study Specification Studio & Study-Agent Governance Validator.
 * Validates Strategus AnalysisSpecification JSONs (or composes one from ATLAS Circe cohort JSONs),
 * checks cohort referential integrity, negative-control calibration availability, time-at-risk bounds,
 * and minimum cell-count privacy governance floors, and exports governed JSON + reproducible R runner.
 */
export function runStrategusStudio(bundle, params = {}) {
  const rawFloor = Number(params.governanceMinCellCount ?? 5);
  const governanceMinCellCount = Number.isFinite(rawFloor) ? Math.max(0, Math.min(1000, Math.floor(rawFloor))) : 5;
  const enforceGovernanceFloor = params.enforceGovernanceFloor !== false;
  const requireNegativeControls = params.requireNegativeControls !== false;
  const moduleFilter = String(params.moduleFilter ?? 'all').trim();

  const jsonArtifacts = bundle.jsonArtifacts ?? [];
  if (!jsonArtifacts.length) {
    throw new Error('Load an OHDSI Strategus AnalysisSpecification JSON or ATLAS Circe Cohort Definition JSON.');
  }

  // Locate Strategus spec JSON or wrap Circe cohort JSON(s)
  let sourceSpec = null;
  let mode = 'strategus-import';
  for (const art of jsonArtifacts) {
    if (art.data && (Array.isArray(art.data.moduleSpecifications) || Array.isArray(art.data.sharedResources))) {
      sourceSpec = structuredClone(art.data);
      break;
    }
  }
  if (!sourceSpec) {
    const circeArts = jsonArtifacts.filter(art => art.data && (art.data.PrimaryCriteria || art.data.ConceptSets || art.data.expression));
    if (!circeArts.length) {
      throw new Error('Unrecognized JSON format. Provide a Strategus AnalysisSpecification JSON (with moduleSpecifications) or ATLAS Circe Cohort JSON.');
    }
    sourceSpec = buildStrategusFromCirce(circeArts, governanceMinCellCount);
    mode = 'circe-composed';
  }

  const strategusVersion = stripControlChars(sourceSpec.strategusVersion ?? '1.6.0', '').trim() || '1.6.0';
  const sharedResources = Array.isArray(sourceSpec.sharedResources) ? sourceSpec.sharedResources : [];

  // Extract defined cohorts & subset-derived cohort IDs + negative controls
  const definedCohortIds = new Set();
  const duplicateCohortIds = new Set();
  const cohortList = [];
  let negativeControlCount = 0;
  let invalidCirceCount = 0;

  for (const res of sharedResources) {
    if (Array.isArray(res?.cohortDefinitions)) {
      for (const cd of res.cohortDefinitions) {
        const cid = Number(cd?.cohortId);
        if (Number.isInteger(cid)) {
          if (definedCohortIds.has(cid)) duplicateCohortIds.add(cid);
          definedCohortIds.add(cid);
          let circeValid = true;
          let conceptSetCount = 0;
          if (typeof cd.cohortDefinition === 'string' && cd.cohortDefinition.trim()) {
            try {
              const parsed = JSON.parse(cd.cohortDefinition);
              conceptSetCount = Array.isArray(parsed?.ConceptSets) ? parsed.ConceptSets.length : 0;
            } catch {
              circeValid = false;
              invalidCirceCount += 1;
            }
          }
          cohortList.push({
            cohortId: cid,
            cohortName: stripControlChars(cd.cohortName ?? `Cohort ${cid}`, ' ').trim(),
            circeValid,
            conceptSetCount,
          });
        }
      }
    }
    if (Array.isArray(res?.cohortSubsets)) {
      for (const sub of res.cohortSubsets) {
        const sid = Number(sub?.cohortId ?? sub?.subsetCohortId);
        if (Number.isInteger(sid)) definedCohortIds.add(sid);
      }
    }
    const ncArrays = [
      Array.isArray(res?.negativeControlOutcomes) ? res.negativeControlOutcomes : null,
      Array.isArray(res?.negativeControlOutcomes?.negativeControlOutcomeCohortSet)
        ? res.negativeControlOutcomes.negativeControlOutcomeCohortSet
        : null,
      Array.isArray(res?.negativeControlOutcomeCohortSet) ? res.negativeControlOutcomeCohortSet : null,
    ].filter(Boolean);
    for (const ncList of ncArrays) {
      negativeControlCount += ncList.length;
      for (const nc of ncList) {
        const ncid = Number(nc?.cohortId);
        if (Number.isInteger(ncid)) definedCohortIds.add(ncid);
      }
    }
  }

  // Also capture subset target IDs synthesized by CohortGenerator subset definitions (targetId * 1000 + subsetId)
  const subsetOutputIds = new Set();
  for (const res of sharedResources) {
    if (Array.isArray(res?.cohortSubsets)) {
      for (const sub of res.cohortSubsets) {
        const targetIds = Array.isArray(sub?.targetCohortIds) ? sub.targetCohortIds : [];
        const defId = Number(sub?.definitionId ?? 1);
        for (const tid of targetIds) {
          const n = Number(tid);
          if (Number.isInteger(n) && Number.isInteger(defId)) {
            subsetOutputIds.add(n * 1000 + defId);
          }
        }
      }
    }
  }
  const allValidCohortIds = new Set([...definedCohortIds, ...subsetOutputIds]);

  const rawModules = Array.isArray(sourceSpec.moduleSpecifications) ? sourceSpec.moduleSpecifications : [];
  const filteredModules = moduleFilter === 'all'
    ? rawModules
    : rawModules.filter(m => String(m?.module ?? '') === moduleFilter);

  if (moduleFilter !== 'all') {
    sourceSpec.moduleSpecifications = filteredModules;
  }

  const seenModules = new Set();
  const auditRows = [];
  const chartItems = [];
  let modulesPass = 0;
  let modulesWarn = 0;
  let modulesFail = 0;
  let totalFloorsPatched = 0;
  let danglingRefsTotal = 0;

  // Shared-resource audit row first
  const sharedFindings = [];
  if (!cohortList.length) sharedFindings.push('No cohortDefinitions defined in sharedResources');
  if (duplicateCohortIds.size) sharedFindings.push(`Duplicate cohortId(s): ${[...duplicateCohortIds].join(', ')}`);
  if (invalidCirceCount > 0) sharedFindings.push(`${invalidCirceCount} cohortDefinition(s) contain malformed Circe JSON`);
  const sharedStatus = (!cohortList.length || duplicateCohortIds.size || invalidCirceCount > 0) ? 'FAIL' : 'PASS';
  if (sharedStatus === 'PASS') modulesPass += 1;
  else modulesFail += 1;

  auditRows.push([
    'SharedResources',
    sharedStatus,
    String(cohortList.length),
    String(negativeControlCount),
    '—',
    sharedFindings.length ? sharedFindings.join('; ') : `${cohortList.length} cohort(s) and ${negativeControlCount} negative control(s) validated`,
  ]);

  for (const mod of filteredModules) {
    const modName = stripControlChars(mod?.module ?? 'UnknownModule', ' ').trim() || 'UnknownModule';
    const settings = mod?.settings ?? {};
    const errors = [];
    const warnings = [];

    if (seenModules.has(modName)) {
      warnings.push('Duplicate module specification entry');
    }
    seenModules.add(modName);

    if (!KNOWN_STRATEGUS_MODULES.includes(modName)) {
      warnings.push('Custom/unrecognized Strategus module name');
    }

    const refs = new Set();
    const floors = [];
    const tarIssues = [];
    collectCohortRefsAndFloors(settings, refs, floors, tarIssues);

    // Check dangling cohort IDs against all defined cohorts, subset outputs, and negative controls
    const dangling = [];
    for (const refId of refs) {
      if (!allValidCohortIds.has(refId)) {
        dangling.push(refId);
      }
    }
    if (dangling.length) {
      danglingRefsTotal += dangling.length;
      errors.push(`Unresolved cohort ID(s): ${dangling.join(', ')}`);
    }

    for (const issue of tarIssues) errors.push(issue);

    // Check negative-control calibration requirement for causal estimation modules
    if (
      requireNegativeControls
      && (modName === 'CohortMethodModule' || modName === 'SelfControlledCaseSeriesModule')
      && negativeControlCount === 0
    ) {
      warnings.push('Empirical calibration recommended: 0 negative control outcomes configured');
    }

    // Check & optionally enforce privacy floor ONLY on module-declared floor keys (never inject unknown keys that break Strategus do.call)
    const numericFloors = floors.map(f => f.value).filter(v => v !== null);
    const hasNullOrMissingFloor = floors.some(f => f.value === null);
    const minObservedFloor = numericFloors.length ? Math.min(...numericFloors) : null;
    let patchedHere = 0;
    if (enforceGovernanceFloor && governanceMinCellCount > 0 && floors.length > 0) {
      patchedHere = patchGovernanceFloor(settings, governanceMinCellCount);
      totalFloorsPatched += patchedHere;
    } else if (!enforceGovernanceFloor && governanceMinCellCount > 0) {
      if (hasNullOrMissingFloor) {
        warnings.push(`Null/invalid privacy floor field found (governance requires >= ${governanceMinCellCount})`);
      } else if (minObservedFloor !== null && minObservedFloor < governanceMinCellCount) {
        warnings.push(`Observed floor (${minObservedFloor}) below governance threshold (${governanceMinCellCount})`);
      }
    }

    const postFloors = [];
    collectCohortRefsAndFloors(settings, new Set(), postFloors, []);
    const postNums = postFloors.map(f => f.value).filter(v => v !== null);
    const effectiveFloor = postNums.length
      ? String(Math.min(...postNums))
      : `exec (${governanceMinCellCount})`;

    let status = 'PASS';
    if (errors.length) {
      status = 'FAIL';
      modulesFail += 1;
    } else if (warnings.length) {
      status = 'WARNING';
      modulesWarn += 1;
    } else {
      modulesPass += 1;
    }

    const detailNotes = [
      ...errors.map(e => `ERROR: ${e}`),
      ...warnings.map(w => `WARN: ${w}`),
    ];
    if (patchedHere > 0) {
      detailNotes.push(`Governance floor patched to >=${governanceMinCellCount} (${patchedHere} field(s))`);
    }
    if (!detailNotes.length) {
      detailNotes.push('Passed all deterministic cohort, TAR, and privacy governance checks');
    }

    auditRows.push([
      modName,
      status,
      String(refs.size),
      modName === 'CohortMethodModule' || modName === 'SelfControlledCaseSeriesModule' ? String(negativeControlCount) : '—',
      effectiveFloor !== null ? String(effectiveFloor) : '—',
      detailNotes.join('; '),
    ]);

    chartItems.push({
      label: modName.replace(/Module$/, ''),
      value: status === 'PASS' ? 100 : (status === 'WARNING' ? 60 : 20),
    });
  }

  const overallStatus = modulesFail > 0 ? 'FAIL' : (modulesWarn > 0 ? 'WARNING' : 'PASS');
  const primaryName = bundle.fileNames?.[0] ?? jsonArtifacts[0]?.name ?? 'omop';
  const dotIdx = primaryName.lastIndexOf('.');
  const baseName = dotIdx >= 0 && dotIdx < primaryName.length - 1 ? primaryName.slice(0, dotIdx) : primaryName;
  const specStem = safeFileStem(baseName, 'omop');
  const specFilename = `${specStem}_omop-strategus-studio_governed_strategus.json`;

  const rScript = [
    '# Reproducible OHDSI Strategus Execution Script',
    `# Generated locally by SciGet Strategus Studio (Strategus v${safeRString(strategusVersion, '1.6.0')})`,
    `# Governance status: ${overallStatus} | minCellCount floor: ${governanceMinCellCount}`,
    '',
    'library(Strategus)',
    'library(DatabaseConnector)',
    '',
    `analysisSpecifications <- ParallelLogger::loadSettingsFromJson("${safeRString(specFilename)}")`,
    '',
    'connectionDetails <- DatabaseConnector::createConnectionDetails(',
    '  dbms = Sys.getenv("CDM_DBMS", "postgresql"),',
    '  server = Sys.getenv("CDM_SERVER"),',
    '  user = Sys.getenv("CDM_USER"),',
    '  password = Sys.getenv("CDM_PASSWORD"),',
    '  port = as.integer(Sys.getenv("CDM_PORT", "5432"))',
    ')',
    '',
    'executionSettings <- Strategus::createCdmExecutionSettings(',
    '  workDatabaseSchema = Sys.getenv("WORK_SCHEMA", "work"),',
    '  cdmDatabaseSchema = Sys.getenv("CDM_SCHEMA", "cdm"),',
    '  cohortTableNames = CohortGenerator::getCohortTableNames(cohortTable = "strategus_cohort"),',
    '  workFolder = file.path(getwd(), "strategus_work"),',
    '  resultsFolder = file.path(getwd(), "strategus_results"),',
    `  minCellCount = ${governanceMinCellCount}`,
    ')',
    '',
    'Strategus::execute(',
    '  analysisSpecifications = analysisSpecifications,',
    '  executionSettings = executionSettings,',
    '  connectionDetails = connectionDetails',
    ')',
    '',
  ].join('\n');

  const headers = ['module', 'governance_status', 'cohort_refs', 'negative_controls', 'effective_min_cell', 'findings'];

  return {
    headers,
    rows: auditRows,
    count: auditRows.length,
    csv: toCsv(headers, auditRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(headers, auditRows, { spreadsheetSafe: false }),
    strategusJson: `${JSON.stringify(sourceSpec, null, 2)}\n`,
    specFilename,
    rScript,
    stats: {
      'Governance Verdict': overallStatus,
      'Strategus Version': `v${strategusVersion}`,
      'Modules Audited': filteredModules.length,
      'Cohorts / Neg. Controls': `${cohortList.length} / ${negativeControlCount}`,
      'Dangling Cohort Refs': danglingRefsTotal,
      'Floors Enforced': totalFloorsPatched,
    },
    details: {
      mode,
      strategusVersion,
      overallStatus,
      modulesAudited: filteredModules.length,
      modulesPass,
      modulesWarn,
      modulesFail,
      cohortCount: cohortList.length,
      negativeControlCount,
      danglingRefsTotal,
      governanceMinCellCount,
      totalFloorsPatched,
      specFilename,
      cohorts: cohortList,
    },
    plot: chartItems.length
      ? {
          kind: 'hbar',
          title: 'OHDSI Strategus module governance readiness (100=Pass, 60=Warn, 20=Fail)',
          xLabel: 'Readiness score',
          items: chartItems,
        }
      : null,
    note: `Validated OHDSI Strategus v${strategusVersion} specification (${mode}): ${filteredModules.length} module(s), ${cohortList.length} cohort definition(s), ${negativeControlCount} negative control outcome(s). Verdict: ${overallStatus} (${modulesPass} pass, ${modulesWarn} warn, ${modulesFail} fail; ${totalFloorsPatched} privacy floor field(s) enforced at >=${governanceMinCellCount}).`,
  };
}
