import { tableAccessor } from './loader.js';
import {
  formatIsoDate,
  isSuppressedCount,
  normalizeId,
  parseIsoDate,
  suppressSmallCell,
  toCsv,
} from './privacy.js';
import { GENDER_LABELS, OMOP_TABLES } from './schema.js';

const DAY_MS = 86_400_000;

// HIPAA Safe Harbor direct-identifier patterns — matched text is NEVER echoed to outputs/logs
const PHI_PATTERNS = [
  { id: 'us_ssn', label: 'US SSN pattern (###-##-####)', regex: /\b\d{3}-\d{2}-\d{4}\b/ },
  { id: 'email', label: 'Email address', regex: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/ },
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

const LP_EPS = 1e-9;

function simplexPivot(tab, basis, pivotRow, pivotCol) {
  const nCols = tab[0].length;
  const pVal = tab[pivotRow][pivotCol];
  for (let j = 0; j < nCols; j += 1) {
    tab[pivotRow][j] /= pVal;
  }
  for (let i = 0; i < tab.length; i += 1) {
    if (i === pivotRow) continue;
    const factor = tab[i][pivotCol];
    if (Math.abs(factor) <= LP_EPS) continue;
    for (let j = 0; j < nCols; j += 1) {
      tab[i][j] -= factor * tab[pivotRow][j];
    }
  }
  basis[pivotRow] = pivotCol;
}

function runSimplex(tab, basis, nDecisionCols, maxIter) {
  const m = basis.length;
  const rhsCol = tab[0].length - 1;
  for (let iter = 0; iter < maxIter; iter += 1) {
    // Bland's rule: smallest index entering variable with negative reduced cost
    let enterCol = -1;
    for (let j = 0; j < nDecisionCols; j += 1) {
      if (tab[m][j] < -LP_EPS) {
        enterCol = j;
        break;
      }
    }
    if (enterCol < 0) {
      return { status: 'optimal', value: -tab[m][rhsCol] };
    }
    let leaveRow = -1;
    let bestRatio = Infinity;
    for (let i = 0; i < m; i += 1) {
      const a = tab[i][enterCol];
      if (a <= LP_EPS) continue;
      const ratio = Math.max(0, tab[i][rhsCol]) / a;
      if (ratio < bestRatio - LP_EPS || (Math.abs(ratio - bestRatio) <= LP_EPS && leaveRow >= 0 && basis[i] < basis[leaveRow])) {
        bestRatio = ratio;
        leaveRow = i;
      }
    }
    if (leaveRow < 0) {
      return { status: 'unbounded', value: -Infinity };
    }
    simplexPivot(tab, basis, leaveRow, enterCol);
  }
  return { status: 'limit', value: -tab[m][rhsCol] };
}

function buildSuppressedSystem(matrix, suppressed, rowTotalSuppressed, colTotalSuppressed, grandTotalSuppressed) {
  const nRows = matrix.length;
  const nCols = nRows ? matrix[0].length : 0;
  const rowTotals = matrix.map(row => row.reduce((a, b) => a + b, 0));
  const colTotals = Array.from({ length: nCols }, (_, c) => matrix.reduce((a, row) => a + row[c], 0));
  const vars = [];
  const trueVals = [];
  const loBase = [];
  const cellVarIdx = Array.from({ length: nRows }, () => new Int32Array(nCols).fill(-1));
  const rowVarIdx = new Int32Array(nRows).fill(-1);
  const colVarIdx = new Int32Array(nCols).fill(-1);

  for (let r = 0; r < nRows; r += 1) {
    for (let c = 0; c < nCols; c += 1) {
      if (suppressed[r][c]) {
        cellVarIdx[r][c] = vars.length;
        vars.push({ kind: 'cell', r, c });
        trueVals.push(matrix[r][c]);
        loBase.push(matrix[r][c] >= 1 ? 1 : 0);
      }
    }
  }
  for (let r = 0; r < nRows; r += 1) {
    if (rowTotalSuppressed[r]) {
      rowVarIdx[r] = vars.length;
      vars.push({ kind: 'row', r });
      trueVals.push(rowTotals[r]);
      loBase.push(rowTotals[r] >= 1 ? 1 : 0);
    }
  }
  for (let c = 0; c < nCols; c += 1) {
    if (colTotalSuppressed[c]) {
      colVarIdx[c] = vars.length;
      vars.push({ kind: 'col', c });
      trueVals.push(colTotals[c]);
      loBase.push(colTotals[c] >= 1 ? 1 : 0);
    }
  }

  const nVars = vars.length;
  const eqs = [];
  const propEqs = [];
  const pushEq = (coeffMap, posTerms, totalVarIdx, knownRhs) => {
    if (!coeffMap.size) return;
    const row = new Float64Array(nVars + 1);
    let rhsY = 0;
    for (const [idx, val] of coeffMap.entries()) {
      row[idx] = val;
      rhsY += val * (trueVals[idx] - loBase[idx]);
    }
    row[nVars] = rhsY;
    eqs.push(row);
    propEqs.push({ posTerms, totalVarIdx, knownRhs });
  };

  for (let r = 0; r < nRows; r += 1) {
    const m = new Map();
    const posTerms = [];
    let visibleSum = 0;
    for (let c = 0; c < nCols; c += 1) {
      if (cellVarIdx[r][c] >= 0) {
        m.set(cellVarIdx[r][c], 1);
        posTerms.push(cellVarIdx[r][c]);
      } else {
        visibleSum += matrix[r][c];
      }
    }
    if (rowVarIdx[r] >= 0) {
      m.set(rowVarIdx[r], -1);
      pushEq(m, posTerms, rowVarIdx[r], visibleSum);
    } else {
      pushEq(m, posTerms, -1, rowTotals[r] - visibleSum);
    }
  }

  for (let c = 0; c < nCols; c += 1) {
    const m = new Map();
    const posTerms = [];
    let visibleSum = 0;
    for (let r = 0; r < nRows; r += 1) {
      if (cellVarIdx[r][c] >= 0) {
        m.set(cellVarIdx[r][c], 1);
        posTerms.push(cellVarIdx[r][c]);
      } else {
        visibleSum += matrix[r][c];
      }
    }
    if (colVarIdx[c] >= 0) {
      m.set(colVarIdx[c], -1);
      pushEq(m, posTerms, colVarIdx[c], visibleSum);
    } else {
      pushEq(m, posTerms, -1, colTotals[c] - visibleSum);
    }
  }

  if (!grandTotalSuppressed) {
    const grandTotal = rowTotals.reduce((a, b) => a + b, 0);
    const rowSumMap = new Map();
    const rowTerms = [];
    let visRowSum = 0;
    for (let r = 0; r < nRows; r += 1) {
      if (rowVarIdx[r] >= 0) {
        rowSumMap.set(rowVarIdx[r], 1);
        rowTerms.push(rowVarIdx[r]);
      } else {
        visRowSum += rowTotals[r];
      }
    }
    pushEq(rowSumMap, rowTerms, -1, grandTotal - visRowSum);

    const colSumMap = new Map();
    const colTerms = [];
    let visColSum = 0;
    for (let c = 0; c < nCols; c += 1) {
      if (colVarIdx[c] >= 0) {
        colSumMap.set(colVarIdx[c], 1);
        colTerms.push(colVarIdx[c]);
      } else {
        visColSum += colTotals[c];
      }
    }
    pushEq(colSumMap, colTerms, -1, grandTotal - visColSum);

    const allCellsMap = new Map();
    const cellTerms = [];
    let visCellsSum = 0;
    for (let r = 0; r < nRows; r += 1) {
      for (let c = 0; c < nCols; c += 1) {
        if (cellVarIdx[r][c] >= 0) {
          allCellsMap.set(cellVarIdx[r][c], 1);
          cellTerms.push(cellVarIdx[r][c]);
        } else {
          visCellsSum += matrix[r][c];
        }
      }
    }
    pushEq(allCellsMap, cellTerms, -1, grandTotal - visCellsSum);
  }

  return { vars, trueVals, loBase, eqs, propEqs };
}

function propagateIntervalBounds(nVars, loBase, propEqs) {
  const lo = Float64Array.from(loBase);
  const hi = new Float64Array(nVars).fill(Infinity);
  for (let it = 0; it < 200; it += 1) {
    let changed = false;
    for (const { posTerms, totalVarIdx, knownRhs } of propEqs) {
      let sumLo = 0;
      let sumHi = 0;
      let infCount = 0;
      for (const idx of posTerms) {
        sumLo += lo[idx];
        if (Number.isFinite(hi[idx])) sumHi += hi[idx];
        else infCount += 1;
      }
      if (totalVarIdx >= 0) {
        // sum(posTerms) + knownRhs = totalVar
        const minTotal = sumLo + knownRhs;
        if (minTotal > lo[totalVarIdx]) {
          lo[totalVarIdx] = minTotal;
          changed = true;
        }
        if (infCount === 0) {
          const maxTotal = sumHi + knownRhs;
          if (maxTotal < hi[totalVarIdx]) {
            hi[totalVarIdx] = maxTotal;
            changed = true;
          }
        }
        if (Number.isFinite(hi[totalVarIdx])) {
          const rhsHi = hi[totalVarIdx] - knownRhs;
          for (const idx of posTerms) {
            const bound = rhsHi - (sumLo - lo[idx]);
            if (bound < hi[idx]) {
              hi[idx] = bound;
              changed = true;
            }
          }
        }
        if (infCount <= 1) {
          const rhsLo = lo[totalVarIdx] - knownRhs;
          for (const idx of posTerms) {
            const otherInf = infCount - (Number.isFinite(hi[idx]) ? 0 : 1);
            if (otherInf === 0) {
              const otherHi = sumHi - (Number.isFinite(hi[idx]) ? hi[idx] : 0);
              const bound = rhsLo - otherHi;
              if (bound > lo[idx]) {
                lo[idx] = bound;
                changed = true;
              }
            }
          }
        }
      } else {
        // sum(posTerms) = knownRhs
        for (const idx of posTerms) {
          const boundHi = knownRhs - (sumLo - lo[idx]);
          if (boundHi < hi[idx]) {
            hi[idx] = boundHi;
            changed = true;
          }
          const otherInf = infCount - (Number.isFinite(hi[idx]) ? 0 : 1);
          if (otherInf === 0) {
            const otherHi = sumHi - (Number.isFinite(hi[idx]) ? hi[idx] : 0);
            const boundLo = knownRhs - otherHi;
            if (boundLo > lo[idx]) {
              lo[idx] = boundLo;
              changed = true;
            }
          }
        }
      }
    }
    if (!changed) break;
  }
  return { lo, hi };
}

/**
 * Compute exact integer feasibility bounds [lo, hi] for every suppressed cell and marginal
 * under all published table equations and positivity bounds (`[suppressed] >= 1` when zeros are printed).
 * Because a 2D contingency-table incidence matrix is totally unimodular, LP optima are exact integers.
 */
export function computeSuppressedVarBounds(matrix, suppressed, rowTotalSuppressed, colTotalSuppressed, grandTotalSuppressed = false) {
  const { vars, trueVals, loBase, eqs } = buildSuppressedSystem(
    matrix,
    suppressed,
    rowTotalSuppressed,
    colTotalSuppressed,
    grandTotalSuppressed,
  );
  const nVars = vars.length;
  if (!nVars) return [];

  // Reduce equality system to full row rank via RREF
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
    if (bestAbs <= LP_EPS) continue;
    if (best !== pivotRow) {
      const tmp = eqs[pivotRow];
      eqs[pivotRow] = eqs[best];
      eqs[best] = tmp;
    }
    const pRow = eqs[pivotRow];
    const pVal = pRow[col];
    for (let j = col; j <= nVars; j += 1) pRow[j] /= pVal;
    for (let r = 0; r < nEqs; r += 1) {
      if (r === pivotRow) continue;
      const factor = eqs[r][col];
      if (Math.abs(factor) <= LP_EPS) continue;
      for (let j = col; j <= nVars; j += 1) eqs[r][j] -= factor * pRow[j];
    }
    pivotRow += 1;
  }

  const mOrig = pivotRow;
  if (mOrig === 0) {
    return vars.map((v, idx) => ({ ...v, lo: loBase[idx], hi: Infinity }));
  }

  // Phase I: find basic feasible solution for M y = d, y >= 0
  const totalCols = nVars + mOrig + 1;
  const p1Tab = Array.from({ length: mOrig + 1 }, () => new Float64Array(totalCols));
  const basis = new Int32Array(mOrig);
  for (let i = 0; i < mOrig; i += 1) {
    const sign = eqs[i][nVars] < -LP_EPS ? -1 : 1;
    for (let j = 0; j < nVars; j += 1) {
      p1Tab[i][j] = sign * eqs[i][j];
    }
    p1Tab[i][nVars + i] = 1;
    p1Tab[i][totalCols - 1] = Math.max(0, sign * eqs[i][nVars]);
    basis[i] = nVars + i;
    for (let j = 0; j < nVars; j += 1) {
      p1Tab[mOrig][j] -= p1Tab[i][j];
    }
    p1Tab[mOrig][totalCols - 1] -= p1Tab[i][totalCols - 1];
  }
  const maxIter = Math.max(200, (nVars + mOrig) * 40);
  const p1Res = runSimplex(p1Tab, basis, nVars + mOrig, maxIter);
  if (p1Res.status !== 'optimal' || p1Res.value > 1e-6) {
    // Fail closed if Phase I did not reach a verified feasible basis
    return vars.map((v, idx) => ({ ...v, lo: trueVals[idx], hi: trueVals[idx] }));
  }

  // Drive any degenerate artificial variables out of the basis
  const keepRows = [];
  for (let i = 0; i < mOrig; i += 1) {
    if (basis[i] >= nVars) {
      let swapCol = -1;
      for (let j = 0; j < nVars; j += 1) {
        if (Math.abs(p1Tab[i][j]) > LP_EPS) {
          swapCol = j;
          break;
        }
      }
      if (swapCol >= 0) {
        simplexPivot(p1Tab, basis, i, swapCol);
        keepRows.push(i);
      }
    } else {
      keepRows.push(i);
    }
  }

  const m = keepRows.length;
  const baseRows = keepRows.map(i => {
    const row = new Float64Array(nVars + 1);
    for (let j = 0; j < nVars; j += 1) row[j] = p1Tab[i][j];
    row[nVars] = Math.max(0, p1Tab[i][totalCols - 1]);
    return row;
  });
  const baseBasis = Int32Array.from(keepRows, i => basis[i]);

  const solveExtreme = (varIdx, sign) => {
    const tab = baseRows.map(r => Float64Array.from(r));
    const objRow = new Float64Array(nVars + 1);
    objRow[varIdx] = sign;
    for (let i = 0; i < m; i += 1) {
      const bCol = baseBasis[i];
      const coeff = objRow[bCol];
      if (Math.abs(coeff) <= LP_EPS) continue;
      for (let j = 0; j <= nVars; j += 1) {
        objRow[j] -= coeff * tab[i][j];
      }
    }
    tab.push(objRow);
    const bCopy = Int32Array.from(baseBasis);
    const res = runSimplex(tab, bCopy, nVars, maxIter);
    if (res.status === 'limit') return null;
    if (res.status === 'unbounded') return sign > 0 ? 0 : Infinity;
    return sign > 0 ? res.value : -res.value;
  };

  return vars.map((v, idx) => {
    const rawMin = solveExtreme(idx, 1);
    const rawMax = solveExtreme(idx, -1);
    if (rawMin === null || rawMax === null) {
      // Fail closed on iteration limit so unresolved variables trigger further suppression
      return { ...v, lo: trueVals[idx], hi: trueVals[idx] };
    }
    const yMin = Math.max(0, rawMin);
    const yMax = rawMax;
    const lo = Math.min(trueVals[idx], Math.ceil(loBase[idx] + yMin - 1e-6));
    const hi = Number.isFinite(yMax)
      ? Math.max(trueVals[idx], Math.floor(loBase[idx] + yMax + 1e-6))
      : Infinity;
    return { ...v, lo, hi };
  });
}

