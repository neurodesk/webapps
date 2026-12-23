import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findCanvasHit,
  getCanvasHitRegions,
  setCanvasHitRegions,
  readGenomicsPalette,
  truncateTextToWidth,
  integerTicks,
  repelVerticalLabels,
  placeLabelsWithoutOverlap,
  drawBaseComposition,
  drawBarHistogram,
  drawPlasmidMap,
  drawVolcanoOrMa,
  drawManhattanPlot,
} from '../src/plots.js';
import {
  drawGenomeTracks,
  drawExpressionHeatmap,
  drawSamplePca,
  drawPhylogeneticTree,
  drawIntervalSummary,
  drawPrimerDashboard,
  drawMsaAlignment,
  drawIdentityMatrix,
} from '../src/plots-wave2.js';
import { analyzeMsaText } from '../src/msa.js';
import { layoutTree, parseNewick } from '../src/newick.js';
import {
  drawCoveragePlot,
  drawSingleCellPlot,
  drawVariantEffectsPlot,
  drawSyntenyPlot,
  drawSpatialPlot,
} from '../src/plots-wave3.js';
import {
  drawReadMapperPlot,
  drawPlasmidVerifyPlot,
  drawDePlot,
} from '../src/plots-wave4.js';

/**
 * Recording mock 2D canvas tracking transform matrices (`translate`, `rotate`, `save`/`restore`),
 * `fillText` calls (with transformed world coordinates and bounding boxes), strokes, fills, and arcs.
 */
function createRecordingCanvas(width = 720, height = 400) {
  const texts = [];
  const rects = [];
  const strokes = [];
  const arcs = [];
  let pathOps = [];
  let state = {
    tx: 0,
    ty: 0,
    angle: 0,
    textAlign: 'left',
    font: '10px system-ui, sans-serif',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
  };
  const stack = [];

  const toWorld = (x, y) => {
    const c = Math.cos(state.angle);
    const s = Math.sin(state.angle);
    return {
      wx: state.tx + x * c - y * s,
      wy: state.ty + x * s + y * c,
    };
  };

  const ctx = {
    get textAlign() { return state.textAlign; },
    set textAlign(v) { state.textAlign = v; },
    get font() { return state.font; },
    set font(v) { state.font = v; },
    get fillStyle() { return state.fillStyle; },
    set fillStyle(v) { state.fillStyle = v; },
    get strokeStyle() { return state.strokeStyle; },
    set strokeStyle(v) { state.strokeStyle = v; },
    get lineWidth() { return state.lineWidth; },
    set lineWidth(v) { state.lineWidth = v; },
    globalAlpha: 1,
    setTransform() {
      state.tx = 0;
      state.ty = 0;
      state.angle = 0;
    },
    save() {
      stack.push({ ...state });
    },
    restore() {
      if (stack.length) state = stack.pop();
    },
    translate(dx, dy) {
      const p = toWorld(dx, dy);
      state.tx = p.wx;
      state.ty = p.wy;
    },
    rotate(rad) {
      state.angle += rad;
    },
    clip() {},
    setLineDash() {},
    measureText(s) {
      return { width: String(s ?? '').length * 6 };
    },
    fillRect(x, y, w, h) {
      rects.push({ kind: 'fill', x, y, w, h, fillStyle: state.fillStyle });
    },
    strokeRect(x, y, w, h) {
      rects.push({ kind: 'stroke', x, y, w, h, strokeStyle: state.strokeStyle });
    },
    beginPath() {
      pathOps = [];
    },
    moveTo(x, y) {
      pathOps.push({ op: 'M', x, y });
    },
    lineTo(x, y) {
      pathOps.push({ op: 'L', x, y });
    },
    bezierCurveTo(x1, y1, x2, y2, x, y) {
      pathOps.push({ op: 'C', x1, y1, x2, y2, x, y });
    },
    closePath() {
      pathOps.push({ op: 'Z' });
    },
    rect(x, y, w, h) {
      pathOps.push({ op: 'R', x, y, w, h });
    },
    arc(x, y, r, a1, a2) {
      arcs.push({ x, y, r, a1, a2, fillStyle: state.fillStyle, strokeStyle: state.strokeStyle });
      pathOps.push({ op: 'A', x, y, r });
    },
    fill() {
      strokes.push({ kind: 'fillPath', ops: [...pathOps], fillStyle: state.fillStyle });
    },
    stroke() {
      strokes.push({ kind: 'strokePath', ops: [...pathOps], strokeStyle: state.strokeStyle, lineWidth: state.lineWidth });
    },
    fillText(text, x, y) {
      const str = String(text ?? '');
      const w = str.length * 6;
      const { wx, wy } = toWorld(x, y);
      const localLeft = state.textAlign === 'left' ? x : (state.textAlign === 'right' ? x - w : x - w / 2);
      const localRight = localLeft + w;
      const p1 = toWorld(localLeft, y);
      const p2 = toWorld(localRight, y);
      texts.push({
        text: str,
        x,
        y,
        wx,
        wy,
        x1: Math.min(p1.wx, p2.wx),
        x2: Math.max(p1.wx, p2.wx),
        y1: Math.min(p1.wy, p2.wy) - 9,
        y2: Math.max(p1.wy, p2.wy) + 2,
        w,
        align: state.textAlign,
        angle: state.angle,
        fillStyle: state.fillStyle,
      });
    },
  };

  return {
    width,
    height,
    clientWidth: width,
    clientHeight: height,
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
    texts,
    rects,
    strokes,
    arcs,
  };
}

function boxesOverlap(a, b) {
  return !(a.x2 <= b.x1 + 0.5 || b.x2 <= a.x1 + 0.5 || a.y2 <= b.y1 + 0.5 || b.y2 <= a.y1 + 0.5);
}

test('shared label helpers truncate cleanly, repel vertical columns, and de-collide 2D label boxes', () => {
  const mockCtx = { measureText: (s) => ({ width: String(s).length * 6 }) };
  const truncated = truncateTextToWidth(mockCtx, 'splice donor region variant', 132);
  assert.ok(truncated.endsWith('…'));
  assert.ok(truncated.length * 6 <= 132);
  assert.equal(truncateTextToWidth(mockCtx, 'missense', 100), 'missense');

  const repelled = repelVerticalLabels(
    Array.from({ length: 6 }, (_, i) => ({ id: i, y: 120 })),
    { minY: 20, maxY: 300, minGap: 14 },
  );
  for (let i = 1; i < repelled.length; i++) {
    assert.ok(repelled[i].y - repelled[i - 1].y >= 13.99, `expected >= 14px gap, got ${repelled[i].y - repelled[i - 1].y}`);
  }
  assert.ok(repelled[0].y >= 20 && repelled[repelled.length - 1].y <= 300);

  const placed = placeLabelsWithoutOverlap(
    [
      { x: 200, y: 150, text: 'DUSP1', width: 30, height: 11 },
      { x: 201, y: 150, text: 'MAOA', width: 24, height: 11 },
      { x: 202, y: 151, text: 'STOM', width: 24, height: 11 },
      { x: 203, y: 151, text: 'NEXN', width: 24, height: 11 },
    ],
    { minX: 40, maxX: 500, minY: 20, maxY: 300, pad: 2 },
  );
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      const a = placed[i].box;
      const b = placed[j].box;
      const overlaps = !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
      assert.equal(overlaps, false, `${placed[i].text} overlapped ${placed[j].text}`);
    }
  }
});

test('drawBaseComposition renders numeric x-axis position ticks and drawBarHistogram handles empty state', () => {
  const canvas = createRecordingCanvas(680, 340);
  const comp = Array.from({ length: 100 }, (_, i) => ({
    position: i + 1,
    a: 0.25,
    c: 0.25,
    g: 0.25,
    t: 0.25,
  }));
  drawBaseComposition(canvas, comp);
  const xTicks = canvas.texts.filter((t) => /^\d+$/.test(t.text) && t.wy > 280);
  assert.ok(xTicks.length >= 5, `expected >= 5 numeric x-ticks, got ${xTicks.length}`);
  assert.equal(xTicks[0].text, '1');
  assert.equal(xTicks[xTicks.length - 1].text, '100');
  assert.equal(xTicks[0].align, 'left');
  assert.equal(xTicks[xTicks.length - 1].align, 'right');

  const emptyCanvas = createRecordingCanvas(500, 300);
  drawBarHistogram(emptyCanvas, [], { title: 'VCF QUAL', emptyMessage: 'QUAL values are missing (.) in this VCF.' });
  assert.ok(emptyCanvas.texts.some((t) => t.text.includes('QUAL values are missing')));

  const defaultEmptyCanvas = createRecordingCanvas(500, 300);
  drawBarHistogram(defaultEmptyCanvas, [], { title: 'VCF DP' });
  assert.ok(defaultEmptyCanvas.texts.some((t) => t.text.includes('No non-empty values')));

  const fullCanvas = createRecordingCanvas(420, 280);
  const bars = Array.from({ length: 8 }, (_, i) => ({ label: `10000-${(i + 1) * 20000}`, value: i + 1 }));
  drawBarHistogram(fullCanvas, bars, { title: 'Depth' });
  const bottomTicks = fullCanvas.texts.filter((t) => t.wy > 220 && t.text.includes('10000-'));
  for (const tick of bottomTicks) {
    assert.ok(tick.x2 <= fullCanvas.width - 2, `tick "${tick.text}" clipped past right edge (${tick.x2} > ${fullCanvas.width})`);
  }
});

