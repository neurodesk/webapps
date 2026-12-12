import { readBoundedText } from './io.js';

const MAX_NEWICK_NODES = 20_000;

/**
 * Strip nested `[...]` Newick comments outside single-quoted labels.
 */
function stripComments(text) {
  let out = '';
  let inQuote = false;
  let commentDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (commentDepth === 0 && ch === "'") {
      if (inQuote && text[i + 1] === "'") {
        out += "''";
        i += 1;
        continue;
      }
      inQuote = !inQuote;
      out += ch;
      continue;
    }
    if (!inQuote) {
      if (ch === '[') {
        commentDepth += 1;
        continue;
      }
      if (ch === ']') {
        if (commentDepth === 0) throw new Error('Unmatched closing comment bracket "]" in Newick string.');
        commentDepth -= 1;
        continue;
      }
    }
    if (commentDepth === 0) out += ch;
  }
  if (commentDepth > 0) throw new Error('Unclosed comment "[" in Newick string.');
  if (inQuote) throw new Error('Unclosed single quote in Newick string.');
  return out;
}

/**
 * Parse a Newick string into a tree of `{ id, name, length, support, children }`.
 */
export function parseNewick(text, { maxNodes = MAX_NEWICK_NODES } = {}) {
  const cleaned = stripComments(String(text ?? '')).trim();
  if (!cleaned) throw new Error('Newick input is empty.');
  const semiIdx = cleaned.indexOf(';');
  const source = (semiIdx >= 0 ? cleaned.slice(0, semiIdx) : cleaned).trim();
  if (!source) throw new Error('Newick tree has no nodes before ";".');

  let pos = 0;
  let nextId = 0;
  let hasBranchLengths = false;
  let negativeLengths = 0;

  function skipWs() {
    while (pos < source.length && /\s/.test(source[pos])) pos += 1;
  }

  function readLabel() {
    skipWs();
    if (pos >= source.length) return '';
    if (source[pos] === "'") {
      pos += 1;
      let label = '';
      while (pos < source.length) {
        if (source[pos] === "'") {
          if (source[pos + 1] === "'") {
            label += "'";
            pos += 2;
          } else {
            pos += 1;
            break;
          }
        } else {
          label += source[pos++];
        }
      }
      return label;
    }
    let label = '';
    while (pos < source.length && !/[\s(),:;]/.test(source[pos])) {
      label += source[pos++];
    }
    return label.replace(/_/g, ' ');
  }

  function readLength() {
    skipWs();
    if (source[pos] !== ':') return null;
    pos += 1;
    skipWs();
    let numStr = '';
    while (pos < source.length && !/[\s(),;]/.test(source[pos])) {
      numStr += source[pos++];
    }
    if (!numStr) return null;
    const val = Number(numStr);
    if (!Number.isFinite(val)) {
      throw new Error(`Invalid branch length "${numStr}" at offset ${pos}.`);
    }
    hasBranchLengths = true;
    if (val < 0) {
      negativeLengths += 1;
      return 0;
    }
    return val;
  }

  function parseNode() {
    skipWs();
    if (nextId >= maxNodes) throw new Error(`Tree exceeds ${maxNodes.toLocaleString()} nodes.`);
    const node = { id: nextId++, name: '', length: null, support: null, children: [] };
    if (source[pos] === '(') {
      pos += 1;
      while (true) {
        node.children.push(parseNode());
        skipWs();
        if (source[pos] === ',') {
          pos += 1;
        } else if (source[pos] === ')') {
          pos += 1;
          break;
        } else {
          throw new Error(`Expected "," or ")" at offset ${pos} in Newick string.`);
        }
      }
    }
    const label = readLabel();
    if (node.children.length > 0 && label && /^\d+(?:\.\d+)?$/.test(label)) {
      node.support = Number(label);
    } else {
      node.name = label;
    }
    node.length = readLength();
    return node;
  }

  const root = parseNode();
  skipWs();
  if (pos < source.length) {
    throw new Error(`Unexpected trailing token "${source.slice(pos, pos + 20)}" in Newick string.`);
  }

  const tips = [];
  function collectTips(node) {
    if (!node.children.length) tips.push(node);
    else for (const ch of node.children) collectTips(ch);
  }
  collectTips(root);
  if (tips.length < 2) {
    throw new Error('Newick tree must contain at least 2 tips.');
  }

  const warnings = [];
  if (!hasBranchLengths) warnings.push('Tree has no branch lengths; displayed as a unit-length cladogram.');
  if (negativeLengths > 0) warnings.push(`Clamped ${negativeLengths} negative branch length(s) to 0.`);

  return {
    root,
    nodeCount: nextId,
    tipCount: tips.length,
    tips: tips.map((t) => t.name),
    hasBranchLengths,
    warnings,
  };
}

