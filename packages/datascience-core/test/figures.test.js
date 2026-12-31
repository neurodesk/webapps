import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from 'svgcanvas';
import { readGenomicsPalette } from '@neurodesk/genomics-core/plots';
import { formatTick, niceScale } from '../src/ticks.js';
import { buildKeyboardSteps, paintChart } from '../src/charts.js';
import { downloadChart } from '../src/export.js';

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

test('heatmap separates 6 group and 6 cluster styles, renders both legends, and reaches cells via keyboard', () => {
  const { svg, regions } = renderSvg({
    type: 'heatmap',
    features: ['sepal_length', 'sepal_width', 'petal_length', 'petal_width'],
    categories: ['G1', 'G2', 'G3', 'G4', 'G5', 'G6'],
    groups: [0, 1, 2, 3, 4, 5],
    clusters: [1, 2, 3, 4, 5, 6],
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
  assert.ok(texts.includes('● G1'));
  assert.ok(texts.includes('◆ G6'));
  assert.ok(texts.includes('■ C1'));
  assert.ok(texts.includes('□ C6'));

  const groupRectFills = new Set([...svg.matchAll(/<rect[^>]*fill="([^"]+)"[^>]*x="8"[^>]*width="13"/g)].map(m => m[1]));
  const clusterRectFills = new Set([...svg.matchAll(/<rect[^>]*fill="([^"]+)"[^>]*x="28"[^>]*width="13"/g)].map(m => m[1]));
  assert.equal(groupRectFills.size, 5);
  assert.equal(clusterRectFills.size, 5);
  for (const fill of groupRectFills) {
    assert.ok(!clusterRectFills.has(fill), `Group fill ${fill} collided with Cluster strip fills`);
  }

  const matrixGrid = regions.find(reg => reg.kind === 'grid' && reg.cols === 4);
  assert.ok(matrixGrid);
  assert.equal(matrixGrid.rows, 6);
  assert.match(matrixGrid.getLabel(0, 0), /G1 · Cluster 1 · sepal_length -1\.2/);
  assert.match(matrixGrid.getLabel(4, 2), /G5 · Cluster 5 · petal_length 1\.5/);

  const steps = buildKeyboardSteps(regions);
  assert.ok(steps && steps.count >= 24);
  assert.match(steps.labelAt(0), /G1 · Cluster 1 · sepal_length -1\.2/);
  assert.match(steps.labelAt(23), /G6 · Cluster 6 · petal_width 1\.1/);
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

test('forecast curve renders prediction interval band and includes 95% PI in future hit regions', () => {
  const { svg, regions } = renderSvg({
    type: 'curve',
    x: 'Observation',
    y: 'Observed and forecast',
    points: [[1, 10], [2, 11], [3, 12], [4, 13]],
    future: [[4, 13], [5, 14], [6, 15]],
    band: [[4, 13, 13], [5, 12.2, 15.8], [6, 11.4, 18.6]],
  });
  assert.match(svg, /fill-opacity="0\.2"|opacity="0\.2"/);
  const futureHits = regions.filter(reg => reg.label.includes('95% PI'));
  assert.equal(futureHits.length, 2);
  assert.match(futureHits[0].label, /Observation 5 · Observed and forecast 14 · 95% PI \[12\.2, 15\.8\]/);
  assert.match(futureHits[1].label, /Observation 6 · Observed and forecast 15 · 95% PI \[11\.4, 18\.6\]/);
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

test('niceScale preserves exact fractional, sub-micro, large-offset, and extreme-magnitude ticks without NaN projection', () => {
  assert.deepEqual(niceScale(0, 10, 4).ticks, [0, 2.5, 5, 7.5, 10]);
  assert.deepEqual(niceScale(-4, 5, 4).ticks, [-5, -2.5, 0, 2.5, 5]);
  const shifted = niceScale(2.5, 12.5, 4);
  assert.deepEqual(shifted.ticks, [2.5, 5, 7.5, 10, 12.5]);
  assert.equal(shifted.min, 2.5);

  const tinySigned = niceScale(-1e-13, 1e-13, 4);
  assert.deepEqual(tinySigned.ticks, [-1e-13, -5e-14, 0, 5e-14, 1e-13]);

  const microOffset = niceScale(5.0000001, 5.0000009, 4);
  assert.ok(microOffset.ticks.length >= 4);
  const microLabels = microOffset.ticks.map(t => formatTick(t, microOffset.step));
  assert.equal(new Set(microLabels).size, microLabels.length);

  const noise = niceScale(0.3, 0.1 + 0.2, 4);
  assert.ok(noise.ticks.length >= 2 && noise.ticks.length <= 33);
  assert.ok(noise.min < noise.max);

  const tinyOffset = niceScale(100, 100.00000000000001, 4);
  assert.ok(tinyOffset.ticks.length >= 2 && tinyOffset.min < tinyOffset.max);

  const ulpEdge = niceScale(1e16, 1e16 + 2, 4);
  assert.ok(ulpEdge.ticks.length >= 2 && ulpEdge.min < ulpEdge.max);

  const trillion = niceScale(1e12, 1e12 + 1, 4);
  assert.equal(trillion.min, 1e12);
  assert.equal(trillion.max, 1e12 + 1);
  assert.equal(trillion.ticks.length, 5);
  const trillionLabels = trillion.ticks.map(t => formatTick(t, trillion.step));
  assert.equal(new Set(trillionLabels).size, trillionLabels.length);

  const trillionBounds = niceScale(1e12, 1e12 + 1, 4, { bounds: [1e12, 1e12 + 1] });
  const boundLabels = trillionBounds.ticks.map(t => formatTick(t, trillionBounds.step));
  assert.equal(new Set(boundLabels).size, boundLabels.length);

  const offsetFifty = niceScale(1.7e12, 1.7e12 + 50, 4);
  assert.ok(offsetFifty.max - offsetFifty.min <= 100);
  assert.ok(offsetFifty.ticks.length >= 2);

  const extreme = niceScale(-1e308, 1e308, 4);
  assert.ok(Number.isFinite(extreme.min) && Number.isFinite(extreme.max) && Number.isFinite(extreme.step));
  assert.ok(extreme.ticks.every(Number.isFinite));

  const extremeScatter = renderSvg({
    type: 'scatter',
    x: 'X',
    y: 'Y',
    points: [[-1e308, -1e308], [0, 0], [1e308, 1e308]],
  });
  assert.ok(!extremeScatter.svg.includes('NaN'));
  assert.ok(extremeScatter.regions.every(reg => Number.isFinite(reg.x) && Number.isFinite(reg.y)));

  const extremeCurve = renderSvg({
    type: 'curve',
    x: 'X',
    y: 'Y',
    points: [[-1e308, -1e308], [0, 0], [1e308, 1e308]],
  });
  assert.ok(!extremeCurve.svg.includes('NaN'));
  assert.ok(extremeCurve.regions.every(reg => Number.isFinite(reg.x) && Number.isFinite(reg.y)));

  const nearMax = niceScale(0, 1.7e308, 4);
  assert.ok(Number.isFinite(nearMax.min) && Number.isFinite(nearMax.max));
  assert.ok(nearMax.min <= 0 && nearMax.max >= 1.7e308);
  const nearMaxScatter = renderSvg({
    type: 'scatter',
    x: 'X',
    y: 'Y',
    points: [[0, 0], [1, 1.7e308]],
  }, 800, 400);
  assert.ok(nearMaxScatter.regions.every(reg => reg.y >= 20 && reg.y <= 360));

  const nearMaxConst = niceScale(1.79e308, 1.79e308, 4);
  assert.ok(Number.isFinite(nearMaxConst.min) && Number.isFinite(nearMaxConst.max));
  assert.ok(nearMaxConst.min <= 1.79e308 && nearMaxConst.max >= 1.79e308);
  assert.ok(nearMaxConst.ticks.every(Number.isFinite));

  const narrowInt = niceScale(12341, 12349, 4);
  const narrowLabels = narrowInt.ticks.map(t => formatTick(t, narrowInt.step));
  assert.equal(new Set(narrowLabels).size, narrowLabels.length);
  assert.ok(narrowLabels.includes('12342'));

  assert.equal(formatTick(1384202.3, 20), '1384202');

  const years = niceScale(2011, 2012, 4);
  const yearLabels = years.ticks.map(t => formatTick(t, years.step));
  assert.equal(new Set(yearLabels).size, yearLabels.length);
  assert.ok(yearLabels.includes('2011.25') || yearLabels.includes('2011.2'));
});

test('histogram hit regions derive edge precision from actual bin width across narrow and offset domains', () => {
  const edges20 = Array.from({ length: 21 }, (_, i) => i / 20);
  const hist20 = renderSvg({
    type: 'histogram',
    x: 'Value',
    y: 'Count',
    edges: edges20,
    counts: Array(20).fill(5),
  }, 800, 352);
  assert.equal(hist20.regions[1].label, '0.05–0.1 · Count 5');
  assert.equal(hist20.regions[2].label, '0.1–0.15 · Count 5');
  for (const reg of hist20.regions) {
    const [lo, hi] = reg.label.split(' · ')[0].split('–');
    assert.notEqual(lo, hi, `Collapsed histogram bin label: ${reg.label}`);
  }

  const edges30 = Array.from({ length: 31 }, (_, i) => i / 30);
  const hist30 = renderSvg({
    type: 'histogram',
    x: 'Value',
    y: 'Count',
    edges: edges30,
    counts: Array(30).fill(3),
  }, 360, 250);
  assert.equal(hist30.regions[0].label, '0–0.03333 · Count 3');
  assert.equal(hist30.regions[1].label, '0.03333–0.06667 · Count 3');

  const offsetHist = renderSvg({
    type: 'histogram',
    x: 'Timestamp',
    y: 'Count',
    edges: [1384000, 1384100, 1384200],
    counts: [4, 6],
  }, 800, 352);
  assert.equal(offsetHist.regions[0].label, '1384000–1384100 · Count 4');
  assert.equal(offsetHist.regions[1].label, '1384100–1384200 · Count 6');

  // Ultra-narrow 16-decimal domain keeps all 31 edges distinct, and shared boundaries match across adjacent bins.
  const ultraEdges = Array.from({ length: 31 }, (_, i) => (i === 30 ? 0.100000000000003 : 0.1 + 3e-15 * (i / 30)));
  const ultraHist = renderSvg({
    type: 'histogram',
    x: 'Signal',
    y: 'Count',
    edges: ultraEdges,
    counts: Array(30).fill(1),
  }, 800, 352);
  const ultraEdgeStrings = new Set();
  for (let i = 0; i < ultraHist.regions.length; i++) {
    const [lo, hi] = ultraHist.regions[i].label.split(' · ')[0].split('–');
    assert.notEqual(lo, hi, `Collapsed ultra-narrow bin ${i}: ${ultraHist.regions[i].label}`);
    ultraEdgeStrings.add(lo);
    ultraEdgeStrings.add(hi);
    if (i > 0) {
      const prevHi = ultraHist.regions[i - 1].label.split(' · ')[0].split('–')[1];
      assert.equal(lo, prevHi);
    }
  }
  assert.equal(ultraEdgeStrings.size, 31);

  const sharedEdges = Array.from({ length: 7 }, (_, i) => (i === 6 ? 7 : 5 + 2 * (i / 6)));
  const sharedHist = renderSvg({
    type: 'histogram',
    x: 'Value',
    y: 'Count',
    edges: sharedEdges,
    counts: Array(6).fill(2),
  }, 800, 352);
  for (let i = 1; i < sharedHist.regions.length; i++) {
    const prevHi = sharedHist.regions[i - 1].label.split(' · ')[0].split('–')[1];
    const currLo = sharedHist.regions[i].label.split(' · ')[0].split('–')[0];
    assert.equal(currLo, prevHi, `Shared boundary mismatch at bin ${i}: ${prevHi} vs ${currLo}`);
  }
});

test('20-category heatmap gives every strip tier distinct opacity and cutout geometry', () => {
  const count = 20;
  const { svg } = renderSvg({
    type: 'heatmap',
    features: ['f1', 'f2'],
    categories: Array.from({ length: count }, (_, i) => `G${i + 1}`),
    groups: Array.from({ length: count }, (_, i) => i),
    clusters: Array.from({ length: count }, (_, i) => i + 1),
    matrix: Array.from({ length: count }, (_, i) => [i - 10, 10 - i]),
  });
  // Group strip at x=8..21 has 4 tiers across 20 categories; verify rows 0, 5, 10, 15
  // (which share palette color 0) have 4 distinct (opacity, cutout x-positions) signatures.
  const rects = [...svg.matchAll(/<rect\b([^>]+)\/>/g)].map(([, attrs]) => {
    const get = name => attrs.match(new RegExp(`${name}="([^"]+)"`))?.[1] ?? null;
    return {
      fill: get('fill'),
      x: Number(get('x')),
      y: Number(get('y')),
      w: Number(get('width')),
      opacity: get('fill-opacity') ?? '1',
    };
  });
  const baseRows = rects.filter(r => r.x === 8 && r.w === 13);
  assert.equal(baseRows.length, count);
  const signatures = [0, 5, 10, 15].map(idx => {
    const base = baseRows[idx];
    const cutouts = rects
      .filter(r => r.fill === PALETTE.bg && Math.abs(r.y - base.y) < 0.01 && r.x >= 8 && r.x < 21)
      .map(r => `${r.x.toFixed(1)}:${r.w.toFixed(1)}`)
      .join(',');
    return `${base.opacity}|${cutouts}`;
  });
  assert.equal(new Set(signatures).size, 4);
  assert.ok(signatures[0].endsWith('|'));
  assert.ok(signatures[3].includes(','));
});

test('25-category confusion matrix fits inside 320x250 phone canvas, distribution uses true count, and null bars render cleanly', () => {
  const labels = Array.from({ length: 25 }, (_, i) => `C${i + 1}`);
  const matrix = labels.map((_, i) => labels.map((__, j) => (i === j ? 10 : 1)));
  const conf = renderSvg({ type: 'confusion', x: 'Rater B', y: 'Rater A', labels, matrix }, 320, 250);
  assert.equal(conf.regions.length, 625);
  for (const reg of conf.regions) {
    assert.ok(reg.x >= 0 && reg.y >= 0 && reg.x + reg.w <= 320.5 && reg.y + reg.h <= 250.5);
  }

  const dist = renderSvg({
    type: 'distribution',
    style: 'Box',
    x: 'Group',
    y: 'Score',
    series: [
      {
        name: 'Large',
        count: 300,
        min: 1,
        q1: 2,
        median: 3,
        q3: 4,
        max: 5,
        density: [],
        points: Array.from({ length: 200 }, (_, i) => 1 + (i % 5)),
      },
    ],
  });
  assert.match(dist.regions[0].label, /\(n=300\)/);

  const nullBar = renderSvg({
    type: 'bar',
    x: 'Item',
    y: 'Corrected item-total correlation',
    labels: ['a', 'b', 'const'],
    values: [0.6, 0.55, null],
  });
  assert.ok(svgTexts(nullBar.svg).includes('—'));
  assert.match(nullBar.regions[2].label, /const · Corrected item-total correlation unavailable/);
});

test('ISO timestamp and shared-prefix x-axis ticks render distinct readable labels without collapsing to a common prefix', () => {
  const multiDayLabels = Array.from({ length: 800 }, (_, i) => {
    const day = String(1 + Math.floor(i / 27)).padStart(2, '0');
    const hour = String(i % 24).padStart(2, '0');
    return `2026-10-${day}T${hour}:15:00.000Z`;
  });
  const values = multiDayLabels.map((_, i) => 1 + (i % 5));
  const multiDay = renderSvg({ type: 'line', x: 'time', y: 'mag', labels: multiDayLabels, values }, 800, 352);
  const dateTicks = svgTexts(multiDay.svg).filter(t => /^2026-10-\d{2}$/.test(t));
  assert.ok(dateTicks.length >= 4);
  assert.equal(new Set(dateTicks).size, dateTicks.length);
  assert.ok(svgTexts(multiDay.svg).every(t => t !== '2026-1…'));

  const sameDayLabels = Array.from({ length: 120 }, (_, i) => {
    const hour = String(Math.floor(i / 5)).padStart(2, '0');
    const min = String((i % 5) * 12).padStart(2, '0');
    return `2026-10-15T${hour}:${min}:00.000Z`;
  });
  const sameDay = renderSvg({ type: 'line', x: 'time', y: 'mag', labels: sameDayLabels, values: sameDayLabels.map((_, i) => i) }, 800, 352);
  const timeTicks = svgTexts(sameDay.svg).filter(t => /^\d{2}:\d{2}$/.test(t));
  assert.ok(timeTicks.length >= 4);
  assert.equal(new Set(timeTicks).size, timeTicks.length);

  const prefixed = Array.from({ length: 120 }, (_, i) => `experiment_cohort_2026_sample_${String(i + 1).padStart(3, '0')}`);
  const prefChart = renderSvg({ type: 'line', x: 'sample', y: 'score', labels: prefixed, values: prefixed.map((_, i) => i) }, 640, 320);
  const prefTicks = svgTexts(prefChart.svg).filter(t => t.startsWith('…'));
  assert.ok(prefTicks.length >= 4);
  assert.equal(new Set(prefTicks).size, prefTicks.length);

  const multiYearSharedDate = [
    '2024-01-15T08:00:00Z',
    '2024-01-15T16:00:00Z',
    '2025-01-15T08:00:00Z',
    '2026-01-15T08:00:00Z',
  ];
  const multiYear = renderSvg({ type: 'line', x: 'time', y: 'v', labels: multiYearSharedDate, values: [1, 2, 3, 4] }, 640, 320);
  const yearTexts = svgTexts(multiYear.svg).filter(t => /^202[456]-01-15/.test(t));
  assert.ok(yearTexts.some(t => t.startsWith('2024-01-15')));
  assert.ok(yearTexts.some(t => t.startsWith('2025-01-15')));
  assert.ok(yearTexts.some(t => t.startsWith('2026-01-15')));
});

test('downloadChart lazily imports svgcanvas and produces a valid SVG file', async () => {
  const file = await downloadChart(
    'table-profile',
    { type: 'bar', x: 'group', y: 'count', labels: ['A', 'B'], values: [3, 7] },
    'svg',
  );
  assert.equal(file.name, 'table-profile.svg');
  assert.equal(file.type, 'image/svg+xml');
  const svg = await file.text();
  assert.match(svg, /^<svg\b/);
  assert.match(svg, /<\/svg>$/);
});
