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

const BARE_NUM_SUPPORT_RE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const MULTI_SUPPORT_RE = /^(?:(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?|-|NA)(?:\/(?:(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?|-|NA))+$/i;
const GTDB_SUPPORT_RE = /^(?:\d+(?:\.\d+)?|\.\d+):.+$/;

function isNexusInput(text) {
  return /^\s*#nexus(?:\s|\[|$)/i.test(text);
}

function findUnquotedChar(str, target) {
  let inQuote = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'") {
      if (inQuote && str[i + 1] === "'") {
        i += 1;
        continue;
      }
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && ch === target) return i;
  }
  return -1;
}

function splitUnquotedCommas(str) {
  const parts = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'") {
      if (inQuote && str[i + 1] === "'") {
        cur += "''";
        i += 1;
        continue;
      }
      inQuote = !inQuote;
      cur += ch;
      continue;
    }
    if (!inQuote && ch === ',') {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

function readNexusTokens(str) {
  const tokens = [];
  let pos = 0;
  const len = str.length;
  while (pos < len) {
    while (pos < len && /\s/.test(str[pos])) pos += 1;
    if (pos >= len) break;
    if (str[pos] === "'") {
      pos += 1;
      let val = '';
      while (pos < len) {
        if (str[pos] === "'") {
          if (str[pos + 1] === "'") {
            val += "'";
            pos += 2;
          } else {
            pos += 1;
            break;
          }
        } else {
          val += str[pos++];
        }
      }
      tokens.push({ value: val, quoted: true });
    } else {
      let val = '';
      while (pos < len && !/\s/.test(str[pos])) val += str[pos++];
      tokens.push({ value: val, quoted: false });
    }
  }
  return tokens;
}

function parseNexusTranslate(body, map) {
  let hasUnquotedSpacedNames = false;
  if (findUnquotedChar(body, ',') !== -1) {
    const entries = splitUnquotedCommas(body);
    for (const entry of entries) {
      const tokens = readNexusTokens(entry);
      if (tokens.length < 2) continue;
      const key = tokens[0].value;
      if (tokens.length === 2) {
        map.set(key, tokens[1].value);
      } else {
        map.set(key, tokens.slice(1).map((t) => t.value).join(' '));
        hasUnquotedSpacedNames = true;
      }
    }
    return { hasUnquotedSpacedNames };
  }
  const tokens = readNexusTokens(body);
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    map.set(tokens[i].value, tokens[i + 1].value);
  }
  return { hasUnquotedSpacedNames };
}

/**
 * Extract the first TREE statement, optional TRANSLATE map, and TAXLABELS from a NEXUS file.
 */