function cloneTree(node) {
  return {
    id: node.id,
    name: node.name,
    length: node.length,
    support: node.support,
    children: node.children.map(cloneTree),
  };
}

/**
 * Convert rooted tree into an undirected weighted adjacency graph so rerooting on any
 * edge (outgroup or midpoint) is exact and preserves all branch lengths & support values.
 */
function buildUndirectedGraph(root) {
  const nodes = new Map();
  const edges = [];

  function ensure(n) {
    if (!nodes.has(n.id)) {
      nodes.set(n.id, { id: n.id, name: n.name, support: n.support, isTip: n.children.length === 0, adj: [] });
    }
    return nodes.get(n.id);
  }

  function addEdge(uId, vId, length, support) {
    const len = length !== null && length !== undefined ? Math.max(0, length) : 1;
    const edgeIdx = edges.length;
    edges.push({ u: uId, v: vId, length: len, hasLength: length !== null && length !== undefined, support });
    nodes.get(uId).adj.push({ to: vId, edgeIdx, length: len });
    nodes.get(vId).adj.push({ to: uId, edgeIdx, length: len });
  }

  // Collapse degree-2 root cleanly so rerooting never leaves a redundant degree-2 internal vertex.
  if (root.children.length === 2) {
    const [a, b] = root.children;
    ensure(a);
    ensure(b);
    const hasLen = a.length !== null || b.length !== null;
    const totalLen = hasLen ? Math.max(0, a.length ?? 0) + Math.max(0, b.length ?? 0) : null;
    addEdge(a.id, b.id, totalLen, a.support ?? b.support ?? null);
    const stack = [a, b];
    while (stack.length) {
      const cur = stack.pop();
      for (const ch of cur.children) {
        ensure(ch);
        addEdge(cur.id, ch.id, ch.length, ch.support);
        stack.push(ch);
      }
    }
  } else {
    ensure(root);
    const stack = [root];
    while (stack.length) {
      const cur = stack.pop();
      for (const ch of cur.children) {
        ensure(ch);
        addEdge(cur.id, ch.id, ch.length, ch.support);
        stack.push(ch);
      }
    }
  }

  return { nodes, edges };
}

function rootAtEdge(graph, edgeIdx, distFromU, hasBranchLengths) {
  const edge = graph.edges[edgeIdx];
  const dU = Math.max(0, Math.min(edge.length, distFromU));
  const dV = Math.max(0, edge.length - dU);
  let nextId = 0;

  function buildSubtree(nodeId, parentId, incomingLen, incomingSupport) {
    const gNode = graph.nodes.get(nodeId);
    const node = {
      id: nextId++,
      name: gNode.name,
      length: hasBranchLengths ? incomingLen : null,
      support: gNode.isTip ? null : (incomingSupport ?? gNode.support ?? null),
      children: [],
    };
    for (const nb of gNode.adj) {
      if (nb.to === parentId) continue;
      const e = graph.edges[nb.edgeIdx];
      node.children.push(buildSubtree(nb.to, nodeId, e.length, e.support));
    }
    return node;
  }

  const newRoot = { id: nextId++, name: '', length: null, support: null, children: [] };
  newRoot.children.push(buildSubtree(edge.u, edge.v, dU, edge.support));
  newRoot.children.push(buildSubtree(edge.v, edge.u, dV, edge.support));
  return newRoot;
}

function farthestTipFrom(graph, startId) {
  const dist = new Map([[startId, 0]]);
  const parent = new Map([[startId, null]]);
  const stack = [startId];
  let bestId = startId;
  let bestDist = -1;

  while (stack.length) {
    const cur = stack.pop();
    const curD = dist.get(cur);
    const node = graph.nodes.get(cur);
    if (node.isTip && curD > bestDist) {
      bestDist = curD;
      bestId = cur;
    }
    for (const nb of node.adj) {
      if (dist.has(nb.to)) continue;
      dist.set(nb.to, curD + nb.length);
      parent.set(nb.to, { from: cur, edgeIdx: nb.edgeIdx, length: nb.length });
      stack.push(nb.to);
    }
  }
  return { tipId: bestId, distance: bestDist, dist, parent };
}

