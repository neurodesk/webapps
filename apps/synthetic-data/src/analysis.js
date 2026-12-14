import { randomStream, normal } from '@neurodesk/datascience-core/random';
import { plotPoints } from '@neurodesk/datascience-core/plot-data';

export function analyze(table, { rows: count, rho, shift, seed }) {
  const random = randomStream(seed);
  const rows = Array.from({ length: count }, (_, i) => {
    const group = i % 2;
    const x = normal(random);
    const y = rho * x + Math.sqrt(1 - rho ** 2) * normal(random);
    return [i + 1, group ? 'B' : 'A', x + group * shift, y + group * shift];
  });
  return {
    headers: ['id', 'group', 'x', 'y'], rows,
    stats: { Rows: count, Seed: seed, 'Within-group ρ': rho, 'Reference rows': table.rows.length },
    plot: { ...plotPoints(rows.map(([, group, x, y]) => [x, y, Number(group === 'B')]), 'x', 'y'), labels: ['A', 'B'] },
    note: 'Simulated measurements for teaching and testing only. The reference table does not influence generation.',
  };
}
