import { createResultList, createExampleSelector, ProgressManager } from '@neurodesk/webapp-components/ui';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { registerAppAutomation } from '@neurodesk/webapp-components/automation';
import { createGenomicsRunController } from '@neurodesk/genomics-core/runner';
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from '@neurodesk/genomics-core/report';
import { bindCanvasHoverInspector, getCanvasHitRegions, watchThemeChange } from '@neurodesk/genomics-core/plots';
import { operationParametersSchema } from '@neurodesk/webapp-components/automation/parameters';
import { availableColumns, checkColumns, resolveSettings } from './columns.js';
import { installSettings, installOutputActions } from './actions.js';
import { downloadChart } from './export.js';
import { drawChart, format } from './charts.js';

const byId = id => document.getElementById(id);

export function tableToolbar(plot) {
  return {
    views: [
      { id: 'data', label: 'Input', active: true },
      { id: 'table', label: 'Results', disabled: true },
      { id: 'summary', label: 'Summary', disabled: true },
    ],
    viewsLabel: 'Table view',
    contrast: false, window: false, overlay: false, colormap: false, download: false,
    screenshot: plot, screenshotLabel: 'PNG', screenshotAriaLabel: 'Download plot as PNG',
  };
}

function updateFeatureCount() {
  const boxes = byId('features').querySelectorAll('input');
  const checked = Array.from(boxes).filter(box => box.checked).length;
  byId('featureCount').textContent = 'Numeric features (' + checked + ' of ' + boxes.length + ')';
}

function setControls({ columns, secondary = [] }, schema, selectors, parameters, resetOptions) {
  for (const [key, field] of Object.entries(schema)) {
    const element = byId(key);
    const value = parameters[key];
    if (key === 'features') {
      const available = columns.filter(column => column.numeric);
      element.replaceChildren(...available.map(({ name }) => {
        const label = document.createElement('label');
        label.className = 'nd-check';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = name;
        box.checked = value.includes(name);
        label.append(box, ' ' + name);
        return label;
      }));
      byId('featuresSection').hidden = !available.length;
      updateFeatureCount();
    } else if (field.type === 'string' && !field.enum && field.default === undefined) {
      const available = availableColumns(key, field, columns, secondary, selectors);
      element.replaceChildren(...available.map(({ name }) => new Option(name, name)));
      if (!available.length) element.add(new Option(columns.length ? 'No numeric columns' : 'Load a table', ''));
      element.disabled = !available.length;
      element.value = value ?? '';
    } else if (resetOptions || (columns.length && ['calculate', 'summary', 'colour'].includes(key))) {
      if (field.type === 'boolean') element.checked = value;
      else element.value = value;
    }
  }
}

function readControls(schema) {
  const params = {};
  for (const [key, field] of Object.entries(schema)) {
    const element = byId(key);
    if (key === 'features') params[key] = Array.from(element.querySelectorAll('input:checked'), box => box.value);
    else if (field.type === 'boolean') params[key] = element.checked;
    else if (element.type === 'number') params[key] = element.valueAsNumber;
    else params[key] = element.value;
  }
  return params;
}

function displayTable({ headers, rows, count = rows.length }) {
  const numericColumns = new Set();
  headers.forEach((_, index) => {
    if (rows.some(row => typeof row[index] === 'number')) numericColumns.add(index);
  });
  const preview = rows.length < count ? '<p>First ' + rows.length + ' of ' + count + ' rows</p>' : '';
  const cells = rows.map(row => row.map(value => typeof value === 'number' ? format(value) : value ?? '—'));
  return preview + renderDataTable(headers, cells, { numericColumns });
}

