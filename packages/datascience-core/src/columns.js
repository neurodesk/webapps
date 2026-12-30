import { defaultsFor, selectDefaultFeatures } from './column-defaults.js';

export function availableColumns(key, field, columns, secondary, selectors) {
  if (field.type !== 'string' || field.enum || field.default !== undefined) return null;
  const spec = selectors[key];
  if (spec?.kind === 'right') return secondary[0] ?? [];
  if (spec?.kind === 'any' || key === 'group') return columns;
  return columns.filter(column => column.numeric);
}

const PREFERRED_KEY_NAME = /(?:^|[\s._-])(?:id|key|code)$|[a-z](?:ID|Id|Key|Code)$/;
const ROW_NUMBER_KEY_NAME = /^(?:index|row[\s._-]?(?:names?|num(?:ber)?|no|index|id)|unnamed:\s*\d+)$/i;

function buildValueSets(source, candidates) {
  const sets = new Map();
  if (!source?.headers || !source?.rows?.length) return sets;
  const sampleRows = source.rows.length > 200 ? source.rows.slice(0, 200) : source.rows;
  const headerIndex = new Map(source.headers.map((name, i) => [name, i]));
  for (const column of candidates) {
    const index = headerIndex.get(column.name);
    if (index === undefined) continue;
    const set = new Set();
    for (const row of sampleRows) {
      const value = String(row[index] ?? '').trim();
      if (value) set.add(value);
    }
    sets.set(column.name, set);
  }
  return sets;
}

function computeOverlapWithReference(sets, referenceName, candidates) {
  const scores = new Map();
  const refSet = sets.get(referenceName);
  if (!refSet?.size) return scores;
  for (const column of candidates) {
    if (column.name === referenceName) continue;
    const other = sets.get(column.name);
    if (!other?.size) continue;
    const [smaller, larger] = refSet.size <= other.size ? [refSet, other] : [other, refSet];
    let shared = 0;
    for (const value of smaller) {
      if (larger.has(value)) shared++;
    }
    scores.set(column.name, shared);
  }
  return scores;
}

function computeMaxOverlapMap(sets, candidates) {
  const names = candidates.map(c => c.name);
  const maxOverlap = new Map(names.map(name => [name, 0]));
  const byValue = new Map();
  names.forEach((name, idx) => {
    const set = sets.get(name);
    if (!set?.size) return;
    for (const value of set) {
      let owners = byValue.get(value);
      if (!owners) {
        owners = [];
        byValue.set(value, owners);
      }
      owners.push(idx);
    }
  });
  const n = names.length;
  const pairCounts = new Map();
  for (const owners of byValue.values()) {
    if (owners.length < 2) continue;
    for (let i = 0; i < owners.length; i++) {
      const a = owners[i];
      for (let j = i + 1; j < owners.length; j++) {
        const b = owners[j];
        const key = a * n + b;
        const next = (pairCounts.get(key) ?? 0) + 1;
        pairCounts.set(key, next);
        if (next > maxOverlap.get(names[a])) maxOverlap.set(names[a], next);
        if (next > maxOverlap.get(names[b])) maxOverlap.set(names[b], next);
      }
    }
  }
  return maxOverlap;
}

function hasValues(column) {
  if (!column) return false;
  if (typeof column.nonBlank === 'number') return column.nonBlank > 0;
  if (typeof column.present === 'number') return column.present > 0;
  if (typeof column.distinct === 'number') return column.distinct > 0;
  return true;
}

function isRowNumberColumn(column, counterpart) {
  return Boolean(
    column?.generatedHeader
    || column?.rowNumber
    || counterpart?.generatedHeader
    || counterpart?.rowNumber
    || ROW_NUMBER_KEY_NAME.test(column?.name ?? ''),
  );
}

