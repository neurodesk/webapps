import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  clipCanvasText,
  drawAxesBox,
  drawBandRibbon,
  drawLineSeries,
  drawMinMaxSeries,
  readPlotPalette,
  setupPlotCanvas,
} from '../src/ui/canvasPlot.js';

function makeMockCtx() {
  const ops = [];
  return {
    ops,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: '',
    textBaseline: '',
    setTransform(...args) { ops.push(['setTransform', ...args]); },
    fillRect(...args) { ops.push(['fillRect', ...args]); },
    strokeRect(...args) { ops.push(['strokeRect', ...args]); },
    beginPath() { ops.push(['beginPath']); },
    moveTo(x, y) { ops.push(['moveTo', x, y]); },
    lineTo(x, y) { ops.push(['lineTo', x, y]); },
    closePath() { ops.push(['closePath']); },
    stroke() { ops.push(['stroke', this.strokeStyle, this.lineWidth]); },
    fill() { ops.push(['fill', this.fillStyle]); },
    fillText(text, x, y) { ops.push(['fillText', text, x, y]); },
    setLineDash(dash) { ops.push(['setLineDash', dash]); },
    save() { ops.push(['save']); },
    restore() { ops.push(['restore']); },
    translate(x, y) { ops.push(['translate', x, y]); },
    rotate(a) { ops.push(['rotate', a]); },
    measureText(str) { return { width: str.length * 7 }; },
  };
}

test('readPlotPalette switches dark and light defaults from data-neurodesk-theme', () => {
  const dom = new JSDOM('<!doctype html><html data-neurodesk-theme="light"><body></body></html>');
  const light = readPlotPalette(dom.window.document);
  assert.equal(light.isLight, true);
  assert.equal(light.bg, '#ffffff');

  dom.window.document.documentElement.setAttribute('data-neurodesk-theme', 'dark');
  const dark = readPlotPalette(dom.window.document);
  assert.equal(dark.isDark, true);
  assert.equal(dark.bg, '#0b0d10');
});

test('setupPlotCanvas scales canvas backing store by clamped devicePixelRatio', () => {
  const ctx = makeMockCtx();
  const canvas = {
    width: 0,
    height: 0,
    ownerDocument: { defaultView: { devicePixelRatio: 3 } },
    getBoundingClientRect: () => ({ width: 500, height: 300 }),
    getContext: () => ctx,
  };
  const res = setupPlotCanvas(canvas, { maxDpr: 2 });
  assert.equal(res.w, 500);
  assert.equal(res.h, 300);
  assert.equal(res.dpr, 2);
  assert.equal(canvas.width, 1000);
  assert.equal(canvas.height, 600);
  assert.deepEqual(ctx.ops[0], ['setTransform', 2, 0, 0, 2, 0, 0]);
});

test('clipCanvasText truncates strings wider than maxWidth and preserves short strings', () => {
  const ctx = makeMockCtx();
  assert.equal(clipCanvasText(ctx, 'EEG', 100), 'EEG');
  const clipped = clipCanvasText(ctx, 'Very Long Channel Label', 70);
  assert.ok(clipped.endsWith('…'));
  assert.ok(ctx.measureText(clipped).width <= 70);
});

test('drawAxesBox, drawLineSeries, drawMinMaxSeries, and drawBandRibbon emit expected geometry', () => {
  const ctx = makeMockCtx();
  const pal = { panelBg: '#111', border: '#222', grid: '#333', muted: '#888', text: '#fff' };
  const box = { x: 60, y: 20, w: 200, h: 100 };

  drawAxesBox(ctx, box, pal, {
    title: 'Signal',
    xLabel: 'Time (s)',
    yLabel: 'uV',
    xMin: 0,
    xMax: 10,
    yMin: -5,
    yMax: 5,
    xTicks: 2,
    yTicks: 2,
  });
  assert.ok(ctx.ops.some((op) => op[0] === 'fillText' && op[1] === 'Signal'));
  assert.ok(ctx.ops.some((op) => op[0] === 'fillText' && op[1] === 'Time (s)'));
  assert.ok(ctx.ops.some((op) => op[0] === 'fillText' && op[1] === 'uV'));

  drawLineSeries(ctx, box, [0, 5, -5], -5, 5, '#0f0', { dashed: true });
  assert.ok(ctx.ops.some((op) => op[0] === 'setLineDash' && op[1].length === 2));
  assert.ok(ctx.ops.some((op) => op[0] === 'stroke' && op[1] === '#0f0'));

  drawMinMaxSeries(ctx, box, { bins: 3, min: [-2, -1, 0], max: [2, 1, 3] }, -5, 5, '#00f');
  assert.ok(ctx.ops.some((op) => op[0] === 'stroke' && op[1] === '#00f'));

  drawBandRibbon(ctx, [0, 1, 2], [1, 2, 1], [0.5, 0.5, 0.5], {
    xOf: (x) => 60 + x * 50,
    yOf: (y) => 120 - y * 10,
    fill: 'rgba(255,0,0,0.2)',
  });
  assert.ok(ctx.ops.some((op) => op[0] === 'closePath'));
  assert.ok(ctx.ops.some((op) => op[0] === 'fill' && op[1] === 'rgba(255,0,0,0.2)'));
});
