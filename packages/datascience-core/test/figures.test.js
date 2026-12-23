import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from 'svgcanvas';
import { readGenomicsPalette } from '@neurodesk/genomics-core/plots';
import { niceScale } from '../src/ticks.js';
import { paintChart } from '../src/charts.js';

const PALETTE = readGenomicsPalette();

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

class MiniElement {
  constructor(tag) {
    this.nodeName = tag;
    this.attributes = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this.style = {
      fontFamily: 'system-ui',
      fontSize: '12px',
      fontStyle: 'normal',
      fontWeight: 'normal',
    };
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  setAttributeNS(_ns, name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  appendChild(child) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  getContext() {
    return {
      font: '12px system-ui',
      measureText: value => ({ width: String(value).length * 6.5 }),
    };
  }
}

class MiniDOMMatrix {
  constructor(init = [1, 0, 0, 1, 0, 0]) {
    [this.a, this.b, this.c, this.d, this.e, this.f] = init;
  }

  multiply(other) {
    return new MiniDOMMatrix([
      this.a * other.a + this.c * other.b,
      this.b * other.a + this.d * other.b,
      this.a * other.c + this.c * other.d,
      this.b * other.c + this.d * other.d,
      this.a * other.e + this.c * other.f + this.e,
      this.b * other.e + this.d * other.f + this.f,
    ]);
  }

  translate(tx, ty) {
    return this.multiply(new MiniDOMMatrix([1, 0, 0, 1, tx, ty]));
  }

  scale(sx, sy = sx) {
    return this.multiply(new MiniDOMMatrix([sx, 0, 0, sy, 0, 0]));
  }
}

class MiniDOMPoint {
  constructor(x = 0, y = 0) {
    this.x = x;
    this.y = y;
  }

  matrixTransform(matrix) {
    return new MiniDOMPoint(
      matrix.a * this.x + matrix.c * this.y + matrix.e,
      matrix.b * this.x + matrix.d * this.y + matrix.f,
    );
  }
}

function serializeNode(node) {
  if (node.nodeType === 3) return escapeXml(node.textContent);
  const attrs = [...node.attributes.entries()]
    .map(([key, value]) => ` ${key}="${escapeXml(value)}"`)
    .join('');
  if (!node.childNodes.length) return `<${node.nodeName}${attrs}/>`;
  const children = node.childNodes.map(serializeNode).join('');
  return `<${node.nodeName}${attrs}>${children}</${node.nodeName}>`;
}

const savedGlobals = {};

test.before(() => {
  for (const key of ['document', 'XMLSerializer', 'DOMMatrix', 'DOMPoint']) {
    savedGlobals[key] = globalThis[key];
  }
  globalThis.document = {
    createElement: tag => new MiniElement(tag),
    createElementNS: (_ns, tag) => new MiniElement(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text), parentNode: null }),
  };
  globalThis.XMLSerializer = class {
    serializeToString(node) {
      return serializeNode(node);
    }
  };
  globalThis.DOMMatrix = MiniDOMMatrix;
  globalThis.DOMPoint = MiniDOMPoint;
});

test.after(() => {
  for (const [key, value] of Object.entries(savedGlobals)) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
});

function renderSvg(plot, width = 800, height = 500) {
  const ctx = new Context(width, height);
  const regions = paintChart(ctx, width, height, plot, PALETTE);
  return { svg: ctx.getSerializedSvg(), regions };
}

function svgTexts(svg) {
  return [...svg.matchAll(/<text\b[^>]*>([^<]*)<\/text>/g)].map(match => match[1].trim());
}

test('niceScale anchors all-zero non-negative domains and emits integer-only counts', () => {
  const realZero = niceScale(0, 0, 4, { minZero: true });
  assert.equal(realZero.min, 0);
  assert.equal(realZero.max, 1);
  assert.ok(realZero.ticks.every(tick => tick >= 0 && !Object.is(tick, -0)));

  const intZero = niceScale(0, 0, 4, { minZero: true, integer: true });
  assert.deepEqual(intZero.ticks, [0, 1]);

  const missingCounts = niceScale(0, 11, 4, { minZero: true, integer: true });
  assert.equal(missingCounts.min, 0);
  assert.ok(missingCounts.max >= 11);
  assert.ok(Number.isInteger(missingCounts.step) && missingCounts.step >= 1);
  assert.ok(missingCounts.ticks.every(tick => Number.isInteger(tick) && tick >= 0));

  const contingencyCounts = niceScale(0, 73, 4, { minZero: true, integer: true });
  assert.deepEqual(contingencyCounts.ticks, [0, 20, 40, 60, 80]);
});