/**
 * Exact midpoint rooting via two-pass tree diameter search.
 */
export function rerootMidpoint(parsed) {
  const graph = buildUndirectedGraph(parsed.root);
  const anyTip = [...graph.nodes.values()].find((n) => n.isTip);
  if (!anyTip || !graph.edges.length) return cloneTree(parsed.root);

  const pass1 = farthestTipFrom(graph, anyTip.id);
  const pass2 = farthestTipFrom(graph, pass1.tipId);
  const half = pass2.distance / 2;

  // Walk path from pass2.tipId back to pass1.tipId to locate the exact midpoint edge.
  let cur = pass2.tipId;
  let traversed = 0;
  while (cur !== pass1.tipId) {
    const step = pass2.parent.get(cur);
    if (!step) break;
    if (traversed + step.length >= half - 1e-12) {
      const rem = half - traversed;
      const edge = graph.edges[step.edgeIdx];
      const distFromU = edge.u === cur ? rem : edge.length - rem;
      return rootAtEdge(graph, step.edgeIdx, distFromU, parsed.hasBranchLengths);
    }
    traversed += step.length;
    cur = step.from;
  }
  return cloneTree(parsed.root);
}

/**
 * Outgroup rooting on the terminal edge leading to the named tip.
 */
export function rerootOutgroup(parsed, tipName) {
  const target = String(tipName ?? '').trim();
  if (!target) throw new Error('Specify an outgroup tip name.');
  const graph = buildUndirectedGraph(parsed.root);
  const tip = [...graph.nodes.values()].find((n) => n.isTip && n.name === target);
  if (!tip) throw new Error(`Outgroup tip "${target}" was not found in the tree.`);
  const inc = tip.adj[0];
  if (!inc) return cloneTree(parsed.root);
  const edge = graph.edges[inc.edgeIdx];
  return rootAtEdge(graph, inc.edgeIdx, edge.length / 2, parsed.hasBranchLengths);
}

