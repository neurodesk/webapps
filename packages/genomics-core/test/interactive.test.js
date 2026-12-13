import test from 'node:test';
import assert from 'node:assert/strict';
import {
  setCanvasHitRegions,
  getCanvasHitRegions,
  findCanvasHit,
  bindCanvasHoverInspector,
  prepareCanvas,
  drawVolcanoOrMa,
  drawManhattanPlot,
  drawQqPlot,
} from '../src/plots.js';
import {
  drawGenomeTracks,
  drawExpressionHeatmap,
  drawSamplePca,
} from '../src/plots-wave2.js';
import {
  drawSingleCellPlot,
  drawSyntenyPlot,
  drawSpatialPlot,
} from '../src/plots-wave3.js';
import { drawDePlot } from '../src/plots-wave4.js';
import { createHandoffActions } from '../src/runner.js';

function createMockCanvas(width = 640, height = 360) {
  const listeners = new Map();
  const noop = () => {};
  const ctx = {
    setTransform: noop,
    fillRect: noop,
    strokeRect: noop,
    beginPath: noop,
    moveTo: noop,
    lineTo: noop,
    bezierCurveTo: noop,
    closePath: noop,
    arc: noop,
    rect: noop,
    fill: noop,
    stroke: noop,
    fillText: noop,
    save: noop,
    restore: noop,
    translate: noop,
    rotate: noop,
    clip: noop,
    setLineDash: noop,
    measureText: (s) => ({ width: String(s).length * 6 }),
  };
  return {
    width,
    height,
    clientWidth: width,
    clientHeight: height,
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: width / 2, height: height / 2 }),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
  };
}

test('findCanvasHit prioritizes points with priority tie-break, segments, smallest rect, and O(1) grids', () => {
  const canvas = createMockCanvas(400, 300);
  setCanvasHitRegions(canvas, [
    { kind: 'rect', x: 10, y: 10, w: 200, h: 200, label: 'outer-rect' },
    { kind: 'rect', x: 40, y: 40, w: 40, h: 40, label: 'inner-rect' },
    { kind: 'point', x: 50, y: 50, r: 3, priority: 0, label: 'ns-gene' },
    { kind: 'point', x: 51, y: 50, r: 4, priority: 2, label: 'sig-gene' },
    { kind: 'segment', x1: 220, y1: 140, x2: 280, y2: 200, label: 'synteny-diag' },
    {
      kind: 'grid',
      x: 220,
      y: 20,
      w: 100,
      h: 100,
      rows: 2,
      cols: 2,
      getLabel: (r, c) => `cell-${r}-${c}`,
    },
  ], { width: 400, height: 300 });

  assert.equal(findCanvasHit(canvas, 50, 50)?.label, 'sig-gene');
  assert.equal(findCanvasHit(canvas, 70, 70)?.label, 'inner-rect');
  assert.equal(findCanvasHit(canvas, 250, 172)?.label, 'synteny-diag');
  assert.equal(findCanvasHit(canvas, 290, 80)?.label, 'cell-1-1');
  assert.equal(findCanvasHit(canvas, 395, 295), null);

  // prepareCanvas clears stale hit regions automatically
  prepareCanvas(canvas, { width: 400, height: 300 });
  assert.equal(getCanvasHitRegions(canvas).regions.length, 0);
  assert.equal(findCanvasHit(canvas, 50, 50), null);
});

