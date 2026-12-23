import {
  isSuppressedCount,
  toCsv,
} from './privacy.js';

/**
 * Built-in Book-of-OHDSI / OMOP CDM read-only SQL query templates.
 * Supports OHDSI SqlRender parameter syntax (@cdmDatabaseSchema, @vocabDatabaseSchema, @targetConceptId).
 */
export const OMOP_SQL_TEMPLATES = {
  top_conditions: {
    label: 'Top conditions by patient count',
    sql: [
      'SELECT c.concept_id, c.concept_name, COUNT(DISTINCT co.person_id) AS patients, COUNT(*) AS records',
      'FROM @cdmDatabaseSchema.condition_occurrence co',
      'LEFT JOIN @vocabDatabaseSchema.concept c ON co.condition_concept_id = c.concept_id',
      'GROUP BY c.concept_id, c.concept_name',
      'ORDER BY patients DESC',
      'LIMIT 25',
    ].join('\n'),
  },
  top_drugs: {
    label: 'Top drug exposures by patient count',
    sql: [
      'SELECT c.concept_id, c.concept_name, COUNT(DISTINCT de.person_id) AS patients, COUNT(*) AS exposures',
      'FROM @cdmDatabaseSchema.drug_exposure de',
      'LEFT JOIN @vocabDatabaseSchema.concept c ON de.drug_concept_id = c.concept_id',
      'GROUP BY c.concept_id, c.concept_name',
      'ORDER BY patients DESC',
      'LIMIT 25',
    ].join('\n'),
  },
  person_demographics: {
    label: 'Person demographics by gender',
    sql: [
      'SELECT p.gender_concept_id, c.concept_name AS gender, COUNT(*) AS persons, MIN(p.year_of_birth) AS min_yob, MAX(p.year_of_birth) AS max_yob',
      'FROM @cdmDatabaseSchema.person p',
      'LEFT JOIN @vocabDatabaseSchema.concept c ON p.gender_concept_id = c.concept_id',
      'GROUP BY p.gender_concept_id, c.concept_name',
      'ORDER BY persons DESC',
    ].join('\n'),
  },
  visit_mix: {
    label: 'Visit volume by OMOP care setting',
    sql: [
      'SELECT v.visit_concept_id, COUNT(*) AS visits, COUNT(DISTINCT v.person_id) AS patients',
      'FROM @cdmDatabaseSchema.visit_occurrence v',
      'GROUP BY v.visit_concept_id',
      'ORDER BY visits DESC',
      'LIMIT 25',
    ].join('\n'),
  },
  measurement_summary: {
    label: 'Numeric measurement summary by concept',
    sql: [
      'SELECT m.measurement_concept_id, COUNT(*) AS records, AVG(m.value_as_number) AS mean_val, MIN(m.value_as_number) AS min_val, MAX(m.value_as_number) AS max_val',
      'FROM @cdmDatabaseSchema.measurement m',
      'WHERE m.value_as_number IS NOT NULL',
      'GROUP BY m.measurement_concept_id',
      'ORDER BY records DESC',
      'LIMIT 25',
    ].join('\n'),
  },
  obs_period_coverage: {
    label: 'Observation period start/end summary',
    sql: [
      'SELECT period_type_concept_id, COUNT(*) AS periods, COUNT(DISTINCT person_id) AS patients, MIN(observation_period_start_date) AS earliest_start, MAX(observation_period_end_date) AS latest_end',
      'FROM @cdmDatabaseSchema.observation_period',
      'GROUP BY period_type_concept_id',
      'ORDER BY periods DESC',
    ].join('\n'),
  },
};

const FORBIDDEN_SQL_KEYWORD = /\b(?:DROP|DELETE|UPDATE|INSERT|ALTER|CREATE|TRUNCATE|ATTACH|DETACH|COPY|PRAGMA|EXEC|EXECUTE|CALL|MERGE|REPLACE|GRANT|REVOKE)\b/i;

/**
 * Substitute OHDSI SqlRender `@param` placeholders cleanly (stripping schema prefixes
 * like `@cdmDatabaseSchema.` for local in-memory table resolution while keeping numeric/identifier values safe).
 */
export function renderOhdsiSql(sqlText, params = {}) {
  const schema = String(params.cdmSchema ?? 'cdm').replace(/[^A-Za-z0-9_]/g, '') || 'cdm';
  const vocab = String(params.vocabSchema ?? schema).replace(/[^A-Za-z0-9_]/g, '') || schema;
  const conceptId = String(params.targetConceptId ?? '').replace(/[^0-9]/g, '');

  const renderedForExport = String(sqlText ?? '')
    .replace(/@cdmDatabaseSchema\b/gi, schema)
    .replace(/@vocabDatabaseSchema\b/gi, vocab)
    .replace(/@targetConceptId\b/gi, conceptId || '0');

  const localSql = String(sqlText ?? '')
    .replace(/@cdmDatabaseSchema\./gi, '')
    .replace(/@vocabDatabaseSchema\./gi, '')
    .replace(/@targetConceptId\b/gi, conceptId || '0');

  return { renderedForExport, localSql };
}

function stripSqlComments(sql) {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (!inSingle && !inDouble && ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (!inSingle && !inDouble && ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 1;
      out += ' ';
      continue;
    }
    if (ch === '\'' && !inDouble) {
      if (inSingle && next === '\'') {
        out += '\'\'';
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      out += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
    } else {
      out += ch;
    }
  }
  return out.trim();
}

/**
 * Mask single- and double-quoted strings with spaces so keyword/semicolon safety checks
 * never false-positive on clinical string literals like 'Drop attack' or 'a; b'.
 */
function stripQuotedLiterals(sql) {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '\'' && !inDouble) {
      if (inSingle && next === '\'') {
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      out += ' ';
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ' ';
      continue;
    }
    out += (inSingle || inDouble) ? ' ' : ch;
  }
  return out;
}

