import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  buildProvenanceReport,
  escapeHtml,
  formatStatusWithNotice,
  renderDataTable,
  renderStatCards,
} from '../src/report/index.js';
import {
  countUnquoted,
  escapeTabularCell,
  isDecimal,
  serializeDelimited,
  splitDelimitedLine,
} from '../src/table/index.js';
import {
  bindCanvasHoverInspector,
  findCanvasHit,
  getCanvasHitRegions,
  integerTicks,
  prepareCanvas,
  readThemePalette,
  setCanvasHitRegions,
  truncateTextToWidth,
  watchThemeChange,
} from '../src/canvas/index.js';
import { createRunController } from '../src/runner/index.js';
import { symmetricEigen } from '../src/math/index.js';

test('report builders escape HTML, render stat cards, data tables, and provenance', () => {
  assert.equal(escapeHtml('<script>"a"&\'b\'</script>'), '&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;');
  const cards = renderStatCards([{ label: 'Rows <n>', value: '42' }]);
  assert.match(cards, /nd-stat-grid/);
  assert.match(cards, /Rows &lt;n&gt;/);

  const tableHtml = renderDataTable(
    ['Gene', 'Score'],
    [['TP53', 1.5], [{ text: 'BRCA1…', title: 'BRCA1 full' }, 2.5]],
    { numericColumns: new Set([1]), rowFlags: ['', 'high'] },
  );
  assert.match(tableHtml, /<th class="nd-table-right">Score<\/th>/);
  assert.match(tableHtml, /<tr data-flag="high">.*title="BRCA1 full".*<td class="nd-numeric">2\.5<\/td>/);

  assert.equal(formatStatusWithNotice('Done', ['Clipped 2 rows']), 'Done · Notice: Clipped 2 rows');
  assert.equal(formatStatusWithNotice('Done', []), 'Done');

  const prov = buildProvenanceReport({ app: 'demo', version: '1.0.0', inputName: 'a.csv', summary: { n: 3 } });
  assert.equal(prov.schemaVersion, 1);
  assert.equal(prov.app, 'demo');
  assert.equal(prov.inputName, 'a.csv');
  assert.equal(prov.summary.n, 3);
  assert.match(prov.generatedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('table helpers escape spreadsheet formulas while preserving numbers and parse RFC 4180 lines', () => {
  assert.equal(isDecimal(' -3.14e-2 '), true);
  assert.equal(isDecimal('+2+3'), false);
  assert.equal(escapeTabularCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(escapeTabularCell('-4.5'), '-4.5');
  assert.equal(escapeTabularCell('+', ',', { preserveBareStrand: true }), '+');
  assert.equal(escapeTabularCell('+', ',', { preserveBareStrand: false }), "'+");
  assert.equal(escapeTabularCell('a,"b"'), '"a,""b"""');
  assert.equal(escapeTabularCell('=1+1', ',', { spreadsheetSafe: false }), '=1+1');
  assert.equal(escapeTabularCell(Number.NaN, ',', { nullOnNonFinite: true }), '');

  const csv = serializeDelimited(['a', 'b'], [['=CMD()', -2.5], { a: 'x,y', b: 'ok' }]);
  assert.equal(csv, 'a,b\n\'=CMD(),-2.5\n"x,y",ok\n');

  assert.equal(countUnquoted('a,"b,c",d', ','), 2);
  assert.deepEqual(splitDelimitedLine('a,"b, ""c""",d', ','), ['a', 'b, "c"', 'd']);
  assert.deepEqual(splitDelimitedLine('a   "b c"   d', 'whitespace'), ['a', 'b c', 'd']);
});

test('canvas helpers resolve theme tokens, hit regions, hover inspection, truncation, and ticks', () => {
  const dom = new JSDOM('<!doctype html><html><body><canvas></canvas><div id="info">idle</div></body></html>');
  const { document } = dom.window;
  document.documentElement.style.setProperty('--nd-color-primary', '#123456');
  const palette = readThemePalette(document);
  assert.equal(palette.primary, '#123456');

  let watched = 0;
  const stopWatch = watchThemeChange(() => { watched += 1; }, document);
  dom.window.dispatchEvent(new dom.window.CustomEvent('neurodesk-theme-change'));
  assert.equal(watched, 1);
  stopWatch();

  const canvas = document.querySelector('canvas');
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 200 });
  const fakeCtx = {
    setTransform() {},
    measureText: (str) => ({ width: str.length * 8 }),
  };
  canvas.getContext = () => fakeCtx;
  const prepared = prepareCanvas(canvas, { width: 400, height: 200, setStyleHeight: true });
  assert.equal(prepared.width, 400);
  assert.equal(canvas.style.height, '200px');

  setCanvasHitRegions(canvas, [
    { kind: 'point', x: 50, y: 60, r: 4, label: 'Point A' },
    { kind: 'rect', x: 100, y: 20, w: 40, h: 30, label: 'Bar B' },
  ], { width: 400, height: 200 });
  assert.equal(getCanvasHitRegions(canvas).regions.length, 2);
  assert.equal(findCanvasHit(canvas, 51, 61)?.label, 'Point A');
  assert.equal(findCanvasHit(canvas, 110, 30)?.label, 'Bar B');

  const targetEl = document.getElementById('info');
  const stopHover = bindCanvasHoverInspector(canvas, { targetEl, getIdleText: () => 'idle' });
  canvas.dispatchEvent(new dom.window.MouseEvent('pointermove', { clientX: 50, clientY: 60 }));
  assert.equal(targetEl.textContent, 'Point A');
  canvas.dispatchEvent(new dom.window.MouseEvent('pointerleave'));
  assert.equal(targetEl.textContent, 'idle');
  stopHover();

  assert.equal(truncateTextToWidth(fakeCtx, 'short', 100), 'short');
  assert.equal(truncateTextToWidth(fakeCtx, 'very_long_identifier_name', 64), 'very_lo…');
  assert.deepEqual(integerTicks(10, 5), [0, 2, 4, 6, 8, 10]);
});

test('run controller enforces monotonic ownership across persistent and ephemeral workers', async () => {
  let created = 0;
  let terminated = 0;
  const workers = [];
  const makeWorker = () => {
    created += 1;
    const w = {
      onmessage: null,
      onerror: null,
      messages: [],
      postMessage(msg) {
        this.messages.push(msg);
      },
      terminate() {
        terminated += 1;
      },
    };
    workers.push(w);
    return w;
  };

  // Persistent worker stays alive across completed runs and non-fatal errors, resets on abort.
  const persistent = createRunController({ createWorker: makeWorker, persistentWorker: true });
  const run1 = persistent.beginRun();
  const p1 = run1.executeWorker({ action: 'load' }, { cachesBundle: true });
  assert.equal(created, 1);
  assert.equal(persistent.isWorkerBusy, true);
  workers[0].onmessage({ data: { id: run1.runId, type: 'done', result: { ok: 1 } } });
  assert.deepEqual(await p1, { ok: 1 });
  run1.dispose();
  assert.equal(terminated, 0);
  assert.equal(persistent.hasCachedBundle, true);

  // Second run reuses warm worker; cancelActive keeps ownership so UI resets cleanly.
  const run2 = persistent.beginRun();
  const p2 = run2.executeWorker({ action: 'analyze' });
  assert.equal(created, 1);
  persistent.cancelActive();
  await assert.rejects(p2, { name: 'AbortError' });
  assert.equal(run2.isOwner(), true);
  assert.equal(terminated, 1);
  assert.equal(persistent.hasCachedBundle, false);
  run2.dispose();

  // supersedeActive revokes ownership of the previous run.
  const run3 = persistent.beginRun();
  persistent.supersedeActive();
  assert.equal(run3.isOwner(), false);
  assert.equal(run3.signal.aborted, true);
  run3.dispose();
  persistent.destroy();
});

test('symmetricEigen computes descending eigenvalues and orthonormal eigenvectors', () => {
  // Symmetric 2x2 matrix [[3, 1], [1, 3]] has eigenvalues 4 and 2.
  const pairs = symmetricEigen(new Float64Array([3, 1, 1, 3]), 2);
  assert.equal(pairs.length, 2);
  assert.ok(Math.abs(pairs[0].value - 4) < 1e-9);
  assert.ok(Math.abs(pairs[1].value - 2) < 1e-9);
  const dot = pairs[0].vector[0] * pairs[1].vector[0] + pairs[0].vector[1] * pairs[1].vector[1];
  assert.ok(Math.abs(dot) < 1e-9);
});
