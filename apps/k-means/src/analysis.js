import { annotated, measurements } from '@neurodesk/datascience-core/table';
import { scaledColumns } from '@neurodesk/datascience-core/statistics';

function squaredDistance(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] - b[i]) ** 2;
  if (!Number.isFinite(sum)) throw new Error('Rescale the measurements before clustering.');
  return sum;
}

function nearest(point, centres) {
  let index = 0;
  let distance = squaredDistance(point, centres[0]);
  for (let j = 1; j < centres.length; j++) {
    const candidate = squaredDistance(point, centres[j]);
    if (candidate < distance) {
      index = j;
      distance = candidate;
    }
  }
  return { index, distance };
}

function cluster(points, k) {
  // A deterministic farthest-first initialization, breaking ties by input order.
  const centres = [points[0]];
  while (centres.length < k) {
    let farthest = 0;
    let next;
    for (const point of points) {
      const { distance } = nearest(point, centres);
      if (distance > farthest) {
        farthest = distance;
        next = point;
      }
    }
    if (!next) throw new Error('Choose no more clusters than distinct complete observations.');
    centres.push(next);
  }

  const labels = new Array(points.length);
  const limit = 100;
  for (let iteration = 1; ; iteration++) {
    const sizes = Array(k).fill(0);
    const sums = centres.map(centre => centre.map(() => 0));
    let changed = false;
    points.forEach((point, i) => {
      const { index } = nearest(point, centres);
      if (labels[i] !== index) changed = true;
      labels[i] = index;
      sizes[index]++;
      for (let j = 0; j < point.length; j++) sums[index][j] += point[j];
    });
    if (sizes.includes(0)) throw new Error('An empty cluster formed. Try fewer clusters or different features.');
    sums.forEach((sum, i) => {
      centres[i] = sum.map(value => value / sizes[i]);
    });
    if (!changed || iteration === limit) {
      // Even at the limit, report means and inertia for the exported partition.
      const inertia = points.reduce((sum, point, i) => sum + squaredDistance(point, centres[labels[i]]), 0);
      if (!Number.isFinite(inertia)) throw new Error('Rescale the measurements before clustering.');
      return { labels, centres, inertia, sizes, iteration, converged: !changed };
    }
  }
}

export function analyze(table, { features, k, standardize }) {
  if (!Number.isInteger(k) || k < 2 || k > 10) throw new Error('Choose 2 to 10 clusters.');
  const { data, positions } = measurements(table, features, 2);
  if (data.length < k) throw new Error('Choose at most one cluster per complete observation.');
  const columns = scaledColumns(data, features, standardize);
  const points = data.map((_, i) => columns.map(column => column.values[i]));
  const { labels, centres, sizes, inertia, iteration, converged } = cluster(points, k);
  const original = centres.map(centre => centre.map((value, j) => value * columns[j].scale + columns[j].mean));
  return {
    ...annotated(table, ['Cluster'], positions, labels.map(label => [label + 1])),
    stats: {
      Clusters: k, 'Complete rows': points.length, Excluded: table.rows.length - points.length,
      Iterations: iteration, Converged: converged ? 'Yes' : 'No',
    },
    details: {
      inertia, converged,
      table: {
        headers: ['Cluster', 'Size', ...features],
        rows: original.map((centre, i) => [i + 1, sizes[i], ...centre]),
      },
    },
    note: converged
      ? 'Centres use original units. All features affect clustering. The plot shows the first two.'
      : 'Assignments still changed after 100 iterations. Results are provisional. Try fewer clusters.',
    plot: {
      type: 'scatter', x: features[0], y: features[1],
      points: data.map(([x, y], i) => [x, y, labels[i]]),
      centres: original,
    },
  };
}