function extractNexusTree(text) {
  const withoutMagic = text.replace(/^\s*#nexus\b/i, '');
  let cleaned = '';
  let inQuote = false;
  let commentDepth = 0;
  for (let i = 0; i < withoutMagic.length; i++) {
    const ch = withoutMagic[i];
    if (commentDepth === 0 && ch === "'") {
      if (inQuote && withoutMagic[i + 1] === "'") {
        cleaned += "''";
        i += 1;
        continue;
      }
      inQuote = !inQuote;
      cleaned += ch;
      continue;
    }
    if (!inQuote) {
      if (ch === '[') {
        commentDepth += 1;
        continue;
      }
      if (ch === ']') {
        if (commentDepth > 0) commentDepth -= 1;
        continue;
      }
    }
    if (commentDepth === 0) cleaned += ch;
  }
  if (commentDepth > 0) throw new Error('Unclosed comment "[" in NEXUS file.');
  if (inQuote) throw new Error('Unclosed single quote in NEXUS file.');

  const commands = [];
  let cur = '';
  inQuote = false;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === "'") {
      if (inQuote && cleaned[i + 1] === "'") {
        cur += "''";
        i += 1;
        continue;
      }
      inQuote = !inQuote;
      cur += ch;
      continue;
    }
    if (!inQuote && ch === ';') {
      const trimmed = cur.trim();
      if (trimmed) commands.push(trimmed);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail) commands.push(tail);

  let blockName = null;
  let hasTreesBlock = false;
  let currentTranslateMap = new Map();
  let currentHasUnquotedSpaced = false;
  let firstTranslateMap = null;
  let firstHasUnquotedSpaced = false;
  const taxLabels = [];
  let firstNewick = null;
  let treeCount = 0;

  for (const cmd of commands) {
    const beginMatch = cmd.match(/^begin\s+([^\s;]+)/i);
    if (beginMatch) {
      blockName = beginMatch[1].toLowerCase();
      if (blockName === 'trees') {
        hasTreesBlock = true;
        currentTranslateMap = new Map();
        currentHasUnquotedSpaced = false;
      }
      continue;
    }
    if (blockName && /^(?:end|endblock)\b/i.test(cmd)) {
      if (blockName === 'trees') {
        currentTranslateMap = new Map();
        currentHasUnquotedSpaced = false;
      }
      blockName = null;
      continue;
    }
    if (blockName === 'taxa' && /^taxlabels\b/i.test(cmd)) {
      for (const tok of readNexusTokens(cmd.slice('taxlabels'.length))) {
        taxLabels.push(tok.value);
      }
      continue;
    }
    if (blockName !== 'trees') continue;
    if (/^translate\b/i.test(cmd)) {
      const res = parseNexusTranslate(cmd.slice('translate'.length), currentTranslateMap);
      if (res.hasUnquotedSpacedNames) currentHasUnquotedSpaced = true;
      continue;
    }
    if (/^u?tree\b/i.test(cmd)) {
      const eqIdx = findUnquotedChar(cmd, '=');
      if (eqIdx === -1) continue;
      const body = cmd.slice(eqIdx + 1).trim();
      if (!body) continue;
      treeCount += 1;
      if (firstNewick === null) {
        firstNewick = body;
        firstTranslateMap = new Map(currentTranslateMap);
        firstHasUnquotedSpaced = currentHasUnquotedSpaced;
      }
    }
  }

  if (!hasTreesBlock || firstNewick === null) {
    throw new Error('NEXUS file has no TREES block with a tree; export a Newick tree (.nwk) instead.');
  }
  return {
    newick: firstNewick,
    translateMap: firstTranslateMap ?? new Map(),
    taxLabels,
    treeCount,
    hasUnquotedSpacedTranslate: firstHasUnquotedSpaced,
  };
}

function parseInternalSupport(label) {
  if (!label.value) return null;
  if (!label.quoted && BARE_NUM_SUPPORT_RE.test(label.value)) {
    return Number(label.value);
  }
  if (!label.quoted && MULTI_SUPPORT_RE.test(label.value) && /\d/.test(label.value)) {
    return label.value;
  }
  if (label.quoted && GTDB_SUPPORT_RE.test(label.value)) {
    return label.value;
  }
  return null;
}

/**
 * Strip nested `[...]` Newick comments outside single-quoted labels and locate
 * the terminating `;` outside quotes so quoted semicolons (e.g. `'A;B'`) are preserved.
 * Also counts any additional trees following the first `;`.
 */
function preprocessNewick(text) {
  let out = '';
  let inQuote = false;
  let commentDepth = 0;
  let firstSemiIdx = -1;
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
        firstSemiIdx = i;
        break;
      }
    }
    if (commentDepth === 0) out += ch;
  }
  if (commentDepth > 0) throw new Error('Unclosed comment "[" in Newick string.');
  if (inQuote) throw new Error('Unclosed single quote in Newick string.');

  let extraTrees = 0;
  if (firstSemiIdx !== -1 && firstSemiIdx + 1 < text.length) {
    let remQuote = false;
    let remComment = 0;
    let hasContent = false;
    let atLineStart = true;
    for (let i = firstSemiIdx + 1; i < text.length; i++) {
      const ch = text[i];
      if (remComment === 0 && !remQuote && atLineStart && ch === '#') {
        while (i < text.length && text[i] !== '\n') i += 1;
        atLineStart = true;
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        atLineStart = true;
        continue;
      }
      if (remComment === 0 && ch === "'") {
        if (remQuote && text[i + 1] === "'") {
          i += 1;
          continue;
        }
        remQuote = !remQuote;
        hasContent = true;
        atLineStart = false;
        continue;
      }
      if (!remQuote) {
        if (ch === '[') {
          remComment += 1;
          continue;
        }
        if (ch === ']') {
          if (remComment > 0) remComment -= 1;
          continue;
        }
        if (remComment === 0 && ch === ';') {
          if (hasContent) {
            extraTrees += 1;
            hasContent = false;
          }
          atLineStart = false;
          continue;
        }
      }
      if (remComment === 0 && (remQuote || !/\s/.test(ch))) {
        hasContent = true;
        atLineStart = false;
      }
    }
    if (hasContent) extraTrees += 1;
  }

  return { source: out.trim(), extraTrees };
}

