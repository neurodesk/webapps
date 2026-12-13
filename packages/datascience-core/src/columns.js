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

export function checkColumns(source, schema, selectors, parameters) {
  for (const [key, field] of Object.entries(schema)) {
    const choices = availableColumns(key, field, source.columns, source.secondary, selectors);
    if (choices && !choices.some(c => c.name === parameters[key])) {
      throw new Error('Choose an available column for ' + field.description);
    }
    if (key === 'features') {
      const names = parameters.features;
      if (!Array.isArray(names) || names.length < field.minimum || names.length > field.maximum) {
        throw new Error('Select between ' + field.minimum + ' and ' + field.maximum + ' numeric features.');
      }
      if (new Set(names).size !== names.length || names.some(name => !source.columns.some(c => c.numeric && c.name === name))) {
        throw new Error('Choose distinct numeric features from this table.');
      }
    }
  }
}
