import { annotated, measurements } from '@neurodesk/datascience-core/table';
import { scaledColumns } from '@neurodesk/datascience-core/statistics';
import { randomStream } from '@neurodesk/datascience-core/random';

const DEFAULT_RESTARTS = 10;
const ITERATION_LIMIT = 100;
const SEED = 42;

function restartCount(n, dims, k) {
  const work = n * dims * k;
  if (work > 4_000_000) return 3;
  if (work > 1_500_000) return 5;
  return DEFAULT_RESTARTS;
}

function initCentres(coords, n, dims, k, random) {
  const centres = new Float64Array(k * dims);
  const first = Math.floor(random() * n);
  for (let d = 0; d < dims; d++) centres[d] = coords[first * dims + d];
  const distances = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const base = i * dims;
    let sum = 0;
    for (let d = 0; d < dims; d++) {
      const diff = coords[base + d] - centres[d];
      sum += diff * diff;
    }
    if (!Number.isFinite(sum)) throw new Error('Rescale the measurements before clustering.');
    distances[i] = sum;
  }
  for (let c = 1; c < k; c++) {
    let total = 0;
    for (let i = 0; i < n; i++) total += distances[i];
    if (!Number.isFinite(total)) throw new Error('Rescale the measurements before clustering.');
    if (total <= 0) throw new Error('Choose no more clusters than distinct complete observations.');
    const target = random() * total;
    let cumulative = 0;
    let chosen = -1;
    for (let i = 0; i < n; i++) {
      const dist = distances[i];
      if (dist > 0) chosen = i;
      cumulative += dist;
      if (cumulative >= target && dist > 0) break;
    }
    const cBase = c * dims;
    const pBase = chosen * dims;
    for (let d = 0; d < dims; d++) centres[cBase + d] = coords[pBase + d];
    if (c + 1 < k) {
      for (let i = 0; i < n; i++) {
        const base = i * dims;
        let sum = 0;
        for (let d = 0; d < dims; d++) {
          const diff = coords[base + d] - centres[cBase + d];
          sum += diff * diff;
        }
        if (sum < distances[i]) distances[i] = sum;
      }
    }
  }
  return centres;
}

function runOnce(coords, n, dims, k, centres) {
  const labels = new Int32Array(n);
  labels.fill(-1);
  const sizes = new Int32Array(k);
  const sums = new Float64Array(k * dims);
  for (let iteration = 1; ; iteration++) {
    sizes.fill(0);
    sums.fill(0);
    let changed = false;
    for (let i = 0; i < n; i++) {
      const base = i * dims;
      let index = 0;
      let best = 0;
      for (let d = 0; d < dims; d++) {
        const diff = coords[base + d] - centres[d];
        best += diff * diff;
      }
      for (let j = 1; j < k; j++) {
        const cBase = j * dims;
        let candidate = 0;
        for (let d = 0; d < dims; d++) {
          const diff = coords[base + d] - centres[cBase + d];
          candidate += diff * diff;
        }
        if (candidate < best) {
          index = j;
          best = candidate;
        }
      }
      if (!Number.isFinite(best)) throw new Error('Rescale the measurements before clustering.');
      if (labels[i] !== index) changed = true;
      labels[i] = index;
      sizes[index]++;
      const sBase = index * dims;
      for (let d = 0; d < dims; d++) sums[sBase + d] += coords[base + d];
    }
    for (let c = 0; c < k; c++) {
      if (sizes[c] === 0) return null;
    }
    for (let c = 0; c < k; c++) {
      const count = sizes[c];
      const cBase = c * dims;
      for (let d = 0; d < dims; d++) centres[cBase + d] = sums[cBase + d] / count;
    }
    if (!changed || iteration === ITERATION_LIMIT) {
      let inertia = 0;
      for (let i = 0; i < n; i++) {
        const base = i * dims;
        const cBase = labels[i] * dims;
        for (let d = 0; d < dims; d++) {
          const diff = coords[base + d] - centres[cBase + d];
          inertia += diff * diff;
        }
      }
      if (!Number.isFinite(inertia)) throw new Error('Rescale the measurements before clustering.');
      const centreRows = Array.from({ length: k }, (_, c) => Array.from(centres.subarray(c * dims, (c + 1) * dims)));
      return { labels, centres: centreRows, inertia, sizes: Array.from(sizes), iteration, converged: !changed };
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

function cluster(coords, n, dims, k, progress) {
  const restarts = restartCount(n, dims, k);
  const random = randomStream(SEED);
  let best = null;
  for (let start = 0; start < restarts; start++) {
    progress?.(0.2 + 0.6 * (start / restarts), `Clustering start ${start + 1} of ${restarts}…`);
    const centres = initCentres(coords, n, dims, k, random);
    const candidate = runOnce(coords, n, dims, k, centres);
    if (!candidate) continue;
    if (!best || candidate.inertia < best.inertia) {
      best = candidate;
    }
  }
  if (!best) throw new Error('An empty cluster formed. Try fewer clusters or different features.');
  return { ...canonicalOrder(best), restarts };
}

export function analyze(table, { features, k, standardize }, _others, progress) {
  if (!Number.isInteger(k) || k < 2 || k > 10) throw new Error('Choose 2 to 10 clusters.');
  const { data, positions } = measurements(table, features, 2);
  if (data.length < k) throw new Error('Choose at most one cluster per complete observation.');
  const columns = scaledColumns(data, features, standardize);
  const n = data.length;
  const dims = columns.length;
  const coords = new Float64Array(n * dims);
  for (let j = 0; j < dims; j++) {
    const col = columns[j].values;
    for (let i = 0; i < n; i++) coords[i * dims + j] = col[i];
  }
  const { labels, centres, sizes, inertia, iteration, converged, restarts } = cluster(coords, n, dims, k, progress);
  const original = centres.map(centre => centre.map((value, j) => value * columns[j].scale + columns[j].mean));
  const singletons = sizes.filter(size => size === 1).length;
  const baseNote = converged
    ? 'Centres use original units. All features affect clustering. The plot shows the first two.'
    : 'Assignments still changed after 100 iterations. Results are provisional. Try fewer clusters.';
  const restartNote = restarts < DEFAULT_RESTARTS
    ? ` Used ${restarts} k-means++ starts (reduced from ${DEFAULT_RESTARTS} for table size).`
    : '';
  const singletonNote = singletons === 1
    ? ' Warning: 1 cluster contains a single row, which may reflect an outlier or too many clusters.'
    : singletons > 1
      ? ` Warning: ${singletons} clusters contain a single row, which may reflect outliers or too many clusters.`
      : '';
  return {
    ...annotated(table, ['Cluster'], positions, labels.map(label => [label + 1])),
    stats: {
      Clusters: k,
      'Complete rows': n,
      Excluded: table.rows.length - n,
      Inertia: inertia,
      Iterations: iteration,
      Converged: converged ? 'Yes' : 'No',
    },
    details: {
      inertia,
      converged,
      restarts,
      singletonClusters: singletons,
      table: {
        headers: ['Cluster', 'Size', ...features],
        rows: original.map((centre, i) => [i + 1, sizes[i], ...centre]),
      },
    },
    note: baseNote + restartNote + singletonNote,
    plot: {
      type: 'scatter', x: features[0], y: features[1],
      points: data.map(([x, y], i) => [x, y, labels[i]]),
      centres: original,
    },
  };
}