test('niceScale guarantees an exact zero tick on signed ranges and anchors explicit bounds', () => {
  const residuals = niceScale(-4.1, 3.8, 4);
  assert.ok(residuals.min <= -4.1 && residuals.max >= 3.8);
  assert.ok(residuals.ticks.some(tick => Object.is(tick, 0)));
  assert.ok(residuals.ticks.every(tick => !Object.is(tick, -0)));

  const smallSigned = niceScale(-0.12, 0.14, 4);
  assert.deepEqual(smallSigned.ticks, [-0.15, -0.1, -0.05, 0, 0.05, 0.1, 0.15]);

  const survival = niceScale(0.18, 0.92, 5, { bounds: [0, 1] });
  assert.equal(survival.min, 0);
  assert.equal(survival.max, 1);
  assert.deepEqual(survival.ticks, [0, 0.2, 0.4, 0.6, 0.8, 1]);

  const quartiles = niceScale(0.1, 0.9, 4, { bounds: [0, 1] });
  assert.deepEqual(quartiles.ticks, [0, 0.25, 0.5, 0.75, 1]);
});

test('all-zero bar chart omits negative ticks in SVG and returns hit regions for every bar', () => {
  const { svg, regions } = renderSvg({
    type: 'bar',
    x: 'Column',
    y: 'Missing cells before filling',
    labels: ['distance', 'age', 'Subject', 'Sex'],
    values: [0, 0, 0, 0],
  });
  const texts = svgTexts(svg);
  const numericTicks = texts.filter(label => /^-?\d+(?:\.\d+)?$/.test(label)).map(Number);
  assert.ok(numericTicks.length >= 2);
  assert.ok(numericTicks.every(value => value >= 0));
  assert.equal(regions.length, 4);
  assert.ok(regions.every(reg => reg.kind === 'rect' && reg.h >= 8));
  assert.match(regions[0].label, /distance · Missing cells before filling 0/);
});

test('bar chart renders full feature labels without truncation and expands y-axis for error bars', () => {
  const { svg, regions } = renderSvg({
    type: 'bar',
    x: 'Feature',
    y: 'Mean score',
    labels: ['mean_radius', 'mean_texture', 'mean_smoothness'],
    values: [1.2, 2.4, 3.0],
    errors: [[0.8, 1.6], [2.0, 2.8], [2.2, 4.7]],
  });
  const texts = svgTexts(svg);
  assert.ok(texts.includes('mean_smoothness'));
  assert.ok(texts.includes('mean_radius'));
  assert.ok(texts.every(label => !label.includes('…')));
  const numericTicks = texts.filter(label => /^-?\d+(?:\.\d+)?$/.test(label)).map(Number);
  assert.ok(Math.max(...numericTicks) >= 4.7);
  assert.equal(regions.length, 3);
  assert.match(regions[2].label, /mean_smoothness · Mean score 3 \[2\.2, 4\.7\]/);
});

