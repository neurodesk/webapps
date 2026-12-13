import { column } from '@neurodesk/datascience-core/transform';
import { missing } from '@neurodesk/datascience-core/table';
import { sample } from '@neurodesk/datascience-core/plot-data';

export function analyze(table, { column: name, label, style }) {
  const x = column(table, label);
  const y = column(table, name, true);
  const rows = table.rows.filter(row => !missing(row[y])).map(row => [row[x], Number(row[y])]);
  const visible = sample(rows, 800);
  return {
    headers: ['label', 'value'], rows, stats: { Observations: rows.length, Displayed: visible.length },
    plot: { type: style.toLowerCase(), y: name, x: label, labels: visible.map(r => r[0]), values: visible.map(r => r[1]) },
    note: 'Rows retain file order. Blank measurements are omitted. The chart displays up to 800 evenly spaced rows.',
  };
}
