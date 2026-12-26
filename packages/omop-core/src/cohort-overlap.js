/**
 * OMOP Cohort Overlap & Attrition Comparator
 *
 * Compares 2 to 6 cohorts simultaneously from multi-cohort `cohort.csv` tables
 * or OMOP concept-ID specifications across clinical domains. Computes exact
 * exclusive UpSet intersections, pairwise Jaccard & Szymkiewicz-Simpson overlap
 * matrices, baseline demographics, and observation-period attrition, with exact
 * RREF linear-constraint verification so no suppressed small intersection can be
 * recovered by subtracting totals or pairwise overlaps.
 */

import { tableAccessor } from './loader.js';
import { formatMissingConceptAncestorWarning, getConceptAncestorStatus } from './cohort.js';
import {
  daysBetween,
  isSuppressedCount,
  normalizeId,
  parseIsoDate,
  toCsv,
} from './privacy.js';

const MAX_COHORTS = 6;

const DOMAIN_TABLES = [
  { table: 'condition_occurrence', conceptCol: 'condition_concept_id', dateCol: 'condition_start_date' },
  { table: 'drug_exposure', conceptCol: 'drug_concept_id', dateCol: 'drug_exposure_start_date' },
  { table: 'procedure_occurrence', conceptCol: 'procedure_concept_id', dateCol: 'procedure_date' },
  { table: 'measurement', conceptCol: 'measurement_concept_id', dateCol: 'measurement_date' },
  { table: 'observation', conceptCol: 'observation_concept_id', dateCol: 'observation_date' },
  { table: 'visit_occurrence', conceptCol: 'visit_concept_id', dateCol: 'visit_start_date' },
  { table: 'device_exposure', conceptCol: 'device_concept_id', dateCol: 'device_exposure_start_date' },
];

function buildConceptNames(tables) {
  const names = new Map();
  const invalid = new Set();
  const cAcc = tableAccessor(tables.concept);
  if (!cAcc) return { names, invalid };
  const iId = cAcc.index('concept_id');
  const iName = cAcc.index('concept_name');
  const iInv = cAcc.index('invalid_reason');
  for (const r of cAcc.rows) {
    const id = iId >= 0 ? normalizeId(r[iId]) : null;
    if (!id) continue;
    if (iName >= 0 && r[iName]) names.set(id, String(r[iName]));
    const inv = iInv >= 0 ? String(r[iInv] ?? '').trim() : '';
    if (inv) invalid.add(id);
  }
  return { names, invalid };
}

function buildAncestorMap(tables, invalidConcepts) {
  const map = new Map();
  const aAcc = tableAccessor(tables.concept_ancestor);
  if (!aAcc) return map;
  const iAnc = aAcc.index('ancestor_concept_id');
  const iDes = aAcc.index('descendant_concept_id');
  for (const r of aAcc.rows) {
    const anc = iAnc >= 0 ? normalizeId(r[iAnc]) : null;
    const des = iDes >= 0 ? normalizeId(r[iDes]) : null;
    if (!anc || !des) continue;
    if (invalidConcepts.has(des)) continue;
    let set = map.get(anc);
    if (!set) {
      set = new Set();
      map.set(anc, set);
    }
    set.add(des);
  }
  return map;
}

function expandConceptIds(seedIds, ancestorMap, includeDescendants) {
  const out = new Set();
  for (const raw of seedIds) {
    const id = normalizeId(raw);
    if (!id || id === '0') continue;
    out.add(id);
    if (includeDescendants) {
      const desc = ancestorMap.get(id);
      if (desc) {
        for (const d of desc) out.add(d);
      }
    }
  }
  return out;
}

function parseCohortSpecs(specText, conceptNames) {
  const raw = String(specText ?? '').trim();
  if (!raw) return [];
  const segments = raw.split(/[;\n]+/).map(s => s.trim()).filter(Boolean);
  const specs = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const eqIdx = seg.indexOf('=');
    let name = '';
    let idPart = seg;
    if (eqIdx > 0) {
      name = seg.slice(0, eqIdx).trim();
      idPart = seg.slice(eqIdx + 1).trim();
    }
    const ids = idPart
      .split(/[,\s|+]+/)
      .map(s => normalizeId(s))
      .filter(s => s && /^\d+$/.test(s) && s !== '0');
    if (ids.length === 0) continue;
    if (!name) {
      const firstLabel = conceptNames.get(ids[0]);
      name = ids.length === 1
        ? (firstLabel ? `${firstLabel} (${ids[0]})` : `Concept ${ids[0]}`)
        : `Cohort ${specs.length + 1} (${ids.join(',')})`;
    }
    specs.push({ id: `spec_${specs.length + 1}`, name, seedIds: ids });
  }
  return specs;
}