test('drawPlasmidMap separates clustered MCS restriction sites in both circular and linear modes', () => {
  const mcsEnzymes = ['EcoRI', 'SacI', 'KpnI', 'SmaI', 'BamHI', 'XbaI', 'SalI', 'PstI', 'SphI', 'HindIII'];
  const sites = mcsEnzymes.map((enzyme, idx) => ({ enzyme, cutPos: 396 + idx * 6 }));
  const record = {
    name: 'pUC19',
    length: 2686,
    topology: 'circular',
    features: [
      { label: 'M13mp19', start: 350, end: 520, strand: 1 },
      { label: 'polylinker', start: 396, end: 454, strand: 1 },
      { label: 'Lac-Operon', start: 200, end: 700, strand: 1 },
      { label: 'AmpR', start: 1620, end: 2480, strand: -1 },
    ],
  };

  const circCanvas = createRecordingCanvas(720, 420);
  drawPlasmidMap(circCanvas, record, { mode: 'circular', restrictionSites: sites, showSites: true });
  const circSiteLabels = circCanvas.texts.filter((t) => mcsEnzymes.some((e) => t.text.startsWith(e)));
  assert.equal(circSiteLabels.length, mcsEnzymes.length);
  const sortedY = [...circSiteLabels].sort((a, b) => a.wy - b.wy);
  for (let i = 1; i < sortedY.length; i++) {
    assert.ok(sortedY[i].wy - sortedY[i - 1].wy >= 12.5, `circular MCS labels collided: ${sortedY[i - 1].text} vs ${sortedY[i].text}`);
  }
  for (const lbl of circSiteLabels) {
    assert.ok(lbl.x1 >= 6 && lbl.x2 <= circCanvas.width - 6, `circular label "${lbl.text}" clipped horizontally`);
  }

  const linCanvas = createRecordingCanvas(720, 420);
  drawPlasmidMap(linCanvas, record, { mode: 'linear', restrictionSites: sites, showSites: true });
  const linSiteLabels = linCanvas.texts.filter((t) => mcsEnzymes.some((e) => t.text.startsWith(e)));
  assert.equal(linSiteLabels.length, mcsEnzymes.length);
  for (let i = 0; i < linSiteLabels.length; i++) {
    assert.ok(linSiteLabels[i].x1 >= 26 && linSiteLabels[i].x2 <= linCanvas.width - 26, `linear site "${linSiteLabels[i].text}" out of bounds`);
    for (let j = i + 1; j < linSiteLabels.length; j++) {
      assert.equal(
        boxesOverlap(linSiteLabels[i], linSiteLabels[j]),
        false,
        `linear MCS labels collided: ${linSiteLabels[i].text} vs ${linSiteLabels[j].text}`,
      );
    }
  }
  const linFeatLabels = linCanvas.texts.filter((t) => ['M13mp19', 'polylinker', 'Lac-Operon'].includes(t.text));
  assert.equal(linFeatLabels.length, 3);
  for (let i = 0; i < linFeatLabels.length; i++) {
    for (let j = i + 1; j < linFeatLabels.length; j++) {
      assert.equal(boxesOverlap(linFeatLabels[i], linFeatLabels[j]), false, `linear feature labels collided`);
    }
  }
});

test('drawVolcanoOrMa, drawManhattanPlot, drawSamplePca, and drawDePlot de-collide clustered labels and draw ticks', () => {
  // 1. drawVolcanoOrMa clustered top hits
  const vCanvas = createRecordingCanvas(680, 400);
  const clusteredHits = [
    { gene: 'DUSP1', log2fc: 3.1, negLog10P: 8.2, pvalue: 6e-9, log10Mean: 3.1, direction: 'up' },
    { gene: 'MAOA', log2fc: 3.12, negLog10P: 8.15, pvalue: 7e-9, log10Mean: 3.12, direction: 'up' },
    { gene: 'STOM', log2fc: 3.14, negLog10P: 8.1, pvalue: 8e-9, log10Mean: 3.15, direction: 'up' },
    { gene: 'NEXN', log2fc: 3.11, negLog10P: 8.05, pvalue: 9e-9, log10Mean: 3.11, direction: 'up' },
  ];
  drawVolcanoOrMa(vCanvas, {
    hasBaseMean: true,
    baseMeanScale: 'raw',
    columns: { log2fc: 'log2FC', pvalue: 'padj', baseMean: 'baseMean' },
    minFc: -2,
    maxFc: 4,
    maxNegLog10P: 9,
    fcThreshold: 1,
    pThreshold: 0.05,
    points: clusteredHits,
    topHits: clusteredHits,
  }, { mode: 'volcano' });
  const vLabels = vCanvas.texts.filter((t) => ['DUSP1', 'MAOA', 'STOM', 'NEXN'].includes(t.text));
  assert.equal(vLabels.length, 4);
  for (let i = 0; i < vLabels.length; i++) {
    for (let j = i + 1; j < vLabels.length; j++) {
      assert.equal(boxesOverlap(vLabels[i], vLabels[j]), false, `volcano labels overlapped: ${vLabels[i].text} vs ${vLabels[j].text}`);
    }
  }

  // 2. drawManhattanPlot adjacent lead SNPs
  const mCanvas = createRecordingCanvas(680, 380);
  drawManhattanPlot(mCanvas, {
    validRows: 4,
    lambdaGc: 1.02,
    maxNegLog10P: 12,
    genomeWideP: 5e-8,
    suggestiveP: 1e-5,
    totalSpan: 10000,
    xCoords: new Float64Array([2000, 2005, 5000, 5010]),
    yCoords: new Float64Array([11.2, 11.1, 10.5, 10.45]),
    chrIndices: new Uint16Array([0, 0, 1, 1]),
    chromosomes: [{ chrom: '1', center: 2500 }, { chrom: '2', center: 7500 }],
    topHits: [
      { snp: '2_2901487', chrom: '2', pos: 2901487, x: 2000, negLog10P: 11.2 },
      { snp: '2_2903223', chrom: '2', pos: 2903223, x: 2005, negLog10P: 11.1 },
      { snp: '1_12441381', chrom: '1', pos: 12441381, x: 5000, negLog10P: 10.5 },
      { snp: '1_12237756', chrom: '1', pos: 12237756, x: 5010, negLog10P: 10.45 },
    ],
  });
  const mLabels = mCanvas.texts.filter((t) => t.text.includes('_'));
  assert.equal(mLabels.length, 4);
  for (let i = 0; i < mLabels.length; i++) {
    for (let j = i + 1; j < mLabels.length; j++) {
      assert.equal(boxesOverlap(mLabels[i], mLabels[j]), false, `Manhattan labels overlapped: ${mLabels[i].text} vs ${mLabels[j].text}`);
    }
  }

  // 3. drawSamplePca numeric x/y ticks + de-collided sample labels
  const pcaCanvas = createRecordingCanvas(680, 400);
  drawSamplePca(pcaCanvas, {
    pca: {
      varianceExplained: [62.4, 19.3],
      scores: [
        { sample: 'N61311_Untreated', group: 'Untreated', pc1: -3.2, pc2: 1.4 },
        { sample: 'N052611_Untreated', group: 'Untreated', pc1: -3.1, pc2: 1.45 },
        { sample: 'N061011_Dex', group: 'Dex', pc1: 3.4, pc2: -1.2 },
        { sample: 'N080611_Dex', group: 'Dex', pc1: 3.5, pc2: -1.15 },
      ],
    },
  });
  const pcaXTicks = pcaCanvas.texts.filter((t) => /^-?\d+\.\d+$/.test(t.text) && t.wx >= 60 && t.wy > 355);
  const pcaYTicks = pcaCanvas.texts.filter((t) => /^-?\d+\.\d+$/.test(t.text) && t.wx < 64);
  assert.equal(pcaXTicks.length, 5, 'PCA must draw 5 numeric x-axis ticks');
  assert.equal(pcaYTicks.length, 5, 'PCA must draw 5 numeric y-axis ticks');
  const pcaSampleLabels = pcaCanvas.texts.filter((t) => t.text.startsWith('N'));
  assert.equal(pcaSampleLabels.length, 4);
  for (let i = 0; i < pcaSampleLabels.length; i++) {
    for (let j = i + 1; j < pcaSampleLabels.length; j++) {
      assert.equal(boxesOverlap(pcaSampleLabels[i], pcaSampleLabels[j]), false, `PCA sample labels overlapped`);
    }
  }

  // 4. drawDePlot Volcano & MA numeric x-ticks, distinct shapes, and de-collided volcano labels
  const deData = {
    contrastLabel: 'Dex vs Untreated',
    upRegulated: 4,
    downRegulated: 1,
    fdrThreshold: 0.05,
    lfcThreshold: 1,
    genes: [
      { gene: 'DUSP1', baseMean: 1200, log2FoldChange: 2.9, padj: 1e-8, direction: 'UP' },
      { gene: 'MAOA', baseMean: 1100, log2FoldChange: 2.92, padj: 1.2e-8, direction: 'UP' },
      { gene: 'FKBP5', baseMean: 900, log2FoldChange: 2.95, padj: 1.4e-8, direction: 'UP' },
      { gene: 'ZBTB16', baseMean: 800, log2FoldChange: 2.88, padj: 1.6e-8, direction: 'UP' },
      { gene: 'IL11', baseMean: 400, log2FoldChange: -2.4, padj: 1e-6, direction: 'DOWN' },
      { gene: 'ACTB', baseMean: 5000, log2FoldChange: 0.1, padj: 0.8, direction: 'NS' },
    ],
  };
  const deVolCanvas = createRecordingCanvas(680, 400);
  drawDePlot(deVolCanvas, deData, { mode: 'volcano' });
  const deVolXTicks = deVolCanvas.texts.filter((t) => /^-?\d+\.\d+$/.test(t.text) && t.wx >= 60 && t.wy > 358);
  assert.equal(deVolXTicks.length, 5, 'DE Volcano must draw 5 numeric x-ticks');
  const deVolLabels = deVolCanvas.texts.filter((t) => ['DUSP1', 'MAOA', 'FKBP5', 'ZBTB16', 'IL11'].includes(t.text));
  assert.equal(deVolLabels.length, 5);
  for (let i = 0; i < deVolLabels.length; i++) {
    for (let j = i + 1; j < deVolLabels.length; j++) {
      assert.equal(boxesOverlap(deVolLabels[i], deVolLabels[j]), false, `DE Volcano labels overlapped: ${deVolLabels[i].text} vs ${deVolLabels[j].text}`);
    }
  }
  const triangleFills = deVolCanvas.strokes.filter(
    (s) => s.kind === 'fillPath' && s.ops.filter((op) => op.op === 'L').length === 2,
  );
  assert.equal(triangleFills.length, 5, 'DE Volcano should draw triangle markers for 5 UP/DOWN genes');

  const deMaCanvas = createRecordingCanvas(680, 400);
  drawDePlot(deMaCanvas, deData, { mode: 'ma' });
  const deMaXTicks = deMaCanvas.texts.filter((t) => /^-?\d+\.\d+$/.test(t.text) && t.wx >= 60 && t.wy > 358);
  assert.equal(deMaXTicks.length, 5, 'DE MA plot must draw 5 numeric x-ticks');
});

