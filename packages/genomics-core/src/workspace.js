import {
  ProgressManager,
  bindInfoTooltips,
  createExampleSelector,
  createResultList,
} from '@neurodesk/webapp-components/ui';
import { downloadFile } from '@neurodesk/webapp-components/file-io/download';
import { sendHandoff as defaultSendHandoff } from '@neurodesk/webapp-components/handoff';
import { registerAppAutomation as defaultRegisterAppAutomation } from '@neurodesk/webapp-components/automation';
import {
  bindCanvasHoverInspector as defaultBindCanvasHoverInspector,
  canvasToPngBlob as defaultCanvasToPngBlob,
  clearCanvas,
  readGenomicsPalette,
  watchThemeChange as defaultWatchThemeChange,
} from './plots.js';
import { createInputPreviewController } from './preview.js';
import { buildProvenanceReport } from './report.js';
import { createGenomicsRunController, createHandoffActions } from './runner.js';

/** Build the canonical contrast-free viewer toolbar options for genomics apps. */
export function genomicsToolbar(views, viewsLabel) {
  return {
    views,
    viewsLabel,
    contrast: false,
    window: false,
    overlay: false,
    colormap: false,
    download: false,
    screenshot: false,
  };
}

/** Build the canonical dual-channel resizable console options for genomics apps. */
export function genomicsConsole(id = 'technicalLog') {
  return {
    id,
    resizable: true,
    channels: [
      { id: 'analysis', label: 'Analysis' },
      { id: 'technical', label: 'Technical' },
    ],
  };
}

