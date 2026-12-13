import { numericIndices, missing } from '@neurodesk/datascience-core/table';
import { describe } from '@neurodesk/datascience-core/statistics';

export function analyze(table, { features, method }) {
  const rows = table.rows.map(row => [...row]);
  const scales = numericIndices(table, features).map(j => {
    const values = rows.filter(row => !missing(row[j])).map(row => Number(row[j]));
    const { mean, sd, min, max } = describe(values);
    const [offset, scale] = method === 'min-max' ? [min, max - min] : [mean, sd];
    for (const row of rows) {
      if (!missing(row[j])) row[j] = scale ? (Number(row[j]) - offset) / scale : 0;
    }
    return { column: table.headers[j], offset, scale, observations: values.length };
  });
  return {
    headers: table.headers, rows, details: { scales },
    stats: { Method: method, Features: features.length, Constants: scales.filter(item => !item.scale).length, Rows: rows.length },
    note: 'Constants map to zero. Missing cells stay unchanged. JSON lists each offset and scale.',
  };
}
