import { missing } from '@neurodesk/datascience-core/table';
import { describe } from '@neurodesk/datascience-core/statistics';

export function analyze(table) {
  const columns = table.columns.map((column, j) => {
    const values = column.numeric
      ? table.rows.filter(row => !missing(row[j])).map(row => Number(row[j]))
      : [];
    const type = !column.distinct ? 'Empty' : column.numeric ? 'Numeric' : 'Text';
    const { mean, sd, min, q1, median, q3, max } = describe(values);
    return [column.name, type, column.missing, column.distinct, mean, sd, min, q1, median, q3, max];
  });
  const unique = new Set(table.rows.map(row => JSON.stringify(row)));
  return {
    headers: ['Column', 'Type', 'Missing', 'Distinct', 'Mean', 'Sample SD', 'Min', 'Q1', 'Median', 'Q3', 'Max'],
    rows: columns,
    stats: {
      Rows: table.rows.length,
      Columns: columns.length,
      'Missing cells': table.columns.reduce((sum, column) => sum + column.missing, 0),
      'Duplicate rows': table.rows.length - unique.size,
    },
    note: 'Distinct counts exclude missing cells. Repeated rows count after their first occurrence.',
  };
}