export function mountTableWorkspace({ contract, version, examples, workerUrl, tableLabel, toolbar, log, info, selectors = {} }) {
  const { app, title, operations: { analyze: { parameters: schema } } } = contract;
  const dataset = contract.operations.analyze.inputs.dataset;
  const optional = dataset.minimum === 0;
  const validator = operationParametersSchema(schema);
  const empty = { columns: [], secondary: [], headers: [], rows: [], files: [], count: 0, counts: [] };
  byId('viewer').prepend(toolbar);
  byId('viewer').append(log);
  byId('privacyBtn').onclick = () => info.open('Privacy', byId('privacyContent'));
  const input = byId('datasetInput');
  const runButton = byId('runButton');
  const report = byId('report');
  const progress = new ProgressManager();
  const runner = createGenomicsRunController({
    fileInput: input,
    createWorker: () => new Worker(workerUrl, { type: 'module' }),
  });
  const results = createResultList({
    element: byId('resultList'),
    onView: stage => show(stage),
    onDownload: (_, entry) => downloadFile(entry.file),
  });
  let source = optional ? empty : null;
  let outcome;
  const actions = installOutputActions({ exportChart: saveFigure });
  const shot = toolbar.control('screenshotViewer');
  const redraw = () => {
    const canvas = byId('chart');
    if (canvas && outcome?.plot) drawChart(canvas, outcome.plot);
  };
  const resize = new ResizeObserver(redraw);
  resize.observe(report);
  const stopWatching = watchThemeChange(redraw);

  function show(view) {
    toolbar.setActive(view);
    for (const tab of toolbar.querySelectorAll('[data-view]')) {
      tab.disabled = tab.dataset.view !== 'data' && !outcome;
    }
    if (shot) shot.hidden = view !== 'table' || !outcome?.plot;
    const shown = source && (source.files.length || view !== 'data');
    report.hidden = !shown;
    byId('emptyState').hidden = Boolean(shown);
    report.replaceChildren();
    report.scrollTop = 0;
    const caption = source?.files.map((file, i) => file.name + ' · ' + source.counts[i] + ' rows').join('  /  ') ?? '';
    byId('viewerInfo').textContent = caption;
    if (!shown) return;
    if (view === 'data') {
      report.innerHTML = displayTable(source);
    } else if (view === 'summary') {
      const pre = document.createElement('pre');
      pre.className = 'nd-sequence-block';
      pre.textContent = JSON.stringify(outcome.provenance, null, 2);
      report.append(pre);
    } else {
      const cards = Object.entries(outcome.stats).map(([label, value]) => ({ label, value: format(value) }));
      const chart = outcome.plot
        ? '<div class="nd-plot-canvas-box"><canvas class="nd-plot-canvas" id="chart" role="img" aria-label="' + escapeHtml(title + ' plot. Data in the following table.') + '"></canvas></div>'
        : '';
      const extra = outcome.details?.table;
      report.innerHTML = renderStatCards(cards) + chart +
        '<p class="nd-report-notes">' + escapeHtml(outcome.note) + '</p>' +
        (extra ? displayTable(extra) : '') +
        '<p class="nd-report-lead">' + escapeHtml(tableLabel) + '</p>' + displayTable(outcome);
      redraw();
      const canvas = byId('chart');
      if (canvas && getCanvasHitRegions(canvas)?.regions.length) {
        const targetEl = byId('viewerInfo');
        bindCanvasHoverInspector(canvas, { targetEl, getIdleText: () => caption });
        canvas.tabIndex = 0;
        let index = -1;
        canvas.addEventListener('keydown', event => {
          if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
          event.preventDefault();
          const points = getCanvasHitRegions(canvas).regions;
          index = (index + (event.key === 'ArrowRight' ? 1 : -1) + points.length) % points.length;
          targetEl.textContent = points[index].label;
        });
      }
    }
  }

  toolbar.addEventListener('nd-view-change', ({ detail }) => show(detail.value));
  toolbar.addEventListener('nd-screenshot', () => saveFigure('png'));

  async function saveFigure(format) {
    const active = outcome;
    try {
      const file = await downloadChart(app, active.plot, format);
      if (active === outcome) downloadFile(file);
    } catch (error) {
      if (active === outcome) progress.setError(error.message);
    }
  }

  function clearOutput() {
    actions.reset();
    outcome = null;
    results.render();
    byId('outputSection').open = false;
    show('data');
  }

  function clearInput() {
    source = optional ? empty : null;
    runButton.disabled = !optional;
    byId('fileInfo').hidden = true;
    byId('fileInfo').textContent = '';
    input.value = '';
    setControls(empty, schema, selectors, resolveSettings(empty, schema, selectors), false);
    clearOutput();
  }

  // All entry points share one owner. Neither a late worker nor an older
  // example fetch may publish results under a replacement file.
  async function task(message, signal, work) {
    const run = runner.beginRun(signal);
    progress.begin(message);
    runButton.disabled = true;
    try {
      run.signal.throwIfAborted();
      return await work(run);
    } catch (error) {
      if (run.isOwner()) {
        const cancelled = error.name === 'AbortError';
        const text = cancelled ? 'Cancelled' : error.message;
        progress.end(text, { success: false });
        if (!cancelled) progress.setError(text);
        log.log(text, cancelled ? 'info' : 'error');
      }
      throw error;
    } finally {
      run.dispose();
      if (run.isOwner()) runButton.disabled = !source;
    }
  }

  async function load(files, { signal, assertCurrent, requested } = {}) {
    clearInput();
    return task('Reading table…', signal, async run => {
      const selected = await files;
      run.signal.throwIfAborted();
      if (selected.length < dataset.minimum || selected.length > dataset.maximum) {
        throw new Error(dataset.description);
      }
      const preview = await run.executeWorker({ files: selected });
      run.signal.throwIfAborted();
      assertCurrent?.();
      const parameters = resolveSettings(preview, schema, selectors, requested);
      setControls(preview, schema, selectors, parameters, Boolean(requested));
      source = { ...preview, files: selected };
      runner.announceFiles(selected);
      byId('fileInfo').textContent = selected.map(file => file.name).join(' · ');
      byId('fileInfo').hidden = !selected.length;
      show('data');
      log.log('Read ' + preview.count + ' rows and ' + preview.headers.length + ' columns.');
      progress.reset('Ready');
      return parameters;
    });
  }

  function execute(parameters, signal) {
    clearOutput();
    return task('Analysing table…', signal, async run => {
      const { files } = source;
      const file = files[0] ?? { name: 'generated' };
      validate(parameters);
      const result = await run.executeWorker({ files, parameters, transfer: results.canOpen('CSV') }, {
        onProgress: ({ fraction, message }) => {
          if (message) progress.setText(message);
          progress.setProgress(fraction);
        },
      });
      run.signal.throwIfAborted();
      const provenance = buildProvenanceReport({
        app, version, inputName: file.name, parameters,
        summary: { inputRows: source.count, inputs: files.map((item, i) => ({ name: item.name, rows: source.counts[i] })), outputRows: result.count, ...result.stats, ...result.details },
        note: result.note,
      });
      const provisional = result.details?.converged === false;
      const stem = file.name.replace(/\.[^.]+$/, '').replace(/[\\/]/g, '_') + '_' + app +
        (provisional ? '_provisional' : '');
      const table = new File([result.csv], stem + '.csv', { type: 'text/csv' });
      const summary = new File([JSON.stringify(provenance, null, 2)], stem + '.json', { type: 'application/json' });
      outcome = { ...result, provenance };
      show('table');
      // Only downloads carry spreadsheet formula protection. Preserve the
      // original cell text when the receiving app parses this table.
      const handoffFile = result.transferCsv
        ? new File([result.transferCsv], table.name, { type: table.type })
        : table;
      const entries = {
        table: { description: tableLabel + ' (CSV)', file: table, handoffFile: result.count ? handoffFile : null },
        summary: { description: 'Summary (JSON)', file: summary },
      };
      if (result.converted) {
        const { blob, extension } = result.converted;
        const file = new File([blob], stem + '_converted.' + extension, { type: blob.type });
        entries.converted = { description: extension.toUpperCase(), file, viewable: false, handoffFile: null };
      }
      results.render(entries);
      results.setActive('table');
      actions.show(result);
      byId('outputSection').open = true;
      log.log('Created ' + table.name + ' and ' + summary.name);
      progress.end(provisional ? 'Iteration limit reached. Results are provisional.' : 'Analysis complete');
      const artifacts = Object.entries(entries).map(([role, entry]) => ({ role, file: entry.file }));
      return { artifacts, provenance };
    });
  }

  const picker = createExampleSelector({
    examples,
    footerStatus: true,
    onLoad: async (example, { signal, fetchFiles, assertCurrent, setMessage }) => {
      await load(fetchFiles(), { signal, assertCurrent, requested: example.automation?.parameters });
      setMessage('Ready', { inline: false });
    },
  });
  byId('exampleControl').append(picker);
  picker.addEventListener('nd-example-status', ({ detail }) => {
    if (detail.state === 'loading') progress.setText(detail.message);
    if (detail.state === 'error') progress.setError(detail.message);
  });
  byId('cancelButton').onclick = () => {
    picker.cancel();
    runner.cancelActive();
  };
  input.addEventListener('change', () => {
    const files = Array.from(input.files);
    if (files.length) {
      void load(files).catch(() => {});
    } else {
      runner.supersedeActive();
      clearInput();
      runner.announceFiles([]);
      progress.reset('Drag and drop files');
    }
  });
  function settingsChanged() {
    if (byId('features')) updateFeatureCount();
    if (!source) return;
    runner.supersedeActive();
    if (outcome) clearOutput();
    runButton.disabled = false;
    progress.reset('Ready');
  }
  byId('taskSection').addEventListener('input', event => {
    if (event.target.id === 'target' && byId('features')) {
      for (const box of byId('features').querySelectorAll('input')) {
        if (box.value === event.target.value) box.checked = false;
      }
    }
    settingsChanged();
  });
  for (const id of ['selectAll', 'clearAll']) {
    byId(id)?.addEventListener('click', () => {
      for (const box of byId('features').querySelectorAll('input')) box.checked = id === 'selectAll';
      settingsChanged();
    });
  }
  function validate(parameters) {
    const parsed = validator.safeParse(parameters);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error((schema[issue.path[0]]?.description ?? 'Settings') + ' ' + issue.message);
    }
    checkColumns(source ?? empty, schema, selectors, parameters);
  }

  installSettings({
    app, version, progress, read: () => readControls(schema), validate, current: () => source,
    restore: parameters => {
      setControls(source ?? empty, schema, selectors, parameters, true);
      settingsChanged();
    },
  });
  runButton.onclick = () => {
    for (const field of byId('taskSection').querySelectorAll('input')) {
      if (!field.reportValidity()) return;
    }
    void execute(readControls(schema)).catch(() => {});
  };
  registerAppAutomation({
    app,
    operations: {
      analyze: async ({ inputs, parameters, signal }) => {
        picker.reset();
        const resolved = await load(inputs.dataset ?? [], { signal, requested: parameters });
        signal.throwIfAborted();
        return execute(resolved, signal);
      },
    },
  });
  show('data');
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    picker.destroy();
    runner.abortActive();
    resize.disconnect();
    stopWatching();
  });
}