function autoSelectSpecs(tables, conceptNames) {
  // Prefer top distinct concepts across condition_occurrence and drug_exposure
  const counts = new Map();
  for (const src of [
    { table: 'drug_exposure', col: 'drug_concept_id' },
    { table: 'condition_occurrence', col: 'condition_concept_id' },
    { table: 'procedure_occurrence', col: 'procedure_concept_id' },
  ]) {
    const acc = tableAccessor(tables[src.table]);
    if (!acc || acc.rows.length === 0) continue;
    const iCol = acc.index(src.col);
    const iPid = acc.index('person_id');
    if (iCol < 0 || iPid < 0) continue;
    const byConcept = new Map();
    for (const r of acc.rows) {
      const cid = normalizeId(r[iCol]);
      const pid = normalizeId(r[iPid]);
      if (!cid || cid === '0' || !pid) continue;
      let set = byConcept.get(cid);
      if (!set) {
        set = new Set();
        byConcept.set(cid, set);
      }
      set.add(pid);
    }
    for (const [cid, set] of byConcept.entries()) {
      const existing = counts.get(cid);
      if (!existing || set.size > existing.persons) {
        counts.set(cid, { cid, persons: set.size, table: src.table });
      }
    }
  }

  const sorted = [...counts.values()].sort((a, b) => b.persons - a.persons);
  // Pick up to 3 concepts: prefer non-100%-universal ones if enough exist so overlap is informative
  const maxPersons = sorted[0]?.persons ?? 0;
  const nonUniversal = sorted.filter(x => x.persons < maxPersons * 0.95 && x.persons >= 5);
  const pool = nonUniversal.length >= 3 ? nonUniversal : sorted;
  const picked = pool.slice(0, 3);
  return picked.map((p, idx) => ({
    id: `auto_${idx + 1}`,
    name: conceptNames.get(p.cid) ?? `Concept ${p.cid}`,
    seedIds: [p.cid],
  }));
}

function loadObservationPeriods(tables) {
  const obsMap = new Map();
  const oAcc = tableAccessor(tables.observation_period);
  if (!oAcc || oAcc.rows.length === 0) return { obsMap, hasObsTable: false };
  const iPid = oAcc.index('person_id');
  const iStart = oAcc.index('observation_period_start_date');
  const iEnd = oAcc.index('observation_period_end_date');
  if (iPid < 0 || iStart < 0 || iEnd < 0) return { obsMap, hasObsTable: false };

  for (const r of oAcc.rows) {
    const pid = normalizeId(r[iPid]);
    const lo = parseIsoDate(r[iStart]);
    const hi = parseIsoDate(r[iEnd]);
    if (!pid || lo === null || hi === null || hi < lo) continue;
    let list = obsMap.get(pid);
    if (!list) {
      list = [];
      obsMap.set(pid, list);
    }
    list.push([lo, hi]);
  }
  for (const list of obsMap.values()) {
    list.sort((a, b) => a[0] - b[0]);
  }
  return { obsMap, hasObsTable: true };
}

function findContainingObsPeriod(obsMap, pid, dateMs) {
  const spans = obsMap.get(pid);
  if (!spans) return null;
  for (const [lo, hi] of spans) {
    if (dateMs >= lo && dateMs <= hi) return [lo, hi];
  }
  return null;
}

function loadDemographics(tables) {
  const demo = new Map();
  const pAcc = tableAccessor(tables.person);
  if (!pAcc) return demo;
  const iPid = pAcc.index('person_id');
  const iYob = pAcc.index('year_of_birth');
  const iGen = pAcc.index('gender_concept_id');
  for (const r of pAcc.rows) {
    const pid = iPid >= 0 ? normalizeId(r[iPid]) : null;
    if (!pid) continue;
    const yob = iYob >= 0 ? Number(r[iYob]) : NaN;
    const gen = iGen >= 0 ? normalizeId(r[iGen]) : null;
    demo.set(pid, {
      yob: Number.isFinite(yob) && yob >= 1850 && yob <= 2100 ? yob : null,
      isFemale: gen === '8532',
      isMale: gen === '8507',
    });
  }
  return demo;
}

