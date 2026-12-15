import { missing } from '@neurodesk/datascience-core/table';

function normalize(name) {
  return name.replace(/(\p{Ll}|[0-9])(\p{Lu})/gu, '$1_$2')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_|_$/g, '');
}

export function analyze(table, { trim, deduplicate, dropMissing, normalizeHeaders }) {
  const headers = normalizeHeaders ? table.headers.map(normalize) : table.headers;
  if (headers.includes('') || new Set(headers).size !== headers.length) {
    throw new Error('Header normalization creates empty or duplicate names. Turn it off or rename columns.');
  }
  const seen = new Set();
  const rows = [];
  let trimmed = 0;
  let incomplete = 0;
  let duplicates = 0;
  for (const record of table.rows) {
    const row = trim ? record.map(value => {
      if (value !== value.trim()) trimmed++;
      return value.trim();
    }) : record;
    if (dropMissing && row.some(missing)) {
      incomplete++;
      continue;
    }
    if (deduplicate) {
      const key = JSON.stringify(row);
      if (seen.has(key)) {
        duplicates++;
        continue;
      }
      seen.add(key);
    }
    rows.push(row);
  }
  return {
    headers, rows,
    stats: { Kept: rows.length, 'Duplicates removed': duplicates, 'Incomplete removed': incomplete, 'Cells trimmed': trimmed },
    note: 'Rows keep their order. Duplicate checks use all columns after any trimming.',
  };
}