/** Serialize a tree back to valid Newick format. */
export function serializeNewick(root) {
  function fmtLabel(name) {
    if (!name) return '';
    if (/[\s(),:;']/.test(name)) return `'${name.replace(/'/g, "''")}'`;
    return name;
  }
  function walk(node) {
    const inner = node.children.length ? `(${node.children.map(walk).join(',')})` : '';
    const label = node.children.length && node.support !== null && node.support !== undefined
      ? String(node.support)
      : fmtLabel(node.name);
    const len = node.length !== null && node.length !== undefined ? `:${Number(node.length.toFixed(6))}` : '';
    return `${inner}${label}${len}`;
  }
  return `${walk(root)};\n`;
}

/**
 * Compute rectangular and radial coordinates for every node of a rooted tree.
 */
export function layoutTree(root, { useBranchLengths = true } = {}) {
  const nodes = [];
  const edges = [];
  let leafIndex = 0;
  let maxDepth = 0;
  let totalBranchLength = 0;

  function assign(node, depth, parent) {
    const branchLen = parent ? (useBranchLengths && node.length !== null ? node.length : 1) : 0;
    const x = depth + branchLen;
    if (parent && node.length !== null) totalBranchLength += node.length;
    if (x > maxDepth) maxDepth = x;

    let y;
    const laidChildren = [];
    if (!node.children.length) {
      y = leafIndex++;
    } else {
      for (const ch of node.children) {
        laidChildren.push(assign(ch, x, node));
      }
      y = (laidChildren[0].y + laidChildren[laidChildren.length - 1].y) / 2;
    }

    const laid = {
      id: node.id,
      name: node.name,
      length: node.length,
      support: node.support,
      isTip: !node.children.length,
      x,
      y,
      depth: x,
      parentId: parent ? parent.id : null,
    };
    nodes.push(laid);
    for (const ch of laidChildren) {
      edges.push({ from: laid, to: ch, length: ch.length });
    }
    return laid;
  }

  assign(root, 0, null);
  const tipCount = leafIndex;
  for (const n of nodes) {
    n.normX = maxDepth > 0 ? n.x / maxDepth : 0;
    n.normY = tipCount > 1 ? n.y / (tipCount - 1) : 0.5;
    n.angle = tipCount > 0 ? (n.y / tipCount) * Math.PI * 2 - Math.PI / 2 : 0;
  }

  return { nodes, edges, tipCount, maxDepth, totalBranchLength };
}

/** Parse optional tip metadata table and match to tree tip names. */
export function parseTipMetadata(text, tipNames) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (lines.length < 2) return { columns: [], byTip: {}, matchedCount: 0, warnings: ['Tip metadata table is empty.'] };
  const sep = (lines[0].match(/\t/g) || []).length >= (lines[0].match(/,/g) || []).length ? '\t' : ',';
  const headers = lines[0].split(sep).map((s) => s.trim().replace(/^"|"$/g, ''));
  const idIdx = Math.max(0, headers.findIndex((h) => /^(?:taxon|tip|id|name|sample|species|label)$/i.test(h)));
  const otherCols = headers.filter((_, i) => i !== idIdx);
  const tipSet = new Set(tipNames);
  const byTip = {};
  let matchedCount = 0;

  for (let r = 1; r < lines.length; r++) {
    const cols = lines[r].split(sep).map((s) => s.trim().replace(/^"|"$/g, ''));
    const rawId = cols[idIdx];
    if (!rawId) continue;
    const matchedName = tipSet.has(rawId) ? rawId : (tipSet.has(rawId.replace(/_/g, ' ')) ? rawId.replace(/_/g, ' ') : null);
    if (!matchedName) continue;
    const row = {};
    for (let c = 0; c < headers.length; c++) {
      if (c === idIdx) continue;
      row[headers[c]] = cols[c] ?? '';
    }
    if (!byTip[matchedName]) matchedCount += 1;
    byTip[matchedName] = row;
  }

  const warnings = [];
  if (matchedCount < tipNames.length) {
    warnings.push(`Metadata matched ${matchedCount} of ${tipNames.length} tips.`);
  }
  return {
    idColumn: headers[idIdx],
    columns: otherCols,
    colorColumn: otherCols.find((c) => /^(?:clade|group|lineage|host|region|type|category)$/i.test(c)) || otherCols[0] || null,
    byTip,
    matchedCount,
    warnings,
  };
}

/** Complete Tree View analysis pipeline. */
export async function analyzeTree(file, {
  metadataFile = null,
  rooting = 'as-is',
  outgroupTip = '',
  showBranchLengths = true,
  signal,
} = {}) {
  const text = typeof file === 'string' ? file : await readBoundedText(file, { signal });
  const parsed = parseNewick(text);
  const warnings = [...parsed.warnings];

  let root = parsed.root;
  let effectiveRooting = rooting;
  if (rooting === 'midpoint') {
    root = rerootMidpoint(parsed);
  } else if (rooting === 'outgroup') {
    if (outgroupTip) {
      root = rerootOutgroup(parsed, outgroupTip);
    } else {
      warnings.push('No outgroup tip specified; kept original rooting.');
      effectiveRooting = 'as-is';
    }
  }

  const layout = layoutTree(root, { useBranchLengths: showBranchLengths && parsed.hasBranchLengths });
  const tipNodes = layout.nodes.filter((n) => n.isTip);
  const tipNames = tipNodes.map((n) => n.name);

  let metadata = null;
  if (metadataFile) {
    const metaText = typeof metadataFile === 'string' ? metadataFile : await readBoundedText(metadataFile, { signal });
    metadata = parseTipMetadata(metaText, tipNames);
    warnings.push(...metadata.warnings);
  }

  const colorCol = metadata?.colorColumn || null;
  const groups = new Set();
  const tips = tipNodes.map((n) => {
    const group = colorCol ? (metadata.byTip[n.name]?.[colorCol] || 'Unassigned') : null;
    if (group) groups.add(group);
    return {
      name: n.name,
      branchLength: n.length,
      rootToTipDistance: n.x,
      group,
      attributes: metadata?.byTip[n.name] || {},
    };
  });

  return {
    root,
    newick: serializeNewick(root),
    rooting: effectiveRooting,
    hasBranchLengths: parsed.hasBranchLengths,
    nodeCount: layout.nodes.length,
    tipCount: layout.tipCount,
    maxDepth: layout.maxDepth,
    totalBranchLength: layout.totalBranchLength,
    layout,
    tips,
    groups: [...groups],
    metadata: metadata ? {
      colorColumn: colorCol,
      columns: metadata.columns,
      matchedCount: metadata.matchedCount,
    } : null,
    warnings,
  };
}
