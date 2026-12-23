import { GenomicsLimitError, readBoundedText } from './io.js';

const MAX_NEWICK_NODES = 20_000;

function utf8ByteLen(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Strip nested `[...]` Newick comments outside single-quoted labels and locate
 * the terminating `;` outside quotes so quoted semicolons (e.g. `'A;B'`) are preserved.
 */
function preprocessNewick(text) {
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
      if (commentDepth === 0 && ch === ';') {
        break;
      }
    }
    if (commentDepth === 0) out += ch;
  }
  if (commentDepth > 0) throw new Error('Unclosed comment "[" in Newick string.');
  if (inQuote) throw new Error('Unclosed single quote in Newick string.');
  return out.trim();
}

/**
 * Iterative Newick parser (safe for deep 20,000-node ladder trees without stack overflow).
 * Preserves literal underscores, quoted labels, scientific-notation branch lengths, and
 * internal bootstrap support values.
 */
export function parseNewick(text, { maxNodes = MAX_NEWICK_NODES } = {}) {
  const source = preprocessNewick(String(text ?? ''));
  if (!source) throw new Error('Newick input is empty.');

  let pos = 0;
  let nextId = 0;
  let hasBranchLengths = false;
  let negativeLengths = 0;

  function skipWs() {
    while (pos < source.length && /\s/.test(source[pos])) pos += 1;
  }

  function readLabel() {
    skipWs();
    if (pos >= source.length) return { value: '', quoted: false };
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
      return { value: label, quoted: true };
    }
    let label = '';
    while (pos < source.length && !/[\s(),:;]/.test(source[pos])) {
      label += source[pos++];
    }
    return { value: label, quoted: false };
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

  function makeNode() {
    if (nextId >= maxNodes) throw new Error(`Tree exceeds ${maxNodes.toLocaleString()} nodes.`);
    return { id: nextId++, name: '', length: null, support: null, children: [] };
  }

  function finishNode(node) {
    const label = readLabel();
    if (node.children.length > 0 && label.value && !label.quoted && /^\d+(?:\.\d+)?$/.test(label.value)) {
      node.support = Number(label.value);
    } else {
      node.name = label.value;
    }
    node.length = readLength();
  }

  const root = makeNode();
  const stack = [];
  let cur = root;

  skipWs();
  while (true) {
    if (source[pos] === '(') {
      pos += 1;
      skipWs();
      const child = makeNode();
      cur.children.push(child);
      stack.push(cur);
      cur = child;
      continue;
    }
    // Current node is a leaf (or finished subtree)
    finishNode(cur);
    skipWs();
    while (true) {
      if (stack.length === 0) break;
      const parent = stack[stack.length - 1];
      if (source[pos] === ',') {
        pos += 1;
        skipWs();
        const sibling = makeNode();
        parent.children.push(sibling);
        cur = sibling;
        break;
      }
      if (source[pos] === ')') {
        pos += 1;
        stack.pop();
        cur = parent;
        finishNode(cur);
        skipWs();
        continue;
      }
      throw new Error(`Expected "," or ")" at offset ${pos} in Newick string.`);
    }
    if (stack.length === 0) break;
  }

  skipWs();
  if (pos < source.length) {
    throw new Error(`Unexpected trailing token "${source.slice(pos, pos + 20)}" in Newick string.`);
  }

  // Iterative tip collection
  const tips = [];
  const visitStack = [root];
  while (visitStack.length) {
    const n = visitStack.pop();
    if (!n.children.length) {
      tips.push(n);
    } else {
      for (let i = n.children.length - 1; i >= 0; i--) visitStack.push(n.children[i]);
    }
  }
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

function cloneTreeIterative(root) {
  const newRoot = { id: root.id, name: root.name, length: root.length, support: root.support, children: [] };
  const stack = [[root, newRoot]];
  while (stack.length) {
    const [src, dst] = stack.pop();
    for (const ch of src.children) {
      const copy = { id: ch.id, name: ch.name, length: ch.length, support: ch.support, children: [] };
      dst.children.push(copy);
      stack.push([ch, copy]);
    }
  }
  return newRoot;
}

/**
 * Convert rooted tree into an undirected weighted graph where bootstrap support values
 * live strictly on undirected internal edges (splits) — never duplicated across nodes.
 */
function buildUndirectedGraph(root) {
  const nodes = new Map();
  const edges = [];

  function ensure(n) {
    if (!nodes.has(n.id)) {
      nodes.set(n.id, { id: n.id, name: n.name, isTip: n.children.length === 0, adj: [] });
    }
    return nodes.get(n.id);
  }

  function addEdge(uId, vId, length, support) {
    const len = length !== null && length !== undefined ? Math.max(0, length) : 1;
    const edgeIdx = edges.length;
    edges.push({ u: uId, v: vId, length: len, hasLength: length !== null && length !== undefined, support: support ?? null });
    nodes.get(uId).adj.push({ to: vId, edgeIdx, length: len });
    nodes.get(vId).adj.push({ to: uId, edgeIdx, length: len });
  }

  const stack = [];
  if (root.children.length === 2) {
    const [a, b] = root.children;
    ensure(a);
    ensure(b);
    const hasLen = a.length !== null || b.length !== null;
    const totalLen = hasLen ? Math.max(0, a.length ?? 0) + Math.max(0, b.length ?? 0) : null;
    // The two root-incident edges represent ONE split in the unrooted tree; preserve its single support value.
    addEdge(a.id, b.id, totalLen, a.support ?? b.support ?? null);
    stack.push(a, b);
  } else {
    ensure(root);
    stack.push(root);
  }

  while (stack.length) {
    const cur = stack.pop();
    for (const ch of cur.children) {
      ensure(ch);
      addEdge(cur.id, ch.id, ch.length, ch.children.length > 0 ? ch.support : null);
      stack.push(ch);
    }
  }

  return { nodes, edges };
}

/**
 * Iteratively root the undirected graph by splitting `edgeIdx` at `distFromU`.
 * Each internal split keeps its exact original edge support on its single incident branch
 * (NEVER falling back to another edge's support or duplicating a split's support across both sides).
 */
function rootAtEdge(graph, edgeIdx, distFromU, hasBranchLengths) {
  const edge = graph.edges[edgeIdx];
  const dU = Math.max(0, Math.min(edge.length, distFromU));
  const dV = Math.max(0, edge.length - dU);
  let nextId = 0;

  const newRoot = { id: nextId++, name: '', length: null, support: null, children: [] };
  const uIsInternal = !graph.nodes.get(edge.u).isTip;
  const vIsInternal = !graph.nodes.get(edge.v).isTip;
  // A split edge's single support belongs to ONE internal child side at most (never duplicated onto both).
  const supportOnU = uIsInternal ? edge.support : null;
  const supportOnV = !uIsInternal && vIsInternal ? edge.support : null;

  const makeChild = (nodeId, parentId, incomingLen, incomingSupport) => {
    const gNode = graph.nodes.get(nodeId);
    const outNode = {
      id: nextId++,
      name: gNode.name,
      length: hasBranchLengths ? incomingLen : null,
      support: gNode.isTip ? null : (incomingSupport ?? null),
      children: [],
    };
    return { nodeId, parentId, outNode };
  };

  const firstU = makeChild(edge.u, edge.v, dU, supportOnU);
  const firstV = makeChild(edge.v, edge.u, dV, supportOnV);
  newRoot.children.push(firstU.outNode, firstV.outNode);

  const stack = [firstV, firstU];
  while (stack.length) {
    const { nodeId, parentId, outNode } = stack.pop();
    const gNode = graph.nodes.get(nodeId);
    for (const nb of gNode.adj) {
      if (nb.to === parentId) continue;
      const e = graph.edges[nb.edgeIdx];
      const item = makeChild(nb.to, nodeId, e.length, e.support);
      outNode.children.push(item.outNode);
      stack.push(item);
    }
  }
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

/** Exact midpoint rooting via two-pass tree diameter search. */
export function rerootMidpoint(parsed) {
  const graph = buildUndirectedGraph(parsed.root);
  const anyTip = [...graph.nodes.values()].find((n) => n.isTip);
  if (!anyTip || !graph.edges.length) return cloneTreeIterative(parsed.root);

  const pass1 = farthestTipFrom(graph, anyTip.id);
  const pass2 = farthestTipFrom(graph, pass1.tipId);
  const half = pass2.distance / 2;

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
  return cloneTreeIterative(parsed.root);
}

/** Outgroup rooting on the terminal edge leading to the named tip. */
export function rerootOutgroup(parsed, tipName) {
  const target = String(tipName ?? '').trim();
  if (!target) throw new Error('Specify an outgroup tip name.');
  const graph = buildUndirectedGraph(parsed.root);
  const tip = [...graph.nodes.values()].find((n) => n.isTip && n.name === target);
  if (!tip) throw new Error(`Outgroup tip "${target}" was not found in the tree.`);
  const inc = tip.adj[0];
  if (!inc) return cloneTreeIterative(parsed.root);
  const edge = graph.edges[inc.edgeIdx];
  return rootAtEdge(graph, inc.edgeIdx, edge.length / 2, parsed.hasBranchLengths);
}

function formatBranchLength(length) {
  if (length === 0) return '0';
  return String(length);
}

/** Iterative lossless Newick serializer (preserves quoted labels, underscores, brackets, numeric internal names, and full-precision lengths). */
export function serializeNewick(root) {
  function fmtLabel(name, isInternal) {
    if (!name) return '';
    if (/[\s(),:;'[\]]/.test(name) || (isInternal && /^\d+(?:\.\d+)?$/.test(name))) {
      return `'${name.replace(/'/g, "''")}'`;
    }
    return name;
  }

  const out = [];
  const stack = [{ node: root, childIdx: 0 }];
  while (stack.length) {
    const frame = stack[stack.length - 1];
    const { node, childIdx } = frame;
    if (node.children.length > 0 && childIdx === 0) {
      out.push('(');
    }
    if (childIdx < node.children.length) {
      if (childIdx > 0) out.push(',');
      frame.childIdx += 1;
      stack.push({ node: node.children[childIdx], childIdx: 0 });
      continue;
    }
    if (node.children.length > 0) out.push(')');
    const isInternal = node.children.length > 0;
    const label = isInternal && node.support !== null && node.support !== undefined
      ? String(node.support)
      : fmtLabel(node.name, isInternal);
    if (label) out.push(label);
    if (node.length !== null && node.length !== undefined) {
      out.push(`:${formatBranchLength(node.length)}`);
    }
    stack.pop();
  }
  out.push(';\n');
  return out.join('');
}

/**
 * Iterative rectangular & radial tree layout.
 * Computes BOTH display coordinates (`x`, `normX`, honoring `useBranchLengths`) AND true
 * scientific branch-length distances (`trueDepth`) so cladogram display never corrupts exports.
 */
export function layoutTree(root, { useBranchLengths = true } = {}) {
  const nodes = [];
  const edges = [];
  let leafIndex = 0;
  let maxDepth = 0;
  let maxTrueDepth = 0;
  let totalBranchLength = 0;

  // Iterative post-order traversal using explicit frames
  const frameStack = [{ node: root, parentLaid: null, depth: 0, trueDepth: 0, visited: false, laidChildren: [] }];
  while (frameStack.length) {
    const frame = frameStack[frameStack.length - 1];
    const { node, parentLaid, depth, trueDepth } = frame;
    if (!frame.visited) {
      frame.visited = true;
      const displayStep = parentLaid ? (useBranchLengths && node.length !== null ? node.length : 1) : 0;
      const trueStep = parentLaid && node.length !== null ? node.length : 0;
      frame.x = depth + displayStep;
      frame.trueX = trueDepth + trueStep;
      if (parentLaid && node.length !== null) totalBranchLength += node.length;
      if (frame.x > maxDepth) maxDepth = frame.x;
      if (frame.trueX > maxTrueDepth) maxTrueDepth = frame.trueX;
      frame.laid = {
        id: node.id,
        name: node.name,
        length: node.length,
        support: node.support,
        isTip: !node.children.length,
        x: frame.x,
        y: 0,
        depth: frame.x,
        trueDepth: frame.trueX,
        parentId: parentLaid ? parentLaid.id : null,
      };
      if (node.children.length) {
        for (let i = node.children.length - 1; i >= 0; i--) {
          frameStack.push({
            node: node.children[i],
            parentLaid: frame.laid,
            depth: frame.x,
            trueDepth: frame.trueX,
            visited: false,
            laidChildren: [],
            parentFrame: frame,
          });
        }
        continue;
      }
    }

    frameStack.pop();
    const laid = frame.laid;
    if (!node.children.length) {
      laid.y = leafIndex++;
    } else {
      laid.y = (frame.laidChildren[0].y + frame.laidChildren[frame.laidChildren.length - 1].y) / 2;
      for (const ch of frame.laidChildren) {
        edges.push({ from: laid, to: ch, length: ch.length });
      }
    }
    nodes.push(laid);
    if (frame.parentFrame) frame.parentFrame.laidChildren.push(laid);
  }

  const tipCount = leafIndex;
  for (const n of nodes) {
    n.normX = maxDepth > 0 ? n.x / maxDepth : 0;
    n.normY = tipCount > 1 ? n.y / (tipCount - 1) : 0.5;
    n.angle = tipCount > 0 ? (n.y / tipCount) * Math.PI * 2 - Math.PI / 2 : 0;
  }

  return { nodes, edges, tipCount, maxDepth, maxTrueDepth, totalBranchLength, useBranchLengths };
}

function splitMetaRow(line, sep) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes) {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else if (cur.trim().length === 0) {
        cur = '';
        inQuotes = true;
      } else {
        cur += ch;
      }
    } else if (ch === sep && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

/** Parse optional tip metadata table (quote-aware, prototype-safe) and match to tree tip names. */
export function parseTipMetadata(text, tipNames) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (lines.length < 2) return { columns: [], byTip: Object.create(null), matchedCount: 0, warnings: ['Tip metadata table is empty.'] };
  const sep = (lines[0].match(/\t/g) || []).length >= (lines[0].match(/,/g) || []).length ? '\t' : ',';
  const headers = splitMetaRow(lines[0], sep);
  const idIdx = Math.max(0, headers.findIndex((h) => /^(?:taxon|tip|id|name|sample|species|label)$/i.test(h)));
  const otherCols = headers.filter((_, i) => i !== idIdx);
  const tipSet = new Set(tipNames);
  const byTip = Object.create(null);
  let matchedCount = 0;

  for (let r = 1; r < lines.length; r++) {
    const cols = splitMetaRow(lines[r], sep);
    const rawId = cols[idIdx];
    if (!rawId) continue;
    const matchedName = tipSet.has(rawId)
      ? rawId
      : (tipSet.has(rawId.replace(/_/g, ' '))
        ? rawId.replace(/_/g, ' ')
        : (tipSet.has(rawId.replace(/ /g, '_')) ? rawId.replace(/ /g, '_') : null));
    if (!matchedName) continue;
    const row = Object.create(null);
    for (let c = 0; c < headers.length; c++) {
      if (c === idIdx) continue;
      row[headers[c]] = cols[c] ?? '';
    }
    if (!Object.hasOwn(byTip, matchedName)) matchedCount += 1;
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
  maxDecompressedBytes,
  maxNodes,
  signal,
} = {}) {
  const hasFiniteBudget = maxDecompressedBytes !== undefined && Number.isFinite(maxDecompressedBytes);
  let text;
  if (typeof file === 'string') {
    if (hasFiniteBudget && utf8ByteLen(file) > maxDecompressedBytes) {
      throw new GenomicsLimitError(`Input stream exceeds ${maxDecompressedBytes} byte budget`);
    }
    text = file;
  } else {
    text = await readBoundedText(file, { maxDecompressedBytes, signal });
  }
  const parsed = parseNewick(text, maxNodes !== undefined ? { maxNodes } : undefined);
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

  const useBranchLengths = Boolean(showBranchLengths && parsed.hasBranchLengths);
  const layout = layoutTree(root, { useBranchLengths });
  const tipNodes = layout.nodes.filter((n) => n.isTip);
  const tipNames = tipNodes.map((n) => n.name);

  let metadata = null;
  if (metadataFile) {
    const metaBudget = hasFiniteBudget
      ? Math.max(0, maxDecompressedBytes - utf8ByteLen(text))
      : maxDecompressedBytes;
    let metaText;
    if (typeof metadataFile === 'string') {
      if (hasFiniteBudget && utf8ByteLen(metadataFile) > metaBudget) {
        throw new GenomicsLimitError(`Input stream exceeds ${metaBudget} byte budget`);
      }
      metaText = metadataFile;
    } else {
      metaText = await readBoundedText(metadataFile, { maxDecompressedBytes: metaBudget, signal });
    }
    metadata = parseTipMetadata(metaText, tipNames);
    warnings.push(...metadata.warnings);
  }

  const colorCol = metadata?.colorColumn || null;
  const groups = new Set();
  const tips = tipNodes.map((n) => {
    const metaRow = metadata && Object.hasOwn(metadata.byTip, n.name) ? metadata.byTip[n.name] : null;
    const group = colorCol ? (metaRow?.[colorCol] || 'Unassigned') : null;
    if (group) groups.add(group);
    return {
      name: n.name,
      branchLength: n.length,
      // Export true branch-length root-to-tip distance whenever branch lengths exist,
      // independent of cladogram display scaling.
      rootToTipDistance: parsed.hasBranchLengths ? n.trueDepth : n.x,
      group,
      attributes: metaRow || {},
    };
  });

  return {
    root,
    newick: serializeNewick(root),
    rooting: effectiveRooting,
    hasBranchLengths: parsed.hasBranchLengths,
    useBranchLengths,
    nodeCount: layout.nodes.length,
    tipCount: layout.tipCount,
    maxDepth: parsed.hasBranchLengths ? layout.maxTrueDepth : layout.maxDepth,
    displayMaxDepth: layout.maxDepth,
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
