import { createResultTransfers, createResultList, createExampleSelector, ProgressManager } from '@neurodesk/webapp-components/ui';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { registerAppAutomation } from '@neurodesk/webapp-components/automation';
import { createGenomicsRunController } from '@neurodesk/genomics-core/runner';
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from '@neurodesk/genomics-core/report';
import { canvasToPngBlob, watchThemeChange } from '@neurodesk/genomics-core/plots';
import { defaultsFor } from './table.js';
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

function setControls(columns, schema, parameters, resetOptions) {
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
      byId('featuresSection').hidden = !columns.length;
      updateFeatureCount();
    } else if (field.type === 'string' && !field.enum) {
      const available = columns.filter(column => key === 'group' || column.numeric);
      element.replaceChildren(...available.map(({ name }) => new Option(name, name)));
      if (!available.length) element.add(new Option(columns.length ? 'No numeric columns' : 'Load a table', ''));
      element.disabled = !available.length;
      element.value = value ?? '';
    } else if (resetOptions) {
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

export function mountTableWorkspace({ contract, version, examples, workerUrl, tableLabel, toolbar, log, info }) {
  const { app, title, operations: { analyze: { parameters: schema } } } = contract;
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
  let source;
  let outcome;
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
    report.hidden = !source;
    byId('emptyState').hidden = Boolean(source);
    report.replaceChildren();
    report.scrollTop = 0;
    byId('viewerInfo').textContent = source ? source.file.name + ' · ' + source.count + ' rows × ' + source.headers.length + ' columns' : '';
    if (!source) return;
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
    }
  }

  toolbar.addEventListener('nd-view-change', ({ detail }) => show(detail.value));
  toolbar.addEventListener('nd-screenshot', async () => {
    const active = outcome;
    try {
      const blob = await canvasToPngBlob(byId('chart'));
      if (active === outcome) downloadFile(new File([blob], app + '.png', { type: 'image/png' }));
    } catch (error) {
      if (active === outcome) progress.setError(error.message);
    }
  });

  const transfers = createResultTransfers(byId('resultList'), { app, title }, message => progress.setError(message));
  function clearOutput() {
    transfers.render();
    outcome = null;
    results.render();
    byId('outputSection').open = false;
    show('data');
  }

  function clearInput() {
    source = null;
    runButton.disabled = true;
    byId('fileInfo').hidden = true;
    byId('fileInfo').textContent = '';
    input.value = '';
    setControls([], schema, defaultsFor([], schema), false);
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
      if (selected.length !== 1) throw new Error('Choose one CSV or TSV table.');
      const [file] = selected;
      const preview = await run.executeWorker({ file });
      run.signal.throwIfAborted();
      assertCurrent?.();
      const parameters = defaultsFor(preview.columns, schema, requested);
      setControls(preview.columns, schema, parameters, Boolean(requested));
      source = { ...preview, file };
      runner.announceFiles([file]);
      byId('fileInfo').textContent = file.name;
      byId('fileInfo').hidden = false;
      show('data');
      log.log('Read ' + preview.count + ' rows and ' + preview.headers.length + ' columns.');
      progress.reset('Ready');
      return parameters;
    });
  }

  function execute(parameters, signal) {
    clearOutput();
    return task('Analysing table…', signal, async run => {
      const { file } = source;
      const result = await run.executeWorker({ file, parameters }, {
        onProgress: ({ fraction }) => progress.setProgress(fraction),
      });
      run.signal.throwIfAborted();
      const provenance = buildProvenanceReport({
        app, version, inputName: file.name, parameters,
        summary: { inputRows: source.count, outputRows: result.count, ...result.stats, ...result.details },
        note: result.note,
      });
      const provisional = result.details?.converged === false;
      const stem = file.name.replace(/\.[^.]+$/, '').replace(/[\\/]/g, '_') + '_' + app +
        (provisional ? '_provisional' : '');
      const table = new File([result.csv], stem + '.csv', { type: 'text/csv' });
      const summary = new File([JSON.stringify(provenance, null, 2)], stem + '.json', { type: 'application/json' });
      outcome = { ...result, provenance };
      show('table');
      results.render({
        table: { description: tableLabel + ' (CSV)', file: table },
        summary: { description: 'Summary (JSON)', file: summary },
      });
      if (app === 'table-cleaner' && result.headers.includes('subject') && result.headers.includes('visit')) {
        transfers.render([{ target: 'cohort-explorer', title: 'Cohort Explorer', files: [table] }]);
      }
      byId('outputSection').open = true;
      log.log('Created ' + table.name + ' and ' + summary.name);
      progress.end(provisional ? 'Iteration limit reached. Results are provisional.' : 'Analysis complete');
      return { artifacts: [{ role: 'table', file: table }, { role: 'summary', file: summary }], provenance };
    });
  }

  const picker = createExampleSelector({
    examples,
    onLoad: async (_, { signal, fetchFiles, assertCurrent, setMessage }) => {
      await load(fetchFiles(), { signal, assertCurrent });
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
  byId('taskSection').addEventListener('input', settingsChanged);
  for (const id of ['selectAll', 'clearAll']) {
    byId(id)?.addEventListener('click', () => {
      for (const box of byId('features').querySelectorAll('input')) box.checked = id === 'selectAll';
      settingsChanged();
    });
  }
  runButton.onclick = () => void execute(readControls(schema)).catch(() => {});
  registerAppAutomation({
    app,
    operations: {
      analyze: async ({ inputs, parameters, signal }) => {
        picker.reset();
        const resolved = await load(inputs.dataset, { signal, requested: parameters });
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
