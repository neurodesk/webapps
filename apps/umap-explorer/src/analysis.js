import { UMAP } from 'umap-js';
import { measurements, annotated } from '@neurodesk/datascience-core/table';
import { scaledColumns } from '@neurodesk/datascience-core/statistics';
import { randomStream } from '@neurodesk/datascience-core/random';
import { plotPoints } from '@neurodesk/datascience-core/plot-data';

export function analyze(table, { features, neighbours, minDist, standardize, seed }) {
  const { data, positions } = measurements(table, features, 2);
  if (data.length <= neighbours || data.length > 5000) {
    throw new Error('Use more complete rows than neighbours and at most 5,000 observations.');
  }
  const columns = scaledColumns(data, features, standardize);
  if (columns.every(c => c.values.every(value => value === 0))) throw new Error('Include a varying feature.');
  const matrix = data.map((_, i) => columns.map(c => c.values[i]));
  const model = new UMAP({ nNeighbors: neighbours, minDist, random: randomStream(seed) });
  const coordinates = model.fit(matrix);
  return {
    ...annotated(table, ['umap_1', 'umap_2'], positions, coordinates),
    stats: { Embedded: data.length, Neighbours: neighbours, Seed: seed },
    plot: plotPoints(coordinates, 'UMAP 1', 'UMAP 2'),
    note: 'Two-dimensional neighbourhood embedding. Incomplete observations have blank coordinates. Interpret local structure cautiously.',
  };
}