// Prefer semantic names when present. Never interpret an identifier or the
// prediction target as an unrequested model feature.
export function resolveSettings(source, schema, selectors, requested = {}, { current } = {}) {
  const { columns, secondary = [] } = source;
  const values = defaultsFor(columns, schema, requested);
  const used = new Set(Object.keys(selectors).map(key => requested[key]).filter(Boolean));
  const rightColumns = secondary[0] ?? [];
  const hasRightSelector = rightColumns.length > 0 && Object.values(selectors).some(spec => spec?.kind === 'right');
  const rightByName = hasRightSelector ? new Map(rightColumns.map(c => [c.name, c])) : null;
  const rightHasValues = hasRightSelector && rightColumns.some(hasValues);
  let cachedValueSets = null;

  for (const [key, spec] of Object.entries(selectors)) {
    if (requested[key] !== undefined) continue;
    const allCandidates = availableColumns(key, schema[key], columns, secondary, selectors);
    const populated = allCandidates.filter(hasValues);
    const candidates = populated.length ? populated : allCandidates;
    const preferred = spec.prefer
      .map(name => candidates.find(c => c.name.toLowerCase() === name && (!spec.preferNumeric || c.numeric)))
      .filter(Boolean);
    const right = spec.kind === 'right';
    const matching = right ? candidates.find(c => c.name === values.leftKey) : null;

    let shared = [];
    if (!right && hasRightSelector) {
      const hasMatchInfo = source.sharedKeyMatches && Object.keys(source.sharedKeyMatches).length > 0;
      const matches = source.sharedKeyMatches ?? {};
      const keyTier = column => {
        const lower = column.name.toLowerCase();
        if (spec.prefer.includes(lower) || PREFERRED_KEY_NAME.test(column.name)) return 0;
        if (!column.numeric) return 1;
        return 2;
      };
      const allShared = candidates.filter(c => rightByName.has(c.name) && (!rightHasValues || hasValues(rightByName.get(c.name))));
      const nonRowNumber = allShared.filter(c => !isRowNumberColumn(c, rightByName.get(c.name)));
      const sharedPool = nonRowNumber.length ? nonRowNumber : allShared;
      shared = sharedPool.sort((a, b) => {
        if (hasMatchInfo) {
          const aPositive = Number((matches[a.name] ?? 0) > 0);
          const bPositive = Number((matches[b.name] ?? 0) > 0);
          if (bPositive !== aPositive) return bPositive - aPositive;
        }
        const tierDiff = keyTier(a) - keyTier(b);
        if (tierDiff !== 0) return tierDiff;
        const matchDiff = (matches[b.name] ?? 0) - (matches[a.name] ?? 0);
        if (matchDiff !== 0) return matchDiff;
        return b.distinct - a.distinct;
      });
    }

    let pool;
    const directCandidate = (right ? [matching, ...preferred] : [...shared, ...preferred])
      .find(c => c && (right || spec.allowReuse || !used.has(c.name)));

    if (directCandidate) {
      values[key] = directCandidate.name;
      if (!right) used.add(values[key]);
      continue;
    }

    if (spec.overlapWith) {
      cachedValueSets ??= buildValueSets(source, candidates);
      const reference = values[spec.overlapWith];
      const scores = computeOverlapWithReference(cachedValueSets, reference, candidates);
      pool = [...candidates].sort((a, b) => (scores.get(b.name) ?? 0) - (scores.get(a.name) ?? 0)
        || Number(b.distinct > 1) - Number(a.distinct > 1)
        || Number(!b.numeric) - Number(!a.numeric)
        || b.distinct - a.distinct);
    } else if (spec.preferOverlap) {
      cachedValueSets ??= buildValueSets(source, candidates);
      const maxScores = computeMaxOverlapMap(cachedValueSets, candidates);
      pool = [...candidates].sort((a, b) => (maxScores.get(b.name) ?? 0) - (maxScores.get(a.name) ?? 0)
        || Number(b.distinct > 1) - Number(a.distinct > 1)
        || Number(!b.numeric) - Number(!a.numeric)
        || b.distinct - a.distinct);
    } else {
      pool = candidates.filter(c => !c.identifier);
      if (spec.kind === 'any') {
        pool.sort((a, b) => spec.preferNumeric ? Number(b.numeric) - Number(a.numeric) : a.distinct - b.distinct);
      }
    }

    const ordered = [...pool, ...candidates];
    const selected = ordered.find(c => c && (right || spec.allowReuse || !used.has(c.name)));
    values[key] = selected?.name ?? candidates[0]?.name ?? '';
    if (!right) used.add(values[key]);
  }
  if (schema.features && !requested.features) {
    const eligible = columns.filter(c => c.numeric && !c.identifier && c.name !== values.target && c.name !== values.group);
    values.features = selectDefaultFeatures(eligible, schema.features.minimum ?? 0, schema.features.maximum ?? 32);
  }
  const selected = key => columns.find(c => c.name === values[key]);
  if (schema.calculate && requested.calculate === undefined) {
    if (current?.calculate && (!schema.calculate.enum || schema.calculate.enum.includes(current.calculate))) {
      values.calculate = current.calculate;
    }
    if (values.calculate !== 'None' &&
        (!selected('column')?.numeric || !selected('operand')?.numeric || values.column === values.operand)) {
      values.calculate = 'None';
    }
  }
  if (schema.summary && requested.summary === undefined) {
    if (current?.summary && (!schema.summary.enum || schema.summary.enum.includes(current.summary))) {
      values.summary = current.summary;
    }
    if (!selected('column')?.numeric) values.summary = 'Count';
  }
  if (schema.colour && requested.colour === undefined) {
    if (current?.colour === false) {
      values.colour = false;
    } else {
      const group = selected('group');
      values.colour = Boolean(group && group.distinct + Number(group.missing > 0) <= 10);
    }
  }
  if (current?.column && values.column !== undefined && values.column !== current.column) {
    for (const key of ['filter', 'value', 'rename']) {
      if (schema[key] && requested[key] === undefined && schema[key].default !== undefined) {
        values[key] = schema[key].default;
      }
    }
  }
  return values;
}

export function validationError(field, message) {
  const error = new Error(message);
  if (field) error.field = field;
  return error;
}

