import { tableAccessor } from './loader.js';
import {
  formatIsoDate,
  isSuppressedCount,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';
import { GENDER_LABELS } from './schema.js';

const DAY_MS = 86_400_000;

// HIPAA Safe Harbor direct-identifier patterns — matched text is NEVER echoed to outputs/logs
const PHI_PATTERNS = [
  { id: 'us_ssn', label: 'US SSN pattern (###-##-####)', regex: /\b\d{3}-\d{2}-\d{4}\b/ },
  { id: 'email', label: 'Email address', regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  { id: 'phone', label: 'Phone number', regex: /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/ },
  { id: 'uuid_identifier', label: 'UUID / external subject key', regex: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i },
  { id: 'zip5', label: '5-digit US ZIP code', regex: /^\d{5}(?:-\d{4})?$/, columnHint: /zip|postal|address|location/i },
];

// Column names that inherently denote direct identifiers under HIPAA Safe Harbor
const DIRECT_PHI_COLUMN_NAME = /^(?:(?:patient|person|subject|member|provider|contact|first|last|middle|full|given|family)_)?name$|^(?:.*_)?(?:ssn|social_security|email|e_mail|phone|telephone|mobile|cell|fax|mrn|medical_record|street|address|address_1|address_2|dob|date_of_birth|birth_date|birthdate|birth_datetime|account_number|license_number|drivers_license|ip_address|person_source_value)$/i;

// Reference vocabulary / CDM metadata tables where bare `name` is non-PHI schema metadata
const NON_PHI_METADATA_TABLES = new Set([
  'concept',
  'concept_ancestor',
  'concept_relationship',
  'concept_synonym',
  'concept_class',
  'domain',
  'relationship',
  'vocabulary',
  'drug_strength',
  'cdm_source',
  'metadata',
]);

const PLAIN_NUMBER_RE = /^-?\d+(?:\.\d+)?$/;

function deterministicUint32(seed, index) {
  let h = (seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

function randomUint32() {
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const arr = new Uint32Array(1);
    globalThis.crypto.getRandomValues(arr);
    return arr[0];
  }
  return Math.floor(Math.random() * 0x100000000) >>> 0;
}

function pickShift(maxDays, seed, index) {
  if (maxDays <= 0) return 0;
  const span = 2 * maxDays + 1;
  const r = seed !== null ? deterministicUint32(seed, index) : randomUint32();
  return (r % span) - maxDays;
}

function shuffleIndices(n, seed) {
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i -= 1) {
    const r = seed !== null ? deterministicUint32(seed + 7919, i) : randomUint32();
    const j = r % (i + 1);
    const tmp = order[i];
    order[i] = order[j];
    order[j] = tmp;
  }
  return order;
}

/**
 * Build the exact system of additive linear equations implied by all published cells and totals
 * and return every suppressed variable (cell or marginal) that is uniquely determined via RREF.
 */
export function findUniquelySolvableVars(matrix, suppressed, rowTotalSuppressed, colTotalSuppressed, grandTotalSuppressed = false) {
  const nRows = matrix.length;
  const nCols = nRows ? matrix[0].length : 0;
  const vars = [];
  const cellVarIdx = Array.from({ length: nRows }, () => new Int32Array(nCols).fill(-1));
  const rowVarIdx = new Int32Array(nRows).fill(-1);
  const colVarIdx = new Int32Array(nCols).fill(-1);

  for (let r = 0; r < nRows; r += 1) {
    for (let c = 0; c < nCols; c += 1) {
      if (suppressed[r][c]) {
        cellVarIdx[r][c] = vars.length;
        vars.push({ kind: 'cell', r, c });
      }
    }
  }
  for (let r = 0; r < nRows; r += 1) {
    if (rowTotalSuppressed[r]) {
      rowVarIdx[r] = vars.length;
      vars.push({ kind: 'row', r });
    }
  }
  for (let c = 0; c < nCols; c += 1) {
    if (colTotalSuppressed[c]) {
      colVarIdx[c] = vars.length;
      vars.push({ kind: 'col', c });
    }
  }

  const nVars = vars.length;
  if (!nVars) return [];

  const eqs = [];
  const pushEq = coeffMap => {
    if (!coeffMap.size) return;
    const row = new Float64Array(nVars);
    for (const [idx, val] of coeffMap.entries()) row[idx] = val;
    eqs.push(row);
  };

  // Row equations: sum(suppressed cells in row r) - (rowTotalSuppressed[r] ? R_r : 0) = const
  for (let r = 0; r < nRows; r += 1) {
    const m = new Map();
    for (let c = 0; c < nCols; c += 1) {
      if (cellVarIdx[r][c] >= 0) m.set(cellVarIdx[r][c], 1);
    }
    if (rowVarIdx[r] >= 0) m.set(rowVarIdx[r], -1);
    pushEq(m);
  }

  // Column equations: sum(suppressed cells in col c) - (colTotalSuppressed[c] ? C_c : 0) = const
  for (let c = 0; c < nCols; c += 1) {
    const m = new Map();
    for (let r = 0; r < nRows; r += 1) {
      if (cellVarIdx[r][c] >= 0) m.set(cellVarIdx[r][c], 1);
    }
    if (colVarIdx[c] >= 0) m.set(colVarIdx[c], -1);
    pushEq(m);
  }

  // Grand-total equations when grand total is published
  if (!grandTotalSuppressed) {
    const rowSumEq = new Map();
    for (let r = 0; r < nRows; r += 1) {
      if (rowVarIdx[r] >= 0) rowSumEq.set(rowVarIdx[r], 1);
    }
    pushEq(rowSumEq);

    const colSumEq = new Map();
    for (let c = 0; c < nCols; c += 1) {
      if (colVarIdx[c] >= 0) colSumEq.set(colVarIdx[c], 1);
    }
    pushEq(colSumEq);

    const allCellsEq = new Map();
    for (let r = 0; r < nRows; r += 1) {
      for (let c = 0; c < nCols; c += 1) {
        if (cellVarIdx[r][c] >= 0) allCellsEq.set(cellVarIdx[r][c], 1);
      }
    }
    pushEq(allCellsEq);
  }

  // Gauss-Jordan elimination to Reduced Row Echelon Form (RREF)
  const EPS = 1e-9;
  const nEqs = eqs.length;
  let pivotRow = 0;
  for (let col = 0; col < nVars && pivotRow < nEqs; col += 1) {
    let best = pivotRow;
    let bestAbs = Math.abs(eqs[pivotRow][col]);
    for (let r = pivotRow + 1; r < nEqs; r += 1) {
      const a = Math.abs(eqs[r][col]);
      if (a > bestAbs) {
        bestAbs = a;
        best = r;
      }
    }
    if (bestAbs <= EPS) continue;
    if (best !== pivotRow) {
      const tmp = eqs[pivotRow];
      eqs[pivotRow] = eqs[best];
      eqs[best] = tmp;
    }
    const pRow = eqs[pivotRow];
    const pVal = pRow[col];
    for (let j = col; j < nVars; j += 1) pRow[j] /= pVal;
    for (let r = 0; r < nEqs; r += 1) {
      if (r === pivotRow) continue;
      const factor = eqs[r][col];
      if (Math.abs(factor) <= EPS) continue;
      for (let j = col; j < nVars; j += 1) eqs[r][j] -= factor * pRow[j];
    }
    pivotRow += 1;
  }

  // A suppressed variable is uniquely solvable iff RREF has a row with a single non-zero entry at that variable
  const leaked = [];
  for (let r = 0; r < pivotRow; r += 1) {
    let nonZeroCol = -1;
    let count = 0;
    for (let j = 0; j < nVars; j += 1) {
      if (Math.abs(eqs[r][j]) > EPS) {
        nonZeroCol = j;
        count += 1;
        if (count > 1) break;
      }
    }
    if (count === 1 && nonZeroCol >= 0) {
      leaked.push(vars[nonZeroCol]);
    }
  }
  return leaked;
}

/**
 * Primary + secondary complementary small-cell suppression on a 2D contingency matrix WITH
 * published row/column marginals and grand total.
 * Verified by exact RREF linear-system closure so NO suppressed cell or marginal can be
 * algebraically recovered from any combination of published cells, row/column totals, or grand total.
 * All suppressed cells and marginals share a single uniform `[suppressed]` label.
 */
export function applyComplementarySuppression(matrix, minCellCount) {
  const nRows = matrix.length;
  const nCols = nRows ? matrix[0].length : 0;
  const suppressed = Array.from({ length: nRows }, (_, r) => (
    Array.from({ length: nCols }, (_, c) => isSuppressedCount(matrix[r][c], minCellCount))
  ));
  const rowTotalSuppressed = new Array(nRows).fill(false);
  const colTotalSuppressed = new Array(nCols).fill(false);
  let grandTotalSuppressed = false;

  if (minCellCount <= 0 || !nRows || !nCols) {
    return {
      suppressed,
      rowTotalSuppressed,
      colTotalSuppressed,
      grandTotalSuppressed,
      primaryCount: 0,
      secondaryCount: 0,
    };
  }

  let primaryCount = 0;
  for (let r = 0; r < nRows; r += 1) {
    for (let c = 0; c < nCols; c += 1) {
      if (suppressed[r][c]) primaryCount += 1;
    }
  }

  const rowTotals = matrix.map(row => row.reduce((a, b) => a + b, 0));
  const colTotals = Array.from({ length: nCols }, (_, c) => matrix.reduce((a, row) => a + row[c], 0));
  const grandTotal = rowTotals.reduce((a, b) => a + b, 0);
  if (isSuppressedCount(grandTotal, minCellCount)) grandTotalSuppressed = true;

  for (let r = 0; r < nRows; r += 1) {
    if (isSuppressedCount(rowTotals[r], minCellCount)) rowTotalSuppressed[r] = true;
  }
  for (let c = 0; c < nCols; c += 1) {
    if (isSuppressedCount(colTotals[c], minCellCount)) colTotalSuppressed[c] = true;
  }

  let secondaryCount = 0;
  const suppressCell = (r, c) => {
    if (!suppressed[r][c]) {
      suppressed[r][c] = true;
      secondaryCount += 1;
      return true;
    }
    return false;
  };
  const suppressRowTotal = r => {
    if (!rowTotalSuppressed[r]) {
      rowTotalSuppressed[r] = true;
      secondaryCount += 1;
      return true;
    }
    return false;
  };
  const suppressColTotal = c => {
    if (!colTotalSuppressed[c]) {
      colTotalSuppressed[c] = true;
      secondaryCount += 1;
      return true;
    }
    return false;
  };

  const countSupInRow = r => {
    let n = 0;
    for (let c = 0; c < nCols; c += 1) if (suppressed[r][c]) n += 1;
    return n;
  };
  const countSupInCol = c => {
    let n = 0;
    for (let r = 0; r < nRows; r += 1) if (suppressed[r][c]) n += 1;
    return n;
  };

  const pickBestUnsuppressedCellInRow = r => {
    let bestC = -1;
    let bestScore = Infinity;
    for (let c = 0; c < nCols; c += 1) {
      if (suppressed[r][c] || matrix[r][c] <= 0) continue;
      // Strongly prefer columns that already have a suppressed cell (forms 2x2 cycle without cascading)
      const colHasSup = countSupInCol(c) > 0;
      const score = (colHasSup ? 0 : 1e9) + matrix[r][c];
      if (score < bestScore) {
        bestScore = score;
        bestC = c;
      }
    }
    return bestC;
  };

  const pickBestUnsuppressedCellInCol = c => {
    let bestR = -1;
    let bestScore = Infinity;
    for (let r = 0; r < nRows; r += 1) {
      if (suppressed[r][c] || matrix[r][c] <= 0) continue;
      const rowHasSup = countSupInRow(r) > 0;
      const score = (rowHasSup ? 0 : 1e9) + matrix[r][c];
      if (score < bestScore) {
        bestScore = score;
        bestR = r;
      }
    }
    return bestR;
  };

  // Phase 1: Fast 2D row/col pairing heuristic
  let changed = true;
  let guard = 0;
  while (changed && guard < (nRows + nCols) * 6) {
    changed = false;
    guard += 1;

    for (let r = 0; r < nRows; r += 1) {
      if (rowTotalSuppressed[r]) continue;
      if (countSupInRow(r) === 1) {
        const bestC = pickBestUnsuppressedCellInRow(r);
        if (bestC >= 0) suppressCell(r, bestC);
        else suppressRowTotal(r);
        changed = true;
      }
    }

    for (let c = 0; c < nCols; c += 1) {
      if (colTotalSuppressed[c]) continue;
      if (countSupInCol(c) === 1) {
        const bestR = pickBestUnsuppressedCellInCol(c);
        if (bestR >= 0) suppressCell(bestR, c);
        else suppressColTotal(c);
        changed = true;
      }
    }
  }

  // Phase 2: Exact RREF linear-disclosure closure — eliminates every algebraically recoverable cell or marginal
  const maxRepairSteps = (nRows * nCols + nRows + nCols + 4) * 2;
  for (let step = 0; step < maxRepairSteps; step += 1) {
    const leaked = findUniquelySolvableVars(matrix, suppressed, rowTotalSuppressed, colTotalSuppressed, grandTotalSuppressed);
    if (!leaked.length) break;

    // If grand total is visible and exactly 1 row (or col) total is suppressed, pairing that singleton
    // marginal first avoids needlessly eating cells in the opposite direction.
    const singletonRowTarget = !grandTotalSuppressed && rowTotalSuppressed.filter(Boolean).length === 1
      ? leaked.find(v => v.kind === 'row')
      : null;
    const singletonColTarget = !grandTotalSuppressed && colTotalSuppressed.filter(Boolean).length === 1
      ? leaked.find(v => v.kind === 'col')
      : null;
    const target = singletonRowTarget ?? singletonColTarget ?? leaked.find(v => v.kind === 'cell') ?? leaked[0];
    let repaired = false;

    if (target.kind === 'cell') {
      const { r, c } = target;
      const bestC = pickBestUnsuppressedCellInRow(r);
      const bestR = pickBestUnsuppressedCellInCol(c);
      if (!rowTotalSuppressed[r] && bestC >= 0) {
        repaired = suppressCell(r, bestC);
      } else if (!colTotalSuppressed[c] && bestR >= 0) {
        repaired = suppressCell(bestR, c);
      } else if (!rowTotalSuppressed[r]) {
        repaired = suppressRowTotal(r);
      } else if (!colTotalSuppressed[c]) {
        repaired = suppressColTotal(c);
      } else if (bestC >= 0) {
        repaired = suppressCell(r, bestC);
      } else if (bestR >= 0) {
        repaired = suppressCell(bestR, c);
      }
    } else if (target.kind === 'row') {
      const { r } = target;
      if (countSupInRow(r) === 0) {
        // A suppressed row total with zero suppressed cells can be trivially summed from its row!
        const bestC = pickBestUnsuppressedCellInRow(r);
        if (bestC >= 0) repaired = suppressCell(r, bestC);
      }
      if (!repaired) {
        // Pair with another row that ALREADY has a suppressed cell (smallest row total first),
        // or smallest positive row while simultaneously suppressing a cell inside it so its cells can't sum to it.
        let partner = -1;
        let bestScore = Infinity;
        for (let r2 = 0; r2 < nRows; r2 += 1) {
          if (r2 === r || rowTotalSuppressed[r2] || rowTotals[r2] <= 0) continue;
          const hasSup = countSupInRow(r2) > 0;
          const score = (hasSup ? 0 : 1e9) + rowTotals[r2];
          if (score < bestScore) {
            bestScore = score;
            partner = r2;
          }
        }
        if (partner >= 0) {
          suppressRowTotal(partner);
          if (countSupInRow(partner) === 0) {
            const bestC = pickBestUnsuppressedCellInRow(partner);
            if (bestC >= 0) suppressCell(partner, bestC);
          }
          repaired = true;
        }
      }
    } else if (target.kind === 'col') {
      const { c } = target;
      if (countSupInCol(c) === 0) {
        const bestR = pickBestUnsuppressedCellInCol(c);
        if (bestR >= 0) repaired = suppressCell(bestR, c);
      }
      if (!repaired) {
        let partner = -1;
        let bestScore = Infinity;
        for (let c2 = 0; c2 < nCols; c2 += 1) {
          if (c2 === c || colTotalSuppressed[c2] || colTotals[c2] <= 0) continue;
          const hasSup = countSupInCol(c2) > 0;
          const score = (hasSup ? 0 : 1e9) + colTotals[c2];
          if (score < bestScore) {
            bestScore = score;
            partner = c2;
          }
        }
        if (partner >= 0) {
          suppressColTotal(partner);
          if (countSupInCol(partner) === 0) {
            const bestR = pickBestUnsuppressedCellInCol(partner);
            if (bestR >= 0) suppressCell(bestR, partner);
          }
          repaired = true;
        }
      }
    }

    // Fallback: suppress smallest unsuppressed positive cell in the table, or suppress grand total if needed
    if (!repaired) {
      let minVal = Infinity;
      let minR = -1;
      let minC = -1;
      for (let r = 0; r < nRows; r += 1) {
        for (let c = 0; c < nCols; c += 1) {
          if (!suppressed[r][c] && matrix[r][c] > 0 && matrix[r][c] < minVal) {
            minVal = matrix[r][c];
            minR = r;
            minC = c;
          }
        }
      }
      if (minR >= 0 && !grandTotalSuppressed && (rowTotalSuppressed[minR] || colTotalSuppressed[minC])) {
        suppressCell(minR, minC);
        repaired = true;
      } else if (!grandTotalSuppressed) {
        grandTotalSuppressed = true;
        secondaryCount += 1;
        repaired = true;
      } else if (minR >= 0) {
        suppressCell(minR, minC);
        repaired = true;
      }
    }
    if (!repaired) break;
  }

  return {
    suppressed,
    rowTotalSuppressed,
    colTotalSuppressed,
    grandTotalSuppressed,
    primaryCount,
    secondaryCount,
  };
}

/**
 * Privacy & Disclosure Audit for OMOP CDM extracts:
 * - HIPAA Safe Harbor age > 89 & birth-date element audit
 * - Full-schema zero-echo direct-identifier / PHI pattern & column-name scanner
 * - Quasi-identifier k-anonymity equivalence-class risk assessment
 * - Primary + secondary complementary small-cell suppression (uniform `[suppressed]` mask, marginals protected)
 * - In-memory Safe Harbor person scrubbing (age > 89 top-coding, randomized person_id re-keying)
 *   and expert-determination / limited-dataset style consistent per-person date shifting
 * - Strict zero-handoff (`transferCsv: null`) and `local_mounts: disabled`
 */
export function runDisclosureAudit(bundle, params = {}) {
  const { tables, tableNames } = bundle;
  const person = tableAccessor(tables.person);
  if (!person || !person.rows.length) {
    throw new Error('OMOP person table is required for privacy and disclosure auditing.');
  }

  const kThreshold = Math.max(2, Math.min(100, Number(params.kThreshold ?? 5)));
  const minCellCount = Math.max(0, Math.min(100, Number(params.minCellCount ?? 5)));
  const generalizeBirthYear = params.generalizeBirthYear !== false;
  const maxDateShiftDays = Math.max(0, Math.min(365, Number(params.maxDateShiftDays ?? 30)));
  const randomSeed = params.randomSeed !== undefined && params.randomSeed !== null ? Number(params.randomSeed) : null;

  const refYear = new Date().getUTCFullYear();
  const totalPersons = person.rows.length;

  const pIdx = person.index('person_id');
  const gIdx = person.index('gender_concept_id');
  const yIdx = person.index('year_of_birth');
  const mIdx = person.index('month_of_birth');
  const dIdx = person.index('day_of_birth');
  const bdtIdx = person.index('birth_datetime');
  const rIdx = person.index('race_concept_id');
  const eIdx = person.index('ethnicity_concept_id');
  const locIdx = person.index('location_id');

  // 1) HIPAA Safe Harbor age > 89 & exact birth-date presence + Gender x Age cross-tab
  let agesOver89 = 0;
  let exactDobRows = 0;
  const eqClasses = new Map();
  const ageBands = ['<30', '30–49', '50–64', '65–79', '80–89', '90+', 'Unknown'];
  const genderKeys = ['Female', 'Male', 'Other/Unknown'];
  const crossTab = Array.from({ length: genderKeys.length }, () => new Array(ageBands.length).fill(0));

  for (const r of person.rows) {
    const yob = yIdx >= 0 && r[yIdx] !== null ? Number(r[yIdx]) : null;
    const age = yob !== null && Number.isFinite(yob) ? refYear - yob : null;
    if (age !== null && age > 89) agesOver89 += 1;
    if ((mIdx >= 0 && r[mIdx] !== null) || (dIdx >= 0 && r[dIdx] !== null) || (bdtIdx >= 0 && r[bdtIdx] !== null)) {
      exactDobRows += 1;
    }

    const gVal = gIdx >= 0 && r[gIdx] !== null ? Number(r[gIdx]) : 0;
    const gName = GENDER_LABELS[gVal] ?? 'Other/Unknown';
    const gRow = gName === 'Female' ? 0 : (gName === 'Male' ? 1 : 2);
    const bandIdx = age === null ? 6 : (age < 30 ? 0 : (age < 50 ? 1 : (age < 65 ? 2 : (age < 80 ? 3 : (age <= 89 ? 4 : 5)))));
    crossTab[gRow][bandIdx] += 1;

    const birthKey = yob === null
      ? 'NA'
      : (age > 89 ? '90+' : (generalizeBirthYear ? `${Math.floor(yob / 10) * 10}s` : String(yob)));
    const raceKey = rIdx >= 0 && r[rIdx] !== null ? String(r[rIdx]) : '0';
    const ethKey = eIdx >= 0 && r[eIdx] !== null ? String(r[eIdx]) : '0';
    const locKey = locIdx >= 0 && r[locIdx] !== null ? String(r[locIdx]) : '0';
    const qiKey = `${birthKey}|${gVal}|${raceKey}|${ethKey}|${locKey}`;
    eqClasses.set(qiKey, (eqClasses.get(qiKey) ?? 0) + 1);
  }

  let minK = Infinity;
  let riskyClasses = 0;
  let riskyPersons = 0;
  let uniquePersons = 0;
  for (const cnt of eqClasses.values()) {
    if (cnt < minK) minK = cnt;
    if (cnt < kThreshold) {
      riskyClasses += 1;
      riskyPersons += cnt;
    }
    if (cnt === 1) uniquePersons += 1;
  }
  if (!Number.isFinite(minK)) minK = 0;
  const displayMinK = isSuppressedCount(minK, minCellCount) ? `<${minCellCount}` : String(minK);

  // 2) Full-schema zero-echo direct-identifier / PHI scanner across ALL tables & non-numeric columns
  const findings = [];
  const addFinding = (severity, category, table, column, rawCount, recommendation) => {
    findings.push({
      severity,
      category,
      table,
      column,
      rawCount,
      affectedRows: suppressSmallCell(rawCount, minCellCount),
      recommendation,
    });
  };

  if (agesOver89 > 0) {
    addFinding(
      'HIGH',
      'HIPAA Safe Harbor: Age > 89',
      'person',
      'year_of_birth',
      agesOver89,
      'Top-code year_of_birth to age 90+ before sharing outside a covered entity.',
    );
  }
  if (exactDobRows > 0) {
    addFinding(
      'MEDIUM',
      'HIPAA Safe Harbor: Birth date elements',
      'person',
      'month_of_birth / day_of_birth',
      exactDobRows,
      'Remove month_of_birth, day_of_birth and birth_datetime for Safe Harbor exports.',
    );
  }
  if (riskyPersons > 0) {
    addFinding(
      uniquePersons > 0 ? 'HIGH' : 'MEDIUM',
      `Quasi-identifier k-anonymity (< ${kThreshold})`,
      'person',
      generalizeBirthYear ? 'birth_decade + gender + race + ethnicity + location_id' : 'year_of_birth + gender + race + ethnicity + location_id',
      riskyPersons,
      `Generalize birth year to decades, drop location_id or suppress small cells (min k = ${displayMinK}).`,
    );
  }

  let totalPhiPatternHits = 0;
  for (const tName of tableNames) {
    const acc = tableAccessor(tables[tName]);
    if (!acc || !acc.rows.length) continue;
    const isMetaTable = NON_PHI_METADATA_TABLES.has(tName.toLowerCase());
    for (let c = 0; c < acc.columns.length; c += 1) {
      const colName = acc.columns[c];
      const isBareName = colName.toLowerCase() === 'name';
      const isDirectName = DIRECT_PHI_COLUMN_NAME.test(colName) && !(isMetaTable && isBareName);

      // Value-driven PHI scan across EVERY column (never skip by *_id column name!)
      // Skip only uuid_identifier on OHDSI reference vocabulary/metadata tables (e.g. vocabulary.vocabulary_reference).
      let patternMatched = false;
      for (const pat of PHI_PATTERNS) {
        if (isMetaTable && pat.id === 'uuid_identifier') continue;
        if (pat.columnHint && !pat.columnHint.test(colName)) continue;
        let hits = 0;
        for (const r of acc.rows) {
          const v = r[c];
          if (v === null || v === undefined || v === '') continue;
          if (!pat.columnHint && typeof v === 'number') continue;
          const s = String(v);
          if (!pat.columnHint && PLAIN_NUMBER_RE.test(s)) continue;
          if (pat.regex.test(s)) hits += 1;
        }
        if (hits > 0) {
          patternMatched = true;
          totalPhiPatternHits += hits;
          addFinding(
            pat.id === 'uuid_identifier' ? 'MEDIUM' : 'HIGH',
            `Direct identifier: ${pat.label}`,
            tName,
            colName,
            hits,
            `Scrub or re-key ${tName}.${colName} before external transfer; raw values omitted from this report.`,
          );
        }
      }

      // Flag columns named like direct identifiers (e.g. mrn, name, birth_date, person_source_value, phone, ssn)
      if (isDirectName && !patternMatched) {
        let nonNull = 0;
        for (const r of acc.rows) {
          if (r[c] !== null && r[c] !== undefined && String(r[c]).trim() !== '') nonNull += 1;
        }
        if (nonNull > 0) {
          totalPhiPatternHits += nonNull;
          addFinding(
            'HIGH',
            'Direct-identifier column name',
            tName,
            colName,
            nonNull,
            `Remove or de-identify ${tName}.${colName} before sharing; raw values omitted from this report.`,
          );
        }
      }
    }
  }

  // 3) Primary + secondary complementary small-cell suppression table (Gender x Age Band) with uniform mask
  const {
    suppressed,
    rowTotalSuppressed,
    colTotalSuppressed,
    grandTotalSuppressed,
    primaryCount,
    secondaryCount,
  } = applyComplementarySuppression(crossTab, minCellCount);
  const crossHeaders = ['Gender', ...ageBands, 'Row Total'];
  const crossRows = genderKeys.map((gLabel, r) => {
    const rowSum = crossTab[r].reduce((a, b) => a + b, 0);
    const cells = crossTab[r].map((val, c) => (suppressed[r][c] ? '[suppressed]' : String(val)));
    return [gLabel, ...cells, rowTotalSuppressed[r] ? '[suppressed]' : String(rowSum)];
  });
  const displayGrandTotal = grandTotalSuppressed ? '[suppressed]' : suppressSmallCell(totalPersons, minCellCount);
  const colTotalRow = [
    'Column Total',
    ...ageBands.map((_, c) => (
      colTotalSuppressed[c]
        ? '[suppressed]'
        : String(crossTab.reduce((sum, row) => sum + row[c], 0))
    )),
    displayGrandTotal,
  ];
  crossRows.push(colTotalRow);

  // 4) In-memory de-identified `person` CSV (randomized re-keying 1..N, top-coded >89, scrubbed source values & DOB parts)
  const shuffledOrder = shuffleIndices(person.rows.length, randomSeed);
  const newIdForRow = new Int32Array(person.rows.length);
  for (let pos = 0; pos < shuffledOrder.length; pos += 1) {
    newIdForRow[shuffledOrder[pos]] = pos + 1;
  }

  const personShiftMap = new Map();
  const deidPersonHeaders = ['person_id', 'gender_concept_id', 'year_of_birth', 'race_concept_id', 'ethnicity_concept_id', 'date_shift_status'];
  const deidPersonRows = [];
  for (let i = 0; i < person.rows.length; i += 1) {
    const r = person.rows[i];
    const origPid = pIdx >= 0 ? String(r[pIdx] ?? i + 1) : String(i + 1);
    const newId = newIdForRow[i];
    const shift = pickShift(maxDateShiftDays, randomSeed, i);

    let yob = yIdx >= 0 && r[yIdx] !== null ? Number(r[yIdx]) : '';
    let minObsMs = null;
    if (typeof yob === 'number' && Number.isFinite(yob)) {
      if (refYear - yob > 89) {
        yob = refYear - 90;
      } else if (generalizeBirthYear) {
        // Match the k-anonymity birth-decade equivalence class without pushing <=89 into >89
        yob = Math.max(refYear - 89, Math.floor(yob / 10) * 10);
      }
      minObsMs = Date.UTC(yob, 0, 1);
    }
    personShiftMap.set(origPid, { newId, shift, minObsMs });
    deidPersonRows.push([
      newId,
      gIdx >= 0 ? (r[gIdx] ?? 0) : 0,
      yob,
      rIdx >= 0 ? (r[rIdx] ?? 0) : 0,
      eIdx >= 0 ? (r[eIdx] ?? 0) : 0,
      maxDateShiftDays > 0 ? 'shifted (limited-dataset / expert-determination)' : 'unshifted',
    ]);
  }
  deidPersonRows.sort((a, b) => a[0] - b[0]);

  // Consistently date-shifted observation_period CSV (preserves within-person relative intervals;
  // for top-coded age > 89 patients, periods ending before the top-coded birth year are dropped and
  // clipped intervals are merged so exported observation periods remain valid and non-overlapping).
  const obsTable = tableAccessor(tables.observation_period);
  let deidObsCsv = '';
  if (obsTable && obsTable.rows.length) {
    const opP = obsTable.index('person_id');
    const opS = obsTable.index('observation_period_start_date');
    const opE = obsTable.index('observation_period_end_date');
    const opT = obsTable.index('period_type_concept_id');
    const datedByPerson = new Map();
    const undatedRows = [];
    for (let i = 0; i < obsTable.rows.length; i += 1) {
      const r = obsTable.rows[i];
      const mapEntry = personShiftMap.get(String(r[opP] ?? ''));
      if (!mapEntry) continue;
      const sMs = parseIsoDate(r[opS]);
      const eMs = parseIsoDate(r[opE]);
      const shiftMs = mapEntry.shift * DAY_MS;
      let shiftedStart = sMs !== null ? sMs + shiftMs : null;
      let shiftedEnd = eMs !== null ? eMs + shiftMs : null;
      const periodType = opT >= 0 ? (r[opT] ?? 0) : 0;
      // Never emit observation dates preceding the de-identified/top-coded year_of_birth:
      // drop periods wholly before minObsMs and clip surviving intervals at minObsMs.
      if (mapEntry.minObsMs !== null) {
        if (shiftedEnd !== null && shiftedEnd < mapEntry.minObsMs) continue;
        if (shiftedStart !== null && shiftedStart < mapEntry.minObsMs) shiftedStart = mapEntry.minObsMs;
      }
      if (shiftedStart !== null && shiftedEnd !== null && shiftedEnd < shiftedStart) {
        shiftedEnd = shiftedStart;
      }
      if (shiftedStart !== null && shiftedEnd !== null) {
        let list = datedByPerson.get(mapEntry.newId);
        if (!list) {
          list = [];
          datedByPerson.set(mapEntry.newId, list);
        }
        list.push({ start: shiftedStart, end: shiftedEnd, periodType });
      } else {
        undatedRows.push([
          mapEntry.newId,
          shiftedStart !== null ? formatIsoDate(shiftedStart) : '',
          shiftedEnd !== null ? formatIsoDate(shiftedEnd) : '',
          periodType,
        ]);
      }
    }
    const obsRows = [];
    for (const [newId, intervals] of [...datedByPerson.entries()].sort((a, b) => a[0] - b[0])) {
      intervals.sort((a, b) => a.start - b.start || a.end - b.end);
      const merged = [intervals[0]];
      for (let k = 1; k < intervals.length; k += 1) {
        const cur = intervals[k];
        const prev = merged[merged.length - 1];
        if (cur.start <= prev.end) {
          if (cur.end > prev.end) prev.end = cur.end;
        } else {
          merged.push({ ...cur });
        }
      }
      for (const iv of merged) {
        obsRows.push([newId, formatIsoDate(iv.start), formatIsoDate(iv.end), iv.periodType]);
      }
    }
    obsRows.push(...undatedRows);
    obsRows.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]));
    const numberedObs = obsRows.map((row, idx) => [idx + 1, ...row]);
    deidObsCsv = toCsv(
      ['observation_period_id', 'person_id', 'observation_period_start_date', 'observation_period_end_date', 'period_type_concept_id'],
      numberedObs,
      { spreadsheetSafe: true },
    );
  }

  if (!findings.length) {
    addFinding('PASS', 'Safe Harbor & k-anonymity', 'person', 'all audited columns', 0, 'No Safe Harbor violations or direct-identifier patterns detected in audited columns.');
  }

  const headers = ['severity', 'finding', 'table_name', 'column_name', 'affected_rows', 'recommendation'];

  const highCount = findings.filter(f => f.severity === 'HIGH').length;
  const medCount = findings.filter(f => f.severity === 'MEDIUM').length;
  const riskyDisplaySup = grandTotalSuppressed
    || isSuppressedCount(riskyPersons, minCellCount)
    || isSuppressedCount(totalPersons, minCellCount)
    || isSuppressedCount(totalPersons - riskyPersons, minCellCount);
  const riskPct = riskyDisplaySup ? '—' : `${((riskyPersons / totalPersons) * 100).toFixed(1)}%`;
  const displayRiskyPersons = riskyDisplaySup ? '[suppressed]' : String(riskyPersons);

  // Complementary suppression on k-anonymity chart buckets so total - visible cannot recover a hidden bucket.
  // When grandTotalSuppressed is set, drop the chart completely so summing its buckets can never reveal totalPersons.
  const rawBuckets = [
    { label: 'Unique (k = 1)', value: uniquePersons },
    { label: `At risk (2..${kThreshold - 1})`, value: Math.max(0, riskyPersons - uniquePersons) },
    { label: `Safe (k >= ${kThreshold})`, value: Math.max(0, totalPersons - riskyPersons) },
  ];
  const bucketSup = rawBuckets.map(b => grandTotalSuppressed || isSuppressedCount(b.value, minCellCount));
  if (!grandTotalSuppressed && bucketSup.filter(Boolean).length === 1) {
    let minVal = Infinity;
    let minIdx = -1;
    rawBuckets.forEach((b, idx) => {
      if (!bucketSup[idx] && b.value > 0 && b.value < minVal) {
        minVal = b.value;
        minIdx = idx;
      }
    });
    if (minIdx >= 0) bucketSup[minIdx] = true;
  }
  const kBuckets = grandTotalSuppressed ? [] : rawBuckets.filter((_, idx) => !bucketSup[idx]);

  // If colTotalSuppressed[5] (the 90+ column) is suppressed, mask agesOver89 everywhere (finding, stats, details)
  // so it can never reveal the hidden 90+ column total and unravel secondary suppressions.
  const agesOver89Sup = colTotalSuppressed[5]
    || (grandTotalSuppressed && agesOver89 === totalPersons)
    || isSuppressedCount(agesOver89, minCellCount);
  const displayAgesOver89 = agesOver89Sup ? '[suppressed]' : String(agesOver89);

  // If grandTotalSuppressed had to hide totalPersons, also mask any person-table finding count that equals totalPersons
  // so no finding row can leak the suppressed grand total.
  for (const f of findings) {
    if (f.category === 'HIPAA Safe Harbor: Age > 89' && agesOver89Sup) {
      f.affectedRows = '[suppressed]';
    } else if (grandTotalSuppressed && f.table === 'person' && f.rawCount === totalPersons) {
      f.affectedRows = '[suppressed]';
    }
  }
  const safeRows = findings.map(f => [f.severity, f.category, f.table, f.column, f.affectedRows, f.recommendation]);

  return {
    headers,
    rows: safeRows,
    count: safeRows.length,
    csv: toCsv(headers, safeRows, { spreadsheetSafe: true }),
    transferCsv: null,
    deidPersonCsv: toCsv(deidPersonHeaders, deidPersonRows, { spreadsheetSafe: true }),
    deidObsCsv,
    crossTabCsv: toCsv(crossHeaders, crossRows, { spreadsheetSafe: true }),
    stats: {
      'High Findings': highCount,
      'Medium Findings': medCount,
      'Minimum k-Anonymity': displayMinK,
      'Persons k < Threshold': `${displayRiskyPersons} (${riskPct})`,
      'Ages > 89': displayAgesOver89,
      'Suppressed Cells (1° / 2°)': `${primaryCount} / ${secondaryCount}`,
    },
    details: {
      totalPersons: displayGrandTotal,
      kThreshold,
      minK: displayMinK,
      riskyClasses,
      riskyPersons: displayRiskyPersons,
      agesOver89: displayAgesOver89,
      exactDobRows: grandTotalSuppressed && exactDobRows === totalPersons ? '[suppressed]' : suppressSmallCell(exactDobRows, minCellCount),
      phiPatternHits: grandTotalSuppressed && totalPhiPatternHits === totalPersons ? '[suppressed]' : suppressSmallCell(totalPhiPatternHits, minCellCount),
      primarySuppressedCells: primaryCount,
      secondarySuppressedCells: secondaryCount,
      minCellCount,
      table: { headers: crossHeaders, rows: crossRows, count: crossRows.length },
    },
    plot: !grandTotalSuppressed && kBuckets.some(b => b.value > 0)
      ? {
          kind: 'hbar',
          title: `Quasi-identifier k-anonymity breakdown (threshold k = ${kThreshold})`,
          xLabel: 'Persons',
          items: kBuckets,
        }
      : null,
    note: `Audited ${displayGrandTotal} persons across ${tableNames.length} table(s): ${highCount} high and ${medCount} medium privacy findings (min k = ${displayMinK}). Raw identifiers are never logged or exported; primary (${primaryCount}) + secondary (${secondaryCount}) RREF-verified complementary suppression applied. Note: date-shifted exports retain month/day (expert-determination / limited-dataset style, not strict Safe Harbor).`,
  };
}
