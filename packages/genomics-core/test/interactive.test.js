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
    { kind: 'segment', x1: 120, y1: 120, x2: 180, y2: 180, label: 'synteny-diag' },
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
  assert.equal(findCanvasHit(canvas, 150, 152)?.label, 'synteny-diag');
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
    topHits: [{ snp: 'rs42', chrom: '2', bp: 12345, x: 600, negLog10P: 8.5 }],
  });
  assert.ok(getCanvasHitRegions(canvas).regions.some((r) => r.label.includes('rs42')));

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
