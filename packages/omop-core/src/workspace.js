import { createExampleSelector, createResultList, ProgressManager } from '@neurodesk/webapp-components/ui';
import { downloadFile } from '@neurodesk/webapp-components/file-io/download';
import { registerAppAutomation } from '@neurodesk/webapp-components/automation';
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from '@neurodesk/genomics-core/report';
import { bindCanvasHoverInspector, getCanvasHitRegions, watchThemeChange } from '@neurodesk/genomics-core/plots';
import { drawOmopChart, exportChartPng } from './charts.js';
import { formatNumber, formatOmopTableCell, isSuppressedCount } from './privacy.js';

const RESEARCH_DISCLAIMER = 'For research use only; not validated for clinical diagnosis.';
const byId = id => document.getElementById(id);

export function omopToolbar(hasPlot = true) {
  return {
    views: [
      { id: 'data', label: 'Tables', active: true },
      { id: 'table', label: 'Results', disabled: true },
      { id: 'summary', label: 'Summary', disabled: true },
    ],
    viewsLabel: 'OMOP view',
    contrast: false,
    window: false,
    overlay: false,
    colormap: false,
    download: false,
    screenshot: hasPlot,
    screenshotLabel: 'PNG',
    screenshotAriaLabel: 'Download plot as PNG',
  };
}

/**
 * Persistent-worker run controller for OMOP workspaces.
 * Preserves monotonic run ownership and clean cancellation while keeping the parsed
 * OMOP bundle alive inside the worker across parameter re-runs.
 */