test('drawGenomeTracks groups GFF3 exons/CDS into composite transcript models and separates title/ruler', () => {
  const features = [
    { chrom: 'chr17', start: 7668400, end: 7687550, name: 'TP53', type: 'gene', id: 'gene_tp53', parent: null, strand: '-' },
  ];
  for (let tx = 1; tx <= 3; tx++) {
    const txId = `tx_${tx}`;
    features.push({
      chrom: 'chr17',
      start: 7668400 + tx * 200,
      end: 7687500 - tx * 100,
      name: `TP53-20${tx}`,
      type: 'mRNA',
      id: txId,
      parent: 'gene_tp53',
      strand: '-',
    });
    for (let ex = 0; ex < 10; ex++) {
      const s = 7669000 + ex * 1600;
      features.push({ chrom: 'chr17', start: s, end: s + 400, name: `ex${ex}`, type: 'exon', id: `${txId}_ex${ex}`, parent: txId, strand: '-' });
      features.push({ chrom: 'chr17', start: s + 50, end: s + 350, name: `cds${ex}`, type: 'CDS', id: `${txId}_cds${ex}`, parent: txId, strand: '-' });
    }
  }

  const canvas = createRecordingCanvas(720, 360);
  drawGenomeTracks(canvas, {
    region: { chrom: 'chr17', start: 7668000, end: 7704000 },
    tracks: [{ name: 'TP53.gff3', format: 'gff', features }],
  });

  // Title vs ruler ticks separation & right-aligned end tick
  const titleTxt = canvas.texts.find((t) => t.text.startsWith('chr17:'));
  const rulerTicks = canvas.texts.filter((t) => /^7,\d{3},\d{3}$/.test(t.text));
  assert.ok(titleTxt);
  assert.ok(rulerTicks.length >= 5);
  assert.ok(rulerTicks[0].wy - titleTxt.wy >= 16, `ruler ticks too close to title (${rulerTicks[0].wy} - ${titleTxt.wy})`);
  assert.equal(rulerTicks[0].align, 'left');
  assert.equal(rulerTicks[rulerTicks.length - 1].align, 'right');

  // 64 raw GFF3 rows collapsed into exactly 3 composite transcript hit regions (zero "+more" overflow)
  const hits = getCanvasHitRegions(canvas).regions;
  assert.equal(hits.length, 3, `expected 3 composite transcript models, got ${hits.length}`);
  assert.ok(hits.every((h) => h.label.includes('transcript') && h.label.includes('10 exons') && h.label.includes('10 CDS')));
  assert.equal(canvas.texts.some((t) => t.text.includes('more')), false);
});

test('drawExpressionHeatmap draws sample group legend and fits 18-char sample names inside canvas', () => {
  const canvas = createRecordingCanvas(720, 420);
  drawExpressionHeatmap(canvas, {
    normalization: 'log2 CPM',
    scaleRows: 'zscore',
    heatmap: {
      genes: ['DUSP1', 'FKBP5', 'SPARCL1'],
      samples: ['N61311_Untreated_1', 'N052611_Dexamethasone'],
      groups: ['Untreated', 'Dexamethasone'],
      values: [[1.4, -1.4], [-1.2, 1.2], [0.9, -0.9]],
      minValue: -2,
      maxValue: 2,
      rowCluster: { order: [0, 1, 2], merges: [] },
      colCluster: { order: [0, 1], merges: [] },
    },
  });
  assert.ok(canvas.texts.some((t) => t.text === 'Untreated'));
  assert.ok(canvas.texts.some((t) => t.text === 'Dexamethasone'));
  const sampleTexts = canvas.texts.filter((t) => t.text.startsWith('N61311') || t.text.startsWith('N052611'));
  assert.equal(sampleTexts.length, 2);
  assert.ok(sampleTexts.some((t) => t.text.length >= 16));
  for (const st of sampleTexts) {
    assert.ok(st.y2 <= canvas.height + 2, `rotated sample label "${st.text}" clipped bottom (${st.y2} > ${canvas.height})`);
  }
});

test('drawPhylogeneticTree radial mode strides 663 tips inside canvas bounds and records all 663 hit regions', () => {
  const tipCount = 663;
  const root = { id: 0, name: '', isTip: false, normX: 0, normY: 0.5, angle: 0, y: tipCount / 2 };
  const nodes = [root];
  const edges = [];
  const tips = [];
  for (let i = 0; i < tipCount; i++) {
    const angle = (i / tipCount) * Math.PI * 2 - Math.PI / 2;
    const node = {
      id: i + 1,
      name: `Taxon_Species_LongName_${String(i).padStart(3, '0')}`,
      isTip: true,
      normX: 1,
      normY: i / (tipCount - 1),
      angle,
      y: i,
      trueDepth: 0.1 + i * 0.001,
    };
    nodes.push(node);
    edges.push({ from: root, to: node, length: 0.1 });
    tips.push({ name: node.name, group: i % 2 === 0 ? 'CladeA' : 'CladeB', rootToTipDistance: node.trueDepth });
  }
  const treeResult = {
    tipCount,
    rooting: 'midpoint',
    hasBranchLengths: true,
    useBranchLengths: true,
    maxDepth: 0.8,
    displayMaxDepth: 0.8,
    groups: ['CladeA', 'CladeB'],
    tips,
    layout: { nodes, edges, tipCount },
  };

  const radCanvas = createRecordingCanvas(720, 440);
  drawPhylogeneticTree(radCanvas, treeResult, { layoutMode: 'radial' });
  const drawnTipLabels = radCanvas.texts.filter((t) => t.text.startsWith('Taxon_'));
  assert.ok(drawnTipLabels.length >= 8 && drawnTipLabels.length < 120, `expected strided radial labels, got ${drawnTipLabels.length}`);
  assert.ok(radCanvas.texts.some((t) => t.text.includes('showing 1 in')));
  for (const lbl of drawnTipLabels) {
    assert.ok(lbl.x1 >= 0 && lbl.x2 <= radCanvas.width, `radial label "${lbl.text}" clipped X [${lbl.x1}, ${lbl.x2}]`);
    assert.ok(lbl.y1 >= 0 && lbl.y2 <= radCanvas.height, `radial label "${lbl.text}" clipped Y [${lbl.y1}, ${lbl.y2}]`);
  }
  const radHits = getCanvasHitRegions(radCanvas).regions;
  assert.equal(radHits.length, tipCount, 'all 663 radial tips must remain hover-inspectable');

  const rectCanvas = createRecordingCanvas(720, 440);
  drawPhylogeneticTree(rectCanvas, treeResult, { layoutMode: 'rectangular' });
  const rectDrawn = rectCanvas.texts.filter((t) => t.text.startsWith('Taxon_'));
  assert.ok(rectDrawn.length < 40, `expected strided rectangular labels, got ${rectDrawn.length}`);
  assert.equal(getCanvasHitRegions(rectCanvas).regions.length, tipCount);
});

