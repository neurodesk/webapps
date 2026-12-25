import { annotated, measurements } from '@neurodesk/datascience-core/table';
import { scaledColumns } from '@neurodesk/datascience-core/statistics';
import { randomStream } from '@neurodesk/datascience-core/random';

const RESTARTS = 10;
const ITERATION_LIMIT = 100;
const SEED = 42;

function squaredDistance(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = a[i] - b[i];
    sum += diff * diff;
  }
  if (!Number.isFinite(sum)) throw new Error('Rescale the measurements before clustering.');
  return sum;
}

function initCentres(points, k, random) {
  const n = points.length;
  const centres = [points[Math.floor(random() * n)].slice()];
  const distances = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    distances[i] = squaredDistance(points[i], centres[0]);
  }
  while (centres.length < k) {
    let total = 0;
    for (let i = 0; i < n; i++) total += distances[i];
    if (!Number.isFinite(total)) throw new Error('Rescale the measurements before clustering.');
    if (total <= 0) throw new Error('Choose no more clusters than distinct complete observations.');
    const target = random() * total;
    let cumulative = 0;
    let chosen = -1;
    for (let i = 0; i < n; i++) {
      if (distances[i] > 0) chosen = i;
      cumulative += distances[i];
      if (cumulative >= target && distances[i] > 0) break;
    }
    const next = points[chosen].slice();
    centres.push(next);
    if (centres.length < k) {
      for (let i = 0; i < n; i++) {
        const d = squaredDistance(points[i], next);
        if (d < distances[i]) distances[i] = d;
      }
    }
  }
  return centres;
}

function runOnce(points, k, centres) {
  const n = points.length;
  const dims = points[0].length;
  const labels = new Int32Array(n);
  labels.fill(-1);
  for (let iteration = 1; ; iteration++) {
    const sizes = new Int32Array(k);
    const sums = Array.from({ length: k }, () => new Float64Array(dims));
    let changed = false;
    for (let i = 0; i < n; i++) {
      const point = points[i];
      let index = 0;
      let best = squaredDistance(point, centres[0]);
      for (let j = 1; j < k; j++) {
        const candidate = squaredDistance(point, centres[j]);
        if (candidate < best) {
          index = j;
          best = candidate;
        }
      }
      if (labels[i] !== index) changed = true;
      labels[i] = index;
      sizes[index]++;
      const bucket = sums[index];
      for (let d = 0; d < dims; d++) bucket[d] += point[d];
    }
    for (let c = 0; c < k; c++) {
      if (sizes[c] === 0) return null;
    }
    for (let c = 0; c < k; c++) {
      const count = sizes[c];
      const bucket = sums[c];
      const centre = new Array(dims);
      for (let d = 0; d < dims; d++) centre[d] = bucket[d] / count;
      centres[c] = centre;
    }
    if (!changed || iteration === ITERATION_LIMIT) {
      let inertia = 0;
      for (let i = 0; i < n; i++) {
        inertia += squaredDistance(points[i], centres[labels[i]]);
      }
      if (!Number.isFinite(inertia)) throw new Error('Rescale the measurements before clustering.');
      return { labels, centres, inertia, sizes: Array.from(sizes), iteration, converged: !changed };
    }
  }
}

function canonicalOrder({ labels, centres, sizes, inertia, iteration, converged }) {
  const k = centres.length;
  const order = new Int32Array(k);
  order.fill(-1);
  let nextId = 0;
  for (let i = 0; i < labels.length; i++) {
    const oldId = labels[i];
    if (order[oldId] === -1) {
      order[oldId] = nextId++;
      if (nextId === k) break;
    }
  }
  const relabelled = Array.from(labels, id => order[id]);
  const orderedCentres = new Array(k);
  const orderedSizes = new Array(k);
  for (let oldId = 0; oldId < k; oldId++) {
    orderedCentres[order[oldId]] = centres[oldId];
    orderedSizes[order[oldId]] = sizes[oldId];
  }
  return { labels: relabelled, centres: orderedCentres, sizes: orderedSizes, inertia, iteration, converged };
}

function cluster(points, k) {
  const random = randomStream(SEED);
  let best = null;
  for (let start = 0; start < RESTARTS; start++) {
    const centres = initCentres(points, k, random);
    const candidate = runOnce(points, k, centres);
    if (!candidate) continue;
    if (!best || candidate.inertia < best.inertia) {
      best = candidate;
    }
  }
  if (!best) throw new Error('An empty cluster formed. Try fewer clusters or different features.');
  return canonicalOrder(best);
}

export function analyze(table, { features, k, standardize }) {
  if (!Number.isInteger(k) || k < 2 || k > 10) throw new Error('Choose 2 to 10 clusters.');
  const { data, positions } = measurements(table, features, 2);
  if (data.length < k) throw new Error('Choose at most one cluster per complete observation.');
  const columns = scaledColumns(data, features, standardize);
  const points = data.map((_, i) => columns.map(column => column.values[i]));
  const { labels, centres, sizes, inertia, iteration, converged } = cluster(points, k);
  const original = centres.map(centre => centre.map((value, j) => value * columns[j].scale + columns[j].mean));
  const singletons = sizes.filter(size => size === 1).length;
  const baseNote = converged
    ? 'Centres use original units. All features affect clustering. The plot shows the first two.'
    : 'Assignments still changed after 100 iterations. Results are provisional. Try fewer clusters.';
  const singletonNote = singletons === 1
    ? ' Warning: 1 cluster contains a single row, which may reflect an outlier or too many clusters.'
    : singletons > 1
      ? ` Warning: ${singletons} clusters contain a single row, which may reflect outliers or too many clusters.`
      : '';
  return {
    ...annotated(table, ['Cluster'], positions, labels.map(label => [label + 1])),
    stats: {
      Clusters: k,
      'Complete rows': points.length,
      Excluded: table.rows.length - points.length,
      Inertia: inertia,
      Iterations: iteration,
      Converged: converged ? 'Yes' : 'No',
    },
    details: {
      inertia,
      converged,
      singletonClusters: singletons,
      table: {
        headers: ['Cluster', 'Size', ...features],
        rows: original.map((centre, i) => [i + 1, sizes[i], ...centre]),
      },
    },
    note: baseNote + singletonNote,
    plot: {
      type: 'scatter', x: features[0], y: features[1],
      points: data.map(([x, y], i) => [x, y, labels[i]]),
      centres: original,
    },
  };
}