test('bindCanvasHoverInspector scales CSS coordinates, updates target text, restores idle text, and cleans up', () => {
  const canvas = createMockCanvas(600, 400);
  // getBoundingClientRect returns left=10, top=20, width=300, height=200 -> 2x scale
  setCanvasHitRegions(canvas, [
    { kind: 'point', x: 200, y: 100, r: 4, priority: 2, label: 'SPARCL1 · log2FC +4.21 · UP' },
  ], { width: 600, height: 400 });

  const targetEl = { textContent: 'Initial summary' };
  let idleText = 'Idle summary';
  const destroy = bindCanvasHoverInspector(canvas, { targetEl, getIdleText: () => idleText });

  // Moving over empty area does not overwrite non-hover text
  canvas.dispatch('pointermove', { clientX: 15, clientY: 25 });
  assert.equal(targetEl.textContent, 'Initial summary');

  // Moving onto (cssX=200, cssY=100) => clientX = 10 + 100 = 110, clientY = 20 + 50 = 70
  canvas.dispatch('pointermove', { clientX: 110, clientY: 70 });
  assert.equal(targetEl.textContent, 'SPARCL1 · log2FC +4.21 · UP');

  // Moving off restores idle text
  canvas.dispatch('pointermove', { clientX: 15, clientY: 25 });
  assert.equal(targetEl.textContent, 'Idle summary');

  // Hover again and leave
  idleText = 'Updated idle';
  canvas.dispatch('pointermove', { clientX: 110, clientY: 70 });
  assert.equal(targetEl.textContent, 'SPARCL1 · log2FC +4.21 · UP');
  canvas.dispatch('pointerleave');
  assert.equal(targetEl.textContent, 'Updated idle');

  destroy();
  assert.equal(canvas.listenerCount('pointermove'), 0);
  assert.equal(canvas.listenerCount('pointerleave'), 0);
});

test('all interactive genomics plot renderers populate valid canvas hit regions', () => {
  const canvas = createMockCanvas(640, 360);

  drawVolcanoOrMa(canvas, {
    hasBaseMean: true,
    baseMeanScale: 'raw',
    columns: { log2fc: 'log2FC', pvalue: 'padj', baseMean: 'baseMean' },
    minFc: -2,
    maxFc: 3,
    maxNegLog10P: 5,
    fcThreshold: 1,
    pThreshold: 0.05,
    points: [
      { gene: 'SPARCL1', log2fc: 3, negLog10P: 5, pvalue: 1e-5, log10Mean: 3.2, direction: 'up' },
      { gene: 'ACTB', log2fc: 0.1, negLog10P: 0.2, pvalue: 0.6, log10Mean: 4.1, direction: 'ns' },
    ],
    topHits: [{ gene: 'SPARCL1', log2fc: 3, negLog10P: 5, log10Mean: 3.2 }],
  }, { mode: 'volcano' });
  assert.ok(getCanvasHitRegions(canvas).regions.some((r) => r.label.includes('SPARCL1')));

  drawManhattanPlot(canvas, {
    validRows: 2,
    lambdaGc: 1.01,
    maxNegLog10P: 9,
    genomeWideP: 5e-8,
    suggestiveP: 1e-5,
    totalSpan: 1000,
    xCoords: new Float64Array([100, 600]),
    yCoords: new Float64Array([1.2, 8.5]),
    chrIndices: new Uint16Array([0, 1]),
    chromosomes: [{ chrom: '1', center: 250 }, { chrom: '2', center: 750 }],
    topHits: [{ snp: 'rs42', chrom: '2', pos: 12345, x: 600, negLog10P: 8.5 }],
  });
  const manhattanHit = getCanvasHitRegions(canvas).regions.find((r) => r.label.includes('rs42'));
  assert.ok(manhattanHit?.label.includes('2:12,345'));

  drawQqPlot(canvas, {
    lambdaGc: 1.01,
    qqPoints: [{ expected: 0.5, observed: 0.6 }, { expected: 3.0, observed: 6.2 }],
  });
  assert.equal(getCanvasHitRegions(canvas).regions.length, 2);

  drawGenomeTracks(canvas, {
    region: { chrom: 'chr17', start: 0, end: 1000 },
    tracks: [{ name: 'genes.gff3', format: 'gff', features: [{ chrom: 'chr17', start: 100, end: 500, name: 'TP53', type: 'exon', strand: '-' }] }],
  });
  assert.ok(getCanvasHitRegions(canvas).regions.some((r) => r.label.includes('TP53')));

  drawExpressionHeatmap(canvas, {
    scaleRows: 'zscore',
    heatmap: {
      genes: ['SPARCL1', 'DUSP1'],
      samples: ['S1', 'S2'],
      values: [[1.5, -1.2], [0.8, -0.4]],
      minValue: -2,
      maxValue: 2,
      rowCluster: { order: [0, 1], merges: [] },
      colCluster: { order: [0, 1], merges: [] },
    },
  });
  assert.equal(getCanvasHitRegions(canvas).regions[0]?.kind, 'grid');
  assert.ok(getCanvasHitRegions(canvas).regions[0].getLabel(0, 0).includes('SPARCL1'));

  drawSamplePca(canvas, {
    pca: {
      varianceExplained: [64.2, 18.1],
      scores: [{ sample: 'GSM1', group: 'Dexamethasone', pc1: 2.1, pc2: -0.4 }],
    },
  });
  assert.ok(getCanvasHitRegions(canvas).regions.some((r) => r.label.includes('GSM1')));

  drawSingleCellPlot(canvas, {
    nCells: 2,
    selectedGene: 'CD3D',
    clusters: [{ name: 'T-cells', cellCount: 2 }],
    cells: [{ id: 'BC1', cluster: 'T-cells', x: 1.0, y: 2.0, expr: 3.1 }],
  }, { mode: 'umap', colorBy: 'gene' });
  assert.ok(getCanvasHitRegions(canvas).regions.some((r) => r.label.includes('BC1')));

  drawSyntenyPlot(canvas, {
    totalTargetLength: 1000,
    totalQueryLength: 1000,
    targetContigs: [{ name: 'chr1', offset: 0, length: 1000 }],
    queryContigs: [{ name: 'q1', offset: 0, length: 1000 }],
    blocks: [{ tName: 'chr1', tStart: 100, tEnd: 600, qName: 'q1', qStart: 100, qEnd: 600, strand: '+', identity: 0.98 }],
  }, { mode: 'dotplot' });
  assert.equal(getCanvasHitRegions(canvas).regions[0]?.kind, 'segment');

  drawSpatialPlot(canvas, {
    nSpots: 1,
    selectedGene: 'SNAP25',
    moransI: 0.42,
    domains: [{ domain: 'Cortex', meanExpr: 2.5, spotCount: 1 }],
    spots: [{ id: 'SP1', domain: 'Cortex', x: 10, y: 20, expr: 2.5 }],
  }, { mode: 'tissue', colorBy: 'gene' });
  assert.ok(getCanvasHitRegions(canvas).regions.some((r) => r.label.includes('SP1')));

  drawDePlot(canvas, {
    contrastLabel: 'Dexamethasone vs Untreated',
    upRegulated: 1,
    downRegulated: 0,
    fdrThreshold: 0.05,
    lfcThreshold: 1,
    genes: [{ gene: 'FKBP5', baseMean: 500, log2FoldChange: 2.8, padj: 1e-4, direction: 'UP' }],
  }, { mode: 'volcano' });
  assert.ok(getCanvasHitRegions(canvas).regions.some((r) => r.label.includes('FKBP5')));
});