/**
 * Iterative Newick/NEXUS parser (safe for deep 20,000-node ladder trees without stack overflow).
 * Preserves literal underscores, quoted labels, scientific-notation branch lengths, and
 * internal bootstrap support values (numeric, IQ-TREE a/b, and GTDB number:taxon).
 */
export function parseNewick(text, { maxNodes = MAX_NEWICK_NODES } = {}) {
  const rawInput = String(text ?? '');
  let nexusInfo = null;
  let source;
  let extraTrees = 0;

  if (isNexusInput(rawInput)) {
    nexusInfo = extractNexusTree(rawInput);
    const prep = preprocessNewick(nexusInfo.newick);
    source = prep.source;
    extraTrees = Math.max(0, nexusInfo.treeCount - 1);
  } else {
    const prep = preprocessNewick(rawInput);
    source = prep.source;
    extraTrees = prep.extraTrees;
  }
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
    if (node.children.length > 0) {
      const sup = parseInternalSupport(label);
      if (sup !== null) {
        node.support = sup;
      } else {
        node.name = label.value;
      }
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

  // Iterative tip collection, NEXUS TRANSLATE / TAXLABELS mapping, and branch-length audit
  const tips = [];
  let missingLengthCount = 0;
  let hasInternalNames = false;
  const translateMap = nexusInfo?.translateMap || null;
  const taxLabels = nexusInfo?.taxLabels || [];
  const visitStack = [root];
  while (visitStack.length) {
    const n = visitStack.pop();
    if (n !== root && n.length === null) {
      missingLengthCount += 1;
    }
    if (!n.children.length) {
      if (translateMap && translateMap.size > 0 && translateMap.has(n.name)) {
        n.name = translateMap.get(n.name);
      }
      tips.push(n);
    } else {
      if (n.name) hasInternalNames = true;
      for (let i = n.children.length - 1; i >= 0; i--) visitStack.push(n.children[i]);
    }
  }
  if ((!translateMap || translateMap.size === 0) && taxLabels.length > 0) {
    const taxLabelSet = new Set(taxLabels);
    const anyTipIsTaxLabel = tips.some((t) => taxLabelSet.has(t.name));
    if (!anyTipIsTaxLabel) {
      for (const t of tips) {
        if (/^[1-9]\d*$/.test(t.name)) {
          const idx = Number(t.name) - 1;
          if (idx >= 0 && idx < taxLabels.length) {
            t.name = taxLabels[idx];
          }
        }
      }
    }
  }
  if (tips.length < 2) {
    throw new Error('Newick tree must contain at least 2 tips.');
  }

  const warnings = [];
  if (nexusInfo?.hasUnquotedSpacedTranslate) {
    warnings.push('NEXUS TRANSLATE contained unquoted taxon name(s) with spaces; quote names containing spaces for standard NEXUS compatibility.');
  }
  if (extraTrees > 0) {
    const totalTrees = 1 + extraTrees;
    warnings.push(
      nexusInfo
        ? `NEXUS file contains ${totalTrees} trees; showing the first.`
        : `File contains ${totalTrees} trees; showing the first.`,
    );
  }
  if (!hasBranchLengths) {
    warnings.push('Tree has no branch lengths; displayed as a unit-length cladogram.');
  } else if (missingLengthCount > 0) {
    warnings.push(`${missingLengthCount} branch(es) have no length; displayed with unit length where missing.`);
  }
  if (negativeLengths > 0) warnings.push(`Clamped ${negativeLengths} negative branch length(s) to 0.`);

  return {
    root,
    nodeCount: nextId,
    tipCount: tips.length,
    tips: tips.map((t) => t.name),
    hasBranchLengths,
    missingLengthCount,
    hasInternalNames,
    treeCount: 1 + extraTrees,
    format: nexusInfo ? 'nexus' : 'newick',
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

  function addEdge(uId, vId, length, support, uHasLength = null, vHasLength = null) {
    const hasLength = length !== null && length !== undefined;
    const len = hasLength ? Math.max(0, length) : 1;
    const edgeIdx = edges.length;
    edges.push({
      u: uId,
      v: vId,
      length: len,
      hasLength,
      uHasLength: uHasLength === null ? hasLength : uHasLength,
      vHasLength: vHasLength === null ? hasLength : vHasLength,
      support: support ?? null,
    });
    nodes.get(uId).adj.push({ to: vId, edgeIdx, length: len });
    nodes.get(vId).adj.push({ to: uId, edgeIdx, length: len });
  }

  const stack = [];
  if (root.children.length === 2) {
    const [a, b] = root.children;
    ensure(a);
    ensure(b);
    const aHas = a.length !== null && a.length !== undefined;
    const bHas = b.length !== null && b.length !== undefined;
    const hasLen = aHas || bHas;
    const totalLen = hasLen ? Math.max(0, a.length ?? 0) + Math.max(0, b.length ?? 0) : null;
    // The two root-incident edges represent ONE split in the unrooted tree; preserve its single support value.
    addEdge(a.id, b.id, totalLen, a.support ?? b.support ?? null, aHas, bHas);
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
function rootAtEdge(graph, edgeIdx, distFromU, hasBranchLengths, { preserveMissingLengths = false } = {}) {
  const edge = graph.edges[edgeIdx];
  const uIsInternal = !graph.nodes.get(edge.u).isTip;
  const vIsInternal = !graph.nodes.get(edge.v).isTip;
  let dU = null;
  let dV = null;
  if (!preserveMissingLengths) {
    dU = Math.max(0, Math.min(edge.length, distFromU));
    dV = Math.max(0, edge.length - dU);
  } else if (edge.hasLength) {
    // Only keep a lengthless tip unset when splitting a binary-root edge where the sister had a length.
    if (!uIsInternal && edge.uHasLength === false && edge.vHasLength === true) {
      dU = null;
      dV = edge.length;
    } else if (!vIsInternal && edge.uHasLength === true && edge.vHasLength === false) {
      dU = edge.length;
      dV = null;
    } else {
      dU = Math.max(0, Math.min(edge.length, distFromU));
      dV = Math.max(0, edge.length - dU);
    }
  }
  let nextId = 0;

  const newRoot = { id: nextId++, name: '', length: null, support: null, children: [] };
  // A split edge's single support belongs to ONE internal child side at most (never duplicated onto both).
  const supportOnU = uIsInternal ? edge.support : null;
  const supportOnV = !uIsInternal && vIsInternal ? edge.support : null;

  const makeChild = (nodeId, parentId, incomingLen, incomingSupport) => {
    const gNode = graph.nodes.get(nodeId);
    const outNode = {
      id: nextId++,
      name: gNode.name,
      length: hasBranchLengths && incomingLen !== null ? incomingLen : null,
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
      const nextLen = !preserveMissingLengths || e.hasLength ? e.length : null;
      const item = makeChild(nb.to, nodeId, nextLen, e.support);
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
  return rootAtEdge(graph, inc.edgeIdx, edge.length / 2, parsed.hasBranchLengths, { preserveMissingLengths: true });
}

function formatBranchLength(length) {
  if (length === 0) return '0';
  return String(length);
}

/** Iterative lossless Newick serializer (preserves quoted labels, underscores, brackets, numeric internal names, and full-precision lengths). */
export function serializeNewick(root) {
  function fmtLabel(name, isInternal) {
    if (!name) return '';
    if (/[\s(),:;'[\]]/.test(name) || (isInternal && (BARE_NUM_SUPPORT_RE.test(name) || MULTI_SUPPORT_RE.test(name)))) {
      return `'${name.replace(/'/g, "''")}'`;
    }
    return name;
  }

  function fmtSupport(support) {
    const s = String(support);
    if (/[\s(),:;'[\]]/.test(s)) {
      return `'${s.replace(/'/g, "''")}'`;
    }
    return s;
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
      ? fmtSupport(node.support)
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

function countUnquotedDelims(line) {
  let tabs = 0;
  let commas = 0;
  let semis = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        i += 1;
        continue;
      }
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === '\t') tabs += 1;
      else if (ch === ',') commas += 1;
      else if (ch === ';') semis += 1;
    }
  }
  return { tabs, commas, semis };
}

const META_ID_COL_RE = /^(?:taxon|tip|id|name|sample|species|label)$/i;
const META_COLOR_COL_RE = /^(?:clade|group|lineage|host|region|type|category)$/i;

function detectMetaDelimiter(lines) {
  const headerCounts = countUnquotedDelims(lines[0]);
  const probeLines = lines.slice(1, 21);
  const dataCounts = probeLines.map(countUnquotedDelims);
  const candidates = [
    { sep: '\t', key: 'tabs' },
    { sep: ',', key: 'commas' },
    { sep: ';', key: 'semis' },
  ];

  // Prefer a delimiter that appears consistently across header and data rows
  for (const { sep, key } of candidates) {
    const h = headerCounts[key];
    if (!dataCounts.length) continue;
    const allConsistent = dataCounts.every((d) => {
      const c = d[key];
      return c >= 1 && (c === h || c === h + 1);
    });
    if (allConsistent && h > 0) return sep;
  }
  // 1-column R write.table() header (0 delimiters on header, 1 delimiter on every data row)
  for (const { sep, key } of candidates) {
    const h = headerCounts[key];
    if (h === 0 && dataCounts.length && dataCounts.every((d) => d[key] === 1)) {
      return sep;
    }
  }
  // Fallback for ragged/short/stray-delimiter tables: delimiter present in both header and data rows
  let bestSep = '\t';
  let bestScore = -1;
  for (const { sep, key } of candidates) {
    const h = headerCounts[key];
    const rowsWithDelim = dataCounts.filter((d) => d[key] > 0).length;
    if (h > 0 && rowsWithDelim > 0) {
      const score = rowsWithDelim * 1000 + h;
      if (score > bestScore) {
        bestScore = score;
        bestSep = sep;
      }
    }
  }
  if (bestScore >= 0) return bestSep;

  for (const candidate of [lines[0], lines[1]]) {
    if (!candidate) continue;
    const { tabs, commas, semis } = countUnquotedDelims(candidate);
    const max = Math.max(tabs, commas, semis);
    if (max === 0) continue;
    if (tabs === max) return '\t';
    if (commas === max) return ',';
    return ';';
  }
  return '\t';
}

/**
 * Detect R `write.table()` metadata headers where the row-name column has no
 * header cell: every probed row has exactly one more cell than the header,
 * none has the header's width, and rows carry non-empty row IDs and extra
 * column data (ignoring trailing empty cells).
 */
function detectRRowNameHeader(headers, probeRows) {
  const headerLen = headers.length;
  if (headerLen < 1 || !probeRows.length) return false;
  let hasNonEmptyExtra = false;
  for (const row of probeRows) {
    if (row.length === headerLen) return false;
    if (row.length !== headerLen + 1) return false;
    if (!row[0]) return false;
    if (row[headerLen]) hasNonEmptyExtra = true;
  }
  return hasNonEmptyExtra;
}

function matchTipName(rawId, tipSet) {
  if (!rawId) return null;
  if (tipSet.has(rawId)) return rawId;
  const spaced = rawId.replace(/_/g, ' ');
  if (tipSet.has(spaced)) return spaced;
  const underscored = rawId.replace(/ /g, '_');
  if (tipSet.has(underscored)) return underscored;
  return null;
}

function countTipMatches(rows, idIdx, tipSet) {
  const matched = new Set();
  for (const cols of rows) {
    const hit = matchTipName(cols[idIdx], tipSet);
    if (hit) matched.add(hit);
  }
  return matched.size;
}

/** Parse optional tip metadata table (quote-aware, prototype-safe) and match to tree tip names. */
export function parseTipMetadata(text, tipNames) {
  const safeTipNames = Array.isArray(tipNames) ? tipNames : [];
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (lines.length < 2) return { columns: [], byTip: Object.create(null), matchedCount: 0, warnings: ['Tip metadata table is empty.'] };
  const sep = detectMetaDelimiter(lines);
  const rawHeaders = splitMetaRow(lines[0], sep);
  const allRows = lines.slice(1).map((l) => splitMetaRow(l, sep));
  const probeRows = allRows.slice(0, 20);
  const tipSet = new Set(safeTipNames);
  const warnings = [];

  const namedIdx = rawHeaders.findIndex((h) => META_ID_COL_RE.test(h));
  let headers = rawHeaders;
  let idIdx = namedIdx >= 0 ? namedIdx : 0;

  if (detectRRowNameHeader(rawHeaders, probeRows)) {
    const noShiftMatches = countTipMatches(allRows, idIdx, tipSet);
    const shiftCol0Matches = countTipMatches(allRows, 0, tipSet);
    const shiftNamedMatches = namedIdx >= 0 ? countTipMatches(allRows, namedIdx + 1, tipSet) : -1;

    if (namedIdx >= 0 && shiftNamedMatches > noShiftMatches && shiftNamedMatches >= shiftCol0Matches) {
      headers = ['row_id', ...rawHeaders];
      idIdx = namedIdx + 1;
      warnings.push(`Detected R-style row-name column (header had 1 fewer column than data rows); using "${rawHeaders[namedIdx]}" as tip ID.`);
    } else if (shiftCol0Matches > noShiftMatches || (shiftCol0Matches === noShiftMatches && namedIdx === -1 && (shiftCol0Matches > 0 || safeTipNames.length === 0))) {
      headers = ['row_id', ...rawHeaders];
      idIdx = 0;
      warnings.push('Detected R-style row-name column (header had 1 fewer column than data rows); using column 1 as tip ID.');
    } else if (noShiftMatches > 0 && shiftCol0Matches === noShiftMatches) {
      warnings.push(`Header has 1 fewer column than data rows (possible R-style row-name column); kept "${rawHeaders[idIdx]}" as tip ID — add a header for the row-name column if columns appear shifted.`);
    }
  }

  const otherCols = headers.filter((_, i) => i !== idIdx);
  const byTip = Object.create(null);
  let matchedCount = 0;

  for (const cols of allRows) {
    const matchedName = matchTipName(cols[idIdx], tipSet);
    if (!matchedName) continue;
    const row = Object.create(null);
    for (let c = 0; c < headers.length; c++) {
      if (c === idIdx) continue;
      row[headers[c]] = cols[c] ?? '';
    }
    if (!Object.hasOwn(byTip, matchedName)) matchedCount += 1;
    byTip[matchedName] = row;
  }

  if (matchedCount < safeTipNames.length) {
    warnings.push(`Metadata matched ${matchedCount} of ${safeTipNames.length} tips.`);
  }
  return {
    idColumn: headers[idIdx],
    columns: otherCols,
    colorColumn: otherCols.find((c) => META_COLOR_COL_RE.test(c)) || otherCols.find((c) => c !== 'row_id') || otherCols[0] || null,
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
    const collapsedMissingRoot = parsed.root.children.length === 2
      && (parsed.root.children[0].length === null || parsed.root.children[1].length === null);
    const missingUnrootedEdges = Math.max(0, parsed.missingLengthCount - (collapsedMissingRoot ? 1 : 0));
    if (parsed.hasBranchLengths && missingUnrootedEdges > 0) {
      warnings.push(`Midpoint rooting assigned unit length (1) to ${missingUnrootedEdges} branch(es) without lengths.`);
    } else if (!parsed.hasBranchLengths) {
      warnings.push('Midpoint rooting used unit branch lengths because the tree has no branch lengths.');
    }
    root = rerootMidpoint(parsed);
  } else if (rooting === 'outgroup') {
    if (outgroupTip) {
      root = rerootOutgroup(parsed, outgroupTip);
    } else {
      warnings.push('No outgroup tip specified; kept original rooting.');
      effectiveRooting = 'as-is';
    }
  }
  if (effectiveRooting !== 'as-is' && parsed.hasInternalNames) {
    warnings.push('Internal node name(s) stay on their nodes after rerooting; verify clade labels.');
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
