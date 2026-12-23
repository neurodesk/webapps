import { defaultsFor } from './table.js';

export function availableColumns(key, field, columns, secondary, selectors) {
  if (field.type !== 'string' || field.enum || field.default !== undefined) return null;
  const spec = selectors[key];
  if (spec?.kind === 'right') return secondary[0] ?? [];
  if (spec?.kind === 'any' || key === 'group') return columns;
  return columns.filter(column => column.numeric);
}

// Prefer semantic names when present. Never interpret an identifier or the
// prediction target as an unrequested model feature.
export function resolveSettings(source, schema, selectors, requested = {}) {
  const { columns, secondary = [] } = source;
  const values = defaultsFor(columns, schema, requested);
  const used = new Set(Object.keys(selectors).map(key => requested[key]).filter(Boolean));
  for (const [key, spec] of Object.entries(selectors)) {
    if (requested[key] !== undefined) continue;
    const candidates = availableColumns(key, schema[key], columns, secondary, selectors);
    const preferred = spec.prefer.map(name => candidates.find(c => c.name.toLowerCase() === name && (!spec.preferNumeric || c.numeric)));
    const pool = candidates.filter(c => !c.identifier);
    if (spec.kind === 'any') {
      pool.sort((a, b) => spec.preferNumeric ? Number(b.numeric) - Number(a.numeric) : a.distinct - b.distinct);
    }
    const right = spec.kind === 'right';
    const matching = right ? candidates.find(c => c.name === values.leftKey) : null;
    const selected = matching ?? [...preferred, ...pool, ...candidates].find(c => c && (right || spec.allowReuse || !used.has(c.name)));
    values[key] = selected?.name ?? candidates[0]?.name ?? '';
    if (!right) used.add(values[key]);
  }
  if (schema.features && !requested.features) {
    values.features = columns.filter(c => c.numeric && !c.identifier && c.name !== values.target && c.name !== values.group)
      .slice(0, schema.features.maximum).map(c => c.name);
  }
  const selected = key => columns.find(c => c.name === values[key]);
  if (schema.calculate && requested.calculate === undefined &&
      (!selected('column')?.numeric || !selected('operand')?.numeric || values.column === values.operand)) {
    values.calculate = 'None';
  }
  if (schema.summary && requested.summary === undefined && !selected('column')?.numeric) values.summary = 'Count';
  if (schema.colour && requested.colour === undefined) {
    const group = selected('group');
    values.colour = Boolean(group && group.distinct + Number(group.missing > 0) <= 10);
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