test('drawIntervalSummary and drawSpatialPlot (domains) draw numeric y-axis ticks and titles', () => {
  const lenCanvas = createRecordingCanvas(680, 360);
  drawIntervalSummary(lenCanvas, {
    operation: 'intersect',
    resultCount: 120,
    lengthHistogram: { minLen: 50, maxLen: 2400, counts: [10, 35, 50, 25] },
    warnings: ['Track B had 2 intervals clipped to contig bounds.'],
  }, { mode: 'lengths' });
  const lenYTicks = lenCanvas.texts.filter((t) => /^\d[\d,]*$/.test(t.text) && t.wx < 74);
  assert.deepEqual(
    lenYTicks.map((t) => t.text),
    ['0', '10', '20', '30', '40', '50'],
    'interval lengths mode must draw evenly spaced numeric y-ticks',
  );
  assert.ok(lenCanvas.texts.some((t) => t.text === 'Count'));
  assert.ok(lenCanvas.texts.some((t) => t.text.includes('Notice: Track B')));
  const maxLenTick = lenCanvas.texts.find((t) => t.text === '2,400 bp');
  assert.equal(maxLenTick?.align, 'right');

  const chrCanvas = createRecordingCanvas(680, 360);
  drawIntervalSummary(chrCanvas, {
    operation: 'merge',
    byChrom: [
      { chrom: 'chr1', bpA: 120_000, bpB: 0, bpResult: 95_000 },
      { chrom: 'chr2', bpA: 80_000, bpB: 0, bpResult: 60_000 },
    ],
  }, { mode: 'chroms' });
  const chrYTicks = chrCanvas.texts.filter((t) => /(bp|kb|Mb)$/.test(t.text) && t.wx < 74);
  assert.equal(chrYTicks.length, 5, 'interval chroms mode must draw 5 formatted y-ticks');
  assert.ok(chrCanvas.texts.some((t) => t.text === 'Coverage (bp)'));

  const spCanvas = createRecordingCanvas(680, 360);
  drawSpatialPlot(spCanvas, {
    selectedGene: 'SNAP25',
    domains: [
      { domain: 'Layer1', meanExpr: 1.25, spotCount: 40 },
      { domain: 'Layer2', meanExpr: 3.80, spotCount: 55 },
    ],
  }, { mode: 'domains' });
  const spYTicks = spCanvas.texts.filter((t) => /^\d+\.\d+$/.test(t.text) && t.wx < 68);
  assert.equal(spYTicks.length, 5, 'spatial domains mode must draw 5 numeric y-ticks');
  assert.ok(spCanvas.texts.some((t) => t.text === 'Mean expression'));
});

test('drawPrimerDashboard renders Reverse Homodimer in structures mode and separate Tm/GC scales in amplicon mode', () => {
  const primerResult = {
    deltaTmC: 0.8,
    templates: [{ chrom: 'pUC19', length: 2686, isCircular: true }],
    amplicons: [{ start: 400, length: 620, mismatches: 0 }],
    forward: {
      tmC: 58.1,
      gcPercent: 52.9,
      hairpin: { dG37: -1.1, involves3Prime: false, diagram: "5'-ACGT" },
      homodimer: { dG37: -2.4, involves3Prime: false, diagram: "5'-ACGT\n   ||||\n3'-TGCA" },
    },
    reverse: {
      tmC: 57.3,
      gcPercent: 50.0,
      hairpin: { dG37: -0.9, involves3Prime: false, diagram: "5'-TGCA" },
      homodimer: { dG37: -3.2, involves3Prime: true, diagram: "5'-GCTA\n   ||||\n3'-CGAT" },
    },
    heterodimer: { dG37: -2.8, involves3Prime: false, diagram: "5'-ACGT\n   |||\n3'-TGCA" },
  };

  const structCanvas = createRecordingCanvas(720, 420);
  drawPrimerDashboard(structCanvas, primerResult, { mode: 'structures' });
  for (const expected of [
    'Forward Hairpin',
    'Reverse Hairpin',
    'Forward Homodimer',
    'Reverse Homodimer',
    'F-R Heterodimer',
  ]) {
    assert.ok(structCanvas.texts.some((t) => t.text.startsWith(expected)), `missing panel: ${expected}`);
  }

  const ampCanvas = createRecordingCanvas(720, 420);
  drawPrimerDashboard(ampCanvas, primerResult, { mode: 'amplicon' });
  assert.ok(ampCanvas.texts.some((t) => t.text === '40°C'));
  assert.ok(ampCanvas.texts.some((t) => t.text === '80°C'));
  assert.ok(ampCanvas.texts.some((t) => t.text === '0%'));
  assert.ok(ampCanvas.texts.some((t) => t.text === '100%'));
  assert.ok(ampCanvas.texts.some((t) => t.text === '58.1 °C'));
  assert.ok(ampCanvas.texts.some((t) => t.text === '52.9%'));
});

test('drawCoveragePlot auto-enables log10 scale on extreme depth spikes and right-aligns final x-tick', () => {
  const covCanvas = createRecordingCanvas(700, 380);
  drawCoveragePlot(covCanvas, {
    profileContig: 'chr17',
    profileLength: 83_257_441,
    targetDepth: 20,
    profile: [
      { meanDepth: 12, maxDepth: 25 },
      { meanDepth: 28, maxDepth: 45 },
      { meanDepth: 1200, maxDepth: 5627 },
      { meanDepth: 18, maxDepth: 32 },
    ],
  }, { mode: 'profile' });

  assert.ok(covCanvas.texts.some((t) => t.text.includes('(log10 scale)')));
  const yTicks = covCanvas.texts.filter((t) => /×$/.test(t.text) && t.wx < 64).map((t) => t.text);
  assert.ok(yTicks.includes('10×') && yTicks.includes('100×') && yTicks.includes('1,000×'), `unexpected log y-ticks: ${yTicks.join(', ')}`);
  const endBpTick = covCanvas.texts.find((t) => t.text === '83,257,441 bp');
  assert.equal(endBpTick?.align, 'right');

  // Verify explicit logScale: false restores linear scale
  const linCanvas = createRecordingCanvas(700, 380);
  drawCoveragePlot(linCanvas, {
    profileContig: 'chr17',
    profileLength: 1000,
    targetDepth: 20,
    profile: [{ meanDepth: 10, maxDepth: 5000 }],
  }, { mode: 'profile', logScale: false });
  assert.equal(linCanvas.texts.some((t) => t.text.includes('(log10 scale)')), false);
});

test('drawSingleCellPlot renders Embedding 2 y-axis label and warning notice', () => {
  const canvas = createRecordingCanvas(680, 380);
  drawSingleCellPlot(canvas, {
    nCells: 2,
    selectedGene: 'CD3D',
    clusters: [{ name: 'T-cells', cellCount: 2 }],
    cells: [
      { id: 'C1', cluster: 'T-cells', x: 0, y: 0, expr: 1.5 },
      { id: 'C2', cluster: 'T-cells', x: 2, y: 3, expr: 0.2 },
    ],
    warnings: ['Requested gene "UNKNOWN" not found; showing fallback gene CD3D.'],
  }, { mode: 'embedding', colorBy: 'gene' });

  assert.ok(canvas.texts.some((t) => t.text === 'Embedding 1'));
  assert.ok(canvas.texts.some((t) => t.text === 'Embedding 2'));
  assert.ok(canvas.texts.some((t) => t.text.includes('UNKNOWN')));
});

