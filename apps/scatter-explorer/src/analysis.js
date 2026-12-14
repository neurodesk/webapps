import { measurements, missing } from '@neurodesk/datascience-core/table';
import { column } from '@neurodesk/datascience-core/transform';
import { centred, dot } from '@neurodesk/datascience-core/statistics';
import { plotPoints } from '@neurodesk/datascience-core/plot-data';

export function analyze(table, { x, y, group, colour, trend }) {
  const { data, positions } = measurements(table, [x, y], 2);
  const a = centred(data.map(pair => pair[0]));
  const b = centred(data.map(pair => pair[1]));
  if (trend && !a.squares) throw new Error('A trend line requires distinct horizontal values.');
  const slope = trend ? dot(a.deviations, b.deviations) / a.squares : null;
  const labels = new Map();
  const index = column(table, group);
  const points = [];
  const rows = data.map(([u, v], i) => {
    const value = table.rows[positions[i]][index];
    const name = !colour ? 'All rows' : missing(value) ? '(missing)' : value;
    if (!labels.has(name)) labels.set(name, labels.size);
    if (labels.size > 10) throw new Error('Choose at most ten groups or turn off group colours.');
    points.push([u, v, labels.get(name), positions[i] + 1]);
    return [positions[i] + 1, u, v, name, trend ? b.mean + slope * a.deviations[i] : null];
  });
  const plot = plotPoints(points, x, y);
  plot.labels = [...labels.keys()];
  if (trend) plot.line = { x: a.mean, y: b.mean, slope };
  return { headers: ['record', 'horizontal', 'vertical', 'group', 'fitted'], rows, plot,
    stats: { Pairs: data.length, Groups: labels.size, Slope: slope },
    note: 'Point at the plot or use arrow keys to inspect a point. Up to 3,000 points are shown. The trend uses all complete pairs.' };
}