/** Format byte sizes into human-readable B / KB / MB strings. */
export function formatByteSize(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Normalize and validate parameter specs against optional overrides and DOM controls.
 * Supports integer/number (clamped, strict, positiveOrNull, fallbackOutOfRange),
 * enum (default or strict), boolean, string (optional trim), and custom parse hooks.
 */
export function normalizeWorkspaceParams(paramSpecs, raw = {}, $, validateParams) {
  const out = {};
  for (const [key, spec] of Object.entries(paramSpecs ?? {})) {
    const el = spec.id ? $(spec.id) : null;
    const hasRaw = Object.hasOwn(raw, key) && raw[key] !== undefined;
    let rawVal;
    if (hasRaw) {
      rawVal = raw[key];
    } else if (el) {
      rawVal = spec.type === 'boolean' ? el.checked : el.value;
    } else {
      rawVal = spec.default;
    }

    if (typeof spec.parse === 'function') {
      out[key] = spec.parse(rawVal, { el, raw, $ });
      continue;
    }

    if (spec.type === 'boolean') {
      out[key] = Boolean(rawVal);
    } else if (spec.type === 'integer' || spec.type === 'number') {
      const num = Number(rawVal);
      if (spec.positiveOrNull) {
        out[key] = Number.isFinite(num) && num > 0
          ? (spec.type === 'integer' ? Math.round(num) : num)
          : null;
      } else if (spec.strict) {
        const belowMin = spec.min !== undefined && (spec.minExclusive ? num <= spec.min : num < spec.min);
        const aboveMax = spec.max !== undefined && num > spec.max;
        if (!Number.isFinite(num) || belowMin || aboveMax) {
          throw new Error(spec.error || `Invalid value for ${key}.`);
        }
        out[key] = spec.type === 'integer' ? Math.round(num) : num;
      } else {
        const validBase = Number.isFinite(num)
          && (spec.positiveOnly ? num > 0 : true)
          && (spec.fallbackOutOfRange
            ? (spec.min === undefined || (spec.minExclusive ? num > spec.min : num >= spec.min))
              && (spec.max === undefined || num <= spec.max)
            : true);
        if (!validBase) {
          out[key] = spec.default;
        } else {
          let clamped = num;
          if (spec.min !== undefined) clamped = Math.max(spec.min, clamped);
          if (spec.max !== undefined) clamped = Math.min(spec.max, clamped);
          out[key] = spec.type === 'integer' ? Math.round(clamped) : clamped;
        }
      }
    } else if (spec.type === 'enum') {
      const str = spec.lowercase ? String(rawVal ?? '').toLowerCase() : String(rawVal ?? '');
      if (spec.strict) {
        if (!spec.values.includes(str)) {
          throw new Error(spec.error || `Unsupported ${key} "${str}".`);
        }
        out[key] = str;
      } else {
        out[key] = spec.values.includes(str) ? str : spec.default;
      }
    } else {
      const str = String(rawVal ?? '');
      out[key] = spec.trim ? str.trim() : str;
    }
  }
  if (typeof validateParams === 'function') {
    validateParams(out, raw);
  }
  return out;
}

/** Write normalized parameter values back into their bound DOM controls. */
export function syncWorkspaceParamsToDom(paramSpecs, values, $) {
  for (const [key, spec] of Object.entries(paramSpecs ?? {})) {
    if (!spec.id || !Object.hasOwn(values, key)) continue;
    const el = $(spec.id);
    if (!el) continue;
    const val = values[key];
    if (spec.type === 'boolean') {
      el.checked = Boolean(val);
    } else if (val === null || val === undefined) {
      el.value = spec.emptyValue ?? '';
    } else {
      el.value = String(val);
    }
  }
}

/** Apply example automation parameters (or declared example defaults) to DOM controls. */
export function applyExampleParamsToDom(paramSpecs, example, $) {
  const exParams = example?.automation?.parameters ?? {};
  for (const [key, spec] of Object.entries(paramSpecs ?? {})) {
    if (!spec.id) continue;
    const hasExampleDefault = Object.hasOwn(spec, 'exampleDefault') || spec.exampleDefaultFromControl;
    if (!hasExampleDefault) continue;
    const el = $(spec.id);
    if (!el) continue;
    const hasVal = Object.hasOwn(exParams, key) && exParams[key] !== undefined;
    if (spec.type === 'boolean') {
      el.checked = hasVal ? Boolean(exParams[key]) : Boolean(spec.exampleDefault);
    } else if (hasVal) {
      el.value = String(exParams[key]);
    } else if (spec.exampleDefaultFromControl) {
      el.value = el.defaultValue ?? '';
    } else {
      el.value = String(spec.exampleDefault ?? '');
    }
  }
}

function defaultFileInfoText(files) {
  return files.length
    ? files.map((f) => `${f.name} (${f.size.toLocaleString()} B)`).join(' · ')
    : '';
}

function defaultStemFromSpec(stemSpec, inputs, result) {
  if (typeof stemSpec === 'function') return stemSpec(inputs, result);
  const name = inputs.file?.name || inputs.files?.[0]?.name || '';
  const fallback = stemSpec?.fallback || 'output';
  if (!name) return fallback;
  if (stemSpec?.strip) return name.replace(stemSpec.strip, '') || fallback;
  return name.replace(/\.[^.]+$/, '') || fallback;
}

/**
 * Mount a complete genomics catalogue workspace around `createGenomicsRunController`,
 * shared input/preview/plot/report/export/handoff lifecycles, and WebMCP automation.
 */
export function mountGenomicsWorkspace({
  app,
  title,
  version,
  workspace,
  toolbar,
  log,
  info,
  examples,
  workerUrl,
  operation = 'analyze',
  defaultView,
  reportView = 'report',
  inputs: inputsCfg = {},
  params: paramSpecs = {},
  validateParams,
  preview: previewCfg,
  hoverInspector = false,
  redrawOn = [],
  handoff = null,
  beginMessage,
  buildWorkerPayload,
  onProgress,
  onResult,
  plotExport = false,
  buildOutputs,
  drawPlot,
  renderReport,
  renderPreviewCanvas,
  onBeforeRender,
  onRenderEmpty,
  onPreviewUpdate,
  onViewChange,
  onInputsChanged,
  onRunStart,
  onAfterParams,
  onCommitted,
  onRunError,
  onRunFinally,
  viewerInfo,
  viewerInfoEmpty,
  stem: stemSpec,
  rerenderAfterCommit = false,
  // Injectable dependencies for unit tests
  document: doc = globalThis.document,
  window: win = globalThis.window,
  createWorker,
  canvasToPngBlob = defaultCanvasToPngBlob,
  sendHandoff = defaultSendHandoff,
  registerAppAutomation = defaultRegisterAppAutomation,
  watchThemeChange = defaultWatchThemeChange,
  bindCanvasHoverInspector = defaultBindCanvasHoverInspector,
  ResizeObserverCtor = globalThis.ResizeObserver,
}) {
  const $ = (id) => doc.getElementById(id);

  const viewerEl = $('viewer');
  viewerEl.prepend(toolbar);
  viewerEl.append(log);

  const progress = new ProgressManager({
    barElement: $('progress'),
    textElement: $('statusText'),
    elapsedElement: $('elapsed'),
    cancelElement: $('cancelButton'),
  });
  bindInfoTooltips(doc);

  const aboutBtn = $('aboutBtn');
  if (aboutBtn) aboutBtn.onclick = () => info.open(`About ${title}`, $('aboutContent'));
  const privacyBtn = $('privacyBtn');
  if (privacyBtn) privacyBtn.onclick = () => info.open('Privacy', $('privacyContent'));

  const multiple = Boolean(inputsCfg.multiple);
  const secondaryCfg = inputsCfg.secondary
    ? {
        role: inputsCfg.secondary.role ?? (inputsCfg.secondary.inputId === 'metadataInput' ? 'metadata' : 'mask'),
        required: Boolean(inputsCfg.secondary.required),
        label: inputsCfg.secondary.label ?? 'Companion',
        ...inputsCfg.secondary,
      }
    : null;
  const missingPrimaryError = inputsCfg.missingPrimaryError || 'Load an input file first.';
  const missingSecondaryError = inputsCfg.missingSecondaryError || `Load a ${secondaryCfg?.label?.toLowerCase() || 'companion'} file first.`;

  const initialView = defaultView
    || toolbar.querySelector?.('[data-view][aria-pressed="true"], [data-view].active')?.dataset?.view
    || 'plot';

  let primaryFiles = [];
  let secondaryFile = null;
  let secondaryFromExample = false;
  const exampleSecondaryFiles = new WeakSet();
  let currentRun = null;
  let activeView = initialView;
  let isCapturingPlot = false;
  let destroyed = false;

  function status(message, isError = false, channel = 'technical') {
    const el = $('statusText');
    if (el) {
      el.textContent = message;
      el.classList.toggle('error', isError);
    }
    if (message) log.log(message, isError ? 'error' : 'info', channel);
  }

  function getInputs() {
    return {
      file: primaryFiles[0] ?? null,
      files: [...primaryFiles],
      secondary: secondaryFile,
    };
  }

  function hasRequiredInputs() {
    if (!primaryFiles.length) return false;
    if (secondaryCfg?.required && !secondaryFile) return false;
    return true;
  }

  const workerFactory = createWorker ?? (() => new Worker(workerUrl, { type: 'module' }));
  const runner = createGenomicsRunController({
    createWorker: workerFactory,
    fileInput: $('datasetInput'),
    onStatus: (msg) => status(msg, false, 'technical'),
    onLog: (msg, level) => log.log(msg, level, 'analysis'),
  });

  const preview = createInputPreviewController({
    onUpdate: (pv) => {
      if (onPreviewUpdate) {
        onPreviewUpdate(pv, ctx);
      }
      if (!currentRun) renderActiveView();
    },
  });

  function computeEmptyViewerInfo() {
    const current = getInputs();
    if (typeof viewerInfoEmpty === 'function') {
      return viewerInfoEmpty(current, ctx);
    }
    const primary = multiple
      ? (current.files.length ? current.files.map((f) => f.name).join(', ') : '')
      : (current.file ? current.file.name : '');
    let secondary = '';
    if (secondaryCfg) {
      secondary = current.secondary ? `${secondaryCfg.label}: ${current.secondary.name}` : '';
    } else if (!multiple && current.file) {
      secondary = `${current.file.size.toLocaleString()} bytes`;
    }
    return { primary, secondary };
  }

  function computeIdleSecondary() {
    if (currentRun?.result) {
      return viewerInfo(currentRun.result, ctx).secondary;
    }
    const emptyInfo = computeEmptyViewerInfo();
    if (preview.hasPreview()) {
      const pv = preview.getState();
      return pv.secondaryText || emptyInfo.secondary;
    }
    return emptyInfo.secondary;
  }

  function renderActiveView() {
    const canvas = $('canvas');
    const reportEl = $('report');
    const emptyEl = $('emptyState');
    const hasRun = Boolean(currentRun);

    onBeforeRender?.({ hasRun, currentRun, activeView, ctx });

    if (!hasRun) {
      const emptyInfo = computeEmptyViewerInfo();
      const pv = preview.getState();
      const hasPreview = preview.hasPreview();
      emptyEl.hidden = hasPreview;

      if (hasPreview) {
        const palette = readGenomicsPalette(doc);
        const renderedCanvas = typeof renderPreviewCanvas === 'function'
          ? Boolean(renderPreviewCanvas({
              canvas,
              preview: pv,
              activeView,
              palette,
              inputs: getInputs(),
              ctx,
            }))
          : false;
        if (renderedCanvas) {
          canvas.hidden = false;
          reportEl.hidden = true;
        } else {
          canvas.hidden = true;
          reportEl.hidden = false;
          reportEl.innerHTML = pv.html;
        }
        $('viewerPrimary').textContent = pv.primaryText || emptyInfo.primary;
        $('viewerSecondary').textContent = pv.secondaryText || emptyInfo.secondary;
        return;
      }

      canvas.hidden = false;
      reportEl.hidden = true;
      clearCanvas(canvas, { palette: readGenomicsPalette(doc) });
      onRenderEmpty?.(ctx);
      $('viewerPrimary').textContent = emptyInfo.primary;
      $('viewerSecondary').textContent = emptyInfo.secondary;
      return;
    }

    emptyEl.hidden = true;
    const { result, params: runParams } = currentRun;
    const palette = readGenomicsPalette(doc);
    const showReport = activeView === reportView;
    canvas.hidden = showReport;
    reportEl.hidden = !showReport;

    if (showReport) {
      reportEl.innerHTML = renderReport(result, ctx);
    } else {
      drawPlot({
        canvas,
        result,
        activeView,
        palette,
        params: runParams,
        isCapturingPlot,
        ctx,
      });
    }

    const infoText = viewerInfo(result, ctx);
    $('viewerPrimary').textContent = infoText.primary;
    $('viewerSecondary').textContent = infoText.secondary;
  }

  const stopHover = hoverInspector
    ? bindCanvasHoverInspector($('canvas'), {
        targetEl: $('viewerSecondary'),
        getIdleText: computeIdleSecondary,
      })
    : null;

  const results = createResultList({
    element: $('resultList'),
    onView: (stage) => {
      const view = currentRun?.files?.[stage]?.view;
      if (!view) return;
      activeView = view;
      toolbar.setActive(activeView);
      renderActiveView();
    },
    onDownload: (_stage, entry) => downloadFile(entry.file),
  });

  const handoffActions = Array.isArray(handoff) && handoff.length
    ? createHandoffActions({
        container: $('handoffActions'),
        source: { app, title },
        sendHandoff,
        progress,
        onStatus: status,
        runButton: $('runButton'),
        isAnalysisRunning: () => runner.isRunning,
        actions: handoff.map((action) => ({
          target: action.target,
          targetTitle: action.targetTitle,
          label: typeof action.label === 'function' ? () => action.label(ctx) : action.label,
          getFiles: () => action.getFiles(ctx),
        })),
      })
    : null;

  const onToolbarViewChange = ({ detail }) => {
    activeView = detail.value;
    onViewChange?.(activeView, ctx);
    renderActiveView();
  };
  toolbar.addEventListener('nd-view-change', onToolbarViewChange);

  function updateInputUi() {
    const fileInfoEl = $('fileInfo');
    if (fileInfoEl) {
      const text = typeof inputsCfg.formatFileInfo === 'function'
        ? inputsCfg.formatFileInfo(primaryFiles, secondaryFile)
        : defaultFileInfoText(primaryFiles);
      fileInfoEl.textContent = text;
      fileInfoEl.hidden = !text;
    }
    if (secondaryCfg?.infoId) {
      const secInfoEl = $(secondaryCfg.infoId);
      if (secInfoEl) {
        const text = secondaryFile
          ? (typeof secondaryCfg.formatInfo === 'function'
              ? secondaryCfg.formatInfo(secondaryFile)
              : `${secondaryFile.name} (${secondaryFile.size.toLocaleString()} B)`)
          : '';
        secInfoEl.textContent = text;
        secInfoEl.hidden = !secondaryFile;
      }
    }
    $('runButton').disabled = !hasRequiredInputs();
  }

  function announceSecondary(file, { restoreWithUndo = false } = {}) {
    if (!secondaryCfg?.inputId) return;
    const el = $(secondaryCfg.inputId);
    if (!el || typeof CustomEvent !== 'function') return;
    const detail = { files: file ? [file] : [] };
    if (restoreWithUndo) detail.restoreWithUndo = true;
    el.dispatchEvent(new CustomEvent('nd-files', { detail, bubbles: true }));
  }

  function refreshPreview() {
    const current = getInputs();
    if (!current.files.length && !current.secondary) {
      preview.clear();
      renderActiveView();
      return;
    }
    if (!previewCfg) {
      renderActiveView();
      return;
    }
    const rawOpts = typeof previewCfg === 'function' ? previewCfg(current, ctx) : previewCfg;
    if (!rawOpts) {
      preview.clear();
      renderActiveView();
      return;
    }
    const missingNote = typeof rawOpts.missingNote === 'function'
      ? rawOpts.missingNote(current, ctx)
      : (rawOpts.missingNote ?? '');
    const extraCards = typeof rawOpts.extraCards === 'function'
      ? rawOpts.extraCards(current, ctx)
      : rawOpts.extraCards;
    void preview.load(current.files, {
      ...rawOpts,
      secondaryFiles: rawOpts.secondaryFiles ?? (current.secondary ? [current.secondary] : []),
      missingNote,
      ...(extraCards !== undefined ? { extraCards } : {}),
    });
  }

  function setInputs(
    nextPrimary,
    nextSecondary = null,
    {
      announcePrimary = true,
      announceSecondary: shouldAnnounceSecondary = false,
      restoreSecondaryWithUndo = false,
      fromExample = false,
    } = {},
  ) {
    runner.supersedeActive();
    const list = Array.isArray(nextPrimary)
      ? nextPrimary.filter(Boolean)
      : (nextPrimary ? [nextPrimary] : []);
    primaryFiles = multiple ? list : list.slice(0, 1);
    secondaryFile = nextSecondary ?? null;

    if (fromExample && secondaryFile) exampleSecondaryFiles.add(secondaryFile);
    secondaryFromExample = Boolean(secondaryFile && (fromExample || exampleSecondaryFiles.has(secondaryFile)));

    currentRun = null;
    handoffActions?.cancel();
    results.render();
    handoffActions?.render();
    $('outputSection').open = false;

    onInputsChanged?.(getInputs(), ctx);
    updateInputUi();
    progress.reset(hasRequiredInputs() ? 'Ready' : 'Drag and drop files');
    refreshPreview();

    if (announcePrimary) {
      if (secondaryCfg && !secondaryCfg.inputId) {
        runner.announceFiles([...primaryFiles, ...(secondaryFile ? [secondaryFile] : [])]);
      } else {
        runner.announceFiles(primaryFiles);
      }
    }
    if (shouldAnnounceSecondary) {
      announceSecondary(secondaryFile, { restoreWithUndo: restoreSecondaryWithUndo });
    }
  }

  function normalizeParams(overrideParams = {}) {
    return normalizeWorkspaceParams(paramSpecs, overrideParams, $, validateParams);
  }

  function defaultInputName(runInputs) {
    const prim = runInputs.files.map((f) => f.name).join(', ');
    return runInputs.secondary ? `${prim}, ${runInputs.secondary.name}` : prim;
  }

  async function runAnalysis(externalSignal, overrideParams) {
    if (!primaryFiles.length) throw new Error(missingPrimaryError);
    if (secondaryCfg?.required && !secondaryFile) throw new Error(missingSecondaryError);

    const runInputs = getInputs();
    const run = runner.beginRun(externalSignal);
    const previewWasLoading = preview.getState().status === 'loading';
    preview.cancel();
    handoffActions?.setBusy(true);
    $('runButton').disabled = true;
    const start = performance.now();

    onRunStart?.({ run, inputs: runInputs, ctx });
    const startMsg = typeof beginMessage === 'function'
      ? beginMessage(runInputs)
      : `Analyzing ${runInputs.file?.name || `${runInputs.files.length} file(s)`}…`;
    progress.begin(startMsg);

    try {
      const params = normalizeParams(overrideParams);
      onAfterParams?.({ run, params, inputs: runInputs, ctx });

      const payload = buildWorkerPayload(runInputs, params, ctx);
      const result = await run.executeWorker(payload, {
        onProgress: (msg) => {
          if (!run.isActive()) return;
          if (typeof onProgress === 'function') {
            onProgress(msg, { progress, statusText: $('statusText'), ctx });
          } else if (typeof msg.fraction === 'number' || msg.message) {
            progress.setProgress(msg.fraction ?? 0.5, msg.message);
          }
        },
      });
      if (!run.isActive()) throw new DOMException('Cancelled', 'AbortError');

      const stem = defaultStemFromSpec(stemSpec, runInputs, result);
      const onResultOut = onResult?.({ result, params, inputs: runInputs, stem, ctx }) || {};

      let plotFile = null;
      if (plotExport !== false) {
        const exportSpec = typeof plotExport === 'function'
          ? plotExport({ result, params, inputs: runInputs, stem, ctx })
          : plotExport;
        const captureView = onResultOut.initialView ?? exportSpec?.view ?? initialView;
        activeView = captureView;
        toolbar.setActive(activeView);
        currentRun = { result, params, inputs: runInputs, files: {} };
        isCapturingPlot = true;
        try {
          renderActiveView();
        } finally {
          isCapturingPlot = false;
        }
        const pngBlob = await canvasToPngBlob($('canvas'));
        if (!run.isActive()) throw new DOMException('Cancelled', 'AbortError');
        const plotFileName = typeof exportSpec?.fileName === 'function'
          ? exportSpec.fileName({ result, params, inputs: runInputs, stem })
          : (exportSpec?.fileName || `${stem}_plot.png`);
        plotFile = new File([pngBlob], plotFileName, { type: 'image/png' });
      }

      const elapsedSec = ((performance.now() - start) / 1000).toFixed(2);
      const makeProvenance = ({ inputName, parameters = params, summary = {}, note } = {}) => buildProvenanceReport({
        app,
        version,
        inputName: inputName ?? defaultInputName(runInputs),
        parameters,
        summary,
        ...(note !== undefined ? { note } : {}),
      });

      const built = buildOutputs({
        result,
        params,
        inputs: runInputs,
        stem,
        plotFile,
        plotView: activeView,
        makeProvenance,
        elapsedSec,
        ctx,
      });

      currentRun = {
        result,
        params,
        inputs: runInputs,
        provenance: built.provenance,
        files: built.files,
      };
      if (plotExport === false) {
        activeView = onResultOut.initialView ?? initialView;
        toolbar.setActive(activeView);
        renderActiveView();
      } else if (rerenderAfterCommit) {
        renderActiveView();
      }

      results.render(currentRun.files);
      handoffActions?.render();
      $('outputSection').open = true;
      onCommitted?.({ run, currentRun, params, inputs: runInputs, ctx });

      if (built.logWarnings !== false && result.warnings?.length) {
        for (const w of result.warnings) {
          log.log(built.prefixWarnings ? `Notice: ${w}` : w, 'warn', 'analysis');
        }
      }
      log.log(built.logMessage ?? built.doneMessage, 'info', 'analysis');
      progress.end(built.doneMessage);
      status(built.doneMessage, false, 'technical');

      const artifacts = Object.entries(built.files).map(([role, entry]) => ({ role, file: entry.file }));
      return { artifacts, provenance: built.provenance };
    } catch (error) {
      if (run.isOwner()) {
        onRunError?.({ run, error, ctx });
        currentRun = null;
        results.render();
        handoffActions?.render();
        $('outputSection').open = false;
        if (error?.name !== 'AbortError') {
          preview.suppress();
        } else if (previewWasLoading) {
          void preview.reload();
        }
        renderActiveView();
        progress.reset(hasRequiredInputs() ? 'Ready' : 'Drag and drop files');
        if (error?.name !== 'AbortError') status(error?.message || String(error), true, 'analysis');
        else status('Cancelled', false, 'technical');
      }
      throw error;
    } finally {
      run.dispose();
      const isOwner = run.isOwner();
      onRunFinally?.({ run, isOwner, ctx });
      if (isOwner) {
        handoffActions?.setBusy(false);
        $('runButton').disabled = !hasRequiredInputs();
      }
    }
  }

  function resolveExampleFiles(files, example) {
    if (typeof inputsCfg.classifyExample === 'function') {
      return inputsCfg.classifyExample(files, example);
    }
    if (secondaryCfg && !secondaryCfg.inputId && typeof inputsCfg.classifyDrop === 'function') {
      return inputsCfg.classifyDrop(files, { file: null, files: [], secondary: null }, { fromExample: true });
    }
    if (secondaryCfg) {
      const manifestFiles = Array.isArray(example?.files) ? example.files : [];
      let primary;
      let sec = null;
      if (manifestFiles.length === files.length && manifestFiles.some((f) => f?.role)) {
        primary = files.filter((_, i) => manifestFiles[i]?.role === 'dataset');
        sec = files.find((_, i) => manifestFiles[i]?.role === secondaryCfg.role) ?? null;
        if (!primary.length && files.length) primary = [files[0]];
        if (!sec && files.length >= 2 && secondaryCfg.required) sec = files[files.length - 1];
      } else {
        primary = [files[0]];
        sec = files[1] ?? null;
      }
      if (secondaryCfg.required && !sec) {
        throw new Error(inputsCfg.missingExamplePairError || `Example requires both dataset and ${secondaryCfg.label.toLowerCase()} files.`);
      }
      return { primary: multiple ? primary : primary.slice(0, 1), secondary: sec };
    }
    return { primary: multiple ? files : [files[0]], secondary: null };
  }

  const exampleControl = createExampleSelector({
    examples,
    footerStatus: true,
    onStatus: (message, error) => status(message, error, 'technical'),
    onLoad: runner.exampleLoader({
      progress,
      runButton: $('runButton'),
      hasInput: hasRequiredInputs,
      applyFiles(files, example) {
        const resolved = resolveExampleFiles(files, example);
        applyExampleParamsToDom(paramSpecs, example, $);
        setInputs(resolved.primary, resolved.secondary ?? null, {
          announcePrimary: true,
          announceSecondary: Boolean(secondaryCfg?.inputId),
          fromExample: true,
        });
      },
    }),
  }, doc);
  $('exampleControl').append(exampleControl);

  const cancelBtn = $('cancelButton');
  if (cancelBtn) {
    cancelBtn.onclick = () => {
      exampleControl.cancel();
      handoffActions?.cancel({ resetProgress: true });
      runner.cancelActive();
    };
  }

  const datasetInput = $('datasetInput');
  const onDatasetChange = (event) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (!files.length) return;
    exampleControl.cancel();

    try {
      if (typeof inputsCfg.classifyDrop === 'function') {
        const classified = inputsCfg.classifyDrop(files, getInputs(), { fromAutomation: false });
        if (classified) {
          setInputs(classified.primary, classified.secondary ?? null, {
            announcePrimary: classified.announcePrimary ?? true,
            announceSecondary: classified.announceSecondary ?? Boolean(secondaryCfg?.inputId),
            restoreSecondaryWithUndo: classified.restoreSecondaryWithUndo ?? false,
            fromExample: false,
          });
          if (classified.statusMessage) {
            status(classified.statusMessage, false, 'technical');
          } else {
            const label = primaryFiles.length === 1 ? primaryFiles[0].name : `${primaryFiles.length} file(s)`;
            status(`Loaded ${label}`, false, 'technical');
          }
          return;
        }
      }

      if (secondaryCfg?.inputId) {
        const clearExampleSec = secondaryFromExample;
        const keepSec = clearExampleSec ? null : secondaryFile;
        setInputs(multiple ? files : [files[0]], keepSec, {
          announcePrimary: true,
          announceSecondary: clearExampleSec,
          restoreSecondaryWithUndo: clearExampleSec,
        });
        const label = multiple ? files.map((f) => f.name).join(', ') : files[0].name;
        status(inputsCfg.primaryLoadMessage ? inputsCfg.primaryLoadMessage(files) : `Loaded ${label}`, false, 'technical');
        return;
      }

      setInputs(multiple ? files : [files[0]], null, { announcePrimary: true });
      const label = multiple ? `${files.length} file(s)` : files[0].name;
      status(inputsCfg.primaryLoadMessage ? inputsCfg.primaryLoadMessage(files) : `Loaded ${label}`, false, 'technical');
    } catch (err) {
      status(err?.message || String(err), true, 'analysis');
    }
  };

  const onDatasetReplace = () => {
    exampleControl.cancel();
    if (secondaryCfg?.inputId) {
      const clearExampleSec = secondaryFromExample;
      const keepSec = clearExampleSec ? null : secondaryFile;
      setInputs([], keepSec, {
        announcePrimary: false,
        announceSecondary: clearExampleSec,
        restoreSecondaryWithUndo: clearExampleSec,
      });
    } else {
      preview.clear();
      setInputs([], null, { announcePrimary: false });
    }
  };

  datasetInput.addEventListener('change', onDatasetChange);
  datasetInput.addEventListener('nd-replace', onDatasetReplace);

  let secondaryInput = null;
  let onSecondaryChange = null;
  let onSecondaryReplace = null;
  if (secondaryCfg?.inputId) {
    secondaryInput = $(secondaryCfg.inputId);
    if (secondaryInput) {
      onSecondaryChange = (event) => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = '';
        if (!files.length) return;
        exampleControl.cancel();
        setInputs(primaryFiles, files[0], {
          announcePrimary: false,
          announceSecondary: true,
          fromExample: false,
        });
        const msg = typeof secondaryCfg.attachMessage === 'function'
          ? secondaryCfg.attachMessage(files[0])
          : `Loaded ${secondaryCfg.label.toLowerCase()} ${files[0].name}`;
        status(msg, false, 'technical');
      };
      onSecondaryReplace = () => {
        exampleControl.cancel();
        setInputs(primaryFiles, null, { announcePrimary: false, announceSecondary: false });
      };
      secondaryInput.addEventListener('change', onSecondaryChange);
      secondaryInput.addEventListener('nd-replace', onSecondaryReplace);
    }
  }

  const redrawBindings = [];
  for (const item of redrawOn) {
    const id = typeof item === 'string' ? item : item.id;
    const events = typeof item === 'string' ? ['change'] : (item.events ?? ['change']);
    const el = $(id);
    if (!el) continue;
    const handler = () => renderActiveView();
    for (const evt of events) {
      el.addEventListener(evt, handler);
      redrawBindings.push([el, evt, handler]);
    }
  }

  const onRunClick = () => {
    void runAnalysis().catch(() => {});
  };
  $('runButton').addEventListener('click', onRunClick);

  const stopThemeWatch = watchThemeChange(() => renderActiveView(), doc);
  const resizeObserver = typeof ResizeObserverCtor === 'function'
    ? new ResizeObserverCtor(() => renderActiveView())
    : null;
  resizeObserver?.observe(viewerEl);

  registerAppAutomation({
    app,
    operations: {
      [operation]: async ({ inputs: autoInputs, parameters, signal }) => {
        const ds = autoInputs?.dataset ?? [];
        if (!ds.length) throw new Error(missingPrimaryError);
        const sec = secondaryCfg?.inputId ? (autoInputs?.[secondaryCfg.role]?.[0] ?? null) : null;
        if (secondaryCfg?.required && !sec) throw new Error(missingSecondaryError);

        const normalized = normalizeParams(parameters ?? {});
        syncWorkspaceParamsToDom(paramSpecs, normalized, $);

        if (secondaryCfg && !secondaryCfg.inputId && typeof inputsCfg.classifyDrop === 'function') {
          const classified = inputsCfg.classifyDrop(ds, { file: null, files: [], secondary: null }, { fromAutomation: true });
          setInputs(classified.primary, classified.secondary ?? null, {
            announcePrimary: true,
            announceSecondary: false,
          });
        } else {
          setInputs(multiple ? ds : [ds[0]], sec, {
            announcePrimary: true,
            announceSecondary: Boolean(secondaryCfg?.inputId),
          });
        }
        return runAnalysis(signal, normalized);
      },
    },
    reset: () => {
      exampleControl.cancel();
      setInputs([], null, {
        announcePrimary: true,
        announceSecondary: Boolean(secondaryCfg?.inputId),
      });
    },
  });

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    preview.cancel();
    exampleControl.destroy();
    handoffActions?.destroy();
    runner.supersedeActive();
    stopHover?.();
    stopThemeWatch();
    resizeObserver?.disconnect();
    toolbar.removeEventListener('nd-view-change', onToolbarViewChange);
    datasetInput.removeEventListener('change', onDatasetChange);
    datasetInput.removeEventListener('nd-replace', onDatasetReplace);
    if (secondaryInput && onSecondaryChange) {
      secondaryInput.removeEventListener('change', onSecondaryChange);
      secondaryInput.removeEventListener('nd-replace', onSecondaryReplace);
    }
    for (const [el, evt, handler] of redrawBindings) {
      el.removeEventListener(evt, handler);
    }
    $('runButton')?.removeEventListener('click', onRunClick);
    win?.removeEventListener?.('pagehide', onPageHide);
  }

  function onPageHide(event) {
    preview.cancel();
    exampleControl.cancel();
    handoffActions?.onPageHide(event);
    if (event?.persisted) {
      runner.cancelActive();
    } else {
      destroy();
    }
  }
  win?.addEventListener?.('pagehide', onPageHide);

  const ctx = {
    $,
    workspace,
    toolbar,
    log,
    info,
    progress,
    runner,
    preview,
    results,
    handoffActions,
    exampleControl,
    status,
    getInputs,
    getCurrentRun: () => currentRun,
    setCurrentRun: (next) => { currentRun = next; },
    getActiveView: () => activeView,
    setActiveView: (view, { syncToolbar = true, render = true } = {}) => {
      activeView = view;
      if (syncToolbar) toolbar.setActive(activeView);
      if (render) renderActiveView();
    },
    renderActiveView,
    runAnalysis,
    setInputs,
    updateRunOutputs: (files, provenance) => {
      if (!currentRun) return;
      currentRun.files = files;
      if (provenance !== undefined) currentRun.provenance = provenance;
      results.render(currentRun.files);
      handoffActions?.render();
    },
    refreshPreview,
    normalizeParams,
    destroy,
  };

  return Object.freeze(ctx);
}
