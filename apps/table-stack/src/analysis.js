import { checkSize, unique } from '@neurodesk/datascience-core/transform';

export function analyze(first, { mode, track }, others) {
  const files = [first, ...others];
  const headers = [...new Set(files.flatMap(file => file.headers))];
  if (mode === 'Strict' && files.some(file => file.headers.length !== headers.length)) {
    throw new Error('Column sets differ. Choose Union to keep every column.');
  }
  checkSize(files.reduce((sum, file) => sum + file.rows.length, 0), headers.length + Number(track));
  const rows = [];
  for (const file of files) {
    const indices = headers.map(name => file.headers.indexOf(name));
    for (const row of file.rows) {
      const values = indices.map(j => row[j] ?? '');
      if (track) values.push(file.filename);
      rows.push(values);
    }
  }
  if (track) headers.push(unique(headers, 'source_file'));
  return { headers, rows, stats: { Files: files.length, Rows: rows.length, Columns: headers.length },
    note: 'Rows follow file selection order. Fields are matched by exact header name.' };
}