test('createHandoffActions renders buttons, guards concurrency, sends fresh files, and reports errors cleanly', async () => {
  function makeEl(tag) {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      type: '',
      disabled: false,
      hidden: false,
      dataset: {},
      children: [],
      listeners: new Map(),
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      querySelectorAll() { return this.children.filter((c) => c.tagName === 'BUTTON'); },
      addEventListener(type, fn) { this.listeners.set(type, fn); },
      click() { this.listeners.get('click')?.(); },
    };
    return el;
  }
  const container = makeEl('div');
  container.ownerDocument = { createElement: makeEl };

  let currentFile = null;
  const sentCalls = [];
  const statuses = [];
  const progressCalls = [];

  const handoffs = createHandoffActions({
    container,
    source: { app: 'expression-de', title: 'Expression DE' },
    actions: [
      { target: 'volcano', targetTitle: 'Volcano Plot', label: 'Open DE CSV in Volcano Plot', getFiles: () => (currentFile ? [currentFile] : []) },
    ],
    sendHandoff: async (args) => {
      sentCalls.push(args);
      if (args.files[0].name === 'fail.csv') throw new Error('Target not served');
    },
    progress: {
      begin: (m) => progressCalls.push(['begin', m]),
      reset: (m) => progressCalls.push(['reset', m]),
      end: (m) => progressCalls.push(['end', m]),
      setCancellable: () => {},
    },
    onStatus: (msg, isErr) => statuses.push({ msg, isErr }),
  });

  // Empty state hides container
  handoffs.render();
  assert.equal(container.hidden, true);

  // When file is present, renders secondary button and passes fresh file
  currentFile = { name: 'de.csv' };
  handoffs.render();
  assert.equal(container.hidden, false);
  const btn = container.querySelectorAll()[0];
  assert.equal(btn.dataset.handoffTarget, 'volcano');
  assert.ok(btn.className.includes('nd-btn-secondary'));

  // Error path resets UI and reports error
  currentFile = { name: 'fail.csv' };
  btn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].files[0].name, 'fail.csv');
  assert.equal(btn.disabled, false);
  assert.equal(statuses[0].isErr, true);
  assert.equal(statuses[0].msg, 'Target not served');
});