test('heatmap separates group and cluster strip palettes, renders both legends, and provides grid hover', () => {
  const { svg, regions } = renderSvg({
    type: 'heatmap',
    features: ['sepal_length', 'sepal_width', 'petal_length', 'petal_width'],
    categories: ['Setosa', 'Versicolor', 'Virginica'],
    groups: [0, 0, 1, 1, 2, 2],
    clusters: [1, 1, 2, 3, 3, 2],
    matrix: [
      [-1.2, 0.8, -1.4, -1.3],
      [-1.0, 0.6, -1.3, -1.2],
      [0.2, -0.4, 0.3, 0.2],
      [0.4, -0.2, 0.5, 0.4],
      [1.3, -0.1, 1.5, 1.4],
      [1.1, -0.3, 1.2, 1.1],
    ],
  });
  const texts = svgTexts(svg);
  assert.ok(texts.includes('Grp'));
  assert.ok(texts.includes('Clu'));
  assert.ok(texts.includes('Group:'));
  assert.ok(texts.includes('Cluster:'));
  assert.ok(texts.includes('● Setosa'));
  assert.ok(texts.includes('■ C1'));
  assert.ok(texts.includes('■ C2'));
  assert.ok(texts.includes('■ C3'));

  const groupRectFills = new Set([...svg.matchAll(/<rect[^>]*fill="([^"]+)"[^>]*x="8"[^>]*width="13"/g)].map(m => m[1]));
  const clusterRectFills = new Set([...svg.matchAll(/<rect[^>]*fill="([^"]+)"[^>]*x="28"[^>]*width="13"/g)].map(m => m[1]));
  assert.equal(groupRectFills.size, 3);
  assert.equal(clusterRectFills.size, 3);
  for (const fill of groupRectFills) {
    assert.ok(!clusterRectFills.has(fill), `Group fill ${fill} collided with Cluster strip fills`);
  }

  const matrixGrid = regions.find(reg => reg.kind === 'grid' && reg.cols === 4);
  assert.ok(matrixGrid);
  assert.equal(matrixGrid.rows, 6);
  assert.match(matrixGrid.getLabel(0, 0), /Setosa · Cluster 1 · sepal_length -1\.2/);
  assert.match(matrixGrid.getLabel(4, 2), /Virginica · Cluster 3 · petal_length 1\.5/);
});

test('Kaplan-Meier curve anchors y-axis to [0, 1] and emits censoring marks and hit regions', () => {
  const { svg, regions } = renderSvg({
    type: 'curve',
    x: 'Time',
    y: 'Survival',
    yRange: [0, 1],
    points: [[0, 1], [3, 1], [3, 0.85], [8, 0.85], [8, 0.6], [15, 0.6]],
    censoring: [[5, 0.85], [12, 0.6]],
  });
  const texts = svgTexts(svg);
  assert.ok(texts.includes('0'));
  assert.ok(texts.includes('1'));
  const censoredRegions = regions.filter(reg => reg.label.includes('Censored'));
  assert.equal(censoredRegions.length, 2);
  assert.match(censoredRegions[0].label, /Time 5 · Survival 0\.85 · Censored/);
  assert.ok(regions.length >= 8);
});

test('forecast curve renders prediction interval band and includes 95% CI in future hit regions', () => {
  const { svg, regions } = renderSvg({
    type: 'curve',
    x: 'Observation',
    y: 'Observed and forecast',
    points: [[1, 10], [2, 11], [3, 12], [4, 13]],
    future: [[4, 13], [5, 14], [6, 15]],
    band: [[4, 13, 13], [5, 12.2, 15.8], [6, 11.4, 18.6]],
  });
  assert.match(svg, /fill-opacity="0\.2"|opacity="0\.2"/);
  const futureHits = regions.filter(reg => reg.label.includes('95% CI'));
  assert.equal(futureHits.length, 2);
  assert.match(futureHits[0].label, /Observation 5 · Observed and forecast 14 · 95% CI \[12\.2, 15\.8\]/);
  assert.match(futureHits[1].label, /Observation 6 · Observed and forecast 15 · 95% CI \[11\.4, 18\.6\]/);
});

test('34-node network renders all node labels radially outside and returns 34 point hit regions', () => {
  const nodes = Array.from({ length: 34 }, (_, i) => [`N${i + 1}`, (i % 6) + 1, ((i % 6) + 1) / 33, (i % 2) + 1]);
  const edges = Array.from({ length: 34 }, (_, i) => [i, (i + 1) % 34]);
  const { svg, regions } = renderSvg({ type: 'network', nodes, edges });
  const texts = new Set(svgTexts(svg));
  for (let i = 1; i <= 34; i++) {
    assert.ok(texts.has(`N${i}`), `Missing node label N${i}`);
  }
  assert.equal(regions.length, 34);
  assert.ok(regions.every(reg => reg.kind === 'point' && reg.r >= 6));
  assert.match(regions[0].label, /N1 · degree 1 · centrality .* · component 1/);
});

test('confusion plot renders agreement matrix counts, footer note, and per-cell hit regions', () => {
  const { svg, regions } = renderSvg({
    type: 'confusion',
    x: 'Rater B',
    y: 'Rater A',
    labels: ['Low', 'Medium', 'High'],
    matrix: [
      [14, 2, 0],
      [1, 18, 3],
      [0, 2, 15],
    ],
  });
  const texts = svgTexts(svg);
  assert.ok(texts.includes('Diagonal = agreement'));
  assert.ok(texts.includes('Low'));
  assert.ok(texts.includes('Medium'));
  assert.ok(texts.includes('High'));
  assert.ok(texts.includes('14'));
  assert.ok(texts.includes('18'));
  assert.ok(texts.includes('15'));
  assert.ok(svg.includes(PALETTE.baseA));
  assert.ok(svg.includes(PALETTE.baseC));
  assert.equal(regions.length, 9);
  assert.equal(regions[0].label, 'Rater A Low · Rater B Low · Count 14');
  assert.equal(regions[4].label, 'Rater A Medium · Rater B Medium · Count 18');
});

test('residual scatter includes exact zero tick, Bland-Altman limit labels draw dashed lines, and zero-span forest yields finite SVG', () => {
  const residual = renderSvg({
    type: 'scatter',
    x: 'Fitted',
    y: 'Residual',
    limits: [0],
    points: [[10, -3.4], [15, 1.2], [20, 2.9], [25, -0.7]],
  });
  assert.ok(svgTexts(residual.svg).includes('0'));
  assert.equal(residual.regions.length, 4);

  const blandAltman = renderSvg({
    type: 'scatter',
    x: 'Pair mean',
    y: 'A − B',
    limits: [-2.1, 0.2, 2.5],
    limitLabels: ['−1.96 SD', 'Bias', '+1.96 SD'],
    points: [[10, -0.5], [12, 0.4], [14, 1.1], [16, -0.2]],
  });
  const baTexts = svgTexts(blandAltman.svg);
  assert.ok(baTexts.includes('−1.96 SD'));
  assert.ok(baTexts.includes('Bias'));
  assert.ok(baTexts.includes('+1.96 SD'));
  assert.match(blandAltman.svg, /stroke-dasharray/);

  const zeroForest = renderSvg({
    type: 'forest',
    x: 'Effect estimate',
    y: 'Study',
    rows: [
      ['Study A', 0, 0, 0, 0.5],
      ['Study B', 0, 0, 0, 0.5],
      ['Pooled', 0, 0, 0, 1],
    ],
  });
  assert.ok(!zeroForest.svg.includes('NaN'));
  assert.equal(zeroForest.regions.length, 3);
  assert.match(zeroForest.regions[2].label, /Pooled · 0 \(95% CI 0 to 0\)/);
});

test('histogram, correlation matrix, distribution, tree, and dendrogram emit valid SVG and hit regions', () => {
  const hist = renderSvg({
    type: 'histogram',
    x: 'Age',
    y: 'Count',
    edges: [10, 20, 30, 40],
    counts: [3, 11, 5],
  });
  assert.equal(hist.regions.length, 3);
  assert.equal(hist.regions[1].label, '20–30 · Count 11');
  const histNumbers = svgTexts(hist.svg).filter(t => /^\d+(?:\.\d+)?$/.test(t)).map(Number);
  assert.ok(histNumbers.every(Number.isInteger));

  const corr = renderSvg({
    type: 'matrix',
    features: ['x', 'y'],
    matrix: [[1, -0.65], [-0.65, 1]],
  });
  assert.equal(corr.regions.length, 4);
  assert.equal(corr.regions[1].label, 'x × y · -0.65');

  const dist = renderSvg({
    type: 'distribution',
    style: 'Box',
    x: 'Group',
    y: 'Score',
    series: [
      { name: 'Control', min: 1, q1: 2, median: 3, q3: 4, max: 5, density: [], points: [1, 2, 3, 4, 5] },
      { name: 'Treated', min: 3, q1: 4, median: 5, q3: 6, max: 8, density: [], points: [3, 4, 5, 6, 8] },
    ],
  });
  assert.equal(dist.regions.length, 2);
  assert.match(dist.regions[0].label, /Control · median 3 · IQR 2–4 \(n=5\)/);

  const treePlot = renderSvg({
    type: 'tree',
    nodes: [
      ['x ≤ 5', 1, 2, 20],
      ['Class A', -1, -1, 9],
      ['Class B', -1, -1, 11],
    ],
  });
  assert.equal(treePlot.regions.length, 3);
  assert.ok(treePlot.regions.some(reg => reg.label === 'x ≤ 5 (n=20)'));

  const dendro = renderSvg({
    type: 'dendrogram',
    x: 'Record',
    y: 'Merge distance',
    labels: [1, 2, 3],
    groups: [1, 1, 2],
    segments: [
      [[5, 0], [5, 1.5], [15, 1.5], [15, 0]],
      [[10, 1.5], [10, 3.2], [25, 3.2], [25, 0]],
    ],
  });
  assert.equal(dendro.regions.length, 5);
  assert.ok(dendro.regions.some(reg => reg.label === 'Record 1 · Cluster 1'));
  assert.ok(dendro.regions.some(reg => reg.label === 'Merge distance 3.2'));
});