function defaultLabel(key) {
  if (typeof document === 'undefined' || !key) return null;
  const escaped = key.replace(/["\\]/g, '\\$&');
  return document.querySelector('label[for="' + escaped + '"]')?.textContent?.trim() || null;
}

export function formatValidationIssue(issue, schema, getLabel) {
  const key = typeof issue?.path?.[0] === 'string' ? issue.path[0] : null;
  const field = key ? schema?.[key] : null;
  const resolvedLabel = typeof getLabel === 'function' ? getLabel(key) : defaultLabel(key);
  const label = resolvedLabel || key || 'this setting';

  if (key === 'features') {
    if (issue.code === 'too_small') {
      const minimum = field?.minimum ?? issue.minimum ?? 1;
      const noun = minimum === 1 ? 'feature' : 'features';
      return validationError(key, 'Select at least ' + minimum + ' numeric ' + noun + '.');
    }
    if (issue.code === 'too_big') {
      const maximum = field?.maximum ?? issue.maximum ?? 32;
      return validationError(key, 'Select at most ' + maximum + ' numeric features.');
    }
    return validationError(key, 'Select valid numeric features.');
  }

  if (field?.enum) {
    return validationError(key, 'Choose a valid option for ' + label + '.');
  }

  if (field?.type === 'number' || field?.type === 'integer') {
    const hasMin = field.minimum !== undefined;
    const hasMax = field.maximum !== undefined;
    if (field.type === 'integer' && issue.code === 'invalid_type' && issue.expected === 'int') {
      if (hasMin && hasMax) {
        return validationError(key, 'Enter a whole number between ' + field.minimum + ' and ' + field.maximum + ' for ' + label + '.');
      }
      return validationError(key, 'Enter a whole number for ' + label + '.');
    }
    if (issue.code === 'not_multiple_of' && field.multipleOf !== undefined) {
      return validationError(key, 'Enter a multiple of ' + field.multipleOf + ' for ' + label + '.');
    }
    if (['too_small', 'too_big', 'invalid_type', 'not_multiple_of'].includes(issue.code)) {
      if (hasMin && hasMax) {
        return validationError(key, 'Enter a value between ' + field.minimum + ' and ' + field.maximum + ' for ' + label + '.');
      }
      if (hasMin) {
        return validationError(key, 'Enter a value of at least ' + field.minimum + ' for ' + label + '.');
      }
      if (hasMax) {
        return validationError(key, 'Enter a value of at most ' + field.maximum + ' for ' + label + '.');
      }
      return validationError(key, 'Enter a valid number for ' + label + '.');
    }
  }

  if (field?.type === 'boolean') {
    return validationError(key, 'Choose a valid setting for ' + label + '.');
  }

  if (field?.type === 'string') {
    return validationError(key, 'Enter a valid value for ' + label + '.');
  }

  if (issue?.code === 'unrecognized_keys' && Array.isArray(issue.keys) && issue.keys.length) {
    return validationError(null, 'Unknown setting: ' + issue.keys.join(', ') + '.');
  }

  return validationError(key, key ? 'Check the value for ' + label + '.' : 'Check the settings.');
}

export function mergeTableFiles(staged, incoming, { minimum = 1, maximum = 1, replace = false } = {}) {
  if (!incoming.length) return [];
  if (maximum <= 1) return incoming;
  if (incoming.length >= minimum) return incoming;
  if (staged.length > 0 && staged.length < minimum) return [...staged, ...incoming];
  if (!replace && staged.length > 0 && staged.length + incoming.length <= maximum) {
    return [...staged, ...incoming];
  }
  return incoming;
}

export function reconcileTargetExclusion({ checked, available, autoExcluded, previous, next, activeExcluded, maximum = 32 }) {
  const selected = new Set(checked);
  const auto = new Set(autoExcluded);
  if (next && selected.has(next)) {
    selected.delete(next);
    auto.add(next);
  }
  if (
    previous
    && previous !== next
    && !activeExcluded.has(previous)
    && auto.has(previous)
    && available.includes(previous)
  ) {
    if (!selected.has(previous) && selected.size < maximum) {
      selected.add(previous);
    }
    auto.delete(previous);
  }
  return { checked: selected, autoExcluded: auto };
}

export function checkColumns(source, schema, selectors, parameters) {
  for (const [key, field] of Object.entries(schema)) {
    const choices = availableColumns(key, field, source.columns, source.secondary, selectors);
    if (choices && !choices.some(c => c.name === parameters[key])) {
      throw validationError(key, 'Choose an available column for ' + (field.description ?? key));
    }
    if (key === 'features') {
      const names = parameters.features;
      const minimum = field.minimum ?? 0;
      const maximum = field.maximum ?? 32;
      if (!Array.isArray(names) || names.length < minimum || names.length > maximum) {
        throw validationError('features', 'Select between ' + minimum + ' and ' + maximum + ' numeric features.');
      }
      if (new Set(names).size !== names.length || names.some(name => !source.columns.some(c => c.numeric && c.name === name))) {
        throw validationError('features', 'Choose distinct numeric features from this table.');
      }
      const conflict = schema.target && parameters.target && names.includes(parameters.target)
        ? parameters.target
        : schema.group && parameters.group && names.includes(parameters.group)
          ? parameters.group
          : null;
      if (conflict) {
        throw validationError('features', 'Choose distinct columns: features cannot include ' + conflict + '.');
      }
    }
  }
}