test('drawVariantEffectsPlot draws numeric x-axis ticks and ellipsis-truncated SO labels', () => {
  const canvas = createRecordingCanvas(620, 360);
  drawVariantEffectsPlot(canvas, {
    consequences: [
      { consequence: 'splice_donor_region_variant_extremely_long_ontology_term', total: 42, HIGH: 10, MODERATE: 12, LOW: 20, MODIFIER: 0 },
      { consequence: 'missense_variant', total: 18, HIGH: 0, MODERATE: 18, LOW: 0, MODIFIER: 0 },
    ],
  }, { mode: 'consequences' });

  const xTicks = canvas.texts.filter((t) => /^\d+$/.test(t.text) && t.wy > 320);
  assert.equal(xTicks.length, 5, 'variant effects plot must draw 5 numeric x-axis ticks');
  assert.ok(canvas.texts.some((t) => t.text === 'Annotations'));
  const truncatedSo = canvas.texts.find((t) => t.text.startsWith('splice donor'));
  assert.ok(truncatedSo?.text.endsWith('…'), `expected ellipsis truncation, got "${truncatedSo?.text}"`);
});

test('drawSyntenyPlot dotplot and ribbons label dense chromosomes without overlap and draw query y-axis title', () => {
  const contigs = Array.from({ length: 24 }, (_, i) => ({
    name: i < 22 ? `chr${i + 1}` : (i === 22 ? 'chrX' : 'chrY'),
    offset: i * 1000,
    length: 1000,
  }));
  const synResult = {
    totalTargetLength: 24_000,
    totalQueryLength: 24_000,
    targetContigs: contigs,
    queryContigs: contigs,
    blocks: [{ tName: 'chr1', tStart: 100, tEnd: 900, qName: 'chr1', qStart: 100, qEnd: 900, strand: '+', identity: 0.99 }],
  };

  const dotCanvas = createRecordingCanvas(720, 440);
  drawSyntenyPlot(dotCanvas, synResult, { mode: 'dotplot' });
  assert.ok(dotCanvas.texts.some((t) => t.text === 'Query genome coordinates'));
  const xContigLabels = dotCanvas.texts.filter((t) => /^chr/.test(t.text) && Math.abs(t.angle) > 0.2);
  assert.ok(xContigLabels.length >= 20, `expected rotated x contig labels for 24 chromosomes, got ${xContigLabels.length}`);
  assert.ok(xContigLabels.some((t) => t.text === 'chrY'));

  const ribCanvas = createRecordingCanvas(720, 420);
  drawSyntenyPlot(ribCanvas, synResult, { mode: 'ribbons' });
  const ribLabels = ribCanvas.texts.filter((t) => /^chr/.test(t.text));
  assert.ok(ribLabels.length >= 40, `expected labeled target & query chromosomes in ribbons mode, got ${ribLabels.length}`);
});

test('drawReadMapperPlot draws strand legend/inset/hits and drawPlasmidVerifyPlot labels discrepancy pins with hit regions', () => {
  const rmCanvas = createRecordingCanvas(680, 380);
  drawReadMapperPlot(rmCanvas, {
    alignments: [
      { name: 'read_fwd', mapped: true, strand: '+', identity: 1.0, mapq: 60 },
      { name: 'read_rev', mapped: true, strand: '-', identity: 0.96, mapq: 0 },
    ],
  }, { mode: 'identity' });
  assert.ok(rmCanvas.texts.some((t) => t.text.includes('Forward')));
  assert.ok(rmCanvas.texts.some((t) => t.text.includes('Reverse')));
  const rmHits = getCanvasHitRegions(rmCanvas).regions;
  assert.equal(rmHits.length, 2);
  const mq60Hit = rmHits.find((h) => h.label.includes('read_fwd'));
  const mq0Hit = rmHits.find((h) => h.label.includes('read_rev'));
  // Ensure inner padding keeps MAPQ=0 and MAPQ=60 points strictly inside plot frame [60 .. 646]
  assert.ok(mq0Hit.x >= 65 && mq60Hit.x <= 641, `MAPQ points not inset: ${mq0Hit.x}, ${mq60Hit.x}`);

  const pvCanvas = createRecordingCanvas(720, 420);
  drawPlasmidVerifyPlot(pvCanvas, {
    plasmidName: 'pUC19_clone',
    length: 2686,
    minDepth: 3,
    meanDepth: 42.5,
    profile: [{ start: 0, end: 2686, meanDepth: 42.5, maxDepth: 60 }],
    features: [
      { name: 'AmpR', type: 'CDS', start: 1620, end: 2480 },
      { name: 'lacZ', type: 'CDS', start: 300, end: 650 },
    ],
    variants: [
      { pos: 412, start: 411, end: 412, type: 'SNP', ref: 'A', alt: 'G', depth: 48, altFraction: 0.96, features: ['lacZ'] },
      { pos: 418, start: 417, end: 420, type: 'DEL', ref: 'ATTG', alt: 'A', depth: 44, altFraction: 0.92, features: ['lacZ'] },
    ],
  }, { mode: 'circle' });

  const pin1 = pvCanvas.texts.find((t) => t.text.includes('412 A>G'));
  const pin2 = pvCanvas.texts.find((t) => t.text.includes('418 DEL'));
  assert.ok(pin1 && pin2, 'circular verification plot must label every discrepancy pin');
  assert.ok(Math.abs(pin1.wy - pin2.wy) >= 12.5, 'adjacent discrepancy pin labels must not collide');
  const pvHits = getCanvasHitRegions(pvCanvas).regions;
  const varHits = pvHits.filter((h) => h.priority === 2);
  assert.equal(varHits.length, 2);
  assert.ok(varHits[0].label.includes('A>G') && varHits[0].label.includes('DP 48×'));
  assert.ok(pvHits.some((h) => h.label.includes('AmpR')));
  assert.ok(readGenomicsPalette().grid, 'readGenomicsPalette must provide grid token');
});

test('GFF3/GTF full-contig transcript grouping preserves models on exon/intron zoom, absorbs tRNA/codons, and honors parents array', () => {
  const twoExonFeatures = [
    { chrom: 'chr1', start: 100, end: 900, name: 'GENE1', type: 'gene', id: 'g1', parent: null, strand: '+' },
    { chrom: 'chr1', start: 100, end: 900, name: 'TX1', type: 'mRNA', id: 'tx1', parent: 'g1', strand: '+' },
    { chrom: 'chr1', start: 100, end: 250, name: 'ex1', type: 'exon', id: 'ex1', parent: 'tx1', strand: '+' },
    { chrom: 'chr1', start: 120, end: 250, name: 'cds1', type: 'CDS', id: 'cds1', parent: 'tx1', strand: '+' },
    { chrom: 'chr1', start: 700, end: 900, name: 'ex2', type: 'exon', id: 'ex2', parent: 'tx1', strand: '+' },
    { chrom: 'chr1', start: 700, end: 850, name: 'cds2', type: 'CDS', id: 'cds2', parent: 'tx1', strand: '+' },
  ];

  // Zoomed onto exon 1 only [100, 300): still preserves the full 2-exon, 2-CDS composite model
  const exonZoomCanvas = createRecordingCanvas(640, 260);
  drawGenomeTracks(exonZoomCanvas, {
    region: { chrom: 'chr1', start: 100, end: 300 },
    tracks: [{ name: 'genes.gff3', format: 'gff', features: twoExonFeatures }],
  });
  const exonHits = getCanvasHitRegions(exonZoomCanvas).regions;
  assert.equal(exonHits.length, 1);
  assert.ok(exonHits[0].label.includes('TX1') && exonHits[0].label.includes('2 exons') && exonHits[0].label.includes('2 CDS'));

  // Zoomed strictly into the intron [300, 650): still 1 composite transcript model (never splits into gene + mRNA)
  const intronZoomCanvas = createRecordingCanvas(640, 260);
  drawGenomeTracks(intronZoomCanvas, {
    region: { chrom: 'chr1', start: 300, end: 650 },
    tracks: [{ name: 'genes.gff3', format: 'gff', features: twoExonFeatures }],
  });
  const intronHits = getCanvasHitRegions(intronZoomCanvas).regions;
  assert.equal(intronHits.length, 1);
  assert.ok(intronHits[0].label.includes('TX1') && intronHits[0].label.includes('2 exons') && intronHits[0].label.includes('2 CDS'));

  // tRNA parent + GTF start_codon/stop_codon absorb into one transcript model
  const trnaCodonFeatures = [
    { chrom: 'chr2', start: 50, end: 400, name: 'TRNA_GENE', type: 'ncRNA_gene', id: 'g_trna', parent: null, strand: '+' },
    { chrom: 'chr2', start: 50, end: 400, name: 'tRNA-Ala', type: 'tRNA', id: 'trna_1', parent: 'g_trna', strand: '+' },
    { chrom: 'chr2', start: 50, end: 200, name: 'ex1', type: 'exon', id: 'trna_1', parent: 'trna_1', strand: '+' },
    { chrom: 'chr2', start: 60, end: 63, name: 'sc', type: 'start_codon', id: 'trna_1', parent: 'trna_1', strand: '+' },
    { chrom: 'chr2', start: 390, end: 393, name: 'stc', type: 'stop_codon', id: 'trna_1', parent: 'trna_1', strand: '+' },
  ];
  const trnaCanvas = createRecordingCanvas(640, 260);
  drawGenomeTracks(trnaCanvas, {
    region: { chrom: 'chr2', start: 0, end: 500 },
    tracks: [{ name: 'nc.gtf', format: 'gff', features: trnaCodonFeatures }],
  });
  const trnaHits = getCanvasHitRegions(trnaCanvas).regions;
  assert.equal(trnaHits.length, 1, `expected 1 absorbed tRNA transcript model, got ${trnaHits.length}`);
  assert.ok(trnaHits[0].label.includes('tRNA-Ala') && trnaHits[0].label.includes('1 exons'));

  // URL-decoded comma in Parent (`parents: ['tx,1']`) produces 1 model, never splits into 2
  const commaParentFeatures = [
    { chrom: 'chr3', start: 100, end: 500, name: 'TX_COMMA', type: 'mRNA', id: 'tx,1', parent: null, parents: [], strand: '+' },
    { chrom: 'chr3', start: 100, end: 250, name: 'ex1', type: 'exon', id: 'e1', parent: 'tx,1', parents: ['tx,1'], strand: '+' },
    { chrom: 'chr3', start: 350, end: 500, name: 'ex2', type: 'exon', id: 'e2', parent: 'tx,1', parents: ['tx,1'], strand: '+' },
  ];
  const commaCanvas = createRecordingCanvas(640, 260);
  drawGenomeTracks(commaCanvas, {
    region: { chrom: 'chr3', start: 0, end: 600 },
    tracks: [{ name: 'encoded.gff3', format: 'gff', features: commaParentFeatures }],
  });
  const commaHits = getCanvasHitRegions(commaCanvas).regions;
  assert.equal(commaHits.length, 1, `expected 1 model for parents:['tx,1'], got ${commaHits.length}`);
  assert.ok(commaHits[0].label.includes('TX_COMMA') && commaHits[0].label.includes('2 exons'));
});