function median(values) {
  if (!values.length) return null;
  const s = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Exact Two-Phase Simplex LP solver (with Bland's anti-cycling rule) over
 * A y = b', y >= 0. Returns { status: 'optimal'|'unbounded'|'infeasible'|'limit', value }.
 */
function simplexMaximize(tableauIn, basisIn, cVec, maxIter = 2500) {
  const m = basisIn.length;
  const nTotal = tableauIn[0].length - 1;
  const T = tableauIn.map(row => row.slice());
  const basis = basisIn.slice();
  const EPS = 1e-9;

  // Build reduced-cost row: obj = c^T x -> r_j = c_j - c_B^T A_j
  const obj = new Array(nTotal + 1).fill(0);
  for (let j = 0; j < nTotal; j += 1) obj[j] = cVec[j] ?? 0;
  for (let i = 0; i < m; i += 1) {
    const cb = cVec[basis[i]] ?? 0;
    if (Math.abs(cb) < EPS) continue;
    for (let j = 0; j <= nTotal; j += 1) {
      obj[j] -= cb * T[i][j];
    }
  }
  // obj[nTotal] holds -(current objective value)

  for (let iter = 0; iter < maxIter; iter += 1) {
    // Bland's rule: first non-basic variable with positive reduced cost
    let enter = -1;
    for (let j = 0; j < nTotal; j += 1) {
      if (obj[j] > EPS) {
        enter = j;
        break;
      }
    }
    if (enter < 0) {
      return { status: 'optimal', value: -obj[nTotal], T, basis };
    }

    let leave = -1;
    let bestRatio = Infinity;
    for (let i = 0; i < m; i += 1) {
      const a = T[i][enter];
      if (a > EPS) {
        const ratio = T[i][nTotal] / a;
        if (
          ratio < bestRatio - EPS
          || (Math.abs(ratio - bestRatio) <= EPS && (leave < 0 || basis[i] < basis[leave]))
        ) {
          bestRatio = ratio;
          leave = i;
        }
      }
    }
    if (leave < 0) {
      return { status: 'unbounded', value: Infinity, T, basis };
    }

    // Pivot on (leave, enter)
    const piv = T[leave][enter];
    for (let j = 0; j <= nTotal; j += 1) T[leave][j] /= piv;
    for (let i = 0; i < m; i += 1) {
      if (i === leave) continue;
      const f = T[i][enter];
      if (Math.abs(f) < EPS) continue;
      for (let j = 0; j <= nTotal; j += 1) T[i][j] -= f * T[leave][j];
    }
    const fo = obj[enter];
    if (Math.abs(fo) > EPS) {
      for (let j = 0; j <= nTotal; j += 1) obj[j] -= fo * T[leave][j];
    }
    basis[leave] = enter;
  }
  return { status: 'limit', value: NaN, T, basis };
}

/**
 * Verify via exact Linear Programming that under the published equality system
 * A x = b with x >= 1 (strictly tighter than x >= 0, so protecting x >= 1
 * simultaneously protects both x >= 1 and x >= 0 attackers), EVERY suppressed
 * variable x_j has LP upper bound >= minCellCount and non-zero feasible width >= 1.
 */
function equationsLeakAnyHidden(equations, nVars, minCellCount) {
  if (nVars === 0 || equations.length === 0) return false;
  const EPS = 1e-8;

  // Shift y = x - 1 >= 0 -> A y = b - A * 1
  const shifted = [];
  for (const eq of equations) {
    let rowSum = 0;
    for (let j = 0; j < nVars; j += 1) rowSum += eq.coeffs[j];
    const rhs = eq.rhs - rowSum;
    shifted.push([...eq.coeffs, rhs]);
  }

  // Extract linearly independent rows via Gaussian elimination
  const indep = [];
  const cols = nVars + 1;
  const work = shifted.map(r => r.slice());
  let lead = 0;
  for (let r = 0; r < work.length && lead < nVars; r += 1) {
    let pivot = r;
    for (let i = r; i < work.length; i += 1) {
      if (Math.abs(work[i][lead]) > Math.abs(work[pivot][lead])) pivot = i;
    }
    if (Math.abs(work[pivot][lead]) < EPS) {
      lead += 1;
      r -= 1;
      continue;
    }
    if (pivot !== r) {
      const tmp = work[r];
      work[r] = work[pivot];
      work[pivot] = tmp;
    }
    const lv = work[r][lead];
    for (let j = 0; j < cols; j += 1) work[r][j] /= lv;
    for (let i = 0; i < work.length; i += 1) {
      if (i === r) continue;
      const factor = work[i][lead];
      if (Math.abs(factor) < EPS) continue;
      for (let j = 0; j < cols; j += 1) work[i][j] -= factor * work[r][j];
    }
    indep.push(work[r].slice());
    lead += 1;
  }

  const m = indep.length;
  if (m === 0) return false;
  // If rank == nVars, every variable is uniquely determined!
  if (m >= nVars) return true;

  // Phase 1: build tableau [A | I_m | b'] with b' >= 0
  const phase1T = [];
  const phase1Basis = [];
  for (let i = 0; i < m; i += 1) {
    const row = new Array(nVars + m + 1).fill(0);
    const sign = indep[i][nVars] < 0 ? -1 : 1;
    for (let j = 0; j < nVars; j += 1) row[j] = sign * indep[i][j];
    row[nVars + i] = 1;
    row[nVars + m] = Math.max(0, sign * indep[i][nVars]);
    phase1T.push(row);
    phase1Basis.push(nVars + i);
  }
  const cPhase1 = new Array(nVars + m).fill(0);
  for (let i = 0; i < m; i += 1) cPhase1[nVars + i] = -1;

  const p1 = simplexMaximize(phase1T, phase1Basis, cPhase1, 3000);
  if (p1.status !== 'optimal' || p1.value < -1e-6) {
    return true; // Fail closed on any numerical issue
  }

  // Eliminate any artificial variables still sitting in the basis at value 0
  const baseT = [];
  const baseBasis = [];
  const T1 = p1.T;
  const b1 = p1.basis;
  for (let i = 0; i < m; i += 1) {
    if (b1[i] >= nVars) {
      let swapCol = -1;
      for (let j = 0; j < nVars; j += 1) {
        if (Math.abs(T1[i][j]) > EPS) {
          swapCol = j;
          break;
        }
      }
      if (swapCol < 0) continue; // Redundant zero row
      const piv = T1[i][swapCol];
      for (let j = 0; j <= nVars + m; j += 1) T1[i][j] /= piv;
      for (let r2 = 0; r2 < m; r2 += 1) {
        if (r2 === i) continue;
        const f = T1[r2][swapCol];
        if (Math.abs(f) < EPS) continue;
        for (let j = 0; j <= nVars + m; j += 1) T1[r2][j] -= f * T1[i][j];
      }
      b1[i] = swapCol;
    }
    const cleanRow = T1[i].slice(0, nVars);
    cleanRow.push(Math.max(0, T1[i][nVars + m]));
    baseT.push(cleanRow);
    baseBasis.push(b1[i]);
  }

  if (baseT.length === 0) return false;

  // Phase 2: maximize and minimize each y_j = x_j - 1
  for (let j = 0; j < nVars; j += 1) {
    const cMax = new Array(nVars).fill(0);
    cMax[j] = 1;
    const resMax = simplexMaximize(baseT, baseBasis, cMax, 2500);
    if (resMax.status === 'limit' || resMax.status === 'infeasible') return true;
    const maxX = resMax.status === 'unbounded' ? Infinity : 1 + resMax.value;
    if (maxX < minCellCount - 1e-6) return true;

    const cMin = new Array(nVars).fill(0);
    cMin[j] = -1;
    const resMin = simplexMaximize(baseT, baseBasis, cMin, 2500);
    if (resMin.status === 'limit' || resMin.status === 'infeasible') return true;
    const minX = 1 - resMin.value;
    if (maxX - minX < 1 - 1e-6) return true;
  }
  return false;
}

export function runCohortOverlap(dataset, params = {}) {
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));
  const includeDescendants = params.includeDescendants !== false && params.includeDescendants !== 'false';
  const requireObs = params.requireObservationPeriod !== false && params.requireObservationPeriod !== 'false';
  const cohortSpecsText = String(params.cohortSpecs ?? '').trim();
  const modePref = String(params.sourceMode ?? 'auto').trim().toLowerCase();

  const tables = dataset.tables ?? {};
  const { names: conceptNames, invalid: invalidConcepts } = buildConceptNames(tables);
  const { obsMap, hasObsTable } = loadObservationPeriods(tables);
  const demo = loadDemographics(tables);

  let cohorts = [];
  let resolvedMode = '';
  const warnings = [];
  let omittedCohorts = [];

  const cohortAcc = tableAccessor(tables.cohort);
  const hasMultiCohortTable = (() => {
    if (!cohortAcc || cohortAcc.rows.length === 0) return false;
    const iDef = cohortAcc.index('cohort_definition_id');
    const iSub = cohortAcc.index('subject_id');
    if (iDef < 0 || iSub < 0) return false;
    const ids = new Set();
    for (const r of cohortAcc.rows) {
      const id = normalizeId(r[iDef]);
      if (id) ids.add(id);
      if (ids.size >= 2) return true;
    }
    return false;
  })();

  const useCohortTable = (modePref === 'cohort_table')
    || (modePref === 'auto' && !cohortSpecsText && hasMultiCohortTable);

  if (useCohortTable) {
    if (!cohortAcc || cohortAcc.rows.length === 0) {
      throw new Error('Cohort table mode selected, but no `cohort` table was loaded.');
    }
    const defNames = new Map();
    const cdAcc = tableAccessor(tables.cohort_definition);
    if (cdAcc) {
      const iId = cdAcc.index('cohort_definition_id');
      const iName = cdAcc.index('cohort_definition_name');
      for (const r of cdAcc.rows) {
        const id = iId >= 0 ? normalizeId(r[iId]) : null;
        if (id && iName >= 0 && r[iName]) defNames.set(id, String(r[iName]));
      }
    }
    const iDef = cohortAcc.index('cohort_definition_id');
    const iSub = cohortAcc.index('subject_id');
    const iStart = cohortAcc.index('cohort_start_date');
    const iEnd = cohortAcc.index('cohort_end_date');

    const byDef = new Map();
    for (const r of cohortAcc.rows) {
      const defId = iDef >= 0 ? normalizeId(r[iDef]) : null;
      const pid = iSub >= 0 ? normalizeId(r[iSub]) : null;
      if (!defId || !pid) continue;
      let entry = byDef.get(defId);
      if (!entry) {
        entry = {
          id: defId,
          name: defNames.get(defId) ?? `Cohort ${defId}`,
          rawEvents: 0,
          rawPersons: new Set(),
          persons: new Map(), // pid -> { indexMs, endMs }
        };
        byDef.set(defId, entry);
      }
      entry.rawEvents += 1;
      entry.rawPersons.add(pid);
      const startMs = iStart >= 0 ? parseIsoDate(r[iStart]) : null;
      const endMs = iEnd >= 0 ? parseIsoDate(r[iEnd]) : startMs;
      if (requireObs && hasObsTable && startMs !== null) {
        if (!findContainingObsPeriod(obsMap, pid, startMs)) continue;
      }
      const prev = entry.persons.get(pid);
      if (!prev || (startMs !== null && (prev.indexMs === null || startMs < prev.indexMs))) {
        entry.persons.set(pid, { indexMs: startMs, endMs });
      }
    }

    const sortedCohorts = [...byDef.values()]
      .sort((a, b) => b.persons.size - a.persons.size);
    if (sortedCohorts.length > MAX_COHORTS) {
      omittedCohorts = sortedCohorts.slice(MAX_COHORTS).map(c => c.name);
      warnings.push(
        `Warning: only 2–${MAX_COHORTS} cohorts are supported; ${omittedCohorts.length} smaller cohort(s) from the cohort table were left out: ${omittedCohorts.join(', ')}.`,
      );
    }
    cohorts = sortedCohorts.slice(0, MAX_COHORTS);
    resolvedMode = 'cohort_table';
  } else {
    const ancStatus = getConceptAncestorStatus(tables);
    if (includeDescendants && !ancStatus.available) {
      const warn = formatMissingConceptAncestorWarning(ancStatus);
      if (warn) warnings.push(warn);
    }
    const ancestorMap = includeDescendants ? buildAncestorMap(tables, invalidConcepts) : new Map();
    let specs = parseCohortSpecs(cohortSpecsText, conceptNames);
    if (specs.length === 0) {
      specs = autoSelectSpecs(tables, conceptNames);
    }
    if (specs.length > MAX_COHORTS) {
      omittedCohorts = specs.slice(MAX_COHORTS).map(s => s.name);
      warnings.push(
        `Warning: only 2–${MAX_COHORTS} cohorts are supported; ${omittedCohorts.length} cohort(s) after the ${MAX_COHORTS}th were left out: ${omittedCohorts.join(', ')}.`,
      );
      specs = specs.slice(0, MAX_COHORTS);
    }
    if (specs.length < 2) {
      throw new Error('Provide at least 2 cohorts (via `cohort.csv` or Cohort definitions like `Celecoxib=1118084; Diclofenac=1124300; GI Bleed=192671`).');
    }

    cohorts = specs.map(spec => ({
      id: spec.id,
      name: spec.name,
      seedIds: spec.seedIds,
      expandedIds: expandConceptIds(spec.seedIds, ancestorMap, includeDescendants),
      rawEvents: 0,
      rawPersons: new Set(),
      persons: new Map(),
    }));

    // Build reverse lookup concept_id -> [cohort indices]
    const conceptToCohorts = new Map();
    cohorts.forEach((c, idx) => {
      for (const cid of c.expandedIds) {
        let list = conceptToCohorts.get(cid);
        if (!list) {
          list = [];
          conceptToCohorts.set(cid, list);
        }
        list.push(idx);
      }
    });

    for (const src of DOMAIN_TABLES) {
      const acc = tableAccessor(tables[src.table]);
      if (!acc || acc.rows.length === 0) continue;
      const iCid = acc.index(src.conceptCol);
      const iPid = acc.index('person_id');
      const iDate = acc.index(src.dateCol);
      if (iCid < 0 || iPid < 0) continue;

      for (const r of acc.rows) {
        const cid = normalizeId(r[iCid]);
        if (!cid) continue;
        const hits = conceptToCohorts.get(cid);
        if (!hits) continue;
        const pid = normalizeId(r[iPid]);
        if (!pid) continue;
        const dtMs = iDate >= 0 ? parseIsoDate(r[iDate]) : null;

        for (const idx of hits) {
          const cohort = cohorts[idx];
          cohort.rawEvents += 1;
          cohort.rawPersons.add(pid);
          if (requireObs && hasObsTable) {
            if (dtMs === null || !findContainingObsPeriod(obsMap, pid, dtMs)) continue;
          }
          const prev = cohort.persons.get(pid);
          if (!prev || (dtMs !== null && (prev.indexMs === null || dtMs < prev.indexMs))) {
            cohort.persons.set(pid, { indexMs: dtMs, endMs: dtMs });
          }
        }
      }
    }
    resolvedMode = cohortSpecsText ? 'concept_specs' : 'auto_concepts';
  }

  if (cohorts.length < 2) {
    throw new Error('At least 2 cohorts are required for overlap comparison.');
  }

  const k = cohorts.length;
  // Build union and exclusive UpSet bitmask buckets
  const personMask = new Map();
  cohorts.forEach((c, idx) => {
    const bit = 1 << idx;
    for (const pid of c.persons.keys()) {
      personMask.set(pid, (personMask.get(pid) ?? 0) | bit);
    }
  });

  const unionN = personMask.size;
  if (unionN === 0) {
    throw new Error('None of the specified cohorts matched any subjects in the loaded OMOP dataset.');
  }

  const bucketCounts = new Map();
  for (const mask of personMask.values()) {
    bucketCounts.set(mask, (bucketCounts.get(mask) ?? 0) + 1);
  }

  const posBuckets = [...bucketCounts.entries()]
    .map(([mask, count]) => ({
      mask,
      count,
      cohortIndices: cohorts.map((_, i) => i).filter(i => (mask & (1 << i)) !== 0),
    }))
    .sort((a, b) => b.count - a.count || a.mask - b.mask);

  // 1) Identify suppressed exclusive buckets and apply complementary protection
  const supMasks = new Set();
  if (minCellCount > 0) {
    for (const b of posBuckets) {
      if (isSuppressedCount(b.count, minCellCount)) {
        supMasks.add(b.mask);
      }
    }
    if (supMasks.size > 0) {
      const candidates = posBuckets
        .filter(b => !supMasks.has(b.mask))
        .sort((a, b) => a.count - b.count);
      let supSum = posBuckets.filter(b => supMasks.has(b.mask)).reduce((s, b) => s + b.count, 0);
      while (
        candidates.length > 0
        && (supMasks.size < 2 || supSum < minCellCount + supMasks.size - 1)
      ) {
        const next = candidates.shift();
        supMasks.add(next.mask);
        supSum += next.count;
      }
    }
  }

  const supList = posBuckets.filter(b => supMasks.has(b.mask));
  const visList = posBuckets.filter(b => !supMasks.has(b.mask));
  const otherSum = supList.reduce((s, b) => s + b.count, 0);
  const nVars = supList.length;

  // 2) Exact RREF linear-constraint admission for Union, per-cohort totals, and pairwise overlaps
  const admittedEqs = [];
  let publishUnion = true;
  let publishOther = true;

  if (nVars > 0) {
    const unionEq = {
      coeffs: new Array(nVars).fill(1),
      rhs: otherSum,
    };
    if (nVars < 2 || otherSum < minCellCount + nVars - 1 || equationsLeakAnyHidden([unionEq], nVars, minCellCount)) {
      publishUnion = false;
      publishOther = false;
    } else {
      admittedEqs.push(unionEq);
    }
  } else if (isSuppressedCount(unionN, minCellCount)) {
    publishUnion = false;
  }

  const cohortPublishTotal = cohorts.map((c, idx) => {
    const n = c.persons.size;
    if (isSuppressedCount(n, minCellCount)) return false;
    if (nVars === 0) return true;
    const coeffs = supList.map(b => ((b.mask & (1 << idx)) !== 0 ? 1 : 0));
    const touched = coeffs.reduce((s, v) => s + v, 0);
    if (touched === 0) return true;
    const rhs = supList.reduce((s, b, j) => s + (coeffs[j] ? b.count : 0), 0);
    if (touched < 2 || rhs < minCellCount + touched - 1) return false;
    const candidate = { coeffs, rhs };
    if (equationsLeakAnyHidden([...admittedEqs, candidate], nVars, minCellCount)) {
      return false;
    }
    admittedEqs.push(candidate);
    return true;
  });

  // Pairwise matrix with RREF admission check
  const pairwiseRows = [];
  for (let i = 0; i < k; i += 1) {
    for (let j = i + 1; j < k; j += 1) {
      const setA = cohorts[i].persons;
      const setB = cohorts[j].persons;
      let both = 0;
      for (const pid of setA.keys()) {
        if (setB.has(pid)) both += 1;
      }
      const onlyA = setA.size - both;
      const onlyB = setB.size - both;
      const pairUnion = both + onlyA + onlyB;

      let canPublishPair = !isSuppressedCount(both, minCellCount)
        && !isSuppressedCount(onlyA, minCellCount)
        && !isSuppressedCount(onlyB, minCellCount)
        && !isSuppressedCount(pairUnion, minCellCount);

      if (canPublishPair && nVars > 0) {
        const bitA = 1 << i;
        const bitB = 1 << j;
        const pairEqDefs = [
          supList.map(b => (((b.mask & bitA) && (b.mask & bitB)) ? 1 : 0)),
          supList.map(b => (((b.mask & bitA) && !(b.mask & bitB)) ? 1 : 0)),
          supList.map(b => ((!(b.mask & bitA) && (b.mask & bitB)) ? 1 : 0)),
        ];
        const newEqs = [];
        for (const coeffs of pairEqDefs) {
          const touched = coeffs.reduce((s, v) => s + v, 0);
          if (touched === 0) continue;
          const rhs = supList.reduce((s, b, idx2) => s + (coeffs[idx2] ? b.count : 0), 0);
          if (touched < 2 || rhs < minCellCount + touched - 1) {
            canPublishPair = false;
            break;
          }
          newEqs.push({ coeffs, rhs });
        }
        if (canPublishPair && newEqs.length > 0) {
          if (equationsLeakAnyHidden([...admittedEqs, ...newEqs], nVars, minCellCount)) {
            canPublishPair = false;
          } else {
            admittedEqs.push(...newEqs);
          }
        }
      }

      const jaccard = pairUnion > 0 ? (both / pairUnion) : 0;
      const minSide = Math.min(setA.size, setB.size);
      const overlapCoef = minSide > 0 ? (both / minSide) : 0;

      pairwiseRows.push({
        cohortA: cohorts[i].name,
        cohortB: cohorts[j].name,
        both,
        onlyA,
        onlyB,
        pairUnion,
        jaccard,
        overlapCoef,
        suppressed: !canPublishPair,
      });
    }
  }

  // Per-cohort attrition & baseline demographics (respecting cohortPublishTotal & attrition diff)
  const attritionRows = cohorts.map((c, idx) => {
    const canPub = cohortPublishTotal[idx];
    const finalN = c.persons.size;
    const rawN = c.rawPersons.size;
    const excludedN = rawN - finalN;
    const hideRaw = !canPub || isSuppressedCount(rawN, minCellCount) || isSuppressedCount(excludedN, minCellCount);

    let ageSum = 0;
    let ageN = 0;
    let femaleN = 0;
    let sexN = 0;
    const fuDays = [];

    for (const [pid, info] of c.persons.entries()) {
      const d = demo.get(pid);
      if (d) {
        if (d.yob !== null && info.indexMs !== null) {
          const yr = new Date(info.indexMs).getUTCFullYear();
          const age = yr - d.yob;
          if (age >= 0 && age <= 120) {
            ageSum += age;
            ageN += 1;
          }
        }
        if (d.isFemale || d.isMale) {
          sexN += 1;
          if (d.isFemale) femaleN += 1;
        }
      }
      if (info.indexMs !== null && hasObsTable) {
        const span = findContainingObsPeriod(obsMap, pid, info.indexMs);
        if (span) {
          fuDays.push(Math.max(0, daysBetween(info.indexMs, span[1])));
        }
      }
    }

    const femaleSup = !canPub || isSuppressedCount(femaleN, minCellCount) || isSuppressedCount(sexN - femaleN, minCellCount);
    const meanAge = canPub && ageN >= Math.max(1, minCellCount) ? (ageSum / ageN).toFixed(1) : (canPub && ageN === 0 ? '—' : '[suppressed]');
    const pctFemale = femaleSup ? (sexN === 0 && canPub ? '—' : '[suppressed]') : `${((femaleN / sexN) * 100).toFixed(1)}%`;
    const medFu = canPub && fuDays.length >= Math.max(1, minCellCount)
      ? Math.round(median(fuDays))
      : (canPub && fuDays.length === 0 ? '—' : '[suppressed]');

    return [
      c.name,
      hideRaw ? '[suppressed]' : c.rawEvents,
      hideRaw ? '[suppressed]' : rawN,
      canPub ? finalN : '[suppressed]',
      hideRaw ? '[suppressed]' : (rawN > 0 ? `${((finalN / rawN) * 100).toFixed(1)}%` : '0.0%'),
      meanAge,
      pctFemale,
      medFu,
    ];
  });

  // Build UpSet exclusive intersections table (suppressed buckets rolled up into single anonymous bucket)
  const upsetHeaders = ['exclusive_intersection', 'cohorts_in_set', 'persons', 'pct_of_union'];
  const upsetRows = [];
  const plotItems = [];

  for (const b of visList) {
    const label = b.cohortIndices.map(i => cohorts[i].name).join(' ∩ ');
    const pct = publishUnion && unionN > 0 ? `${((b.count / unionN) * 100).toFixed(1)}%` : '[suppressed]';
    upsetRows.push([label, b.cohortIndices.length, b.count, pct]);
    plotItems.push({
      label,
      value: b.count,
      displayValue: publishUnion ? `${b.count.toLocaleString('en-US')} (${pct})` : b.count.toLocaleString('en-US'),
    });
  }

  if (supList.length > 0) {
    const pct = publishOther && publishUnion && unionN > 0 ? `${((otherSum / unionN) * 100).toFixed(1)}%` : '[suppressed]';
    upsetRows.push([
      'Other / suppressed intersections',
      '—',
      publishOther ? otherSum : '[suppressed]',
      pct,
    ]);
    if (publishOther) {
      plotItems.push({
        label: 'Other / suppressed intersections',
        value: otherSum,
        displayValue: publishUnion ? `${otherSum.toLocaleString('en-US')} (${pct})` : otherSum.toLocaleString('en-US'),
      });
    }
  }

  const pairwiseHeaders = ['cohort_a', 'cohort_b', 'both', 'only_a', 'only_b', 'union', 'jaccard_index', 'overlap_coef'];
  const pairwiseCsvRows = pairwiseRows.map(p => [
    p.cohortA,
    p.cohortB,
    p.suppressed ? '[suppressed]' : p.both,
    p.suppressed ? '[suppressed]' : p.onlyA,
    p.suppressed ? '[suppressed]' : p.onlyB,
    p.suppressed ? '[suppressed]' : p.pairUnion,
    p.suppressed ? '[suppressed]' : p.jaccard.toFixed(3),
    p.suppressed ? '[suppressed]' : p.overlapCoef.toFixed(3),
  ]);

  const attritionHeaders = ['cohort_name', 'raw_events', 'raw_persons', 'final_persons', 'retention_pct', 'mean_age', 'pct_female', 'median_followup_days'];

  const visibleJaccard = pairwiseRows.filter(p => !p.suppressed).map(p => p.jaccard);
  const maxJaccard = visibleJaccard.length > 0 ? Math.max(...visibleJaccard).toFixed(3) : (pairwiseRows.length > 0 ? '[suppressed]' : '—');

  // All-cohort full intersection mask (avoid distinguishing 0 from suppressed when any bucket is rolled up)
  const allMask = (1 << k) - 1;
  const allBucket = posBuckets.find(b => b.mask === allMask);
  let allIntersectionDisplay = supList.length > 0 ? '[suppressed]' : '0';
  if (allBucket && !supMasks.has(allMask)) {
    allIntersectionDisplay = String(allBucket.count);
  }

  const stats = {
    'Cohorts Compared': k,
    'Union Subjects': publishUnion ? unionN : '[suppressed]',
    'All-Cohorts Overlap': allIntersectionDisplay,
    'Exclusive Regions': visList.length + (supList.length > 0 ? 1 : 0),
    'Max Pairwise Jaccard': maxJaccard,
    'Input Mode': resolvedMode === 'cohort_table' ? 'cohort table' : (resolvedMode === 'concept_specs' ? 'Concept specs' : 'Auto top concepts'),
  };

  const upsetCsv = toCsv(upsetHeaders, upsetRows, { spreadsheetSafe: true });
  const pairwiseCsv = toCsv(pairwiseHeaders, pairwiseCsvRows, { spreadsheetSafe: true });
  const attritionCsv = toCsv(attritionHeaders, attritionRows, { spreadsheetSafe: true });
  const summaryJson = JSON.stringify({
    mode: resolvedMode,
    minCellCount,
    cohorts: cohorts.map((c, idx) => ({
      name: c.name,
      finalPersons: cohortPublishTotal[idx] ? c.persons.size : '[suppressed]',
    })),
    unionSubjects: publishUnion ? unionN : '[suppressed]',
    suppressedRolledUp: supList.length > 0,
    pairwise: pairwiseRows.map(p => ({
      cohortA: p.cohortA,
      cohortB: p.cohortB,
      both: p.suppressed ? '[suppressed]' : p.both,
      jaccard: p.suppressed ? '[suppressed]' : Number(p.jaccard.toFixed(4)),
      overlapCoef: p.suppressed ? '[suppressed]' : Number(p.overlapCoef.toFixed(4)),
    })),
    warnings,
    omittedCohorts,
  }, null, 2);

  const note = `Compared ${k} cohorts (${cohorts.map(c => c.name).join(', ')}) across ${publishUnion ? unionN.toLocaleString('en-US') : '[suppressed]'} union subjects.${warnings.length ? ` ${warnings.join(' ')}` : ''}${supList.length > 0 ? ` Rare exclusive intersections rolled up under complementary small-cell protection (<${minCellCount}).` : ''} Pairwise Jaccard summary shown below; full UpSet, pairwise and cohort attrition CSVs are available in Downloads.`;

  return {
    headers: upsetHeaders,
    rows: upsetRows,
    count: upsetRows.length,
    csv: upsetCsv,
    transferCsv: toCsv(upsetHeaders, upsetRows, { spreadsheetSafe: false }),
    stats,
    plot: plotItems.length > 0
      ? {
        kind: 'hbar',
        title: `Exclusive Cohort Intersections (${k} cohorts)`,
        xLabel: 'Subjects',
        items: plotItems.slice(0, 20),
      }
      : null,
    note,
    artifacts: [
      {
        name: 'cohort_upset_intersections.csv',
        mime: 'text/csv',
        content: upsetCsv,
        label: 'UpSet exclusive intersections CSV',
      },
      {
        name: 'cohort_pairwise_overlap.csv',
        mime: 'text/csv',
        content: pairwiseCsv,
        label: 'Pairwise Jaccard & overlap CSV',
      },
      {
        name: 'cohort_attrition_summary.csv',
        mime: 'text/csv',
        content: attritionCsv,
        label: 'Cohort attrition & demographics CSV',
      },
      {
        name: 'cohort_overlap_summary.json',
        mime: 'application/json',
        content: summaryJson,
        label: 'Overlap summary JSON',
      },
    ],
    details: {
      cohortsCount: k,
      unionSubjects: publishUnion ? unionN : '[suppressed]',
      publishUnion,
      publishOther,
      suppressedBucketCount: supList.length,
      cohortTotalsPublished: cohortPublishTotal,
      pairwiseSuppressedCount: pairwiseRows.filter(p => p.suppressed).length,
      mode: resolvedMode,
      warnings,
      omittedCohorts,
      table: pairwiseCsvRows.length
        ? { headers: pairwiseHeaders, rows: pairwiseCsvRows, count: pairwiseCsvRows.length }
        : null,
    },
  };
}