test('PR #1090 Round 1 regressions: exact Bezier ribbon, rect precedence, log meanLabel, per-track budget, and 5000-gene DE', () => {
  const canvas = createMockCanvas(640, 360);

  // 1. Exact cubic Bezier ribbon rejects empty whitespace in its bounding box and hits the curved path
  drawSyntenyPlot(canvas, {
    totalTargetLength: 1000,
    totalQueryLength: 1000,
    targetContigs: [{ name: 'chr1', offset: 0, length: 1000 }],
    queryContigs: [{ name: 'q1', offset: 0, length: 1000 }],
    blocks: [{ tName: 'chr1', tStart: 0, tEnd: 50, qName: 'q1', qStart: 950, qEnd: 1000, strand: '+', identity: 0.99 }],
  }, { mode: 'ribbons' });
  const rib = getCanvasHitRegions(canvas).regions[0];
  assert.equal(rib.kind, 'ribbon');
  // Top-right corner is inside the bounding box [tx1..qx2] x [yTop..yBot], but far from the curved ribbon!
  assert.equal(findCanvasHit(canvas, rib.qx2 - 5, rib.yTop + 4), null);
  // Midpoint of the ribbon curve at y = (yTop + yBot)/2 sits at x = 0.5*(tx1+qx1)..0.5*(tx2+qx2)
  const midX = 0.25 * (rib.tx1 + rib.tx2 + rib.qx1 + rib.qx2);
  const midY = 0.5 * (rib.yTop + rib.yBot);
  assert.ok(findCanvasHit(canvas, midX, midY)?.label.includes('q1:951-1,000'));

  // 2. Enclosing rect wins over a nearby point outside its direct hit radius (Genome Tracks track separation)
  setCanvasHitRegions(canvas, [
    { kind: 'point', x: 100, y: 50, r: 3, priority: 2, label: 'track1-vcf' },
    { kind: 'rect', x: 80, y: 55.6, w: 60, h: 12, label: 'track2-exon' },
  ], { width: 640, height: 360 });
  // Cursor at (100, 56) is inside track2-exon and 6px from track1-vcf (> directLimit 5.5)
  assert.equal(findCanvasHit(canvas, 100, 56)?.label, 'track2-exon');

  // 3. Volcano MA with baseMeanScale === 'log' uses meanLabel ('AveExpr') and actual significance column ('adj.P.Val')
  drawVolcanoOrMa(canvas, {
    hasBaseMean: true,
    baseMeanScale: 'log',
    columns: { log2fc: 'logFC', pvalue: 'adj.P.Val', baseMean: 'AveExpr' },
    minFc: -2,
    maxFc: 2,
    maxNegLog10P: 4,
    fcThreshold: 1,
    pThreshold: 0.05,
    points: [{ gene: 'DUSP1', log2fc: 1.8, negLog10P: 1.52, pvalue: 0.03, log10Mean: -3.0, direction: 'up' }],
    topHits: [{ gene: 'DUSP1', log2fc: 1.8, negLog10P: 1.52, log10Mean: -3.0 }],
  }, { mode: 'ma' });
  const maHit = getCanvasHitRegions(canvas).regions[0];
  assert.ok(maHit.label.includes('AveExpr -3.00'));
  assert.ok(!maHit.label.includes('log10 mean'));

  drawVolcanoOrMa(canvas, {
    hasBaseMean: false,
    baseMeanScale: 'raw',
    columns: { log2fc: 'logFC', pvalue: 'adj.P.Val', baseMean: null },
    minFc: -2,
    maxFc: 2,
    maxNegLog10P: 4,
    fcThreshold: 1,
    pThreshold: 0.05,
    points: [{ gene: 'DUSP1', log2fc: 1.8, negLog10P: 1.52, pvalue: 0.03, log10Mean: null, direction: 'up' }],
    topHits: [{ gene: 'DUSP1', log2fc: 1.8, negLog10P: 1.52, log10Mean: null }],
  }, { mode: 'volcano' });
  assert.ok(getCanvasHitRegions(canvas).regions[0].label.includes('adj.P.Val 3.00e-2'));

  // 4. 5,000-gene DE plot registers ALL genes including top gene index 0 (never dropped by reverse iteration)
  const manyGenes = Array.from({ length: 5000 }, (_, i) => ({
    gene: `SIG_${i}`,
    baseMean: 100 + i,
    log2FoldChange: i % 2 === 0 ? 2.5 : -2.5,
    padj: 1e-10 * (i + 1),
    direction: i % 2 === 0 ? 'UP' : 'DOWN',
  }));
  drawDePlot(canvas, {
    contrastLabel: 'T vs C',
    upRegulated: 2500,
    downRegulated: 2500,
    fdrThreshold: 0.05,
    lfcThreshold: 1,
    genes: manyGenes,
  }, { mode: 'volcano' });
  assert.equal(getCanvasHitRegions(canvas).regions.length, 5000);
  assert.ok(getCanvasHitRegions(canvas).regions[0].label.includes('SIG_0'));

  // 5. Dense signal track does not starve subsequent VCF track in drawGenomeTracks
  const manyBins = Array.from({ length: 3500 }, (_, i) => ({ chrom: 'chr1', start: i * 2, end: i * 2 + 2, value: 5 }));
  drawGenomeTracks(canvas, {
    region: { chrom: 'chr1', start: 0, end: 7000 },
    tracks: [
      { name: 'signal.bg', format: 'bedgraph', bins: manyBins },
      { name: 'vars.vcf', format: 'vcf', variants: [{ chrom: 'chr1', start: 3500, end: 3501, name: 'rs999', ref: 'A', alt: 'G', filter: 'PASS' }] },
    ],
  });
  assert.ok(getCanvasHitRegions(canvas).regions.some((r) => r.label.includes('rs999')));
});