test('drawGenomeTracks ruler renders 1-based closed [1, 900] for [0, 900) without 901', () => {
  const canvas = createRecordingCanvas(720, 260);
  drawGenomeTracks(canvas, {
    region: { chrom: 'chr1', start: 0, end: 900 },
    tracks: [{ name: 'track.bed', format: 'bed', intervals: [{ chrom: 'chr1', start: 100, end: 300, name: 'A', strand: '+' }] }],
  });
  const rulerTicks = canvas.texts.filter((t) => /^\d+$/.test(t.text) && t.wy < 42);
  assert.equal(rulerTicks[0]?.text, '1');
  assert.equal(rulerTicks[rulerTicks.length - 1]?.text, '900');
  assert.equal(canvas.texts.some((t) => t.text === '901'), false);
});

test('drawPhylogeneticTree moves group legend to top strip so rectangular labels stay full and radial mobile radius stays >= 55 px', () => {
  const tipNames = [
    'Homo_sapiens',
    'Pan_troglodytes',
    'Gorilla_gorilla',
    'Pongo_abelii',
    'Macaca_mulatta',
    'Mus_musculus',
    'Rattus_norvegicus',
    'Canis_lupus',
    'Bos_taurus',
    'Gallus_gallus',
    'Danio_rerio',
    'Xenopus_laevis',
  ];
  const root = { id: 0, name: '', isTip: false, normX: 0, normY: 0.5, angle: 0, y: 6 };
  const nodes = [root];
  const edges = [];
  const tips = [];
  const groupList = ['Primates', 'Rodentia', 'Carnivora', 'Vertebrata'];
  tipNames.forEach((name, i) => {
    const angle = (i / tipNames.length) * Math.PI * 2 - Math.PI / 2;
    const node = {
      id: i + 1,
      name,
      isTip: true,
      normX: 1,
      normY: i / (tipNames.length - 1),
      angle,
      y: i,
      trueDepth: 0.2,
    };
    nodes.push(node);
    edges.push({ from: root, to: node, length: 0.2 });
    tips.push({ name, group: groupList[i % groupList.length], rootToTipDistance: 0.2 });
  });
  const treeResult = {
    tipCount: tipNames.length,
    rooting: 'midpoint',
    hasBranchLengths: true,
    useBranchLengths: true,
    maxDepth: 0.2,
    displayMaxDepth: 0.2,
    groups: groupList,
    tips,
    layout: { nodes, edges, tipCount: tipNames.length },
  };

  // Rectangular at 900x560: full tip names preserved (never truncated to "Homo…")
  const rectCanvas = createRecordingCanvas(900, 560);
  drawPhylogeneticTree(rectCanvas, treeResult, { layoutMode: 'rectangular' });
  assert.ok(rectCanvas.texts.some((t) => t.text === 'Homo_sapiens'), 'expected full Homo_sapiens tip label');
  assert.ok(rectCanvas.texts.some((t) => t.text === 'Rattus_norvegicus'), 'expected full Rattus_norvegicus tip label');
  const legendPrimates = rectCanvas.texts.find((t) => t.text === 'Primates');
  assert.ok(legendPrimates && legendPrimates.wy < 60, 'group legend should render in top strip below title');

  // Radial at 360x420 (phone viewport): tip ring radius stays >= 55 px
  const radCanvas = createRecordingCanvas(360, 420);
  drawPhylogeneticTree(radCanvas, treeResult, { layoutMode: 'radial' });
  const tipHits = getCanvasHitRegions(radCanvas).regions;
  assert.equal(tipHits.length, tipNames.length);
  const cx = tipHits.reduce((sum, p) => sum + p.x, 0) / tipHits.length;
  const cy = tipHits.reduce((sum, p) => sum + p.y, 0) / tipHits.length;
  const radii = tipHits.map((p) => Math.hypot(p.x - cx, p.y - cy));
  const minR = Math.min(...radii);
  assert.ok(minR >= 55, `expected radial tree radius >= 55 px at 360x420, got ${minR.toFixed(1)}`);
});

test('placeLabelsWithoutOverlap omits colliding labels and truncates oversized text; repelVerticalLabels never compresses below minGap', () => {
  // 20 coincident labels in tight bounds -> ZERO overlapping bounding boxes among placed labels
  const coincident = Array.from({ length: 20 }, (_, i) => ({
    x: 160,
    y: 120,
    text: `GENE_${i}`,
    width: 42,
    height: 11,
    priority: 20 - i,
  }));
  const placed = placeLabelsWithoutOverlap(coincident, {
    minX: 80,
    maxX: 240,
    minY: 60,
    maxY: 180,
    pad: 2,
  });
  assert.ok(placed.length > 0 && placed.length < 20, `expected partial non-overlapping subset, got ${placed.length}`);
  assert.equal(placed[0].text, 'GENE_0', 'highest priority label must be placed first');
  for (let i = 0; i < placed.length; i++) {
    const a = placed[i].box;
    assert.ok(a.x >= 79.9 && a.x + a.w <= 240.1 && a.y >= 59.9 && a.y + a.h <= 180.1, `label ${placed[i].text} escaped bounds`);
    for (let j = i + 1; j < placed.length; j++) {
      const b = placed[j].box;
      const overlaps = !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
      assert.equal(overlaps, false, `${placed[i].text} overlapped ${placed[j].text}`);
    }
  }

  // Oversized label exceeding available width is truncated and clamped cleanly inside bounds
  const oversized = placeLabelsWithoutOverlap(
    [{ x: 100, y: 100, text: 'EXTREMELY_LONG_UNBREAKABLE_IDENTIFIER_123456', width: 260, height: 11 }],
    { minX: 40, maxX: 140, minY: 60, maxY: 160, pad: 2 },
  );
  assert.equal(oversized.length, 1);
  assert.ok(oversized[0].text.endsWith('…'));
  assert.ok(oversized[0].box.w <= 96 && oversized[0].box.x >= 40 && oversized[0].box.x + oversized[0].box.w <= 140);

  // Overloaded repelVerticalLabels selects maxFit subset and maintains >= minGap everywhere
  const overloaded = Array.from({ length: 20 }, (_, i) => ({
    id: `lbl_${i}`,
    y: 40 + i * 2,
    priority: i === 10 ? 5 : 1,
  }));
  const repelled = repelVerticalLabels(overloaded, { minY: 20, maxY: 120, minGap: 14 });
  assert.equal(repelled.length, 8, 'span 100 with minGap 14 fits at most floor(100/14)+1 = 8 labels');
  assert.ok(repelled.some((r) => r.id === 'lbl_10'), 'high-priority item must be preserved');
  assert.ok(repelled[0].y >= 20 && repelled[repelled.length - 1].y <= 120);
  for (let i = 1; i < repelled.length; i++) {
    assert.ok(repelled[i].y - repelled[i - 1].y >= 13.99, `gap compressed below minGap: ${repelled[i].y - repelled[i - 1].y}`);
  }
});

