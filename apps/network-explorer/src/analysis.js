import { column } from '@neurodesk/datascience-core/transform';
import { missing } from '@neurodesk/datascience-core/table';

export function analyze(table, { source, destination }) {
  const x = column(table, source);
  const y = column(table, destination);
  if (x === y) throw new Error('Choose two different node columns.');
  const graph = new Map();
  let skipped = 0;
  let keptLiteralMissing = 0;
  let trimmed = 0;
  for (const row of table.rows) {
    const a = row[x].trim();
    const b = row[y].trim();
    if (!a || !b || a === b) {
      skipped++;
      continue;
    }
    if (a !== row[x] || b !== row[y]) trimmed++;
    if (missing(a) || missing(b)) keptLiteralMissing++;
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
  let note = 'Degree centrality is degree divided by the number of other nodes. Node colour indicates connected component.';
  if (keptLiteralMissing > 0) {
    note += ' Text codes such as NA are kept as node names; only blank endpoints are skipped.';
  }
  if (trimmed > 0) {
    note += ' Leading and trailing spaces were trimmed from node names.';
  }
  return {
    headers: ['node', 'degree', 'centrality', 'component'], rows,
    stats: { Nodes: nodes.size, Edges: edges.length, Components: component, 'Skipped rows': skipped },
    plot: { type: 'network', nodes: rows, edges },
    note,
  };
}