function createOmopRunController({ createWorker, fileInput }) {
  let activeRunId = 0;
  let activeAbort = null;
  let worker = null;
  let workerHasBundle = false;
  let inFlight = false;

  function resetWorker() {
    if (worker) {
      worker.terminate();
      worker = null;
    }
    workerHasBundle = false;
    inFlight = false;
  }

  function cancelActive() {
    if (inFlight) resetWorker();
    if (activeAbort) {
      const controller = activeAbort;
      activeAbort = null;
      controller.abort();
    }
  }

  function supersedeActive() {
    activeRunId += 1;
    cancelActive();
  }

  function announceFiles(files) {
    if (!fileInput || typeof CustomEvent !== 'function') return;
    fileInput.dispatchEvent(new CustomEvent('nd-files', {
      detail: { files: Array.isArray(files) ? files : files ? [files] : [] },
      bubbles: true,
    }));
  }

  function beginRun(externalSignal) {
    supersedeActive();
    const runId = activeRunId;
    const localAbort = new AbortController();
    activeAbort = localAbort;
    const { signal } = localAbort;

    const onExternalAbort = () => {
      if (activeRunId === runId) cancelActive();
    };
    if (externalSignal) {
      if (externalSignal.aborted) cancelActive();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const isOwner = () => runId === activeRunId;
    const isActive = () => runId === activeRunId && !signal.aborted;

    function executeWorker(payload, { onProgress, cachesBundle = false } = {}) {
      if (!isActive()) {
        return Promise.reject(new DOMException('Cancelled', 'AbortError'));
      }
      return new Promise((resolve, reject) => {
        if (!worker) {
          worker = createWorker();
          workerHasBundle = false;
        }
        const currentWorker = worker;
        inFlight = true;

        const detach = () => {
          signal.removeEventListener('abort', handleAbort);
          if (currentWorker) {
            currentWorker.onmessage = null;
            currentWorker.onerror = null;
          }
          inFlight = false;
        };

        const handleAbort = () => {
          detach();
          if (worker === currentWorker) resetWorker();
          reject(new DOMException('Cancelled', 'AbortError'));
        };
        signal.addEventListener('abort', handleAbort, { once: true });

        currentWorker.onmessage = event => {
          const msg = event.data ?? {};
          if (msg.id !== undefined && msg.id !== runId) return;
          if (!isActive()) {
            detach();
            if (worker === currentWorker) resetWorker();
            return;
          }
          if (msg.type === 'progress') {
            onProgress?.(msg);
            return;
          }
          if (msg.type === 'done') {
            detach();
            if (cachesBundle) workerHasBundle = true;
            resolve(msg.result);
            return;
          }
          if (msg.type === 'error') {
            detach();
            if (payload.action === 'load') resetWorker();
            reject(new Error(msg.message || 'Worker error'));
          }
        };

        currentWorker.onerror = event => {
          detach();
          if (worker === currentWorker) resetWorker();
          reject(new Error(event.message || 'Worker crashed'));
        };

        currentWorker.postMessage({ ...payload, id: runId });
      });
    }

    function dispose() {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      if (activeAbort === localAbort) activeAbort = null;
    }

    return { runId, signal, isOwner, isActive, executeWorker, dispose };
  }

  return {
    get hasCachedBundle() {
      return Boolean(worker && workerHasBundle);
    },
    beginRun,
    cancelActive,
    supersedeActive,
    resetWorker,
    announceFiles,
  };
}

function displayTable({ headers, rows, count = rows.length }) {
  const numericColumns = new Set();
  const fractionalColumns = new Set();
  headers.forEach((_, idx) => {
    if (rows.some(r => typeof r[idx] === 'number')) numericColumns.add(idx);
    if (rows.some(r => typeof r[idx] === 'number' && Number.isFinite(r[idx]) && !Number.isInteger(r[idx]))) {
      fractionalColumns.add(idx);
    }
  });
  const preview = rows.length < count
    ? `<p class="nd-report-notes">Showing first ${rows.length} of ${count.toLocaleString('en-US')} rows. Download CSV for full output.</p>`
    : '';
  const cells = rows.map(row => row.map((v, idx) => formatOmopTableCell(v, headers[idx], { fixedDecimals: fractionalColumns.has(idx) })));
  return preview + renderDataTable(headers, cells, { numericColumns });
}

function buildPreviewCaption(source) {
  if (!source) return '';
  const fileList = source.files.map(f => f.name).join(' · ');
  if (source.captionSummary) return `${fileList} · ${source.captionSummary}`;
  const showCdm = source.showCdmVersion !== false && Boolean(source.cdmVersion) && source.cdmVersion !== 'v5.x (unverified)';
  const tableCount = source.tableNames?.length ?? 0;
  const jsonCount = source.jsonArtifacts?.length ?? 0;
  const parts = [fileList];
  if (tableCount > 0) parts.push(`${tableCount} table(s)`);
  if (jsonCount > 0) {
    parts.push(tableCount > 0 ? `${jsonCount} JSON artifact${jsonCount === 1 ? '' : 's'}` : `${jsonCount} artifact(s)`);
  }
  if (showCdm) parts.push(source.cdmVersion);
  else if (source.inputFormat) parts.push(source.inputFormat);
  return parts.join(' · ');
}

function buildPreviewCards(source) {
  if (Array.isArray(source.previewCards) && source.previewCards.length) {
    return source.previewCards.map(({ label, value }) => ({
      label,
      value: typeof value === 'number' ? formatNumber(value) : String(value ?? '—'),
    }));
  }
  const showCdm = source.showCdmVersion !== false && Boolean(source.cdmVersion) && source.cdmVersion !== 'v5.x (unverified)';
  const tableCount = source.tableNames?.length ?? 0;
  const jsonCount = source.jsonArtifacts?.length ?? 0;
  const cards = [];
  if (showCdm) {
    cards.push({ label: 'CDM Version', value: source.cdmVersion });
  } else {
    cards.push({ label: 'Input Format', value: source.inputFormat ?? (tableCount > 0 ? 'CSV / Tabular' : 'JSON') });
  }
  if (tableCount === 0 && jsonCount > 0) {
    cards.push({ label: 'Files / Artifacts', value: String(jsonCount) });
  } else {
    cards.push({ label: 'Tables', value: String(tableCount) });
    if (jsonCount > 0) {
      cards.push({ label: 'JSON Artifacts', value: String(jsonCount) });
    }
  }
  cards.push({
    label: tableCount === 0 && jsonCount > 0 ? 'Total Records' : 'Total Rows',
    value: formatNumber(source.totalRows),
  });
  return cards;
}

function readControlValues(schema) {
  const params = {};
  for (const [key, field] of Object.entries(schema ?? {})) {
    const el = byId(key);
    if (!el) continue;
    if (field.type === 'boolean') params[key] = Boolean(el.checked);
    else if (field.type === 'number' || field.type === 'integer') {
      params[key] = el.value === '' ? field.default : Number(el.value);
    } else {
      params[key] = el.value;
    }
  }
  return params;
}

function getActionableWarnings(warnings) {
  if (!Array.isArray(warnings)) return [];
  return warnings.filter(w => typeof w === 'string' && w.trim() && !w.startsWith('Non-standard tables loaded:'));
}

function renderWarningsBanner(warnings) {
  const list = getActionableWarnings(warnings);
  if (!list.length) return '';
  return list.map(w => `<p class="nd-message warning" role="status">${escapeHtml(w)}</p>`).join('');
}

function writeControlValues(schema, values = {}, { applyDefaults = true } = {}) {
  for (const [key, field] of Object.entries(schema ?? {})) {
    const el = byId(key);
    if (!el) continue;
    const hasRequested = Object.hasOwn(values, key) && values[key] !== undefined;
    if (!hasRequested && !applyDefaults) continue;
    const val = hasRequested ? values[key] : field.default;
    if (val === undefined) continue;
    if (field.type === 'boolean') el.checked = Boolean(val);
    else el.value = String(val);
  }
}

function restorePreservedSelects(schema, previousValues) {
  for (const [key, field] of Object.entries(schema ?? {})) {
    const el = byId(key);
    if (!el || el.tagName !== 'SELECT') continue;
    const options = Array.from(el.options);
    const prev = previousValues[key];
    const prevStr = prev !== undefined && prev !== null ? String(prev) : null;
    if (prevStr !== null && options.some(opt => opt.value === prevStr)) {
      el.value = prevStr;
    } else if (!options.some(opt => opt.value === el.value)) {
      const defStr = field.default !== undefined ? String(field.default) : '';
      if (options.some(opt => opt.value === defStr)) el.value = defStr;
      else if (options.length) el.selectedIndex = 0;
    }
  }
}

/**
 * Mount a standard OMOP catalogue workspace using only shared @neurodesk/webapp-components
 * controls, imaging-workspace.css vocabulary, and WebMCP automation contracts.
 */
export function mountOmopWorkspace({
  contract,
  version,
  examples,
  workerUrl,
  tableLabel = 'Results',
  toolbar,
  log,
  info,
  onPreviewLoaded = null,
  extraArtifacts = null,
  redactParameters = [],
}) {
  const { app, title } = contract;
  const op = contract.operations[contract.defaultOperation];
  const schema = op.parameters ?? {};
  let validatorPromise;
  // Zod is large and only validation needs it, so it loads on first use.
  function loadValidator() {
    validatorPromise ??= import('@neurodesk/webapp-components/automation/parameters').then(
      ({ operationParametersSchema }) => operationParametersSchema(schema),
      error => {
        validatorPromise = undefined;
        throw error;
      },
    );
    return validatorPromise;
  }

  byId('viewer').prepend(toolbar);
  byId('viewer').append(log);
  byId('privacyBtn').onclick = () => info.open('Privacy', byId('privacyContent'));

  const input = byId('datasetInput');
  const runButton = byId('runButton');
  const report = byId('report');
  const progress = new ProgressManager();
  const runner = createOmopRunController({
    fileInput: input,
    createWorker: () => new Worker(workerUrl, { type: 'module' }),
  });

  let source = null;
  let outcome = null;

  const results = createResultList({
    element: byId('resultList'),
    onView: stage => show(stage),
    onDownload: (_, entry) => downloadFile(entry.file),
  });

  const shot = toolbar.control('screenshotViewer');
  const redraw = () => {
    const canvas = byId('chart');
    if (canvas && outcome?.plot) drawOmopChart(canvas, outcome.plot);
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
    const shown = Boolean(source);
    report.hidden = !shown;
    byId('emptyState').hidden = shown;
    report.replaceChildren();
    report.scrollTop = 0;

    const caption = buildPreviewCaption(source);
    byId('viewerInfo').textContent = caption;
    if (!shown) return;

    if (view === 'data') {
      report.innerHTML = renderWarningsBanner(source.warnings)
        + renderStatCards(buildPreviewCards(source))
        + displayTable(source);
      return;
    }

    if (view === 'summary') {
      const pre = document.createElement('pre');
      pre.className = 'nd-sequence-block';
      pre.textContent = JSON.stringify(outcome.provenance, null, 2);
      report.append(pre);
      return;
    }

    const cards = Object.entries(outcome.stats ?? {}).map(([label, value]) => ({
      label,
      value: typeof value === 'number' ? formatNumber(value) : String(value ?? '—'),
    }));
    const chartHtml = outcome.plot
      ? `<div class="nd-plot-canvas-box"><canvas class="nd-plot-canvas" id="chart" role="img" aria-label="${escapeHtml(`${title} plot. Data in the following table.`)}"></canvas></div>`
      : '';
    const extraTable = outcome.details?.table ? displayTable(outcome.details.table) : '';
    const sqlHtml = outcome.sql
      ? `<details class="nd-sidebar-section"><summary class="nd-section-title">Reproducible DuckDB SQL</summary><pre class="nd-sequence-block">${escapeHtml(outcome.sql)}</pre></details>`
      : '';

    report.innerHTML = renderWarningsBanner(source.warnings)
      + renderStatCards(cards)
      + chartHtml
      + `<p class="nd-report-notes">${escapeHtml(outcome.note ?? '')}</p>`
      + extraTable
      + sqlHtml
      + `<p class="nd-report-lead">${escapeHtml(outcome.tableLabel ?? tableLabel)}</p>`
      + displayTable(outcome);

    redraw();
    const canvas = byId('chart');
    if (canvas && getCanvasHitRegions(canvas)?.regions.length) {
      const targetEl = byId('viewerInfo');
      bindCanvasHoverInspector(canvas, { targetEl, getIdleText: () => caption });
      canvas.tabIndex = 0;
      let idx = -1;
      canvas.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        const pts = getCanvasHitRegions(canvas).regions;
        idx = (idx + (event.key === 'ArrowRight' ? 1 : -1) + pts.length) % pts.length;
        targetEl.textContent = pts[idx].label;
      });
    }
  }

  toolbar.addEventListener('nd-view-change', ({ detail }) => show(detail.value));
  toolbar.addEventListener('nd-screenshot', async () => {
    const canvas = byId('chart');
    if (!canvas || !outcome?.plot) return;
    try {
      const file = await exportChartPng(canvas, app);
      downloadFile(file);
    } catch (error) {
      progress.setError(error.message);
    }
  });

  function clearOutput() {
    outcome = null;
    results.render();
    byId('outputSection').open = false;
    show('data');
  }

  function clearInput() {
    runner.resetWorker();
    source = null;
    runButton.disabled = true;
    byId('fileInfo').hidden = true;
    byId('fileInfo').textContent = '';
    input.value = '';
    clearOutput();
  }

  async function runTask(message, signal, work) {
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

  async function load(files, { signal, assertCurrent, requested, applyDefaults = false } = {}) {
    clearInput();
    return runTask('Reading OMOP files…', signal, async run => {
      const selected = await files;
      run.signal.throwIfAborted();
      if (!selected.length) throw new Error('Select at least one OMOP file or ZIP archive.');
      const preview = await run.executeWorker({ action: 'load', files: selected }, {
        cachesBundle: true,
        onProgress: ({ fraction, message }) => {
          if (message) progress.setText(message);
          if (Number.isFinite(fraction)) progress.setProgress(fraction);
        },
      });
      run.signal.throwIfAborted();
      assertCurrent?.();
      source = { ...preview, files: selected };
      runner.announceFiles(selected);
      const multiSummary = preview.tableNames.length > 0
        ? `${preview.tableNames.length} OMOP tables`
        : `${preview.jsonArtifacts?.length || selected.length} artifacts`;
      const label = selected.length === 1
        ? selected[0].name
        : `${selected.length} files (${multiSummary})`;
      byId('fileInfo').textContent = label;
      byId('fileInfo').hidden = false;
      const previousValues = applyDefaults ? null : readControlValues(schema);
      onPreviewLoaded?.(preview);
      if (!applyDefaults && previousValues) {
        restorePreservedSelects(schema, previousValues);
      }
      writeControlValues(schema, requested ?? {}, { applyDefaults });
      show('data');
      void loadValidator().catch(() => {});
      const summaryText = preview.captionSummary
        ?? `${preview.tableNames.length} table(s)${preview.jsonArtifacts?.length ? `, ${preview.jsonArtifacts.length} artifact(s)` : ''}, ${preview.totalRows} total rows (${preview.showCdmVersion === false ? (preview.inputFormat ?? 'tabular') : preview.cdmVersion})`;
      log.log(`Loaded ${summaryText}.`);
      const allWarnings = Array.isArray(preview.warnings) ? preview.warnings : [];
      const actionableWarnings = getActionableWarnings(allWarnings);
      for (const w of allWarnings) {
        const isActionable = actionableWarnings.includes(w);
        log.log(isActionable ? `Warning: ${w}` : w, isActionable ? 'warning' : 'info');
      }
      progress.reset(
        actionableWarnings.length
          ? `Ready (${actionableWarnings.length} warning${actionableWarnings.length === 1 ? '' : 's'})`
          : 'Ready',
      );
      return readControlValues(schema);
    });
  }

  function execute(parameters, signal) {
    clearOutput();
    return runTask('Analysing OMOP data…', signal, async run => {
      const validator = await loadValidator();
      run.signal.throwIfAborted();
      const { files } = source;
      const parsed = validator.safeParse(parameters);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new Error(`${issue.path[0] ?? 'Settings'}: ${issue.message}`);
      }
      const payload = runner.hasCachedBundle
        ? { action: 'analyze', parameters: parsed.data }
        : { action: 'analyze', files, parameters: parsed.data };
      const result = await run.executeWorker(payload, {
        cachesBundle: true,
        onProgress: ({ fraction, message }) => {
          if (message) progress.setText(message);
          if (Number.isFinite(fraction)) progress.setProgress(fraction);
        },
      });
      run.signal.throwIfAborted();

      const primaryName = files[0]?.name ?? 'omop';
      const stem = `${primaryName.replace(/\.[^.]+$/, '').replace(/[\\/]/g, '_')}_${app}`;
      const provenanceParameters = { ...parsed.data };
      for (const key of redactParameters) {
        if (key in provenanceParameters && provenanceParameters[key]) {
          provenanceParameters[key] = '[redacted]';
        }
      }
      const activeMinCell = Math.max(0, Number(parsed.data?.minCellCount ?? 0));
      const safeOutputRows = result.provenanceOutputRows !== undefined
        ? result.provenanceOutputRows
        : (activeMinCell > 0 && isSuppressedCount(result.count, activeMinCell)
            ? `<${activeMinCell}`
            : result.count);
      const provenance = {
        ...buildProvenanceReport({
          app,
          version,
          inputName: primaryName,
          parameters: provenanceParameters,
          summary: {
            cdmVersion: source.cdmVersion,
            inputTables: source.tableNames.length,
            outputRows: safeOutputRows,
            ...result.stats,
          },
          note: result.note,
        }),
        ...(source.warnings?.length ? { warnings: source.warnings } : {}),
        disclaimer: RESEARCH_DISCLAIMER,
      };

      const tableFile = new File([result.csv], `${stem}.csv`, { type: 'text/csv' });
      const handoffFile = result.transferCsv === null
        ? null
        : (result.transferCsv
            ? new File([result.transferCsv], tableFile.name, { type: tableFile.type })
            : tableFile);
      const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: 'application/json' });

      const disableHandoff = result.transferCsv === null;
      const resolvedTableLabel = result.tableLabel ?? tableLabel;
      const entries = {
        table: { description: `${resolvedTableLabel} (CSV)`, file: tableFile, handoffFile: !disableHandoff && result.count ? handoffFile : null },
        summary: { description: 'Summary (JSON)', file: summaryFile, ...(disableHandoff ? { handoffFile: null } : {}) },
      };
      if (extraArtifacts) {
        Object.assign(entries, extraArtifacts({ result, stem }));
      }

      let handoffGuard = null;
      const stripNextApps = () => {
        byId('resultList')?.querySelectorAll('.nd-next-apps').forEach(el => el.remove());
      };
      outcome = { ...result, provenance };
      show('table');
      results.render(entries);
      if (disableHandoff) {
        stripNextApps();
        const rl = byId('resultList');
        if (rl && typeof MutationObserver !== 'undefined') {
          if (rl._ndHandoffGuard) rl._ndHandoffGuard.disconnect();
          handoffGuard = new MutationObserver(stripNextApps);
          handoffGuard.observe(rl, { childList: true, subtree: true });
          rl._ndHandoffGuard = handoffGuard;
        }
      } else {
        const rl = byId('resultList');
        if (rl?._ndHandoffGuard) {
          rl._ndHandoffGuard.disconnect();
          rl._ndHandoffGuard = null;
        }
      }
      results.setActive('table');
      byId('outputSection').open = true;
      log.log(`Created ${Object.values(entries).map(e => e.file.name).join(', ')}.`);
      const actionableWarnings = getActionableWarnings(source.warnings);
      progress.end(
        actionableWarnings.length
          ? `Analysis complete (${actionableWarnings.length} warning${actionableWarnings.length === 1 ? '' : 's'})`
          : 'Analysis complete',
      );

      const artifacts = Object.entries(entries).map(([key, entry]) => ({ role: entry.role ?? key, file: entry.file }));
      return { artifacts, provenance };
    });
  }

  const picker = createExampleSelector({
    examples,
    footerStatus: true,
    onLoad: async (example, { signal, fetchFiles, assertCurrent, setMessage }) => {
      await load(fetchFiles(), {
        signal,
        assertCurrent,
        requested: example.automation?.parameters,
        applyDefaults: true,
      });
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
    const files = Array.from(input.files ?? []);
    if (files.length) {
      void load(files).catch(() => {});
    } else {
      runner.supersedeActive();
      clearInput();
      runner.announceFiles([]);
      progress.reset('Drag and drop files');
    }
  });

  byId('taskSection')?.addEventListener('input', () => {
    if (!source) return;
    runner.supersedeActive();
    runButton.disabled = false;
    progress.reset(outcome ? 'Parameters changed — click Run to update' : 'Ready');
  });

  runButton.onclick = () => {
    for (const field of byId('taskSection').querySelectorAll('input, select')) {
      if (!field.reportValidity()) return;
    }
    void execute(readControlValues(schema)).catch(() => {});
  };

  registerAppAutomation({
    app,
    operations: {
      [contract.defaultOperation]: async ({ inputs, parameters, signal }) => {
        picker.reset();
        const resolved = await load(inputs.dataset ?? [], {
          signal,
          requested: parameters,
          applyDefaults: true,
        });
        signal.throwIfAborted();
        return execute({ ...resolved, ...(parameters ?? {}) }, signal);
      },
    },
  });

  writeControlValues(schema);
  show('data');
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    picker.destroy();
    runner.supersedeActive();
    runner.resetWorker();
    resize.disconnect();
    stopWatching();
  });
}