test('linear drawPlasmidMap caps dense feature and restriction-site lanes below title on 360x420', () => {
  const features = Array.from({ length: 26 }, (_, i) => ({
    label: `Feat_${i + 1}`,
    start: 200 + (i % 4) * 40,
    end: 900 + (i % 4) * 40,
    strand: i < 14 ? 1 : -1,
  }));
  const sites = Array.from({ length: 16 }, (_, i) => ({
    enzyme: `Enz${i + 1}`,
    cutPos: 300 + i * 25,
  }));
  const canvas = createRecordingCanvas(360, 420);
  drawPlasmidMap(
    canvas,
    { name: 'pDense', length: 3000, topology: 'circular', features },
    { mode: 'linear', restrictionSites: sites, showSites: true, showOrfs: false },
  );

  const nonTitleTexts = canvas.texts.filter((t) => !t.text.startsWith('pDense'));
  const featAndSiteTexts = nonTitleTexts.filter((t) => t.text.startsWith('Feat_') || t.text.startsWith('Enz'));
  assert.ok(featAndSiteTexts.length > 0);
  for (const lbl of featAndSiteTexts) {
    assert.ok(lbl.wy >= 34, `feature/site label "${lbl.text}" overlapped title area at y=${lbl.wy}`);
  }
  assert.ok(canvas.texts.some((t) => /^\+\d+ more$/.test(t.text)), 'expected +N more feature overflow note');
  assert.ok(canvas.texts.some((t) => /^\+\d+ more sites$/.test(t.text)), 'expected +N more sites overflow note');
});

test('drawVariantEffectsPlot and drawIntervalSummary (lengths) emit unique integer ticks 0, 1, 2 for max = 2', () => {
  const veCanvas = createRecordingCanvas(620, 320);
  drawVariantEffectsPlot(veCanvas, {
    consequences: [
      { consequence: 'missense_variant', total: 2, HIGH: 0, MODERATE: 2, LOW: 0, MODIFIER: 0 },
      { consequence: 'synonymous_variant', total: 1, HIGH: 0, MODERATE: 0, LOW: 1, MODIFIER: 0 },
    ],
  }, { mode: 'consequences' });
  const veTicks = veCanvas.texts.filter((t) => /^\d+$/.test(t.text) && t.wy > 280).map((t) => t.text);
  assert.deepEqual(veTicks, ['0', '1', '2']);

  const ivCanvas = createRecordingCanvas(620, 320);
  drawIntervalSummary(ivCanvas, {
    operation: 'intersect',
    resultCount: 3,
    lengthHistogram: { minLen: 50, maxLen: 200, counts: [2, 1, 0, 0] },
  }, { mode: 'lengths' });
  const ivTicks = ivCanvas.texts.filter((t) => /^\d+$/.test(t.text) && t.wx < 74).map((t) => t.text);
  assert.deepEqual(ivTicks, ['0', '1', '2']);
});

test('drawPlasmidVerifyPlot continuous arc hit-testing covers long 180-degree arcs while variant pins win by priority', () => {
  const canvas = createRecordingCanvas(720, 440);
  drawPlasmidVerifyPlot(canvas, {
    plasmidName: 'pArcTest',
    length: 2000,
    minDepth: 3,
    meanDepth: 30,
    profile: [{ start: 0, end: 2000, meanDepth: 30, maxDepth: 40 }],
    features: [
      { name: 'LongGene180', type: 'CDS', start: 0, end: 1000 },
    ],
    variants: [
      { pos: 500, start: 499, end: 500, type: 'SNP', ref: 'C', alt: 'T', depth: 35, altFraction: 0.94, features: ['LongGene180'] },
    ],
  }, { mode: 'circle' });

  const hits = getCanvasHitRegions(canvas).regions;
  const arcHit = hits.find((h) => h.kind === 'arc');
  assert.ok(arcHit, 'expected continuous arc hit region for feature');
  assert.equal(hits.filter((h) => h.kind === 'arc').length, 1);

  // Test multiple intermediate angles along the 180-degree arc (none should fall into sampling gaps)
  for (const frac of [0.17, 0.33, 0.51, 0.69, 0.83]) {
    const ang = arcHit.startAngle + (arcHit.endAngle - arcHit.startAngle) * frac;
    const qx = arcHit.cx + Math.cos(ang) * arcHit.r;
    const qy = arcHit.cy + Math.sin(ang) * arcHit.r;
    const res = findCanvasHit(canvas, qx, qy);
    assert.ok(res && res.label.includes('LongGene180'), `missed arc hit at frac=${frac}`);
  }
  // Opposite side of the circle (outside the 180-degree arc) must miss
  const oppAng = arcHit.startAngle - Math.PI / 2;
  assert.equal(findCanvasHit(canvas, arcHit.cx + Math.cos(oppAng) * arcHit.r, arcHit.cy + Math.sin(oppAng) * arcHit.r), null);

  // Direct priority test: variant pin placed right on top of the arc wins over priority-0 arc
  const midAng = (arcHit.startAngle + arcHit.endAngle) / 2;
  const pinX = arcHit.cx + Math.cos(midAng) * arcHit.r;
  const pinY = arcHit.cy + Math.sin(midAng) * arcHit.r;
  setCanvasHitRegions(canvas, [
    arcHit,
    { kind: 'point', x: pinX, y: pinY, r: 5.5, priority: 2, label: 'Pos 500 · SNP C>T' },
  ], { width: 720, height: 440 });
  assert.equal(findCanvasHit(canvas, pinX, pinY)?.label, 'Pos 500 · SNP C>T');
});

test('drawIdentityMatrix renders compute-on-run placeholder when identityComputed is false', () => {
  const canvas = createRecordingCanvas(680, 340);
  drawIdentityMatrix(canvas, {
    identityComputed: false,
    identityMatrix: { ids: [], values: [] },
  });
  assert.ok(canvas.texts.some((t) => t.text.includes('Pairwise Sequence Identity')));
  const combined = canvas.texts.map((t) => t.text).join(' ');
  assert.ok(combined.includes('Pairwise identity matrix is computed when you click Inspect alignment.'));
  assert.ok(canvas.rects.some((r) => r.kind === 'stroke'));
});

test('compact 280x210 drawPhylogeneticTree with 8 long group names keeps all tips inside canvas bounds', () => {
  const groups = Array.from({ length: 8 }, (_, i) => `VeryLongPhylogeneticCladeName_${i + 1}`);
  const tipCount = 16;
  const root = { id: 0, name: '', isTip: false, normX: 0, normY: 0.5, angle: 0, y: tipCount / 2 };
  const nodes = [root];
  const edges = [];
  const tips = [];
  for (let i = 0; i < tipCount; i++) {
    const node = {
      id: i + 1,
      name: `Species_${i + 1}`,
      isTip: true,
      normX: 1,
      normY: i / (tipCount - 1),
      angle: (i / tipCount) * Math.PI * 2,
      y: i,
      trueDepth: 0.25,
    };
    nodes.push(node);
    edges.push({ from: root, to: node, length: 0.25 });
    tips.push({ name: node.name, group: groups[i % groups.length], rootToTipDistance: 0.25 });
  }
  const canvas = createRecordingCanvas(280, 210);
  drawPhylogeneticTree(canvas, {
    tipCount,
    rooting: 'midpoint',
    hasBranchLengths: true,
    useBranchLengths: true,
    maxDepth: 0.25,
    displayMaxDepth: 0.25,
    groups,
    tips,
    layout: { nodes, edges, tipCount },
  }, { layoutMode: 'rectangular' });

  const tipHits = getCanvasHitRegions(canvas).regions;
  assert.equal(tipHits.length, tipCount);
  for (const hit of tipHits) {
    assert.ok(hit.y >= 38 && hit.y <= 210 - 16, `tip hit clipped at y=${hit.y} on 280x210 canvas`);
  }
  assert.ok(canvas.texts.some((t) => /^\+\d+$/.test(t.text)), 'expected +N legend overflow indicator on compact canvas');
});