function splitTopLevelCommas(expr) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === '\'' && !inDouble) {
      if (inSingle && expr[i + 1] === '\'') {
        cur += '\'\'';
        i += 1;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === '(') depth += 1;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) {
        parts.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function unquoteIdent(token) {
  return String(token ?? '').trim().replace(/^["`](.*)["`]$/, '$1').toLowerCase();
}

function normalizeExprKey(expr) {
  return String(expr ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function parseLiteral(raw) {
  const s = raw.trim();
  if (/^NULL$/i.test(s)) return null;
  if (/^'(?:[^']|'')*'$/.test(s)) return s.slice(1, -1).replace(/''/g, '\'');
  if (/^[+-]?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  return undefined;
}

function toComparable(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return val;
  const s = String(val).trim();
  if (/^[+-]?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

/**
 * Strip balanced outer parentheses only when the opening '(' at index 0 matches the closing ')' at the end.
 */
function stripBalancedParens(text) {
  let s = text.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let wrapsAll = true;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (ch === '\'' && !inDouble) {
        if (inSingle && s[i + 1] === '\'') {
          i += 1;
          continue;
        }
        inSingle = !inSingle;
      } else if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
      } else if (!inSingle && !inDouble) {
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth === 0 && i < s.length - 1) {
            wrapsAll = false;
            break;
          }
        }
      }
    }
    if (!wrapsAll) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitBooleanTopLevel(text, keyword) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let betweenAndPending = false;
  const kwLen = keyword.length;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\'' && !inDouble) {
      if (inSingle && text[i + 1] === '\'') {
        cur += '\'\'';
        i += 1;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === '(') depth += 1;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (depth === 0) {
        // Track BETWEEN ... AND ... so the AND inside BETWEEN is never split as boolean AND
        if (keyword === 'AND') {
          const bSlice = text.slice(i, i + 7);
          const bBefore = i === 0 ? ' ' : text[i - 1];
          const bAfter = i + 7 >= text.length ? ' ' : text[i + 7];
          if (bSlice.toUpperCase() === 'BETWEEN' && /[\s(]/.test(bBefore) && /[\s(]/.test(bAfter)) {
            betweenAndPending = true;
          }
        }
        const slice = text.slice(i, i + kwLen);
        const before = i === 0 ? ' ' : text[i - 1];
        const after = i + kwLen >= text.length ? ' ' : text[i + kwLen];
        if (slice.toUpperCase() === keyword && /[\s)]/.test(before) && /[\s(]/.test(after)) {
          if (keyword === 'AND' && betweenAndPending) {
            betweenAndPending = false;
          } else {
            parts.push(cur.trim());
            cur = '';
            i += kwLen - 1;
            continue;
          }
        }
      }
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

const IDENT_REF_RE = /^[A-Za-z_"`][A-Za-z0-9_.\-"`]*$/;
const AGG_CALL_RE = /^(COUNT|SUM|AVG|MIN|MAX)\s*\(\s*(DISTINCT\s+)?(\*|[A-Za-z_"`][A-Za-z0-9_.\-"`]*)\s*\)$/i;

function compareValues(lhs, op, rhs) {
  if (lhs === null || rhs === null) return false;
  if (op === '=') return lhs === rhs || String(lhs) === String(rhs);
  if (op === '!=' || op === '<>') return lhs !== rhs && String(lhs) !== String(rhs);
  if (typeof lhs === 'number' && typeof rhs === 'number') {
    if (op === '<') return lhs < rhs;
    if (op === '<=') return lhs <= rhs;
    if (op === '>') return lhs > rhs;
    if (op === '>=') return lhs >= rhs;
  }
  const ls = String(lhs);
  const rs = String(rhs);
  if (op === '<') return ls < rs;
  if (op === '<=') return ls <= rs;
  if (op === '>') return ls > rs;
  if (op === '>=') return ls >= rs;
  return false;
}

function compilePredicate(rawText, validateRef = null) {
  const s = stripBalancedParens(rawText);
  if (!s) throw new Error('Empty WHERE/HAVING predicate.');

  const orParts = splitBooleanTopLevel(s, 'OR');
  if (orParts.length > 1) {
    const fns = orParts.map(p => compilePredicate(p, validateRef));
    return getVal => fns.some(fn => fn(getVal));
  }

  const andParts = splitBooleanTopLevel(s, 'AND');
  if (andParts.length > 1) {
    const fns = andParts.map(p => compilePredicate(p, validateRef));
    return getVal => fns.every(fn => fn(getVal));
  }

  const notM = s.match(/^NOT\s+(.+)$/i);
  if (notM) {
    const inner = compilePredicate(notM[1], validateRef);
    return getVal => !inner(getVal);
  }

  const isNullM = s.match(/^(.+?)\s+IS\s+(NOT\s+)?NULL$/i);
  if (isNullM) {
    const lhsRef = isNullM[1].trim();
    if (validateRef) validateRef(lhsRef);
    const negated = Boolean(isNullM[2]);
    return getVal => {
      const val = getVal(lhsRef);
      const isNull = val === null || val === undefined || val === '';
      return negated ? !isNull : isNull;
    };
  }

  const betweenM = s.match(/^(.+?)\s+(NOT\s+)?BETWEEN\s+(.+?)\s+AND\s+(.+)$/i);
  if (betweenM) {
    const lhsRef = betweenM[1].trim();
    if (validateRef) validateRef(lhsRef);
    const negated = Boolean(betweenM[2]);
    const loLit = parseLiteral(betweenM[3]);
    const hiLit = parseLiteral(betweenM[4]);
    const loRef = loLit === undefined ? betweenM[3].trim() : null;
    const hiRef = hiLit === undefined ? betweenM[4].trim() : null;
    if (loRef && validateRef) validateRef(loRef);
    if (hiRef && validateRef) validateRef(hiRef);
    return getVal => {
      const lhs = toComparable(getVal(lhsRef));
      const lo = toComparable(loRef ? getVal(loRef) : loLit);
      const hi = toComparable(hiRef ? getVal(hiRef) : hiLit);
      if (lhs === null || lo === null || hi === null) return false;
      const inRange = compareValues(lhs, '>=', lo) && compareValues(lhs, '<=', hi);
      return negated ? !inRange : inRange;
    };
  }

  const inM = s.match(/^(.+?)\s+(NOT\s+)?IN\s*\((.+)\)$/i);
  if (inM) {
    const lhsRef = inM[1].trim();
    if (validateRef) validateRef(lhsRef);
    const negated = Boolean(inM[2]);
    const vals = splitTopLevelCommas(inM[3]).map(v => {
      const lit = parseLiteral(v);
      if (lit === undefined) throw new Error(`Unsupported IN list value: "${v}"`);
      return toComparable(lit);
    });
    return getVal => {
      const lhs = toComparable(getVal(lhsRef));
      if (lhs === null) return false;
      const hit = vals.some(v => v === lhs || String(v) === String(lhs));
      return negated ? !hit : hit;
    };
  }

  const likeM = s.match(/^(.+?)\s+(NOT\s+)?I?LIKE\s+('(?:[^']|'')*')$/i);
  if (likeM) {
    const lhsRef = likeM[1].trim();
    if (validateRef) validateRef(lhsRef);
    const negated = Boolean(likeM[2]);
    const pat = parseLiteral(likeM[3]);
    const reStr = '^' + String(pat).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$';
    const regex = new RegExp(reStr, 'i');
    return getVal => {
      const lhs = getVal(lhsRef);
      if (lhs === null || lhs === undefined) return false;
      const hit = regex.test(String(lhs));
      return negated ? !hit : hit;
    };
  }

  // Binary comparison (=, !=, <>, <=, >=, <, >) outside quotes
  const cmpM = s.match(/^(.+?)\s*(=|!=|<>|<=|>=|<|>)\s*(.+)$/);
  if (cmpM) {
    const lhsRef = cmpM[1].trim();
    const op = cmpM[2];
    const rhsRaw = cmpM[3].trim();
    const lhsLit = parseLiteral(lhsRef);
    const rhsLit = parseLiteral(rhsRaw);
    if (lhsLit === undefined && validateRef) validateRef(lhsRef);
    if (rhsLit === undefined && validateRef) validateRef(rhsRaw);
    return getVal => {
      const lhs = toComparable(lhsLit !== undefined ? lhsLit : getVal(lhsRef));
      const rhs = toComparable(rhsLit !== undefined ? rhsLit : getVal(rhsRaw));
      return compareValues(lhs, op, rhs);
    };
  }

  throw new Error(`Unsupported WHERE/HAVING predicate: "${rawText.trim()}"`);
}

function parseSelectItem(raw) {
  const asM = raw.match(/^(.+?)\s+AS\s+([A-Za-z_"`][A-Za-z0-9_"`-]*)$/i);
  const expr = (asM ? asM[1] : raw).trim();
  const explicitAlias = asM ? unquoteIdent(asM[2]) : null;

  const aggM = expr.match(AGG_CALL_RE);
  if (aggM) {
    const fn = aggM[1].toUpperCase();
    const distinct = Boolean(aggM[2]);
    const arg = aggM[3].trim();
    const defaultName = `${fn.toLowerCase()}_${arg === '*' ? 'all' : unquoteIdent(arg.split('.').pop())}`;
    return {
      kind: 'agg',
      fn,
      distinct,
      arg,
      exprKey: normalizeExprKey(expr),
      alias: explicitAlias ?? defaultName,
    };
  }

  if (expr === '*' || /^[A-Za-z_"`][A-Za-z0-9_"`-]*\.\*$/.test(expr)) {
    return { kind: 'star', expr, alias: '*' };
  }

  if (!IDENT_REF_RE.test(expr)) {
    throw new Error(`Unsupported SELECT expression: "${expr}". Use column references or COUNT/SUM/AVG/MIN/MAX aggregates.`);
  }

  const colName = unquoteIdent(expr.split('.').pop());
  return {
    kind: 'col',
    expr,
    exprKey: normalizeExprKey(expr),
    alias: explicitAlias ?? colName,
  };
}

/**
 * Pure-JS read-only OMOP SQL executor supporting SELECT [DISTINCT], FROM, [LEFT|INNER] JOIN ON,
 * WHERE (nested parentheses, AND/OR/NOT, =, !=, <>, <, <=, >, >=, BETWEEN, IN, IS [NOT] NULL, LIKE),
 * GROUP BY, aggregates (COUNT(*), COUNT(DISTINCT), SUM, AVG, MIN, MAX), HAVING, ORDER BY
 * (by alias or aggregate expression), and LIMIT ... [OFFSET ...].
 */
export function executeOmopSql(tables, sqlInput, { maxRows = 5000, minCellCount = 0 } = {}) {
  const cleaned = stripSqlComments(sqlInput).replace(/;\s*$/, '').trim();
  if (!cleaned) throw new Error('Enter a SELECT SQL query or choose a built-in OMOP template.');

  const unquotedScan = stripQuotedLiterals(cleaned);
  if (unquotedScan.includes(';')) {
    throw new Error('Only a single read-only SELECT statement is allowed per execution.');
  }
  if (FORBIDDEN_SQL_KEYWORD.test(unquotedScan)) {
    throw new Error('Write/DDL SQL statements are blocked; OMOP SQL Workbench is strictly read-only.');
  }
  if (!/^SELECT\b/i.test(cleaned)) {
    throw new Error('Query must start with SELECT.');
  }

  // Parse top-level clauses cleanly
  const clauseRegex = /\b(SELECT\s+DISTINCT|SELECT|FROM|WHERE|GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|OFFSET)\b/gi;
  const matches = [];
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === '\'' && !inDouble) {
      if (inSingle && cleaned[i + 1] === '\'') {
        i += 1;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === '(') depth += 1;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (depth === 0) {
        clauseRegex.lastIndex = i;
        const m = clauseRegex.exec(cleaned);
        if (m && m.index === i) {
          matches.push({ key: m[1].toUpperCase().replace(/\s+/g, ' '), start: m.index, end: m.index + m[0].length });
          i = m.index + m[0].length - 1;
        }
      }
    }
  }

  const clauses = {};
  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].start : cleaned.length;
    clauses[cur.key] = cleaned.slice(cur.end, nextStart).trim();
  }

  const isDistinct = 'SELECT DISTINCT' in clauses;
  const selectExpr = clauses['SELECT DISTINCT'] ?? clauses.SELECT ?? '';
  const fromExpr = clauses.FROM ?? '';
  if (!selectExpr || !fromExpr) {
    throw new Error('Query requires both SELECT and FROM clauses.');
  }

  // Parse FROM + optional JOINs
  const joinSplitRe = /\b((?:LEFT\s+(?:OUTER\s+)?|INNER\s+)?JOIN)\b/gi;
  const joinParts = [];
  let lastIdx = 0;
  let jm;
  while ((jm = joinSplitRe.exec(fromExpr)) !== null) {
    joinParts.push({
      joinType: joinParts.length ? joinParts[joinParts.length - 1].nextJoin : null,
      text: fromExpr.slice(lastIdx, jm.index).trim(),
      nextJoin: jm[1].toUpperCase(),
    });
    lastIdx = jm.index + jm[0].length;
  }
  joinParts.push({
    joinType: joinParts.length ? joinParts[joinParts.length - 1].nextJoin : null,
    text: fromExpr.slice(lastIdx).trim(),
    nextJoin: null,
  });

  // Allow quoted identifiers and hyphenated/dotted CSV handoff table names (e.g. "gibleed_5.3_omop-table1")
  const parseTableRef = text => {
    const m = text.match(/^(?:([A-Za-z0-9_"`]+)\.)?("[^"]+"|`[^`]+`|[A-Za-z0-9_.-]+)(?:\s+(?:AS\s+)?("[^"]+"|`[^`]+`|[A-Za-z0-9_-]+))?$/i);
    if (!m) throw new Error(`Invalid table reference: "${text}"`);
    const prefix = m[1] ? unquoteIdent(m[1]) : '';
    const rawName = unquoteIdent(m[2]);
    // If the unsplit prefix.rawName matches an actual loaded table (e.g. gibleed_5.3_omop-table1), use it whole
    const combined = prefix ? `${prefix}.${rawName}` : rawName;
    const tblName = Object.hasOwn(tables, combined) ? combined : rawName;
    const alias = m[3] ? unquoteIdent(m[3]) : tblName;
    return { tblName, alias };
  };

  const baseRef = parseTableRef(joinParts[0].text);
  const baseTable = tables[baseRef.tblName];
  if (!baseTable) {
    throw new Error(`Table "${baseRef.tblName}" not found in loaded bundle. Available tables: ${Object.keys(tables).sort().slice(0, 12).join(', ')}.`);
  }

  const tableAliases = [{
    tbl: baseTable,
    alias: baseRef.alias,
    missingOptional: false,
    colMap: new Map(baseTable.columns.map((c, idx) => [c.toLowerCase(), idx])),
  }];
  let workingTuples = baseTable.rows.map(r => [r]);

  const makeResolver = aliases => {
    const cache = new Map();
    const hasMissingOptional = aliases.some(a => a.missingOptional);
    const resolveLoc = ref => {
      let loc = cache.get(ref);
      if (loc !== undefined) return loc;
      const clean = ref.trim();
      const dot = clean.indexOf('.');
      if (dot >= 0) {
        const al = unquoteIdent(clean.slice(0, dot));
        const col = unquoteIdent(clean.slice(dot + 1));
        const tIdx = aliases.findIndex(a => a.alias === al);
        if (tIdx < 0) {
          throw new Error(`Unknown table alias "${al}" in column reference "${ref}".`);
        }
        if (aliases[tIdx].missingOptional) {
          loc = null;
        } else if (aliases[tIdx].colMap.has(col)) {
          loc = [tIdx, aliases[tIdx].colMap.get(col)];
        } else {
          throw new Error(`Unknown column "${col}" in table "${aliases[tIdx].alias}".`);
        }
      } else {
        const col = unquoteIdent(clean);
        loc = null;
        for (let tIdx = 0; tIdx < aliases.length; tIdx += 1) {
          if (aliases[tIdx].colMap.has(col)) {
            loc = [tIdx, aliases[tIdx].colMap.get(col)];
            break;
          }
        }
        if (!loc && !hasMissingOptional) {
          throw new Error(`Unknown column "${col}".`);
        }
      }
      cache.set(ref, loc);
      return loc;
    };

    const get = (tuple, ref) => {
      const loc = resolveLoc(ref);
      if (!loc) return null;
      const srcRow = tuple[loc[0]];
      return srcRow ? srcRow[loc[1]] : null;
    };
    get.validate = ref => {
      if (!IDENT_REF_RE.test(ref.trim())) {
        throw new Error(`Unsupported column expression: "${ref.trim()}"`);
      }
      resolveLoc(ref);
    };
    get.canonicalKey = ref => {
      const loc = resolveLoc(ref);
      return loc ? `${loc[0]}:${loc[1]}` : `opt:${normalizeExprKey(ref)}`;
    };
    return get;
  };

  // Execute hash-joins (O(N+M)) for each JOIN clause
  for (let ji = 1; ji < joinParts.length; ji += 1) {
    const jp = joinParts[ji];
    const isLeft = jp.joinType.startsWith('LEFT');
    const onM = jp.text.match(/^(.+?)\s+ON\s+([A-Za-z_"`][A-Za-z0-9_.\-"`]*)\s*=\s*([A-Za-z_"`][A-Za-z0-9_.\-"`]*)$/i);
    if (!onM) throw new Error(`JOIN must specify an equality ON condition: "${jp.text}"`);
    const rightRef = parseTableRef(onM[1].trim());
    const rightTable = tables[rightRef.tblName];
    const leftResolver = makeResolver(tableAliases);
    if (!rightTable) {
      if (isLeft) {
        tableAliases.push({ tbl: { columns: [] }, alias: rightRef.alias, missingOptional: true, colMap: new Map() });
        for (const tup of workingTuples) tup.push(null);
        continue;
      }
      throw new Error(`Joined table "${rightRef.tblName}" not found in loaded bundle.`);
    }

    const leftExpr = onM[2].trim();
    const rightExpr = onM[3].trim();
    const leftPrefix = leftExpr.includes('.') ? unquoteIdent(leftExpr.split('.')[0]) : '';
    const rightPrefix = rightExpr.includes('.') ? unquoteIdent(rightExpr.split('.')[0]) : '';
    const rightKeyCol = rightPrefix === rightRef.alias
      ? unquoteIdent(rightExpr.split('.')[1])
      : leftPrefix === rightRef.alias
        ? unquoteIdent(leftExpr.split('.')[1])
        : unquoteIdent(rightExpr.split('.').pop());
    const leftKeyRef = rightPrefix === rightRef.alias ? leftExpr : rightExpr;
    leftResolver.validate(leftKeyRef);

    const rightColMap = new Map(rightTable.columns.map((c, idx) => [c.toLowerCase(), idx]));
    if (!rightColMap.has(rightKeyCol)) {
      throw new Error(`Unknown JOIN key column "${rightKeyCol}" in table "${rightRef.tblName}".`);
    }
    const rIdx = rightColMap.get(rightKeyCol);
    const indexMap = new Map();
    for (const rr of rightTable.rows) {
      const k = rr[rIdx];
      if (k === null || k === undefined) continue;
      const ks = String(k);
      let bucket = indexMap.get(ks);
      if (!bucket) {
        bucket = [];
        indexMap.set(ks, bucket);
      }
      bucket.push(rr);
    }

    const joined = [];
    for (const tup of workingTuples) {
      const lk = leftResolver(tup, leftKeyRef);
      const matchesRight = lk !== null && lk !== undefined ? indexMap.get(String(lk)) : null;
      if (matchesRight && matchesRight.length) {
        for (const rr of matchesRight) {
          joined.push([...tup, rr]);
          if (joined.length > 500_000) throw new Error('Join result exceeded 500,000-row browser safety cap; add a WHERE filter.');
        }
      } else if (isLeft) {
        joined.push([...tup, null]);
      }
    }
    tableAliases.push({ tbl: rightTable, alias: rightRef.alias, missingOptional: false, colMap: rightColMap });
    workingTuples = joined;
  }

  const getField = makeResolver(tableAliases);

  // WHERE filter (compiled recursive-descent parser with full parenthesized boolean precedence)
  if (clauses.WHERE) {
    const whereFn = compilePredicate(clauses.WHERE, getField.validate);
    workingTuples = workingTuples.filter(tup => whereFn(ref => getField(tup, ref)));
  }

  // Expand SELECT * / alias.* and validate all SELECT expressions
  const rawItems = splitTopLevelCommas(selectExpr);
  const selectItems = [];
  for (const rawItem of rawItems) {
    const parsed = parseSelectItem(rawItem);
    if (parsed.kind === 'star') {
      const starAlias = parsed.expr.endsWith('.*') ? unquoteIdent(parsed.expr.slice(0, -2)) : null;
      for (const { tbl, alias } of tableAliases) {
        if (starAlias && alias !== starAlias) continue;
        for (const col of tbl.columns) {
          selectItems.push({ kind: 'col', expr: `${alias}.${col}`, exprKey: normalizeExprKey(`${alias}.${col}`), alias: col });
        }
      }
    } else {
      if (parsed.kind === 'col') getField.validate(parsed.expr);
      else if (parsed.arg !== '*') getField.validate(parsed.arg);
      selectItems.push(parsed);
    }
  }

  const hasAgg = selectItems.some(it => it.kind === 'agg') || Boolean(clauses['GROUP BY']);
  const groupCols = clauses['GROUP BY'] ? splitTopLevelCommas(clauses['GROUP BY']) : [];
  for (const gc of groupCols) getField.validate(gc);

  // Track which SELECT column indices are pure GROUP BY key columns by exact (tableIdx, colIdx) identity,
  // so selecting a same-named column from a different joined table (e.g. c2.concept_name when grouping by
  // c1.concept_name) is NOT treated as a group key and stays masked in small groups.
  const groupKeyCanon = new Set(groupCols.map(gc => getField.canonicalKey(gc)));
  const groupKeyColIndices = new Set();
  selectItems.forEach((it, idx) => {
    if (it.kind !== 'col') return;
    if (groupKeyCanon.has(getField.canonicalKey(it.expr))) {
      groupKeyColIndices.add(idx);
    }
  });

  const headers = selectItems.map(it => it.alias);
  const countColIndices = new Set(
    selectItems
      .map((it, idx) => (it.kind === 'agg' && it.fn === 'COUNT' ? idx : -1))
      .filter(idx => idx >= 0),
  );

  // Map expressions, canonical locations, and aliases -> exact output column index for HAVING & ORDER BY
  const exprToIdx = new Map();
  const canonToIdx = new Map();
  const aliasToIdx = new Map();
  selectItems.forEach((it, idx) => {
    if (it.exprKey && !exprToIdx.has(it.exprKey)) exprToIdx.set(it.exprKey, idx);
    if (it.kind === 'col') {
      const ck = getField.canonicalKey(it.expr);
      if (!canonToIdx.has(ck)) canonToIdx.set(ck, idx);
    }
    if (!aliasToIdx.has(it.alias)) aliasToIdx.set(it.alias, idx);
  });

  const resolveOutputColIdx = ref => {
    const clean = ref.trim();
    const norm = normalizeExprKey(clean);
    if (exprToIdx.has(norm)) return exprToIdx.get(norm);
    if (aliasToIdx.has(unquoteIdent(clean))) return aliasToIdx.get(unquoteIdent(clean));
    if (IDENT_REF_RE.test(clean)) {
      try {
        const ck = getField.canonicalKey(clean);
        if (canonToIdx.has(ck)) return canonToIdx.get(ck);
      } catch {
        // Fall through to unqualified alias lookup
      }
    }
    const short = unquoteIdent(clean.includes('.') ? clean.split('.').pop() : clean);
    if (aliasToIdx.has(short)) return aliasToIdx.get(short);
    return -1;
  };

  let havingFn = null;
  if (clauses.HAVING) {
    const validHavingRef = ref => {
      if (resolveOutputColIdx(ref) < 0) {
        throw new Error(`Unknown HAVING reference: "${ref}"`);
      }
    };
    havingFn = compilePredicate(clauses.HAVING, validHavingRef);
  }

  let resultRecords = [];
  let havingBlockedSmallGroups = 0;

  if (hasAgg) {
    const groups = new Map();
    for (const tup of workingTuples) {
      const key = groupCols.length
        ? groupCols.map(g => String(getField(tup, g) ?? '\u0000')).join('\u0001')
        : '__ALL__';
      let bucket = groups.get(key);
      if (!bucket) {
        bucket = [];
        groups.set(key, bucket);
      }
      bucket.push(tup);
    }
    if (!groups.size && !groupCols.length) groups.set('__ALL__', []);

    for (const bucket of groups.values()) {
      const outVals = new Array(selectItems.length);
      let minGroupCount = bucket.length;
      for (let colIdx = 0; colIdx < selectItems.length; colIdx += 1) {
        const it = selectItems[colIdx];
        if (it.kind === 'col') {
          outVals[colIdx] = bucket.length ? getField(bucket[0], it.expr) : null;
        } else if (it.fn === 'COUNT') {
          if (it.arg === '*') {
            outVals[colIdx] = bucket.length;
          } else if (it.distinct) {
            const s = new Set();
            for (const r of bucket) {
              const v = getField(r, it.arg);
              if (v !== null && v !== undefined && v !== '') s.add(String(v));
            }
            outVals[colIdx] = s.size;
            if (s.size > 0 && s.size < minGroupCount) minGroupCount = s.size;
          } else {
            let c = 0;
            for (const r of bucket) {
              const v = getField(r, it.arg);
              if (v !== null && v !== undefined && v !== '') c += 1;
            }
            outVals[colIdx] = c;
            if (c > 0 && c < minGroupCount) minGroupCount = c;
          }
        } else {
          const vals = [];
          for (const r of bucket) {
            const v = getField(r, it.arg);
            if (v !== null && v !== undefined && v !== '') vals.push(v);
          }
          if (!vals.length) {
            outVals[colIdx] = null;
          } else if (it.fn === 'SUM' || it.fn === 'AVG') {
            const nums = vals.map(Number).filter(Number.isFinite);
            const sum = nums.reduce((a, b) => a + b, 0);
            outVals[colIdx] = nums.length ? (it.fn === 'SUM' ? Number(sum.toFixed(4)) : Number((sum / nums.length).toFixed(4))) : null;
          } else if (it.fn === 'MIN' || it.fn === 'MAX') {
            const allNum = vals.every(v => Number.isFinite(Number(v)));
            if (allNum) {
              const nums = vals.map(Number);
              outVals[colIdx] = it.fn === 'MIN' ? Math.min(...nums) : Math.max(...nums);
            } else {
              const strs = vals.map(String).sort();
              outVals[colIdx] = it.fn === 'MIN' ? strs[0] : strs[strs.length - 1];
            }
          }
        }
      }
      const isSmallGroup = minCellCount > 0 && (
        isSuppressedCount(bucket.length, minCellCount)
        || isSuppressedCount(minGroupCount, minCellCount)
      );
      if (havingFn) {
        // Prevent HAVING probing (e.g. HAVING COUNT(*) = 1) from leaking suppressed small groups
        if (isSmallGroup) {
          havingBlockedSmallGroups += 1;
          continue;
        }
        if (!havingFn(ref => outVals[resolveOutputColIdx(ref)])) continue;
      }
      resultRecords.push({ vals: outVals, groupSize: bucket.length, isSmallGroup });
    }
  } else {
    for (const tup of workingTuples) {
      const outVals = selectItems.map(it => getField(tup, it.expr));
      resultRecords.push({ vals: outVals, groupSize: 1, isSmallGroup: false });
    }
  }

  if (isDistinct) {
    const seen = new Set();
    resultRecords = resultRecords.filter(rec => {
      const k = rec.vals.map(v => String(v ?? '\u0000')).join('\u0001');
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  if (clauses['ORDER BY']) {
    const specs = splitTopLevelCommas(clauses['ORDER BY']).map(part => {
      const m = part.match(/^(.+?)(?:\s+(ASC|DESC))?$/i);
      const rawKey = m[1].trim();
      const colIdx = resolveOutputColIdx(rawKey);
      if (colIdx < 0) {
        throw new Error(`Unknown ORDER BY column or expression: "${rawKey}"`);
      }
      return { colIdx, desc: (m[2] ?? 'ASC').toUpperCase() === 'DESC' };
    });
    resultRecords.sort((a, b) => {
      for (const { colIdx, desc } of specs) {
        const av = toComparable(a.vals[colIdx]);
        const bv = toComparable(b.vals[colIdx]);
        if (av === bv) continue;
        if (av === null) return 1;
        if (bv === null) return -1;
        const cmp = (typeof av === 'number' && typeof bv === 'number') ? av - bv : String(av).localeCompare(String(bv));
        if (cmp !== 0) return desc ? -cmp : cmp;
      }
      return 0;
    });
  }

  const totalBeforeLimit = resultRecords.length;
  let limit = maxRows;
  let offset = 0;
  if (clauses.LIMIT) {
    const limM = clauses.LIMIT.match(/^(\d+)(?:\s+OFFSET\s+(\d+))?$/i);
    if (limM) {
      limit = Math.min(maxRows, Number.parseInt(limM[1], 10));
      if (limM[2]) offset = Number.parseInt(limM[2], 10);
    } else {
      throw new Error(`Invalid LIMIT clause: "${clauses.LIMIT}"`);
    }
  }
  if (clauses.OFFSET) {
    const offVal = Number.parseInt(clauses.OFFSET, 10);
    if (!Number.isFinite(offVal) || offVal < 0) throw new Error(`Invalid OFFSET clause: "${clauses.OFFSET}"`);
    offset = offVal;
  }

  const sliced = resultRecords.slice(offset, offset + limit);
  const rows = sliced.map(rec => rec.vals.map(v => v ?? ''));
  const suppressedRowFlags = sliced.map(rec => rec.isSmallGroup);

  return {
    headers,
    rows,
    suppressedRowFlags,
    groupKeyColIndices,
    totalBeforeLimit,
    isAggregate: hasAgg,
    countColIndices,
    havingBlockedSmallGroups,
    truncated: totalBeforeLimit > offset + limit,
  };
}

/**
 * OMOP SQL Workbench Engine:
 * Executes read-only OHDSI SqlRender-parameterized SQL templates or custom SELECT queries
 * locally in browser memory against loaded OMOP CDM tables, applying full-row small-cell
 * suppression on grouped/aggregate queries when `minCellCount > 0`.
 */
export function runSqlStudio(bundle, params = {}) {
  const { tables, cdmVersion } = bundle;
  const templateId = String(params.templateId ?? 'top_conditions');
  const customSql = String(params.customSql ?? '').trim();
  const cdmSchema = String(params.cdmSchema ?? 'cdm').trim() || 'cdm';
  const vocabSchema = String(params.vocabSchema ?? cdmSchema).trim() || cdmSchema;
  const maxRows = Math.max(1, Math.min(5000, Number(params.maxRows ?? 500)));
  const minCellCount = Math.max(0, Number(params.minCellCount ?? 5));

  if (!Object.keys(tables).length) {
    throw new Error('Load an OMOP CDM ZIP archive or CSV/Parquet tables to query.');
  }

  const useCustom = templateId === 'custom' || Boolean(customSql);
  const effectiveTemplateId = useCustom ? 'custom' : templateId;
  const activeSql = useCustom
    ? customSql
    : (OMOP_SQL_TEMPLATES[templateId]?.sql ?? OMOP_SQL_TEMPLATES.top_conditions.sql);
  if (!activeSql) {
    throw new Error('Enter a SELECT SQL statement when using Custom SQL mode.');
  }

  const { renderedForExport, localSql } = renderOhdsiSql(activeSql, {
    cdmSchema,
    vocabSchema,
    targetConceptId: params.targetConceptId,
  });

  const t0 = performance.now();
  const exec = executeOmopSql(tables, localSql, { maxRows, minCellCount });
  const elapsedMs = Number((performance.now() - t0).toFixed(1));

  // Enforce strict small-cell suppression on ALL grouped/aggregate queries (whether or not COUNT(*) was selected).
  // In any suppressed group, mask EVERY column except the GROUP BY key columns (both text and numeric values).
  let suppressedRows = 0;
  const displayRows = exec.rows.map((row, rowIdx) => {
    if (!exec.isAggregate || minCellCount <= 0) return row;
    let rowSmall = Boolean(exec.suppressedRowFlags[rowIdx]);
    if (!rowSmall) {
      for (const cIdx of exec.countColIndices) {
        const n = Number(row[cIdx]);
        if (Number.isFinite(n) && isSuppressedCount(n, minCellCount)) {
          rowSmall = true;
          break;
        }
      }
    }
    if (!rowSmall) return row;
    suppressedRows += 1;
    return row.map((cell, colIdx) => (exec.groupKeyColIndices.has(colIdx) ? cell : '[suppressed]'));
  });

  // Build quick bar chart if aggregate query has a label + numeric count column
  let plot = null;
  if (exec.isAggregate && exec.headers.length >= 2 && exec.countColIndices.size > 0) {
    const countIdx = [...exec.countColIndices][0];
    const visibleRows = displayRows
      .filter(r => r[countIdx] !== '[suppressed]' && Number.isFinite(Number(r[countIdx])) && Number(r[countIdx]) > 0)
      .slice(0, 12);
    const groupPool = [...exec.groupKeyColIndices].filter(i => i !== countIdx && !exec.countColIndices.has(i));
    const pool = groupPool.length
      ? groupPool
      : exec.headers.map((_, i) => i).filter(i => i !== countIdx && !exec.countColIndices.has(i));
    const isIdHeader = h => /(?:^|_)id$/i.test(String(h ?? '').trim());
    const isDescriptiveHeader = h => /(?:name|title|label|desc|domain|gender|sex|setting|category|type|stratum|status|concept_code|source_value)/i.test(String(h ?? '').trim()) && !isIdHeader(h);
    const hasNonBlank = idx => visibleRows.some(r => String(r[idx] ?? '').trim() !== '' && r[idx] !== '[suppressed]');
    const hasNonNumericText = idx => visibleRows.some(r => {
      const s = String(r[idx] ?? '').trim();
      return s !== '' && s !== '[suppressed]' && !/^[+-]?\d+(?:\.\d+)?$/.test(s);
    });
    const labelIdx = pool.find(i => isDescriptiveHeader(exec.headers[i]) && hasNonBlank(i))
      ?? pool.find(i => !isIdHeader(exec.headers[i]) && hasNonNumericText(i))
      ?? pool.find(i => !isIdHeader(exec.headers[i]) && hasNonBlank(i))
      ?? pool.find(i => hasNonBlank(i))
      ?? pool[0]
      ?? -1;
    if (labelIdx >= 0 && visibleRows.length) {
      const items = visibleRows.map(r => ({ label: String(r[labelIdx] || '(blank)'), value: Number(r[countIdx]) }));
      plot = {
        kind: 'hbar',
        title: OMOP_SQL_TEMPLATES[effectiveTemplateId]?.label ?? 'SQL query summary',
        xLabel: exec.headers[countIdx],
        items,
      };
    }
  }

  const sqlScript = `-- OMOP SQL Workbench (CDM ${cdmVersion || 'v5.x'})\n-- Read-only query rendered with @cdmDatabaseSchema=${cdmSchema}, @vocabDatabaseSchema=${vocabSchema}\n${renderedForExport};\n`;

  const suppressionNote = exec.isAggregate && minCellCount > 0
    ? ` Small-cell suppression (<${minCellCount}) applied to all non-key columns in small groups (${suppressedRows} row(s) masked${exec.havingBlockedSmallGroups ? `; ${exec.havingBlockedSmallGroups} small group(s) withheld before HAVING` : ''}).`
    : ' Row-level SELECT results are unsuppressed and can be downloaded or handed off locally; verify privacy rules before sharing.';

  return {
    headers: exec.headers,
    rows: displayRows.slice(0, 500),
    count: displayRows.length,
    csv: toCsv(exec.headers, displayRows, { spreadsheetSafe: true }),
    transferCsv: toCsv(exec.headers, displayRows, { spreadsheetSafe: false }),
    sqlScript,
    stats: {
      'Query Mode': exec.isAggregate ? 'Aggregate (grouped)' : 'Row-level SELECT',
      'Rows Returned': displayRows.length,
      'Total Matches': exec.totalBeforeLimit,
      'Columns': exec.headers.length,
      'Execution Time': `${elapsedMs} ms`,
      'Suppressed Rows': exec.isAggregate && minCellCount > 0 ? suppressedRows : 'N/A (row-level)',
    },
    details: {
      templateId: effectiveTemplateId,
      isAggregate: exec.isAggregate,
      rowsReturned: displayRows.length,
      totalMatches: exec.totalBeforeLimit,
      truncated: exec.truncated,
      elapsedMs,
      suppressedRows,
      havingBlockedSmallGroups: exec.havingBlockedSmallGroups,
      minCellCount,
    },
    plot,
    note: `Executed read-only OMOP SQL query in ${elapsedMs} ms (${displayRows.length} of ${exec.totalBeforeLimit} row(s) returned across ${exec.headers.length} column(s)).${suppressionNote}`,
  };
}