test('PR #1090 Round 1 regressions: handoff cancel, mutual exclusion with analysis, and persisted pre-commit pagehide', async () => {
  function makeEl(tag) {
    return {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      type: '',
      disabled: false,
      hidden: false,
      dataset: {},
      children: [],
      listeners: new Map(),
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      querySelectorAll() { return this.children.filter((c) => c.tagName === 'BUTTON'); },
      addEventListener(type, fn) { this.listeners.set(type, fn); },
      click() { if (!this.disabled) this.listeners.get('click')?.(); },
    };
  }
  const container = makeEl('div');
  container.ownerDocument = { createElement: makeEl };
  const runButton = makeEl('button');
  const progressCalls = [];
  let pendingSignal = null;
  let releaseHandoff = null;
  let running = false;

  const handoffs = createHandoffActions({
    container,
    source: { app: 'genome-tracks', title: 'Genome Tracks' },
    runButton,
    isAnalysisRunning: () => running,
    actions: [
      { target: 'interval-tools', targetTitle: 'Interval Tools', label: () => 'Open BED', getFiles: () => [{ name: 'reg.bed' }] },
    ],
    sendHandoff: ({ signal }) => new Promise((resolve, reject) => {
      pendingSignal = signal;
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      releaseHandoff = resolve;
    }),
    progress: {
      begin: (m) => progressCalls.push(['begin', m]),
      reset: (m) => progressCalls.push(['reset', m]),
      end: (m) => progressCalls.push(['end', m]),
      setCancellable: () => {},
    },
  });

  handoffs.render();
  const btn = container.querySelectorAll()[0];

  // 1. Clicking handoff disables Run; footer × cancel aborts signal, resets progress, and re-enables both
  btn.click();
  assert.equal(runButton.disabled, true);
  assert.equal(btn.disabled, true);
  assert.equal(pendingSignal.aborted, false);
  handoffs.cancel({ resetProgress: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pendingSignal.aborted, true);
  assert.equal(runButton.disabled, false);
  assert.equal(btn.disabled, false);
  assert.ok(progressCalls.some(([k, m]) => k === 'reset' && m === 'Ready'));

  // 2. Starting analysis via setBusy(true) aborts pending pre-commit handoff without resetting progress and blocks handoffs
  progressCalls.length = 0;
  btn.click();
  assert.equal(handoffs.isSending, true);
  running = true;
  handoffs.setBusy(true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pendingSignal.aborted, true);
  assert.equal(btn.disabled, true);
  assert.equal(progressCalls.filter(([k]) => k === 'reset').length, 0);
  running = false;
  handoffs.setBusy(false);
  assert.equal(btn.disabled, false);

  // 3. Persisted pagehide before navigation commits aborts the pending handoff cleanly
  btn.click();
  assert.equal(pendingSignal.aborted, false);
  handoffs.onPageHide({ persisted: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pendingSignal.aborted, true);
  assert.equal(handoffs.isSending, false);
  void releaseHandoff;
});

test('PR #1090 Round 2 regressions: large-spot hit radius, microtask hover refresh after idle write, and independent AbortError reset', async () => {
  const canvas = createMockCanvas(600, 400);

  // 1. A 9 px Spatial Map spot must hit a pointer 8.5 px from its center (inside painted circle)
  setCanvasHitRegions(canvas, [
    { kind: 'point', x: 100, y: 100, r: 9, priority: 1, label: 'SP_BIG · Cortex' },
  ], { width: 600, height: 400 });
  assert.equal(findCanvasHit(canvas, 108.5, 100)?.label, 'SP_BIG · Cortex');

  // 2. Redrawing while pointer stays stationary refreshes hover AFTER synchronous idle text write
  const targetEl = { textContent: 'Idle' };
  const destroy = bindCanvasHoverInspector(canvas, { targetEl, getIdleText: () => 'Idle' });
  // Hover onto (100, 100) => clientX = 10 + 50 = 60, clientY = 20 + 50 = 70 (2x scale)
  canvas.dispatch('pointermove', { clientX: 60, clientY: 70 });
  assert.equal(targetEl.textContent, 'SP_BIG · Cortex');
  // Simulate synchronous renderActiveView(): setCanvasHitRegions then immediate targetEl.textContent = 'Idle'
  setCanvasHitRegions(canvas, [
    { kind: 'point', x: 100, y: 100, r: 9, priority: 1, label: 'SP_BIG · Cortex (redrawn)' },
  ], { width: 600, height: 400 });
  targetEl.textContent = 'Idle';
  await Promise.resolve();
  assert.equal(targetEl.textContent, 'SP_BIG · Cortex (redrawn)');
  destroy();

  // 3. Independent IndexedDB AbortError (not caused by cancel()) resets progress and re-enables controls
  function makeEl(tag) {
    return {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      type: '',
      disabled: false,
      hidden: false,
      dataset: {},
      children: [],
      listeners: new Map(),
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      querySelectorAll() { return this.children.filter((c) => c.tagName === 'BUTTON'); },
      addEventListener(type, fn) { this.listeners.set(type, fn); },
      click() { if (!this.disabled) this.listeners.get('click')?.(); },
    };
  }
  const container = makeEl('div');
  container.ownerDocument = { createElement: makeEl };
  const runButton = makeEl('button');
  const progressCalls = [];
  const statuses = [];
  const handoffs = createHandoffActions({
    container,
    source: { app: 'expression-de', title: 'Expression DE' },
    runButton,
    actions: [{ target: 'volcano', targetTitle: 'Volcano Plot', label: 'Open Volcano', getFiles: () => [{ name: 'de.csv' }] }],
    sendHandoff: async () => { throw new DOMException('Transaction aborted', 'AbortError'); },
    progress: {
      begin: (m) => progressCalls.push(['begin', m]),
      reset: (m) => progressCalls.push(['reset', m]),
      end: (m) => progressCalls.push(['end', m]),
      setCancellable: () => {},
    },
    onStatus: (msg, isErr) => statuses.push({ msg, isErr }),
  });
  handoffs.render();
  const btn = container.querySelectorAll()[0];
  btn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(handoffs.isSending, false);
  assert.equal(runButton.disabled, false);
  assert.equal(btn.disabled, false);
  assert.ok(progressCalls.some(([k, m]) => k === 'reset' && m === 'Ready'));
  assert.equal(statuses[0]?.isErr, true);
});
