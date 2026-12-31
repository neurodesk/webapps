// Pure column and default-setting helpers, kept apart from table.js so the
// workspace on the main thread does not bundle the CSV parser.

export function isMostlyMissing(column) {
  return typeof column.present === 'number' && column.missing > column.present;
}

export function selectDefaultFeatures(candidates, minimum = 0, maximum = 32) {
  const dense = candidates.filter(column => !isMostlyMissing(column));
  const required = minimum ?? 0;
  if (dense.length >= Math.max(1, required)) {
    return dense.slice(0, maximum).map(column => column.name);
  }
  const ordered = [...candidates].sort((a, b) => a.missing - b.missing);
  return ordered.slice(0, maximum).map(column => column.name);
}

// Resolve the same defaults for the browser controls and automation. Keep strings
// until a method selects a column, so IDs and leading zeros survive the round trip.
export function defaultsFor(columns, schema, requested = {}) {
  const numericCandidates = columns.filter(column => column.numeric && !column.identifier);
  const numbers = numericCandidates.map(column => column.name);
  const allNumbers = columns.filter(column => column.numeric).map(column => column.name);
  const params = {};
  for (const [key, field] of Object.entries(schema)) {
    if (requested[key] !== undefined) params[key] = requested[key];
    else if (field.default !== undefined) params[key] = field.default;
    else if (key === 'features') {
      params[key] = selectDefaultFeatures(numericCandidates, field.minimum ?? 0, field.maximum ?? 32);
    } else if (key === 'group') {
      const candidates = columns.filter(column => column.present !== 0 && column.distinct && column.name !== requested.column);
      // Prefer a categorical variable and leave a numeric measurement available.
      function score(column) {
        if (column.identifier) return 2;
        if (!column.numeric) return 0;
        return numbers.length === 1 ? 3 : 1;
      }
      params.group = candidates.sort((a, b) => score(a) - score(b) || a.distinct - b.distinct)[0]?.name;
    } else {
      params[key] = numbers.find(name => name !== params.group && name !== params.x && name !== requested.y)
        ?? allNumbers.find(name => name !== params.group && name !== params.x && name !== requested.y);
    }
  }
  return params;
}
