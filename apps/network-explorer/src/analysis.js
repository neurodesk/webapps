import { column } from '@neurodesk/datascience-core/transform';
import { missing } from '@neurodesk/datascience-core/table';

export function analyze(table, { source, destination }) {
  const x = column(table, source);
  const y = column(table, destination);
  if (x === y) throw new Error('Choose two different node columns.');
  const graph = new Map();
  for (const row of table.rows) {
    const a = row[x];
    const b = row[y];
    if (missing(a) || missing(b) || a === b) continue;
    if (!graph.has(a)) graph.set(a, new Set());
    if (!graph.has(b)) graph.set(b, new Set());
    graph.get(a).add(b);
    graph.get(b).add(a);
  }
  if (!graph.size || graph.size > 500) throw new Error('Choose a graph with edges between 2–500 nodes.');
  const nodes = new Map();
  let component = 0;
  const rows = [];
  for (const root of graph.keys()) {
    if (nodes.has(root)) continue;
    component++;
    const queue = new Set([root]);
    for (const node of queue) {
      nodes.set(node, rows.length);
      const neighbours = graph.get(node);
      for (const other of neighbours) queue.add(other);
      rows.push([node, neighbours.size, neighbours.size / (graph.size - 1), component]);
    }
  }
  const edges = [];
  for (const [node, i] of nodes) {
    for (const other of graph.get(node)) {
      if (i < nodes.get(other)) edges.push([i, nodes.get(other)]);
    }
  }
  if (edges.length > 5000) throw new Error('Select a network with at most 5,000 distinct edges.');
  return {
    headers: ['node', 'degree', 'centrality', 'component'], rows,
    stats: { Nodes: nodes.size, Edges: edges.length, Components: component },
    plot: { type: 'network', nodes: rows, edges },
    note: 'Degree centrality is degree divided by the number of other nodes. Node colour indicates connected component.',
  };
}
