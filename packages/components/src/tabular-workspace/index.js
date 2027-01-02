/**
 * Shared tabular/report workspace shell for catalogue apps (Data Science, OMOP, etc.).
 * Owns the shared imaging workspace chrome, viewer toolbar, lazy Zod validator loader,
 * persistent worker run controller, progress/error/cancel lifecycle, resize/theme chart
 * redraws, hover/keyboard plot inspection, example selector, and pagehide cleanup.
 */
import { mountImagingWorkspace } from '../core/mountImagingWorkspace.js';
import { createConsole } from '../elements/console.js';
import { createExampleSelector } from '../elements/example-selector.js';
import { createResultList } from '../elements/result-list.js';
import { createViewerToolbar } from '../elements/viewer-toolbar-base.js';
import { downloadFile } from '../file-io/download.js';
import { ProgressManager } from '../ui/ProgressManager.js';
import { createInfoDialog } from '../ui/renderInfoDialog.js';
import { bindCanvasHoverInspector, getCanvasHitRegions, watchThemeChange } from '../canvas/index.js';
import { createRunController } from '../runner/index.js';

const byId = (id) => document.getElementById(id);

export function createReportToolbar({ dataLabel = 'Input', viewsLabel = 'Table view', hasPlot = true } = {}) {
  return {
    views: [
      { id: 'data', label: dataLabel, active: true },
      { id: 'table', label: 'Results', disabled: true },
      { id: 'summary', label: 'Summary', disabled: true },
    ],
    viewsLabel,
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

/** Lazy Zod parameter validator loader so Zod stays out of the initial bundle chunk. */
export function createSchemaValidator(schema) {
  let validatorPromise;
  return function loadValidator() {
    validatorPromise ??= import('../automation/parameters.js').then(
      ({ operationParametersSchema }) => operationParametersSchema(schema),
      (error) => {
        validatorPromise = undefined;
        throw error;
      },
    );
    return validatorPromise;
  };
}

/**
 * Mount the shared report workspace chrome and wire common lifecycle primitives.
 * Callers may pass pre-built `toolbar`, `log`, `info`, or omit them (with `toolbarOptions`)
 * to have the shared shell mount `mountImagingWorkspace` + standard chrome automatically.
 */
export function createTabularWorkspaceShell({
  title,
  schema,
  examples,
  workerUrl,
  toolbar,
  toolbarOptions,
  log,
  info,
  onView,
  onScreenshot,
  onRedraw,
  onLoadExample,
  canRun,
  onDestroy,
}) {
  if (!document.querySelector('nd-imaging-workspace')) {
    mountImagingWorkspace({
      controls: '#controls',
      viewer: '#viewer',
      status: '#status',
      title,
      controlsContract: { privacy: '#privacyBtn' },
    });
  }

  const resolvedToolbar = toolbar ?? createViewerToolbar(createReportToolbar(toolbarOptions));
  const resolvedLog = log ?? createConsole({ id: 'technicalLog', resizable: true });
  const resolvedInfo = info ?? createInfoDialog();

  byId('viewer').prepend(resolvedToolbar);
  byId('viewer').append(resolvedLog);
  byId('privacyBtn').onclick = () => resolvedInfo.open('Privacy', byId('privacyContent'));

  const input = byId('datasetInput');
  const runButton = byId('runButton');
  const report = byId('report');
  const progress = new ProgressManager();
  const loadValidator = createSchemaValidator(schema);
  const runner = createRunController({
    fileInput: input,
    persistentWorker: true,
    createWorker: () => new Worker(workerUrl, { type: 'module' }),
  });
  const results = createResultList({
    element: byId('resultList'),
    onView: (stage) => onView?.(stage),
    onDownload: (_, entry) => downloadFile(entry.file),
  });

  const shot = resolvedToolbar.control('screenshotViewer');
  const redraw = () => onRedraw?.();
  const resize = new ResizeObserver(redraw);
  resize.observe(report);
  const stopWatching = watchThemeChange(redraw);

  let stopHover = null;

  function clearHover() {
    stopHover?.();
    stopHover = null;
  }

  function prepareView(view, { hasOutcome, hasPlot, shown, caption }) {
    resolvedToolbar.setActive(view);
    for (const tab of resolvedToolbar.querySelectorAll('[data-view]')) {
      tab.disabled = tab.dataset.view !== 'data' && !hasOutcome;
    }
    if (shot) shot.hidden = view !== 'table' || !hasPlot;
    report.hidden = !shown;
    byId('emptyState').hidden = Boolean(shown);
    clearHover();
    report.replaceChildren();
    report.scrollTop = 0;
    byId('viewerInfo').textContent = caption;
  }

  function renderSummary(provenance) {
    const pre = document.createElement('pre');
    pre.className = 'nd-sequence-block';
    pre.textContent = JSON.stringify(provenance, null, 2);
    report.append(pre);
  }

  function attachChartInspector(canvas, caption, { buildSteps } = {}) {
    const hit = canvas ? getCanvasHitRegions(canvas) : null;
    if (!canvas || !hit?.regions.length) return;
    const targetEl = byId('viewerInfo');
    stopHover = bindCanvasHoverInspector(canvas, { targetEl, getIdleText: () => caption });
    if (buildSteps) {
      if (!buildSteps(hit.regions)) return;
      canvas.tabIndex = 0;
      let index = -1;
      canvas.addEventListener('keydown', (event) => {
        if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        const current = getCanvasHitRegions(canvas)?.regions ?? [];
        const steps = buildSteps(current);
        if (!steps || !steps.count) return;
        event.preventDefault();
        const delta = event.key === 'ArrowRight' ? 1 : -1;
        let label = '';
        const attempts = Math.min(steps.count, 64);
        for (let i = 0; i < attempts; i += 1) {
          index = index < 0
            ? (delta > 0 ? 0 : steps.count - 1)
            : (index + delta + steps.count) % steps.count;
          label = steps.labelAt(index);
          if (label) break;
        }
        targetEl.textContent = label || caption;
      });
      canvas.addEventListener('blur', () => {
        targetEl.textContent = caption;
      });
      return;
    }
    canvas.tabIndex = 0;
    let idx = -1;
    canvas.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      event.preventDefault();
      const pts = getCanvasHitRegions(canvas)?.regions ?? [];
      if (!pts.length) return;
      idx = (idx + (event.key === 'ArrowRight' ? 1 : -1) + pts.length) % pts.length;
      targetEl.textContent = pts[idx].label;
    });
    canvas.addEventListener('blur', () => {
      targetEl.textContent = caption;
    });
  }

  // All entry points share one owner. Neither a late worker nor an older
  // example fetch may publish results under a replacement file.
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
        resolvedLog.log(text, cancelled ? 'info' : 'error');
      }
      throw error;
    } finally {
      run.dispose();
      if (run.isOwner()) runButton.disabled = !canRun();
    }
  }

  resolvedToolbar.addEventListener('nd-view-change', ({ detail }) => onView?.(detail.value));
  resolvedToolbar.addEventListener('nd-screenshot', () => onScreenshot?.());

  const picker = createExampleSelector({
    examples,
    footerStatus: true,
    onLoad: async (example, context) => {
      await onLoadExample(example, context);
      context.setMessage('Ready', { inline: false });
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

  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return;
    clearHover();
    picker.destroy();
    runner.destroy();
    resize.disconnect();
    stopWatching();
    onDestroy?.();
  });

  return {
    toolbar: resolvedToolbar,
    log: resolvedLog,
    info: resolvedInfo,
    input,
    runButton,
    report,
    progress,
    runner,
    results,
    picker,
    loadValidator,
    redraw,
    clearHover,
    prepareView,
    renderSummary,
    attachChartInspector,
    runTask,
  };
}