test('dense linear drawPlasmidMap at 360x404 with ORFs has zero overlap between +N more, +N more sites, and title', () => {
  const features = Array.from({ length: 26 }, (_, i) => ({
    label: `Feat_${i + 1}`,
    start: 200 + (i % 4) * 40,
    end: 900 + (i % 4) * 40,
    strand: i < 14 ? 1 : -1,
  }));
  const sites = Array.from({ length: 16 }, (_, i) => ({
    enzyme: `Enz${i + 1}`,
    cutPos: 300 + i * 25,
  }));
  const orfs = Array.from({ length: 8 }, (_, i) => ({
    start: 100 + i * 250,
    end: 300 + i * 250,
    strand: i % 2 === 0 ? 1 : -1,
  }));
  const canvas = createRecordingCanvas(360, 404);
  drawPlasmidMap(
    canvas,
    { name: 'pDenseConstructWithLongName', length: 3000, topology: 'circular', features },
    { mode: 'linear', restrictionSites: sites, orfs, showSites: true, showOrfs: true },
  );

  const titleTxt = canvas.texts.find((t) => t.text.startsWith('pDense'));
  const fwdMore = canvas.texts.find((t) => /^\+\d+ more$/.test(t.text) && t.wy < 250);
  const sitesMore = canvas.texts.find((t) => /^\+\d+ more sites$/.test(t.text));
  assert.ok(titleTxt && fwdMore && sitesMore, 'expected title, forward +N more, and +N more sites');
  assert.equal(boxesOverlap(fwdMore, sitesMore), false, '+N more and +N more sites must not overlap');
  assert.equal(boxesOverlap(titleTxt, sitesMore), false, 'title and +N more sites must not overlap');
  const siteLabels = canvas.texts.filter((t) => t.text.startsWith('Enz'));
  for (const s of siteLabels) {
    assert.ok(s.wy >= 34, `site label "${s.text}" overlapped title row at y=${s.wy}`);
    assert.equal(boxesOverlap(s, fwdMore), false, `site label "${s.text}" overlapped +N more`);
  }
});

test('circular drawPlasmidMap prioritizes restriction sites over 90 features and reports +N more labels', () => {
  const features = Array.from({ length: 90 }, (_, i) => ({
    label: `ORF_${i + 1}`,
    start: 1 + i * 40,
    end: 35 + i * 40,
    strand: i % 2 === 0 ? 1 : -1,
  }));
  const sites = Array.from({ length: 12 }, (_, i) => ({
    enzyme: `Site${i + 1}`,
    cutPos: 150 + i * 300,
  }));
  const canvas = createRecordingCanvas(720, 420);
  drawPlasmidMap(
    canvas,
    { name: 'pCrowded', length: 4000, topology: 'circular', features },
    { mode: 'circular', restrictionSites: sites, showSites: true, showOrfs: false },
  );

  for (const s of sites) {
    assert.ok(
      canvas.texts.some((t) => t.text.startsWith(`${s.enzyme} (`)),
      `restriction site ${s.enzyme} must be prioritized over crowded features`,
    );
  }
  const moreLabels = canvas.texts.find((t) => /^\+\d+ more labels?$/.test(t.text));
  assert.ok(moreLabels, 'expected +N more labels summary when circular labels are omitted');
});

test('integerTicks emits evenly spaced ticks and small-max interval chroms & coverage linear plots avoid duplicate ticks', () => {
  assert.deepEqual(integerTicks(5, 5), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(integerTicks(10, 5), [0, 2, 4, 6, 8, 10]);
  assert.deepEqual(integerTicks(42, 5), [0, 10, 20, 30, 40]);

  const chrCanvas = createRecordingCanvas(620, 320);
  drawIntervalSummary(chrCanvas, {
    operation: 'merge',
    byChrom: [
      { chrom: 'chr1', bpA: 2, bpB: 0, bpResult: 2 },
      { chrom: 'chr2', bpA: 1, bpB: 0, bpResult: 1 },
    ],
  }, { mode: 'chroms' });
  const chrTicks = chrCanvas.texts.filter((t) => /^\d+ bp$/.test(t.text) && t.wx < 74).map((t) => t.text);
  assert.deepEqual(chrTicks, ['0 bp', '1 bp', '2 bp']);

  const covCanvas = createRecordingCanvas(620, 320);
  drawCoveragePlot(covCanvas, {
    profileContig: 'chr1',
    profileLength: 500,
    targetDepth: 2,
    profile: [
      { meanDepth: 1, maxDepth: 2 },
      { meanDepth: 2, maxDepth: 2 },
    ],
  }, { mode: 'profile', logScale: false });
  const covTicks = covCanvas.texts.filter((t) => /^\d+×$/.test(t.text) && t.wx < 64).map((t) => t.text);
  assert.deepEqual(covTicks, ['0×', '1×', '2×']);
});

test('analyzeMsaText exposes truncation flags and drawMsaAlignment marks capped previews in title', () => {
  const fasta = [
    '>s1\nACGTACGTACGT',
    '>s2\nACGTACGTACGT',
    '>s3\nACGTACGTACGT',
    '>s4\nACGTACGTACGT',
    '>s5\nACGTACGTACGT',
  ].join('\n');

  const capped = analyzeMsaText(fasta, { maxSequences: 3, maxColumns: 8, skipIdentity: true });
  assert.equal(capped.truncatedSeqs, true);
  assert.equal(capped.truncatedCols, true);

  const capCanvas = createRecordingCanvas(680, 300);
  drawMsaAlignment(capCanvas, capped);
  const capTitle = capCanvas.texts.find((t) => t.text.startsWith('MSA ('));
  assert.ok(capTitle);
  assert.match(capTitle.text, /≥3 seqs × ≥8 cols/);
  assert.match(capTitle.text, /preview capped/);

  const full = analyzeMsaText(fasta);
  assert.equal(full.truncatedSeqs, false);
  assert.equal(full.truncatedCols, false);
  const fullCanvas = createRecordingCanvas(680, 300);
  drawMsaAlignment(fullCanvas, full);
  const fullTitle = fullCanvas.texts.find((t) => t.text.startsWith('MSA ('));
  assert.ok(fullTitle);
  assert.doesNotMatch(fullTitle.text, /preview capped|capped|≥/);

  // Completed full analysis that hit the full-analysis cap says "capped", NOT "preview capped"
  const fullCapped = analyzeMsaText(fasta, { maxSequences: 3, maxColumns: 8, skipIdentity: false });
  assert.equal(fullCapped.identityComputed, true);
  assert.equal(fullCapped.truncatedSeqs, true);
  const fullCapCanvas = createRecordingCanvas(680, 300);
  drawMsaAlignment(fullCapCanvas, fullCapped);
  const fullCapTitle = fullCapCanvas.texts.find((t) => t.text.startsWith('MSA ('));
  assert.ok(fullCapTitle);
  assert.match(fullCapTitle.text, / · capped\)$/);
  assert.doesNotMatch(fullCapTitle.text, /preview capped/);
});

test('compact tree avoids scale-bar vs thinning-notice overlap and circular plasmid counts sites beyond 20', () => {
  // 1. Compact 280x210 tree with 40 tips and branch lengths separates scale label and thinning notice
  const leaves = Array.from({ length: 40 }, (_, i) => `Taxon_${i}:0.1`);
  const nwk = `(${leaves.join(',')});`;
  const parsed = parseNewick(nwk);
  const layout = layoutTree(parsed.root, { useBranchLengths: true });
  const treeResult = {
    rooting: 'as-is',
    hasBranchLengths: true,
    useBranchLengths: true,
    tipCount: layout.tipCount,
    maxDepth: layout.maxTrueDepth,
    displayMaxDepth: layout.maxDepth,
    layout,
    tips: layout.nodes.filter((n) => n.isTip).map((n) => ({ name: n.name, group: null, rootToTipDistance: n.trueDepth })),
    groups: [],
  };
  const compactCanvas = createRecordingCanvas(280, 210);
  drawPhylogeneticTree(compactCanvas, treeResult, { layoutMode: 'rectangular' });
  const scaleText = compactCanvas.texts.find((t) => t.text.includes('subs/site'));
  const strideText = compactCanvas.texts.find((t) => /labels/.test(t.text));
  assert.ok(scaleText, 'scale bar label drawn');
  if (strideText) {
    const scaleRight = scaleText.wx + scaleText.text.length * 6;
    const strideLeft = strideText.wx - strideText.text.length * 6;
    assert.ok(strideLeft >= scaleRight, `thinning notice (${strideLeft}) must not overlap scale label (${scaleRight})`);
  }

  // 2. Circular plasmid map with 25 sites counts the 5 clipped sites beyond the 20-site cap
  const sites = Array.from({ length: 25 }, (_, i) => ({
    enzyme: `Enz${i + 1}`,
    cutPos: 100 + i * 100,
    motif: 'GAATTC',
    strand: '+',
    overhang: '5-prime',
    cutCount: 1,
  }));
  const circCanvas = createRecordingCanvas(800, 600);
  drawPlasmidMap(
    circCanvas,
    { name: 'pManySites', length: 3000, topology: 'circular', features: [] },
    { mode: 'circular', restrictionSites: sites, showOrfs: false, showSites: true },
  );
  const overflowNote = circCanvas.texts.find((t) => /^\+\d+ more label/.test(t.text));
  assert.ok(overflowNote, 'circular plasmid must report sites omitted beyond 20-site cap');
  const omitted = Number.parseInt(overflowNote.text.match(/^\+(\d+)/)[1], 10);
  assert.ok(omitted >= 5, `expected at least 5 omitted site labels, got ${omitted}`);
});