/**
 * Find suppressed variables whose integer feasibility interval [lo, hi] (under `[suppressed] >= 1`)
 * has width strictly less than `minSpan` (so `hi === lo` exact recovery or overly narrow bounds occur).
 */
export function findBoundsVulnerableVars(
  matrix,
  suppressed,
  rowTotalSuppressed,
  colTotalSuppressed,
  grandTotalSuppressed = false,
  minSpan = 1,
) {
  const { vars, loBase, propEqs } = buildSuppressedSystem(
    matrix,
    suppressed,
    rowTotalSuppressed,
    colTotalSuppressed,
    grandTotalSuppressed,
  );
  if (!vars.length) return [];

  // Fast pass: iterative interval propagation (catches simple row/col/total integer pinning in microseconds)
  const { lo, hi } = propagateIntervalBounds(vars.length, loBase, propEqs);
  const fastHits = [];
  for (let i = 0; i < vars.length; i += 1) {
    if (hi[i] - lo[i] < minSpan - 1e-6) {
      fastHits.push({ ...vars[i], lo: lo[i], hi: hi[i] });
    }
  }
  if (fastHits.length) return fastHits;

  // Exact pass: LP min/max over the full system (catches multi-row/multi-column coupled integer bounds)
  const bounds = computeSuppressedVarBounds(
    matrix,
    suppressed,
    rowTotalSuppressed,
    colTotalSuppressed,
    grandTotalSuppressed,
  );
  return bounds.filter(b => b.hi - b.lo < minSpan - 1e-6);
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

  // Phase 2: Exact RREF linear-disclosure + integer-bounds LP closure — eliminates every algebraically
  // or bounds-recoverable cell or marginal (including `[suppressed] >= 1` attacks when zeros are printed).
  const minSpan = Math.min(2, Math.max(1, minCellCount - 1));
  const maxRepairSteps = (nRows * nCols + nRows + nCols + 4) * 2;
  for (let step = 0; step < maxRepairSteps; step += 1) {
    let leaked = findUniquelySolvableVars(matrix, suppressed, rowTotalSuppressed, colTotalSuppressed, grandTotalSuppressed);
    if (!leaked.length) {
      leaked = findBoundsVulnerableVars(matrix, suppressed, rowTotalSuppressed, colTotalSuppressed, grandTotalSuppressed, minSpan);
    }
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

const OPEN_END_SENTINEL_RE = /^(?:2099|2999|9999)[-/]?12[-/]?31(?:[T\s].*)?$/;

function isOpenEndSentinelValue(value) {
  if (value === null || value === undefined) return false;
  const text = String(value).trim();
  if (!text) return false;
  if (OPEN_END_SENTINEL_RE.test(text)) return true;
  const ms = parseIsoDate(text);
  if (ms !== null && new Date(ms).getUTCFullYear() >= 2999) return true;
  const m = text.match(/^(\d{4})$/);
  return Boolean(m && Number(m[1]) >= 2999);
}

function isOverflowSentinelValue(value) {
  if (value === null || value === undefined) return false;
  const text = String(value).trim();
  if (!text) return false;
  const ms = parseIsoDate(text);
  if (ms !== null && new Date(ms).getUTCFullYear() >= 2999) return true;
  const m = text.match(/^(\d{4})$/);
  return Boolean(m && Number(m[1]) >= 2999);
}

function formatUnchangedSentinelDate(value) {
  const text = String(value).trim();
  const m = text.match(/^(\d{4})[-/]?(\d{2})[-/]?(\d{2})(?:[T\s].*)?$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

function parseYearFromValue(value, { ignoreOpenEnd2099 = true } = {}) {
  if (value === null || value === undefined) return null;
  if (ignoreOpenEnd2099 ? isOpenEndSentinelValue(value) : isOverflowSentinelValue(value)) return null;
  const text = String(value).trim();
  if (!text) return null;
  const ms = parseIsoDate(text);
  if (ms !== null) {
    const yr = new Date(ms).getUTCFullYear();
    return yr >= 2999 ? null : yr;
  }
  const m = text.match(/^(\d{4})$/);
  if (m) {
    const yr = Number(m[1]);
    return yr >= 2999 ? null : yr;
  }
  return null;
}

function computeDeidBirthYear(yob, personRefYear, generalizeBirthYear) {
  if (yob === null || !Number.isFinite(yob)) return '';
  if (personRefYear !== null && yob <= personRefYear) {
    if (personRefYear - yob > 89) {
      return personRefYear - 90;
    }
    if (generalizeBirthYear) {
      // Match the k-anonymity birth-decade equivalence class without pushing <=89 into >89
      return Math.max(personRefYear - 89, Math.floor(yob / 10) * 10);
    }
    return yob;
  }
  if (generalizeBirthYear) {
    return Math.floor(yob / 10) * 10;
  }
  return yob;
}

/**
 * Collect per-person reference-year evidence from death, observation_period and clinical event tables
 * (ignoring open-end sentinel dates such as 2099-12-31 or 9999-12-31 and keeping observation starts
 * separate from valid observation ends) so date-shifted persons and deceased patients are evaluated
 * at the right epoch without affecting ordinary rows.
 */
function buildPersonReferenceYears(tables, tableNames) {
  const deathYearByPerson = new Map();
  const obsEndYearByPerson = new Map();
  const obsStartYearByPerson = new Map();
  const lastEventYearByPerson = new Map();

  const recordMax = (map, pid, yr) => {
    if (pid === null || yr === null || !Number.isFinite(yr)) return;
    const prev = map.get(pid);
    if (prev === undefined || yr > prev) map.set(pid, yr);
  };

  const deathTbl = tableAccessor(tables.death);
  if (deathTbl && deathTbl.rows.length) {
    const pCol = deathTbl.index('person_id');
    const dDateCol = deathTbl.index('death_date');
    const dDtCol = deathTbl.index('death_datetime');
    if (pCol >= 0 && (dDateCol >= 0 || dDtCol >= 0)) {
      for (const r of deathTbl.rows) {
        const pid = normalizeId(r[pCol]);
        if (dDateCol >= 0) recordMax(deathYearByPerson, pid, parseYearFromValue(r[dDateCol]));
        if (dDtCol >= 0) recordMax(deathYearByPerson, pid, parseYearFromValue(r[dDtCol]));
      }
    }
  }

  const obsTbl = tableAccessor(tables.observation_period);
  if (obsTbl && obsTbl.rows.length) {
    const pCol = obsTbl.index('person_id');
    const eCol = obsTbl.index('observation_period_end_date');
    const sCol = obsTbl.index('observation_period_start_date');
    if (pCol >= 0 && (eCol >= 0 || sCol >= 0)) {
      for (const r of obsTbl.rows) {
        const pid = normalizeId(r[pCol]);
        if (eCol >= 0) recordMax(obsEndYearByPerson, pid, parseYearFromValue(r[eCol]));
        if (sCol >= 0) recordMax(obsStartYearByPerson, pid, parseYearFromValue(r[sCol], { ignoreOpenEnd2099: false }));
      }
    }
  }

  for (const tName of tableNames) {
    const lower = tName.toLowerCase();
    if (lower === 'person' || lower === 'death' || lower === 'observation_period') continue;
    const spec = OMOP_TABLES[lower];
    if (!spec?.hasPersonId) continue;
    const acc = tableAccessor(tables[tName]);
    if (!acc || !acc.rows.length) continue;
    const pCol = acc.index('person_id');
    if (pCol < 0) continue;
    const endCol = spec.endDate ? acc.index(spec.endDate) : -1;
    const endDtCol = spec.endDate && spec.endDate.endsWith('_date') ? acc.index(`${spec.endDate}time`) : -1;
    const startCol = spec.startDate ? acc.index(spec.startDate) : -1;
    const startDtCol = spec.startDate && spec.startDate.endsWith('_date') ? acc.index(`${spec.startDate}time`) : -1;
    if (endCol < 0 && endDtCol < 0 && startCol < 0 && startDtCol < 0) continue;
    for (const r of acc.rows) {
      const pid = normalizeId(r[pCol]);
      if (endCol >= 0) recordMax(lastEventYearByPerson, pid, parseYearFromValue(r[endCol]));
      if (endDtCol >= 0) recordMax(lastEventYearByPerson, pid, parseYearFromValue(r[endDtCol]));
      if (startCol >= 0) recordMax(lastEventYearByPerson, pid, parseYearFromValue(r[startCol]));
      if (startDtCol >= 0) recordMax(lastEventYearByPerson, pid, parseYearFromValue(r[startDtCol]));
    }
  }

  return { deathYearByPerson, obsEndYearByPerson, obsStartYearByPerson, lastEventYearByPerson };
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

  const todayYear = new Date().getUTCFullYear();
  const {
    deathYearByPerson,
    obsEndYearByPerson,
    obsStartYearByPerson,
    lastEventYearByPerson,
  } = buildPersonReferenceYears(tables, tableNames);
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

  const resolvePersonRef = pid => {
    const deathYr = pid !== null ? (deathYearByPerson.get(pid) ?? null) : null;
    const obsEndYr = pid !== null ? (obsEndYearByPerson.get(pid) ?? null) : null;
    const obsStartYr = pid !== null ? (obsStartYearByPerson.get(pid) ?? null) : null;
    const evtYr = pid !== null ? (lastEventYearByPerson.get(pid) ?? null) : null;
    const candidates = [obsEndYr, evtYr, obsStartYr].filter(y => y !== null);
    const latestEvidenceYr = candidates.length ? Math.max(...candidates) : null;
    const shifted = (deathYr !== null && deathYr > todayYear + 1)
      || (latestEvidenceYr !== null && latestEvidenceYr > todayYear + 1);
    if (shifted) {
      return { refYear: deathYr ?? latestEvidenceYr, shifted: true, latestObsOrEventYr: latestEvidenceYr };
    }
    return { refYear: deathYr ?? todayYear, shifted: false, latestObsOrEventYr: latestEvidenceYr };
  };

  // 1) HIPAA Safe Harbor age > 89 & exact birth-date presence + Gender x Age cross-tab
  let agesOver89 = 0;
  let exactDobRows = 0;
  let birthYearAfterRef = 0;
  let shiftedPersonCount = 0;
  const eqClasses = new Map();
  const ageBands = ['<30', '30–49', '50–64', '65–79', '80–89', '90+', 'Unknown'];
  const genderKeys = ['Female', 'Male', 'Other/Unknown'];
  const crossTab = Array.from({ length: genderKeys.length }, () => new Array(ageBands.length).fill(0));
  const personRefYears = new Array(person.rows.length);
  const personDeidYobs = new Array(person.rows.length);

  for (let i = 0; i < person.rows.length; i += 1) {
    const r = person.rows[i];
    const pid = pIdx >= 0 ? normalizeId(r[pIdx]) : null;
    const { refYear: personRefYear, shifted: personShifted, latestObsOrEventYr } = resolvePersonRef(pid);
    personRefYears[i] = personRefYear;
    if (personShifted) shiftedPersonCount += 1;

    const yob = yIdx >= 0 && r[yIdx] !== null ? Number(r[yIdx]) : null;
    let age = null;
    if (yob !== null && Number.isFinite(yob)) {
      if (personRefYear === null || yob > personRefYear) {
        birthYearAfterRef += 1;
      } else {
        if (!personShifted && latestObsOrEventYr !== null && yob > latestObsOrEventYr) {
          birthYearAfterRef += 1;
        }
        age = personRefYear - yob;
      }
    }
    if (age !== null && age > 89) agesOver89 += 1;
    if ((mIdx >= 0 && r[mIdx] !== null) || (dIdx >= 0 && r[dIdx] !== null) || (bdtIdx >= 0 && r[bdtIdx] !== null)) {
      exactDobRows += 1;
    }

    const gVal = gIdx >= 0 && r[gIdx] !== null ? Number(r[gIdx]) : 0;
    const gName = GENDER_LABELS[gVal] ?? 'Other/Unknown';
    const gRow = gName === 'Female' ? 0 : (gName === 'Male' ? 1 : 2);
    const bandIdx = age === null ? 6 : (age < 30 ? 0 : (age < 50 ? 1 : (age < 65 ? 2 : (age < 80 ? 3 : (age <= 89 ? 4 : 5)))));
    crossTab[gRow][bandIdx] += 1;

    const deidYob = computeDeidBirthYear(yob, personRefYear, generalizeBirthYear);
    personDeidYobs[i] = deidYob;
    const birthKey = deidYob === '' ? 'NA' : String(deidYob);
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
  if (birthYearAfterRef > 0) {
    addFinding(
      'MEDIUM',
      'Data quality: Birth year after reference date',
      'person',
      'year_of_birth',
      birthYearAfterRef,
      'Verify date shifting or birth years that fall after death, observation end, or current year.',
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
  const hideKBelowMinCell = minCellCount > 0 && kThreshold < minCellCount && isSuppressedCount(minK, minCellCount);
  if (riskyPersons > 0 || hideKBelowMinCell) {
    // When minK itself is small-cell suppressed (< minCellCount), never distinguish HIGH (k=1) vs MEDIUM (k>=2),
    // and when kThreshold < minCellCount, emit a uniform suppressed HIGH finding even if riskyPersons === 0
    // so publishing PASS / 0 cannot prove minK >= kThreshold and pin suppressed cross-tab counts.
    const kSeverity = (uniquePersons > 0 || isSuppressedCount(minK, minCellCount)) ? 'HIGH' : 'MEDIUM';
    addFinding(
      kSeverity,
      `Quasi-identifier k-anonymity (< ${kThreshold})`,
      'person',
      generalizeBirthYear ? 'birth_decade + gender + race + ethnicity + location_id' : 'year_of_birth + gender + race + ethnicity + location_id',
      riskyPersons,
      `Generalize birth year to decades, drop location_id or suppress small cells (min k = ${displayMinK}).`,
    );
    if (hideKBelowMinCell) {
      findings[findings.length - 1].affectedRows = '[suppressed]';
    }
  }

  let totalPhiPatternHits = 0;
  let anyPhiFindingSuppressed = false;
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
          if (pat.id === 'email' && !s.includes('@')) continue;
          if (pat.regex.test(s)) hits += 1;
        }
        if (hits > 0) {
          patternMatched = true;
          totalPhiPatternHits += hits;
          if (isSuppressedCount(hits, minCellCount)) anyPhiFindingSuppressed = true;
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
          if (isSuppressedCount(nonNull, minCellCount)) anyPhiFindingSuppressed = true;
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
    const origPid = pIdx >= 0 ? (normalizeId(r[pIdx]) ?? String(i + 1)) : String(i + 1);
    const newId = newIdForRow[i];
    const shift = pickShift(maxDateShiftDays, randomSeed, i);

    const yob = personDeidYobs[i];
    const minObsMs = typeof yob === 'number' && Number.isFinite(yob) ? Date.UTC(yob, 0, 1) : null;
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
  // open-end sentinel dates such as 2099-12-31 / 2999-12-31 / 9999-12-31 are written unchanged so
  // offsets cannot leak while keeping the CDM NOT NULL end date valid, and are treated as open
  // during interval merging; for top-coded age > 89 patients, periods ending before the top-coded
  // birth year are dropped and clipped intervals are merged).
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
      const mapEntry = personShiftMap.get(normalizeId(r[opP]) ?? '');
      if (!mapEntry) continue;
      const startSentinel = isOverflowSentinelValue(r[opS]);
      const endSentinel = isOpenEndSentinelValue(r[opE]);
      const openEndDate = endSentinel ? (formatUnchangedSentinelDate(r[opE]) || null) : null;
      const sMs = startSentinel ? null : parseIsoDate(r[opS]);
      const eMs = endSentinel ? null : parseIsoDate(r[opE]);
      const shiftMs = mapEntry.shift * DAY_MS;
      let shiftedStart = sMs !== null ? sMs + shiftMs : null;
      let shiftedEnd = eMs !== null ? eMs + shiftMs : null;
      if (shiftedStart !== null && new Date(shiftedStart).getUTCFullYear() >= 2999) shiftedStart = null;
      if (shiftedEnd !== null && new Date(shiftedEnd).getUTCFullYear() >= 2999) shiftedEnd = null;
      const periodType = opT >= 0 ? (r[opT] ?? 0) : 0;
      // Never emit observation dates preceding the de-identified/top-coded year_of_birth:
      // drop periods wholly before minObsMs and clip surviving intervals at minObsMs.
      if (mapEntry.minObsMs !== null) {
        if (openEndDate === null && shiftedEnd !== null && shiftedEnd < mapEntry.minObsMs) continue;
        if (shiftedStart !== null && shiftedStart < mapEntry.minObsMs) shiftedStart = mapEntry.minObsMs;
      }
      if (openEndDate !== null && shiftedStart !== null) {
        const openEndMs = parseIsoDate(openEndDate);
        if (openEndMs !== null && shiftedStart > openEndMs) {
          shiftedStart = openEndMs;
        }
      }
      if (openEndDate === null && shiftedStart !== null && shiftedEnd !== null && shiftedEnd < shiftedStart) {
        shiftedEnd = shiftedStart;
      }
      if (shiftedStart !== null && (shiftedEnd !== null || openEndDate !== null)) {
        let list = datedByPerson.get(mapEntry.newId);
        if (!list) {
          list = [];
          datedByPerson.set(mapEntry.newId, list);
        }
        list.push({
          start: shiftedStart,
          end: openEndDate !== null ? Infinity : shiftedEnd,
          openEndDate,
          periodType,
        });
      } else {
        undatedRows.push([
          mapEntry.newId,
          startSentinel ? formatUnchangedSentinelDate(r[opS]) : (shiftedStart !== null ? formatIsoDate(shiftedStart) : ''),
          openEndDate !== null ? openEndDate : (shiftedEnd !== null ? formatIsoDate(shiftedEnd) : ''),
          periodType,
        ]);
      }
    }
    const obsRows = [];
    for (const [newId, intervals] of [...datedByPerson.entries()].sort((a, b) => a[0] - b[0])) {
      intervals.sort((a, b) => a.start - b.start || a.end - b.end);
      const merged = [{ ...intervals[0] }];
      for (let k = 1; k < intervals.length; k += 1) {
        const cur = intervals[k];
        const prev = merged[merged.length - 1];
        if (cur.start <= prev.end) {
          if (cur.end > prev.end) {
            prev.end = cur.end;
            prev.openEndDate = cur.openEndDate;
          } else if (cur.openEndDate !== null && prev.openEndDate !== null && cur.openEndDate > prev.openEndDate) {
            prev.openEndDate = cur.openEndDate;
          }
        } else {
          merged.push({ ...cur });
        }
      }
      for (const iv of merged) {
        obsRows.push([
          newId,
          formatIsoDate(iv.start),
          iv.openEndDate !== null ? iv.openEndDate : formatIsoDate(iv.end),
          iv.periodType,
        ]);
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
    || hideKBelowMinCell
    || isSuppressedCount(riskyPersons, minCellCount)
    || isSuppressedCount(totalPersons, minCellCount)
    || isSuppressedCount(totalPersons - riskyPersons, minCellCount);
  const riskPct = riskyDisplaySup ? '—' : `${((riskyPersons / totalPersons) * 100).toFixed(1)}%`;
  const displayRiskyPersons = riskyDisplaySup ? '[suppressed]' : String(riskyPersons);

  // Complementary suppression on k-anonymity chart buckets so total - visible cannot recover a hidden bucket.
  // When grandTotalSuppressed or hideKBelowMinCell is set, drop the chart completely so buckets cannot leak totals or minK >= kThreshold.
  // When minK is suppressed (< minCellCount), collapse Unique (k=1) and At risk (2..k-1) into one At-risk bucket
  // so a zero Unique bucket cannot prove minK >= 2 and pin suppressed cross-tab cells.
  const dropKChart = grandTotalSuppressed || hideKBelowMinCell;
  const collapseUniqueBucket = minCellCount > 0 && isSuppressedCount(minK, minCellCount);
  const rawBuckets = collapseUniqueBucket
    ? [
        { label: `At risk (k < ${kThreshold})`, value: riskyPersons },
        { label: `Safe (k >= ${kThreshold})`, value: Math.max(0, totalPersons - riskyPersons) },
      ]
    : [
        { label: 'Unique (k = 1)', value: uniquePersons },
        { label: `At risk (2..${kThreshold - 1})`, value: Math.max(0, riskyPersons - uniquePersons) },
        { label: `Safe (k >= ${kThreshold})`, value: Math.max(0, totalPersons - riskyPersons) },
      ];
  const bucketSup = rawBuckets.map(b => dropKChart || isSuppressedCount(b.value, minCellCount));
  if (!dropKChart && bucketSup.filter(Boolean).length === 1) {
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
  const kBuckets = dropKChart ? [] : rawBuckets.filter((_, idx) => !bucketSup[idx]);

  // If colTotalSuppressed[5] (the 90+ column) is suppressed, mask agesOver89 everywhere (finding, stats, details)
  // so it can never reveal the hidden 90+ column total and unravel secondary suppressions.
  const agesOver89Sup = colTotalSuppressed[5]
    || (grandTotalSuppressed && agesOver89 === totalPersons)
    || isSuppressedCount(agesOver89, minCellCount);
  const displayAgesOver89 = agesOver89Sup ? '[suppressed]' : String(agesOver89);

  const birthYearAfterRefSup = (grandTotalSuppressed && birthYearAfterRef === totalPersons)
    || isSuppressedCount(birthYearAfterRef, minCellCount)
    || (birthYearAfterRef > 0 && birthYearAfterRef < totalPersons && isSuppressedCount(totalPersons - birthYearAfterRef, minCellCount));
  const displayBirthYearAfterRef = birthYearAfterRefSup ? '[suppressed]' : String(birthYearAfterRef);

  // If grandTotalSuppressed had to hide totalPersons, also mask any person-table finding count that equals totalPersons
  // so no finding row can leak the suppressed grand total.
  for (const f of findings) {
    if (f.category === 'HIPAA Safe Harbor: Age > 89' && agesOver89Sup) {
      f.affectedRows = '[suppressed]';
    } else if (f.category === 'Data quality: Birth year after reference date' && birthYearAfterRefSup) {
      f.affectedRows = '[suppressed]';
    } else if (grandTotalSuppressed && f.table === 'person' && f.rawCount === totalPersons) {
      f.affectedRows = '[suppressed]';
      if (f.category.startsWith('Direct identifier:') || f.category === 'Direct-identifier column name') {
        anyPhiFindingSuppressed = true;
      }
    }
  }
  const safeRows = findings.map(f => [f.severity, f.category, f.table, f.column, f.affectedRows, f.recommendation]);

  const shiftedPersonsSup = (grandTotalSuppressed && shiftedPersonCount === totalPersons)
    || isSuppressedCount(shiftedPersonCount, minCellCount)
    || (shiftedPersonCount > 0 && shiftedPersonCount < totalPersons && isSuppressedCount(totalPersons - shiftedPersonCount, minCellCount));
  const displayShiftedPersons = shiftedPersonsSup ? '[suppressed]' : String(shiftedPersonCount);
  const totalSuppressedCells = suppressed.reduce((sum, row) => sum + row.filter(Boolean).length, 0)
    + rowTotalSuppressed.filter(Boolean).length
    + colTotalSuppressed.filter(Boolean).length
    + (grandTotalSuppressed ? 1 : 0);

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
      'Suppressed Cells': String(totalSuppressedCells),
    },
    details: {
      totalPersons: displayGrandTotal,
      kThreshold,
      minK: displayMinK,
      riskyClasses: dropKChart || isSuppressedCount(riskyClasses, minCellCount) ? '[suppressed]' : riskyClasses,
      riskyPersons: displayRiskyPersons,
      agesOver89: displayAgesOver89,
      birthYearAfterRef: displayBirthYearAfterRef,
      dateShiftedEpoch: shiftedPersonCount > 0,
      dateShiftedPersons: displayShiftedPersons,
      exactDobRows: grandTotalSuppressed && exactDobRows === totalPersons ? '[suppressed]' : suppressSmallCell(exactDobRows, minCellCount),
      phiPatternHits: anyPhiFindingSuppressed || (grandTotalSuppressed && totalPhiPatternHits === totalPersons)
        ? '[suppressed]'
        : suppressSmallCell(totalPhiPatternHits, minCellCount),
      suppressedCells: totalSuppressedCells,
      minCellCount,
      table: { headers: crossHeaders, rows: crossRows, count: crossRows.length },
    },
    plot: !dropKChart && kBuckets.some(b => b.value > 0)
      ? {
          kind: 'hbar',
          title: `Quasi-identifier k-anonymity breakdown (threshold k = ${kThreshold})`,
          xLabel: 'Persons',
          items: kBuckets,
        }
      : null,
    note: `Audited ${displayGrandTotal} persons across ${tableNames.length} table(s): ${highCount} high and ${medCount} medium privacy findings (min k = ${displayMinK}).${shiftedPersonCount > 0 ? ` Date-shifted dates detected for ${displayShiftedPersons} person(s): shifted persons evaluated at per-person death / end of observation / last event.` : ''} Raw identifiers are never logged or exported; RREF- and bounds-verified complementary suppression applied (${totalSuppressedCells} cell(s)/marginal(s) masked). Note: date-shifted exports retain month/day (expert-determination / limited-dataset style, not strict Safe Harbor).`,
  };
}
