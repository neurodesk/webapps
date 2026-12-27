import { createExampleSelector, bindSectionDisclosures } from '@neurodesk/webapp-components/ui';
bindSectionDisclosures(document);

/**
 * MuscleMap - Browser-based whole-body muscle segmentation
 *
 * Main application class. Orchestrates controllers, viewer, and inference.
 */

import './label-codec.js';
import { MuscleMapInputSet } from './controllers/MuscleMapInputSet.js';
import { MuscleMapDicomInput } from './controllers/MuscleMapDicomInput.js';
import { MuscleMapViewer } from './controllers/MuscleMapViewer.js';
import { MuscleMapPipeline } from './controllers/MuscleMapPipeline.js';
import { ConsoleOutput, bindWindowControls } from '@neurodesk/webapp-components/ui';
import { ProgressManager } from '@neurodesk/webapp-components/ui';
import { ModalManager } from '@neurodesk/webapp-components/ui';
import { createMaskEditor } from '@neurodesk/webapp-components/elements/mask-editor';
import { createNiftiFromVolume, downloadBlob } from '@neurodesk/webapp-components/file-io';
import { MuscleLegend } from './modules/ui/MuscleLegend.js';
import { MuscleMapMetricsPanel } from './modules/ui/MuscleMapMetricsPanel.js';
import { FallbackNiftiPreview } from './modules/fallback-nifti-preview.js';
import * as Config from './app/config.js';
import { registerMuscleMapAutomation } from './automation.js';
import { generateNiivueColormap, getLabelName, getLabelColor, getMuscleLabels, getLabelsForModel, getLabelsForLabelSpace } from './app/labels.js';
import { editableLabelNames, editedSegmentation, findEditTarget } from './app/segmentation-edit.js';
import { applyExampleStatus, cancelActiveOperation } from './app/example-status.js';

export class MuscleMapApp {
  static VIEWER_UNAVAILABLE_GUIDANCE =
    'Image preview unavailable: WebGL2 could not initialize. You can still load images, run segmentation, and download results. '
    + 'To restore the interactive 3D viewer, enable hardware acceleration in your browser (Chrome: Settings > System; details at chrome://gpu), then reload.';

  constructor() {
    // NiiVue
    this.nv = new niivue.Niivue({
      ...Config.VIEWER_CONFIG,
      onLocationChange: (data) => {
        this._lastLocationData = data;
        this.updateViewerInfo(data);
      }
    });

    // UI modules
    // Shared ConsoleOutput themed to reproduce MuscleMap's exact `console-*` DOM + semantic
    // level colouring (warning:/error:/…failed) and plain console.log mirroring.
    this.console = new ConsoleOutput({
      outputElementId: 'consoleOutput',
      lineClass: 'console-line',
      timeClass: 'console-time',
      messageClass: 'console-message',
      separator: ' ',
      levelOn: 'message',
      levelClass: (level) => (level === 'info' ? '' : level),
      deriveLevel: (text) => {
        const n = String(text).trim().toLowerCase();
        if (n.startsWith('warning:')) return 'warning';
        if (n.startsWith('error:') || n.includes('failed')) return 'error';
        return 'info';
      },
      mirror: (text) => console.log(text),
    });
    this.progress = new ProgressManager({
      ...Config.PROGRESS_CONFIG,
      progressBarId: 'progress',
      statusTextId: 'statusText',
      elapsedId: 'elapsed',
      cancelId: 'cancelButton'
    });
    this.muscleLegend = new MuscleLegend('muscleLegend');
    this.metricsSummary = new MuscleMapMetricsPanel('metricsSummary');

    // State
    this.inputFile = null;
    this.currentResultTab = 'input';
    this.currentModelName = Config.MODELS[0].name;
    this.currentLabelSpaceId = Config.MODELS[0].labelSpaceId;
    this.segmentationResults = [];
    this.uploadedDerivedFiles = new Map();
    this.activeSegmentationId = null;
    this._pendingMetrics = null;
    this._metricsSourceId = null;
    this._detectedLabels = null;
    this._lastDetectedLabelIndices = [];
    this._imfUserMode = null;
    this._lastImfAvailability = { hasAnatomical: false, hasDixon: false };
    this._overlaySliderValue = 0.5;
    this._inputVisible = true;
    this._segmentationVisible = true;
    this._lastLocationData = null;
    this._suppressIntermediateResults = false;
    this._activeWorkerTask = null;
    this._workerBusy = false;
    this._inferenceOpCounter = 0;
    this._activeInferenceOpId = null;
    this._exampleLoading = false;
    this.viewerAvailable = false;
    this.viewerUnavailableReason = '';
    this.fallbackPreview = new FallbackNiftiPreview({
      canvasId: 'fallbackCanvas2d',
      messageId: 'viewerUnavailableMessage',
      updateOutput: (msg) => this.updateOutput(msg)
    });

    this.init();
  }

  async init() {
    // Version display
    const versionEl = document.getElementById('appVersion');
    if (versionEl) versionEl.textContent = `v${Config.VERSION}`;
    const aboutVersionEl = document.getElementById('aboutAppVersion');
    if (aboutVersionEl) aboutVersionEl.textContent = `v${Config.VERSION}`;
    const modelSelect = document.getElementById('modelSelect');
    if (modelSelect) {
      modelSelect.innerHTML = '';
      for (const model of Config.MODELS) {
        const suffix = model.legacy ? ' — legacy' : '';
        modelSelect.appendChild(new Option(
          `${model.label} (${model.numClasses - 1} structures, v${model.modelVersion}${suffix})`,
          model.labelSpaceId
        ));
      }
      modelSelect.value = Config.MODELS[0].labelSpaceId;
      modelSelect.addEventListener('change', () => {
        this.updateAboutModel();
        const selectedModel = this.getSelectedModelConfig();
        const overlapSelect = document.getElementById('overlapSelect');
        if (overlapSelect) overlapSelect.value = String(selectedModel.preprocessing.overlapDefault);
      });
    }
    this.updateAboutModel();
    const overlapSelect = document.getElementById('overlapSelect');
    if (overlapSelect) overlapSelect.value = String(Config.MODELS[0].preprocessing.overlapDefault);

    // Controllers
    this.dicomController = new MuscleMapDicomInput({
      updateOutput: (msg) => this.updateOutput(msg),
      onConversionComplete: (files) => {
        this._imfUserMode = null;
        this.fileIOController.setFiles(files);
      }
    });

    this.fileIOController = new MuscleMapInputSet({
      updateOutput: (msg) => this.updateOutput(msg),
      onFileLoaded: (file) => (this.inputReady = this.onFileLoaded(file)),
      onViewFile: (file) => this.onFileLoaded(file),
      onFilesChanged: () => this.onFilesChanged(),
      onDicomFiles: (files) => this.dicomController.convertFiles(files),
      getDefaultLabelSpaceId: () => this.getSelectedModelConfig().labelSpaceId,
      labelSpaces: Config.MODEL_RELEASES.map(model => ({
        id: model.labelSpaceId,
        label: model.label,
        modelVersion: model.modelVersion,
        status: model.status,
        supportsOpenRecon: globalThis.MuscleMapLabelCodec
          .createLabelCodec(model.labelSpace)
          .supportsEncoding('openrecon-int12')
      }))
    });

    this.viewerController = new MuscleMapViewer({
      nv: this.nv,
      updateOutput: (msg) => this.updateOutput(msg)
    });

    this.maskEditor = createMaskEditor(this.maskEditorOptions());
    this.maskEditor.addEventListener('nd-mask-edit-end', () => this.syncEditButtons(true));
    this.maskEditor.addEventListener('nd-mask-edit-start', (event) => {
      this.setStatusError(false);
      this.progress.reset(event.detail.message);
    });
    document.querySelector('main.app-main > .viewer-toolbar').after(this.maskEditor);

    this.inferenceExecutor = new MuscleMapPipeline({
      updateOutput: (msg) => this.updateOutput(msg),
      setProgress: (val, text) => this.setProgress(val, text),
      onStageData: (data) => this.handleStageData(data),
      onComplete: () => this.onInferenceComplete(),
      onError: (msg) => this.onInferenceError(msg),
      onInitialized: () => this.onWorkerInitialized(),
      onDetectedLabels: (labels) => this.handleDetectedLabels(labels),
      onMetrics: (metrics) => this.handleMetrics(metrics)
    });

    // Modals
    this.aboutModal = new ModalManager('aboutModal');
    this.privacyModal = new ModalManager('privacyModal');

    // Register custom colormap
    const colormapData = generateNiivueColormap();

    // Setup
    const viewerReady = await this.setupViewer();

    // Register colormap after viewer is ready
    if (viewerReady) {
      this.viewerController.registerMuscleColormap(colormapData);
    }

    this.setupEventListeners();
    await this.setupExamples();
    this.setupInfoTooltips();

    // Start ONNX initialization in background
    this.inferenceExecutor.initialize();
    this.automation = registerMuscleMapAutomation(this);
  }

  async setupViewer() {
    const capturedErrors = [];
    const restoreConsoleError = this.captureNiivueConsoleErrors(capturedErrors);
    try {
      await this.nv.attachTo('gl1');
      if (!this.nv.gl) {
        throw new Error('WebGL2 context unavailable after attach.');
      }
      this.nv.setMultiplanarPadPixels(5);
      this.nv.setSliceType(this.nv.sliceTypeMultiplanar);
      this.nv.setInterpolation(true);
      this.nv.drawScene();
      await new Promise(resolve => requestAnimationFrame(() => resolve()));
      if (capturedErrors.length > 0) {
        throw new Error(capturedErrors[0]);
      }
      this.viewerAvailable = true;
      this.setViewerUnavailableMessage('');
      this.setViewerControlsEnabled(true);
      return true;
    } catch (error) {
      this.disableViewer(error?.message || 'Viewer initialization failed.');
      return false;
    } finally {
      restoreConsoleError();
    }
  }

  captureNiivueConsoleErrors(capturedErrors) {
    const originalConsoleError = console.error;
    console.error = (...args) => {
      const message = args.map(arg => {
        if (typeof arg === 'string') return arg;
        if (arg instanceof Error) return arg.message;
        try {
          return JSON.stringify(arg);
        } catch {
          return String(arg);
        }
      }).join(' ');
      if (message.includes('niivue-error')) capturedErrors.push(message);
      originalConsoleError.apply(console, args);
    };
    return () => {
      console.error = originalConsoleError;
    };
  }

  isViewerAvailable() {
    return this.viewerAvailable && !!this.nv && this.viewerController?.isAvailable?.();
  }

  isImagePreviewAvailable() {
    return this.isViewerAvailable() || this.fallbackPreview?.isSupported?.();
  }

  disableViewer(reason) {
    this.viewerAvailable = false;
    this.viewerUnavailableReason = reason;
    if (this.viewerController) this.viewerController.nv = null;
    this.fallbackPreview?.setUnavailable(reason);
    this.setViewerUnavailableMessage(reason);
    this.setViewerControlsEnabled(false);
    this.updateViewerInfo({ string: 'Image preview unavailable' });
    this.updateOutput(`Image preview unavailable: ${reason}`);
  }

  setViewerUnavailableMessage(reason) {
    document.body.classList.toggle('viewer-unavailable', !!reason);
    const message = document.getElementById('viewerUnavailableMessage');
    if (message) {
      message.hidden = !reason;
      if (reason) {
        message.textContent = MuscleMapApp.VIEWER_UNAVAILABLE_GUIDANCE;
        message.title = reason;
      } else {
        message.title = '';
      }
    }
  }

  setViewerControlsEnabled(enabled) {
    document.querySelectorAll('.viewer-toolbar button, .viewer-toolbar input, .viewer-toolbar select').forEach(control => {
      control.disabled = !enabled;
    });
  }

  // ==================== Viewer Footer ====================

  updateViewerInfo(data) {
    const primaryEl = document.getElementById('viewerInfoPrimary');
    if (primaryEl) {
      primaryEl.textContent = data?.string || '';
    }

    const labelEl = document.getElementById('viewerInfoLabel');
    if (labelEl) {
      labelEl.textContent = this.getOverlayLabelText(data);
    }
  }

  getOverlayLabelText(data) {
    if (!this.isViewerAvailable()) return '';
    if (!this._segmentationVisible) return '';
    if (!this.nv?.volumes || this.nv.volumes.length < 2) return '';

    const rawValue = data?.values?.[1]?.value;
    if (!Number.isFinite(rawValue)) return '';

    const labelIndex = Math.round(rawValue);
    if (labelIndex <= 0) return '';

    const modelLabels = getLabelsForLabelSpace(this.currentLabelSpaceId) ||
      getLabelsForModel(this.currentModelName);
    const labelName = getLabelName(labelIndex, modelLabels);
    const labelValue = modelLabels[labelIndex]?.value ?? labelIndex;
    return `#${labelValue} ${labelName}`;
  }

  // ==================== Event Listeners ====================

  handleExampleStatus(detail) {
    const state = detail?.state;
    if (state === 'loading') {
      this._exampleLoading = true;
    } else if (state === 'ready' || state === 'cancelled' || state === 'error' || detail?.error) {
      this._exampleLoading = false;
    }
    applyExampleStatus({
      progress: this.progress,
      log: (message) => this.updateOutput(message),
      detail,
      isInferenceActive: this.isWorkerBusy(),
    });
    this.syncRunButtonState();
    this.syncPostprocessingControls();
  }

  async setupExamples() {
    const response = await fetch(new URL('examples.json', document.baseURI));
    if (!response.ok) throw new Error('Could not load the example catalog.');
    const examples = await response.json();
    this.exampleSelector = createExampleSelector({
      scope: document.querySelector('.app-container'),
      examples,
      footerStatus: true,
      onLoad: async (example, { fetchFiles, assertCurrent }) => {
        if (this.isWorkerBusy()) {
          throw new Error('Wait for processing to finish or cancel it before loading an example.');
        }
        const files = await fetchFiles();
        assertCurrent();
        if (this.isWorkerBusy()) {
          throw new Error('Processing became active while loading the example.');
        }
        await this.resetForInputReplacement();
        assertCurrent();
        this.fileIOController.addFiles(files);
        await this.inputReady;
        assertCurrent();
      },
    });
    this.exampleSelector.setDisabled(this.isWorkerBusy());
    this.exampleSelector.addEventListener('nd-example-status', ({ detail }) => {
      this.handleExampleStatus(detail);
    });
    document.getElementById('fileInput').closest('.section-content').prepend(this.exampleSelector);
  }

  setupEventListeners() {
    const fileInput = document.getElementById('fileInput');
    if (fileInput) {
      fileInput.addEventListener('change', (e) => this.fileIOController.handleFileInput(e));
      fileInput.disabled = false;
    }
    // The page-wide drop replaces the inputs; "Load files…" adds to them.
    fileInput?.addEventListener('nd-replace', () => {
      if (this.isExampleLoading()) {
        this._exampleLoading = false;
        this.exampleSelector?.cancel();
      }
      void this.resetForInputReplacement();
    });

    const runBtn = document.getElementById('runSegmentation');
    if (runBtn) runBtn.addEventListener('click', () => this.runSegmentation());

    const consolidateBtn = document.getElementById('consolidateSegmentations');
    if (consolidateBtn) consolidateBtn.addEventListener('click', () => this.consolidateSegmentations());

    const calculateMetricsBtn = document.getElementById('calculateMetrics');
    if (calculateMetricsBtn) calculateMetricsBtn.addEventListener('click', () => this.calculateMetrics());

    const metricsSegmentationSelect = document.getElementById('metricsSegmentationSelect');
    if (metricsSegmentationSelect) {
      metricsSegmentationSelect.addEventListener('change', () => {
        this.clearMetricsIfSourceChanged(metricsSegmentationSelect.value);
        this.syncPostprocessingControls();
      });
    }

    const cancelBtn = document.getElementById('cancelButton');
    if (cancelBtn) cancelBtn.addEventListener('click', () => this.cancelSegmentation());

    const copyConsole = document.getElementById('copyConsole');
    if (copyConsole) copyConsole.addEventListener('click', async () => {
      const ok = await this.console.copyToClipboard();
      if (ok) {
        copyConsole.textContent = 'Copied!';
        setTimeout(() => { copyConsole.textContent = 'Copy'; }, 1500);
      }
    });

    const clearConsole = document.getElementById('clearConsole');
    if (clearConsole) clearConsole.addEventListener('click', () => this.console.clear());

    document.querySelectorAll('.view-tab[data-view]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!this.isViewerAvailable()) return;
        document.querySelectorAll('.view-tab[data-view]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.viewerController.setViewType(btn.dataset.view);
      });
    });

    const opacitySlider = document.getElementById('overlayOpacity');
    if (opacitySlider) {
      opacitySlider.addEventListener('input', (e) => {
        const val = parseFloat(e.target.value);
        this._overlaySliderValue = val;
        if (this.isViewerAvailable() && this._segmentationVisible) {
          this.viewerController.setOverlayOpacity(val);
        }
        const display = document.getElementById('overlayOpacityValue');
        if (display) display.textContent = `${Math.round(val * 100)}%`;
      });
    }

    this.setupWindowControls();

    const interpToggle = document.getElementById('interpolation');
    if (interpToggle) {
      interpToggle.addEventListener('change', (e) => {
        if (!this.isViewerAvailable()) return;
        this.nv.setInterpolation(!e.target.checked);
        this.nv.drawScene();
      });
    }

    const colorbarToggle = document.getElementById('colorbarToggle');
    if (colorbarToggle) {
      colorbarToggle.addEventListener('change', (e) => {
        if (!this.isViewerAvailable()) return;
        this.nv.opts.isColorbar = e.target.checked;
        this.nv.drawScene();
      });
    }

    const crosshairToggle = document.getElementById('crosshairToggle');
    if (crosshairToggle) {
      crosshairToggle.addEventListener('change', (e) => {
        if (!this.isViewerAvailable()) return;
        this.nv.setCrosshairWidth(e.target.checked ? 1 : 0);
      });
    }

    const downloadBtn = document.getElementById('downloadCurrentVolume');
    if (downloadBtn) {
      downloadBtn.addEventListener('click', () => this.downloadCurrentVolume());
    }

    const screenshotBtn = document.getElementById('screenshotViewer');
    if (screenshotBtn) {
      screenshotBtn.addEventListener('click', () => this.saveScreenshot());
    }

    const colormapSelect = document.getElementById('colormapSelect');
    if (colormapSelect) {
      colormapSelect.addEventListener('change', (e) => {
        if (this.isViewerAvailable() && this.nv.volumes?.length) {
          this.nv.volumes[0].colormap = e.target.value;
          this.nv.updateGLVolume();
        }
      });
    }

    const clearResults = document.getElementById('clearResults');
    if (clearResults) clearResults.addEventListener('click', () => this.clearResults());

    const imfToggle = document.getElementById('imfToggle');
    if (imfToggle) {
      imfToggle.addEventListener('change', () => this.syncImfControls());
      this.syncImfControls();
    }
    const imfModeSelect = document.getElementById('imfModeSelect');
    if (imfModeSelect) {
      imfModeSelect.addEventListener('change', () => {
        this._imfUserMode = imfModeSelect.value || null;
        this.syncImfControls();
      });
    }
    for (const id of ['imfSourceSelect', 'imfFatSelect', 'imfWaterSelect']) {
      document.getElementById(id)?.addEventListener('change', () => this.syncMetricsActionState());
    }

    // Modal buttons
    const aboutBtn = document.getElementById('aboutButton');
    if (aboutBtn) aboutBtn.addEventListener('click', () => this.aboutModal.open());
    const closeAbout = document.getElementById('closeAbout');
    if (closeAbout) closeAbout.addEventListener('click', () => this.aboutModal.close());

    const privacyBtn = document.getElementById('privacyButton');
    if (privacyBtn) privacyBtn.addEventListener('click', () => this.privacyModal.open());
    const closePrivacy = document.getElementById('closePrivacy');
    if (closePrivacy) closePrivacy.addEventListener('click', () => this.privacyModal.close());
  }

  setupInfoTooltips() {
    document.querySelectorAll('.info-icon').forEach(icon => {
      const tooltip = icon.querySelector('.info-tooltip');
      if (!tooltip) return;

      icon.addEventListener('mouseenter', () => {
        tooltip.style.display = 'block';
        const iconRect = icon.getBoundingClientRect();
        const tipRect = tooltip.getBoundingClientRect();
        let top = iconRect.top - tipRect.height - 6;
        let left = iconRect.left + iconRect.width / 2 - tipRect.width / 2;
        if (top < 4) top = iconRect.bottom + 6;
        left = Math.max(4, Math.min(left, window.innerWidth - tipRect.width - 4));
        tooltip.style.top = `${top}px`;
        tooltip.style.left = `${left}px`;
      });

      icon.addEventListener('mouseleave', () => {
        tooltip.style.display = 'none';
      });
    });
  }

  // ==================== Viewer Controls ====================

  setupWindowControls() {
    this.windowControls = bindWindowControls({
      getVolume: () => this.nv?.volumes?.[0] || null,
      updateVolume: () => this.nv?.updateGLVolume?.(),
      onReset: volume => {
        if (typeof this.applyAutoContrast === 'function') return this.applyAutoContrast();
        volume.cal_min = volume.global_min ?? 0;
        volume.cal_max = volume.global_max ?? 1;
        this.nv?.updateGLVolume?.();
        this.windowControls.sync();
      }
    });
  }

  syncWindowControls() {
    this.windowControls?.sync();
  }

  syncSlidersToVolume() {
    this.windowControls?.syncSliders();
  }

  downloadCurrentVolume() {
    if (!this.isViewerAvailable() || !this.nv.volumes?.length) {
      this.updateOutput('No volume loaded');
      return;
    }

    const downloads = [];
    if (this._inputVisible) {
      // getCurrentFile can be the overlay. Keep the original behind an 8-bit preview.
      const baseFile = this.viewerController?.currentBaseFile || this.inputFile;
      if (baseFile) {
        downloads.push({
          file: baseFile,
          name: baseFile.name || 'input.nii',
          label: 'input image'
        });
      } else {
        downloads.push(this.createNiftiDownloadFromVolume(this.nv.volumes[0], 'input image'));
      }
    }

    const activeSegmentation = this.getSegmentationSourceById(this.activeSegmentationId);
    if (this._segmentationVisible && activeSegmentation?.file) {
      downloads.push({
        file: activeSegmentation.file,
        name: activeSegmentation.file.name || `${activeSegmentation.id}.nii`,
        label: activeSegmentation.label || 'segmentation'
      });
    } else if (this._segmentationVisible && this.nv.volumes.length > 1) {
      downloads.push(this.createNiftiDownloadFromVolume(this.nv.volumes[1], 'segmentation'));
    }

    if (downloads.includes(null)) {
      this.updateOutput('Original file unavailable. Reload the 64-bit scan before downloading.');
      return;
    }
    if (downloads.length === 0) {
      this.updateOutput('No visible scene layers selected for download');
      return;
    }

    for (const item of downloads) {
      this.downloadFile(item.file, item.name);
    }

    const labels = downloads.map(item => item.label || item.name).join(', ');
    this.updateOutput(`Downloaded scene layer${downloads.length === 1 ? '' : 's'}: ${labels}`);
  }

  createNiftiDownloadFromVolume(vol, label = 'volume') {
    // NiiVue 0.68 also stores lossy signed int64 conversions as doubles.
    if (vol.img instanceof Float64Array) return null;
    const name = (vol.name || 'volume').replace(/\.(nii|nii\.gz)$/i, '');
    const niftiBuffer = createNiftiFromVolume(vol);
    return {
      file: new File([niftiBuffer], `${name}.nii`, { type: 'application/octet-stream' }),
      name: `${name}.nii`,
      label
    };
  }

  downloadFile(file, name = file?.name || 'download.nii') {
    if (!file) return;
    downloadBlob(file, name);
  }

  saveScreenshot() {
    if (!this.isViewerAvailable()) {
      this.updateOutput('Screenshot unavailable: 3D viewer is disabled');
      return;
    }
    let filename = 'musclemap_screenshot.png';
    if (this.nv.volumes?.length) {
      const name = (this.nv.volumes[0].name || 'volume').replace(/\.(nii|nii\.gz)$/i, '');
      filename = `${name}_screenshot.png`;
    }
    this.nv.saveScene(filename);
    this.updateOutput(`Screenshot saved: ${filename}`);
  }

  // ==================== File Handling ====================

  async onFileLoaded(file) {
    // The input set calls onFilesChanged in the same turn. Mark this file
    // immediately so the list refresh does not start a second preview or enable Run.
    this.inputFile = file;
    this._invalidInputFiles ??= new WeakSet();
    this._validatingInputFiles ??= new Set();
    const validationToken = { file };
    this._validatingInputFiles.add(validationToken);
    if (typeof this.syncRunButtonState === 'function') {
      this.syncRunButtonState();
    } else {
      const runBtn = this.elements?.runButton || document.getElementById('runSegmentation');
      if (runBtn) runBtn.disabled = true;
    }
    let fileUnreadable = false;
    try {
      await this.maskEditor.cancel();
      if (this.inputFile !== file) return;
      let loaded = false;
      let fallbackAttempted = false;
      if (this.isViewerAvailable()) {
        loaded = await this.viewerController.loadBaseVolume(file);
        if (this.inputFile !== file) return;
        if (loaded) {
          this.fallbackPreview?.clear?.();
        } else {
          fallbackAttempted = Boolean(this.fallbackPreview?.isSupported?.());
          loaded = Boolean(await this.renderFallbackPreview(file, { stageName: 'Input image' }));
        }
        this.syncWindowControls();
      } else {
        fallbackAttempted = Boolean(this.fallbackPreview?.isSupported?.());
        loaded = Boolean(await this.renderFallbackPreview(file, { stageName: 'Input image' }));
      }

      if (this.inputFile !== file) return;
      // A viewer/WebGL failure is not a file failure; mark unreadable only when reading or parsing failed.
      const viewerFileError = this.viewerController?.lastLoadErrorKind === 'file';
      const fallbackFileError = fallbackAttempted && Boolean(this.fallbackPreview?.lastError);
      fileUnreadable = !loaded && (viewerFileError || fallbackFileError);

      if (!fileUnreadable) {
        this._invalidInputFiles.delete(file);
        if (document.getElementById('statusText')?.classList.contains('error')) {
          this.progress?.reset?.('Drag and drop files');
        } else {
          this.setStatusError?.(false);
        }
      } else {
        this._invalidInputFiles.add(file);
        const reason = this.fallbackPreview?.lastError?.message
          || this.viewerController?.lastLoadError?.message
          || 'the file is truncated or unreadable';
        this.progress?.setError?.(`Could not read ${file.name}: ${reason}`);
      }

      this.currentResultTab = 'input';
      const overlayControl = document.getElementById('overlayControl');
      if (overlayControl) overlayControl.classList.add('hidden');

      // Hide legend and metrics
      this.muscleLegend.hide();
      this.metricsSummary.hide();
      this._pendingMetrics = null;
      this._metricsSourceId = null;
      this._detectedLabels = null;
      this.syncImfControls();
      this.syncPostprocessingControls();
    } finally {
      this._validatingInputFiles.delete(validationToken);
      if (typeof this.syncRunButtonState === 'function') {
        this.syncRunButtonState();
      } else {
        const runBtn = this.elements?.runButton || document.getElementById('runSegmentation');
        if (runBtn) runBtn.disabled = fileUnreadable;
      }
    }
  }

  onFilesChanged() {
    const entries = this.fileIOController.getEntries();
    if (entries.length === 0) this._imfUserMode = null;
    this.syncImfControls();
    this.syncPostprocessingControls();
    // Keeps the page drop's Undo in step with removals.
    document.getElementById('fileInput')?.dispatchEvent(new CustomEvent('nd-files', { bubbles: true, detail: { files: entries.map(entry => entry.file) } }));
    void this.maskEditor.cancel();
    const uploadedIds = new Set(entries.map(entry => `uploaded-${entry.id}`));
    for (const id of this.uploadedDerivedFiles.keys()) {
      if (!uploadedIds.has(id)) this.uploadedDerivedFiles.delete(id);
    }
    const currentEntry = entries.find(entry => entry.file === this.inputFile) || null;
    const currentIsDisplayable = currentEntry && currentEntry.role !== 'segmentation';
    const primary = this.fileIOController.getPrimaryImageEntry();
    if (!currentIsDisplayable && primary) {
      void this.onFileLoaded(primary.file);
    } else if (!primary && this.inputFile && (!currentEntry || currentEntry.role === 'segmentation')) {
      this.inputFile = null;
      this.updateOutput('No displayable input image selected');
    }

    if (typeof this.syncRunButtonState === 'function') {
      this.syncRunButtonState();
    } else {
      const runBtn = this.elements?.runButton || document.getElementById('runSegmentation');
      if (runBtn) {
        const segmentCount = this.fileIOController?.getSegmentEntries?.().length ?? entries.length;
        runBtn.disabled = segmentCount === 0;
      }
    }
  }

  async renderFallbackPreview(file, { stageName = 'Image' } = {}) {
    if (!this.fallbackPreview?.isSupported?.() || !file) return false;
    const rendered = await this.fallbackPreview.renderFile(file, {
      stageName,
      reason: this.viewerUnavailableReason
    });
    if (rendered) {
      this.updateViewerInfo({ string: `${stageName}: 2D preview` });
    }
    return rendered;
  }

  // ==================== Inference ====================

  updateAboutModel() {
    const model = this.getSelectedModelConfig();
    const version = document.getElementById('aboutModelVersion');
    const structures = document.getElementById('aboutStructureCount');
    const citation = document.getElementById('aboutModelCitation');
    if (version) version.textContent = `v${model.modelVersion}`;
    if (structures) structures.textContent = String(model.numClasses - 1);
    if (citation) {
      citation.href = `https://doi.org/${model.source.doi}`;
      citation.textContent = model.source.doi;
    }
  }

  getSelectedModelConfig() {
    const modelSelect = document.getElementById('modelSelect');
    const selectedLabelSpaceId = modelSelect ? modelSelect.value : Config.MODELS[0].labelSpaceId;
    return Config.MODELS.find(model => model.labelSpaceId === selectedLabelSpaceId) || Config.MODELS[0];
  }

  isExampleLoading() {
    return Boolean(this._exampleLoading) || this.exampleSelector?.dataset?.exampleState === 'loading';
  }

  isWorkerBusy() {
    return this._activeInferenceOpId != null
      || Boolean(this._workerBusy)
      || Boolean(this._activeWorkerTask)
      || Boolean(this.inferenceExecutor?.isRunning?.());
  }

  beginInferenceOperation(taskType) {
    const opId = (this._inferenceOpCounter || 0) + 1;
    this._inferenceOpCounter = opId;
    this._activeInferenceOpId = opId;
    this._activeWorkerTask = taskType;
    this._workerBusy = true;
    this.syncRunButtonState();
    return opId;
  }

  isCurrentInferenceOp(opId) {
    return this._activeInferenceOpId === opId;
  }

  finishInferenceOperation(opId) {
    if (!this.isCurrentInferenceOp(opId)) return;
    this._activeInferenceOpId = null;
    this._suppressIntermediateResults = false;
    this._activeWorkerTask = null;
    this.setWorkerButtonsBusy(false);
    this.syncPostprocessingControls();
  }

  isActionLocked() {
    return this.isWorkerBusy() || this.isExampleLoading();
  }

  syncRunButtonState() {
    const runBtn = document.getElementById('runSegmentation');
    if (runBtn) {
      const validating = (this._validatingInputFiles?.size ?? 0) > 0;
      const validSegments = this.fileIOController
        .getSegmentEntries()
        .filter(entry => !this._invalidInputFiles?.has(entry.file));
      runBtn.disabled = this.isActionLocked() || validating || validSegments.length === 0;
    }
  }

  setWorkerButtonsBusy(busy, statusLabel = 'Processing...') {
    this._workerBusy = Boolean(busy);
    const consolidateBtn = document.getElementById('consolidateSegmentations');
    const calculateMetricsBtn = document.getElementById('calculateMetrics');
    const consolidationSourceCount = this.getAvailableSegmentationSources()
      .filter(source => source.type !== 'consolidated')
      .length;
    const locked = this.isActionLocked();

    this.exampleSelector?.setDisabled(this._workerBusy);
    this.syncRunButtonState();
    if (consolidateBtn) consolidateBtn.disabled = locked || consolidationSourceCount <= 1;
    if (calculateMetricsBtn) calculateMetricsBtn.disabled = locked || !this.canCalculateMetrics();
    if (busy) {
      this.setStatusError(false);
      this.progress.begin(statusLabel);
    } else {
      this.progress.stopTimer();
      this.progress.setCancellable(false);
    }
  }

  setStatusError(isError) {
    document.getElementById('statusText')?.classList.toggle('error', Boolean(isError));
  }

  async cloneResultFile(file, name) {
    if (!file) return null;
    const buffer = await file.arrayBuffer();
    return new File([buffer], name || file.name, { type: file.type || 'application/octet-stream' });
  }

  async runSegmentation({ throwOnError = false, signal } = {}) {
    if (this.isActionLocked()) {
      const msg = this.isExampleLoading()
        ? 'Wait for the example download to finish or cancel it before running segmentation.'
        : 'MuscleMap is already processing an image.';
      this.updateOutput(msg);
      if (throwOnError) throw new Error(msg);
      return;
    }
    const entries = this.fileIOController.getEntries();
    if (entries.length === 0) {
      this.updateOutput('No input volume loaded');
      return;
    }

    const modelConfig = this.getSelectedModelConfig();

    const overlapSelect = document.getElementById('overlapSelect');
    const overlap = overlapSelect ? parseFloat(overlapSelect.value) : Config.INFERENCE_DEFAULTS.overlap;

    const chunkSizeSelect = document.getElementById('chunkSizeSelect');
    const chunkSizeRaw = chunkSizeSelect ? chunkSizeSelect.value : Config.INFERENCE_DEFAULTS.chunkSize;
    const chunkSize = chunkSizeRaw === 'auto' ? 'auto' : parseInt(chunkSizeRaw, 10);

    const sourceChunkSizeSelect = document.getElementById('sourceChunkSizeSelect');
    const sourceChunkSizeRaw = sourceChunkSizeSelect
      ? sourceChunkSizeSelect.value
      : String(Config.INFERENCE_DEFAULTS.sourceChunkSize);
    const sourceChunkSize = sourceChunkSizeRaw === 'full'
      ? 'full'
      : parseInt(sourceChunkSizeRaw, 10);

    const webgpuToggle = document.getElementById('webgpuToggle');
    const useWebGPU = webgpuToggle ? webgpuToggle.checked : true;

    const allSegmentEntries = this.fileIOController.getSegmentEntries();
    const skippedInvalid = allSegmentEntries.filter(entry => this._invalidInputFiles?.has(entry.file));
    const segmentEntries = allSegmentEntries.filter(entry => !this._invalidInputFiles?.has(entry.file));
    const uploadedSegmentations = this.fileIOController.getSegmentationEntries();
    if (skippedInvalid.length > 0) {
      const skippedNames = skippedInvalid.map(entry => entry.file.name).join(', ');
      const skipMessage = `Skipped unreadable input file${skippedInvalid.length === 1 ? '' : 's'}: ${skippedNames}`;
      this.updateOutput(skipMessage);
      if (segmentEntries.length === 0 && uploadedSegmentations.length === 0) {
        this.progress?.setError?.(skipMessage);
        if (throwOnError) throw new Error(skipMessage);
        return;
      }
    }
    if (segmentEntries.length === 0 && uploadedSegmentations.length === 0) {
      this.updateOutput('Select at least one contrast to segment or provide a segmentation label map.');
      return;
    }

    if (segmentEntries.length === 0) {
      this.updateOutput('No contrast selected for segmentation. Uploaded label maps are available for postprocessing.');
      this.refreshResultsPanel();
      this.syncPostprocessingControls();
      return;
    }

    const opId = this.beginInferenceOperation('segmentation');
    const abortIfStale = () => {
      if (this.isCurrentInferenceOp(opId)) return false;
      if (throwOnError) {
        signal?.throwIfAborted();
        throw new Error('Cancelled');
      }
      return true;
    };

    try {
      await this.maskEditor.cancel();
      if (abortIfStale()) return;

      this.setWorkerButtonsBusy(true);

      this.inferenceExecutor.clearResults();
      this.segmentationResults = [];
      this.activeSegmentationId = null;
      this.disableAllResultTabs();
      this.muscleLegend.hide();
      this.metricsSummary.hide();
      this._pendingMetrics = null;
      this._metricsSourceId = null;
      this._detectedLabels = null;
      this._lastDetectedLabelIndices = [];
      this.syncPostprocessingControls();

      this.currentModelName = modelConfig.name;
      this.currentLabelSpaceId = modelConfig.labelSpaceId;

      const modelLabels = getLabelsForLabelSpace(modelConfig.labelSpaceId) ||
        getLabelsForModel(modelConfig.name);
      const colormapData = generateNiivueColormap(modelLabels);
      if (this.isViewerAvailable()) {
        this.viewerController.registerMuscleColormap(colormapData);
      }

      const generatedSegmentations = [];
      const failedEntries = [];
      const baseSettings = {
        model: modelConfig,
        overlap,
        chunkSize,
        sourceChunkSize,
        useWebGPU,
        calculateMetrics: false,
        imfMetrics: { enabled: false }
      };

      this._suppressIntermediateResults = true;
      for (const entry of segmentEntries) {
        if (abortIfStale()) return;
        signal?.throwIfAborted();
        this.updateOutput(`Segmenting ${entry.file.name}...`);
        this._lastDetectedLabelIndices = [];
        try {
          const inputData = await entry.file.arrayBuffer();
          if (abortIfStale()) return;
          signal?.throwIfAborted();
          await this.inferenceExecutor.run({ inputData, settings: { ...baseSettings } });
          if (abortIfStale()) return;
          const fullResult = this.inferenceExecutor.getResult('segmentation');
          if (!fullResult?.file) throw new Error(`No segmentation produced for ${entry.file.name}`);

          const baseName = (entry.file.name || 'contrast').replace(/\.(nii|nii\.gz)$/i, '');
          const displayResult = this.inferenceExecutor.getResult('segmentation_display');
          const file = await this.cloneResultFile(fullResult.file, `${baseName}_segmentation.nii`);
          if (abortIfStale()) return;
          const displayFile = displayResult?.file
            ? await this.cloneResultFile(displayResult.file, `${baseName}_segmentation_display.nii`)
            : null;
          if (abortIfStale()) return;
          const labelEncoding = fullResult.provenance?.encoding;
          const editFile = await findEditTarget({ file, displayFile, labelEncoding });
          if (abortIfStale()) return;
          const segmentation = {
            id: `generated-${Date.now()}-${generatedSegmentations.length}`,
            type: 'generated',
            label: `${entry.file.name} segmentation`,
            file,
            displayFile,
            editFile,
            baseFile: entry.file,
            modelName: modelConfig.name,
            numClasses: modelConfig.numClasses,
            labelSpaceId: fullResult.provenance?.labelSpaceId,
            labelEncoding,
            labelSpace: modelConfig.labelSpace,
            provenance: fullResult.provenance,
            labelIndices: [...this._lastDetectedLabelIndices]
          };
          generatedSegmentations.push(segmentation);
          this.segmentationResults.push(segmentation);
        } catch (scanError) {
          if (abortIfStale() || signal?.aborted || scanError?.name === 'AbortError' || scanError?.message === 'Cancelled') {
            throw scanError;
          }
          const reason = scanError instanceof Error ? scanError.message : String(scanError);
          failedEntries.push({ name: entry.file.name, message: reason });
          this.updateOutput(`Error segmenting ${entry.file.name}: ${reason}`);
        }
      }

      if (abortIfStale()) return;
      this._suppressIntermediateResults = false;
      this._activeWorkerTask = null;
      this.refreshResultsPanel();
      this.syncPostprocessingControls();
      const firstResult = this.segmentationResults[0];
      if (firstResult) await this.showSegmentationSource(firstResult.id);
      if (abortIfStale()) return;
      const skippedSuffix = skippedInvalid.length > 0
        ? `skipped ${skippedInvalid.length} unreadable file${skippedInvalid.length === 1 ? '' : 's'}`
        : '';
      if (failedEntries.length > 0) {
        const failedSummary = failedEntries.map(item => `${item.name}: ${item.message}`).join('; ');
        if (generatedSegmentations.length > 0) {
          const summaryMsg = `Segmented ${generatedSegmentations.length} of ${segmentEntries.length} scans; failed: ${failedSummary}${skippedSuffix ? `; ${skippedSuffix}` : ''}`;
          this.updateOutput(summaryMsg);
          this.setStatusError(true);
          this.progress.end(summaryMsg, { success: false });
          if (throwOnError) {
            const err = new Error(summaryMsg);
            err.alreadyReported = true;
            throw err;
          }
          return generatedSegmentations;
        }
        const failureMsg = skippedSuffix ? `${failedSummary}; ${skippedSuffix}` : failedSummary;
        this.onInferenceError(failureMsg);
        if (throwOnError) {
          const err = new Error(failureMsg);
          err.alreadyReported = true;
          throw err;
        }
        return;
      }
      this.updateOutput(`Generated ${generatedSegmentations.length} segmentation${generatedSegmentations.length === 1 ? '' : 's'}.`);
      this.progress.end(skippedSuffix ? `Complete (${skippedSuffix})` : 'Complete');
      return generatedSegmentations;
    } catch (error) {
      if (error?.alreadyReported) {
        if (throwOnError) throw error;
        return;
      }
      if (!this.isCurrentInferenceOp(opId)) {
        if (throwOnError) throw error;
        return;
      }
      this._suppressIntermediateResults = false;
      this._activeWorkerTask = null;
      this.refreshResultsPanel();
      this.syncPostprocessingControls();
      this.updateOutput(`Error: ${error.message}`);
      this.onInferenceError(error.message);
      if (throwOnError) throw error;
      return;
    } finally {
      this.finishInferenceOperation(opId);
    }
  }

  syncImfControls() {
    const thresholdSources = this.fileIOController.getEntriesByRole('anatomical');
    const fatEntries = this.fileIOController.getEntriesByRole('dixon_fat');
    const waterEntries = this.fileIOController.getEntriesByRole('dixon_water');
    const hasAnatomical = thresholdSources.length > 0;
    const hasDixon = fatEntries.length > 0 && waterEntries.length > 0;

    const methodSelect = document.getElementById('imfMethodSelect');
    const componentsSelect = document.getElementById('imfComponentsSelect');
    const enabled = !!document.getElementById('imfToggle')?.checked;
    const modeSelect = document.getElementById('imfModeSelect');
    const sourceSelect = document.getElementById('imfSourceSelect');
    const fatSelect = document.getElementById('imfFatSelect');
    const waterSelect = document.getElementById('imfWaterSelect');
    const sourceGroup = document.getElementById('imfSourceGroup');
    const thresholdControls = document.getElementById('imfThresholdControls');
    const dixonControls = document.getElementById('imfDixonControls');

    const availableModes = [];
    if (hasAnatomical) availableModes.push({ value: 'threshold', label: 'T1/T2 SE thresholding' });
    if (hasAnatomical && hasDixon) availableModes.push({ value: 'both', label: 'T1/T2 SE + Dixon fat/water' });
    if (hasDixon) availableModes.push({ value: 'dixon', label: 'Dixon fat/water only' });
    const availableValues = availableModes.map(item => item.value);
    const defaultMode = hasAnatomical && hasDixon
      ? 'both'
      : hasDixon
        ? 'dixon'
        : hasAnatomical
          ? 'threshold'
          : '';

    if (this._imfUserMode && !availableValues.includes(this._imfUserMode)) {
      this._imfUserMode = null;
    }

    if (modeSelect) {
      const currentMode = modeSelect.value;
      const availabilityChanged =
        hasAnatomical !== this._lastImfAvailability.hasAnatomical ||
        hasDixon !== this._lastImfAvailability.hasDixon;
      modeSelect.innerHTML = '';
      if (availableModes.length === 0) {
        modeSelect.appendChild(new Option('No anatomical or Dixon fat/water images', ''));
        modeSelect.value = '';
      } else {
        for (const option of availableModes) {
          modeSelect.appendChild(new Option(option.label, option.value));
        }
        if (this._imfUserMode && availableValues.includes(this._imfUserMode)) {
          modeSelect.value = this._imfUserMode;
        } else if (availabilityChanged || !availableValues.includes(currentMode)) {
          modeSelect.value = defaultMode;
        } else {
          modeSelect.value = currentMode;
        }
      }
      modeSelect.disabled = !enabled || availableModes.length === 0;
    }
    this._lastImfAvailability = { hasAnatomical, hasDixon };

    const mode = modeSelect?.value || '';
    const usesThreshold = mode === 'threshold' || mode === 'both';
    const usesDixon = mode === 'dixon' || mode === 'both';
    this.populateEntrySelect(sourceSelect, thresholdSources, 'No anatomical image available');
    this.populateEntrySelect(fatSelect, fatEntries, 'No Dixon fat image');
    this.populateEntrySelect(waterSelect, waterEntries, 'No Dixon water image');

    if (sourceSelect) sourceSelect.disabled = !enabled || !usesThreshold || thresholdSources.length === 0;
    if (methodSelect) methodSelect.disabled = !enabled || !usesThreshold;
    if (componentsSelect) componentsSelect.disabled = !enabled || !usesThreshold;
    if (fatSelect) fatSelect.disabled = !enabled || !usesDixon || fatEntries.length === 0;
    if (waterSelect) waterSelect.disabled = !enabled || !usesDixon || waterEntries.length === 0;

    sourceGroup?.classList.toggle('hidden', !usesThreshold);
    thresholdControls?.classList.toggle('hidden', !usesThreshold);
    dixonControls?.classList.toggle('hidden', !usesDixon);

    this.syncMetricsActionState();
  }

  populateEntrySelect(select, entries, emptyLabel) {
    if (!select) return;
    const previous = select.value;
    select.innerHTML = '';
    if (entries.length === 0) {
      select.appendChild(new Option(emptyLabel, ''));
      return;
    }
    for (const entry of entries) {
      select.appendChild(new Option(entry.file.name, entry.id));
    }
    if (entries.some(entry => entry.id === previous)) select.value = previous;
  }

  syncConsolidationControls() {
    const group = document.getElementById('consolidateGroup');
    const button = document.getElementById('consolidateSegmentations');
    const sourceCount = this.getAvailableSegmentationSources()
      .filter(source => source.type !== 'consolidated')
      .length;
    if (group) group.classList.toggle('hidden', sourceCount <= 1);
    if (button) button.disabled = this.isActionLocked() || sourceCount <= 1;
  }

  getUploadedSegmentationSources() {
    return this.fileIOController.getSegmentationEntries().map(entry => {
      const model = Config.MODEL_RELEASES.find(item => item.labelSpaceId === entry.labelSpaceId);
      const sourceId = `uploaded-${entry.id}`;
      return {
        id: sourceId,
        type: 'uploaded',
        label: entry.file.name,
        file: entry.file,
        displayFile: null,
        editFile: null,
        baseFile: this.fileIOController.getPrimaryImageEntry()?.file || this.inputFile,
        modelName: model?.name || null,
        numClasses: model?.numClasses || null,
        labelSpaceId: entry.labelSpaceId,
        labelEncoding: entry.labelEncoding,
        labelSpace: model?.labelSpace || null,
        labelIndices: null,
        ...this.uploadedDerivedFiles.get(sourceId)
      };
    });
  }

  getAvailableSegmentationSources() {
    return [
      ...this.segmentationResults,
      ...this.getUploadedSegmentationSources()
    ];
  }

  requireSegmentationContract(source) {
    if (!source?.labelSpaceId || !source?.labelEncoding || !source?.labelSpace) {
      throw new Error(`Choose the label space and encoding for ${source?.label || 'the segmentation'}`);
    }
    return source;
  }

  async createSegmentationInput(source) {
    this.requireSegmentationContract(source);
    return {
      data: await source.file.arrayBuffer(),
      labelSpaceId: source.labelSpaceId,
      encoding: source.labelEncoding,
      labelSpace: source.labelSpace
    };
  }

  getSegmentationSourceById(id) {
    return this.getAvailableSegmentationSources().find(source => source.id === id) || null;
  }

  getSelectedMetricsSegmentationSource() {
    const select = document.getElementById('metricsSegmentationSelect');
    if (!select?.value) return this.getAvailableSegmentationSources()[0] || null;
    return this.getSegmentationSourceById(select.value);
  }

  syncPostprocessingControls() {
    const section = document.getElementById('postprocessingSection');
    const select = document.getElementById('metricsSegmentationSelect');
    const sources = this.getAvailableSegmentationSources();

    if (section) section.classList.toggle('hidden', sources.length === 0);

    if (select) {
      const previous = select.value;
      select.innerHTML = '';
      if (sources.length === 0) {
        select.appendChild(new Option('No segmentation available', ''));
      } else {
        for (const source of sources) {
          select.appendChild(new Option(source.label, source.id));
        }
        if (sources.some(source => source.id === previous)) {
          select.value = previous;
        } else if (this.activeSegmentationId && sources.some(source => source.id === this.activeSegmentationId)) {
          select.value = this.activeSegmentationId;
        } else {
          select.value = sources[0].id;
        }
      }
      select.disabled = sources.length === 0 || this.isActionLocked();
    }

    this.syncConsolidationControls();
    this.syncMetricsActionState();
  }

  canCalculateMetrics() {
    if (!this.getSelectedMetricsSegmentationSource()) return false;
    return !this.getImfMetricConfig().error;
  }

  syncMetricsActionState() {
    const button = document.getElementById('calculateMetrics');
    if (!button) return;
    button.disabled = this.isActionLocked() || !this.canCalculateMetrics();
  }

  clearMetricsIfSourceChanged(sourceId) {
    if (!this._metricsSourceId || this._metricsSourceId === sourceId) return;
    this.metricsSummary.hide();
    this._pendingMetrics = null;
    this._metricsSourceId = null;
  }

  async consolidateSegmentations() {
    if (this.isActionLocked()) {
      this.updateOutput(this.isExampleLoading()
        ? 'Wait for the example download to finish or cancel it before consolidating segmentations.'
        : 'MuscleMap is already processing an image.');
      return;
    }
    const sources = this.getAvailableSegmentationSources()
      .filter(source => source.type !== 'consolidated');
    if (sources.length <= 1) {
      this.updateOutput('At least two segmentation label maps are required for consolidation.');
      return;
    }

    try {
      sources.forEach(source => this.requireSegmentationContract(source));
    } catch (error) {
      this.updateOutput(error.message);
      return;
    }
    const labelSpaceIds = new Set(sources.map(source => source.labelSpaceId));
    if (labelSpaceIds.size !== 1) {
      this.updateOutput('Segmentation consolidation requires one shared label space.');
      return;
    }
    const modelConfig = Config.MODEL_RELEASES.find(
      model => model.labelSpaceId === sources[0].labelSpaceId
    ) || this.getSelectedModelConfig();
    const numClasses = Math.max(
      modelConfig.numClasses,
      ...sources.map(source => source.numClasses || 0)
    );
    const opId = this.beginInferenceOperation('consolidation');

    try {
      await this.maskEditor.cancel();
      if (!this.isCurrentInferenceOp(opId)) return;
      this.setWorkerButtonsBusy(true);
      this.metricsSummary.hide();
      this._pendingMetrics = null;
      this._metricsSourceId = null;
      this._lastDetectedLabelIndices = [];
      this._suppressIntermediateResults = true;

      const segmentationInputs = await Promise.all(sources.map(source => this.createSegmentationInput(source)));
      if (!this.isCurrentInferenceOp(opId)) return;
      const payload = {
        segmentationInputs,
        settings: {}
      };
      await this.inferenceExecutor.consolidateSegmentations(payload);
      if (!this.isCurrentInferenceOp(opId)) return;
      const result = this.inferenceExecutor.getResult('segmentation');
      if (!result?.file) throw new Error('No consolidated segmentation produced');

      const file = await this.cloneResultFile(result.file, 'consolidated_segmentation.nii');
      if (!this.isCurrentInferenceOp(opId)) return;
      const displayResult = this.inferenceExecutor.getResult('segmentation_display');
      const displayFile = displayResult?.file
        ? await this.cloneResultFile(displayResult.file, 'consolidated_segmentation_display.nii')
        : null;
      if (!this.isCurrentInferenceOp(opId)) return;
      const labelEncoding = result.provenance?.encoding;
      const editFile = await findEditTarget({ file, displayFile, labelEncoding });
      if (!this.isCurrentInferenceOp(opId)) return;
      const consolidated = {
        id: `consolidated-${Date.now()}`,
        type: 'consolidated',
        label: 'Consolidated segmentation',
        file,
        displayFile,
        editFile,
        baseFile: sources.find(source => source.baseFile)?.baseFile || this.inputFile,
        modelName: modelConfig.name,
        numClasses,
        labelSpaceId: result.provenance?.labelSpaceId,
        labelEncoding,
        labelSpace: modelConfig.labelSpace,
        provenance: result.provenance,
        labelIndices: [...this._lastDetectedLabelIndices]
      };

      this.segmentationResults = this.segmentationResults.filter(item => item.type !== 'consolidated');
      this.segmentationResults.push(consolidated);
      this._suppressIntermediateResults = false;
      this._activeWorkerTask = null;
      this.updateOutput('Consolidated segmentation ready for inspection and metrics.');
      this.progress.end('Consolidated');
      this.refreshResultsPanel();
      this.syncPostprocessingControls();
      await this.showSegmentationSource(consolidated.id);
      if (!this.isCurrentInferenceOp(opId)) return;
      const metricsSelect = document.getElementById('metricsSegmentationSelect');
      if (metricsSelect) metricsSelect.value = consolidated.id;
    } catch (error) {
      if (!this.isCurrentInferenceOp(opId)) return;
      this.updateOutput(`Error: ${error.message}`);
      this.onInferenceError(error.message);
    } finally {
      this.finishInferenceOperation(opId);
    }
  }

  async calculateMetrics({ throwOnError = false, signal } = {}) {
    signal?.throwIfAborted();
    if (this.isActionLocked()) {
      const msg = this.isExampleLoading()
        ? 'Wait for the example download to finish or cancel it before calculating metrics.'
        : 'MuscleMap is already processing an image.';
      this.updateOutput(msg);
      if (throwOnError) throw new Error(msg);
      return;
    }
    const segmentationSource = this.getSelectedMetricsSegmentationSource();
    if (!segmentationSource) {
      this.updateOutput('Choose a segmentation label map before calculating metrics.');
      return;
    }
    try {
      this.requireSegmentationContract(segmentationSource);
    } catch (error) {
      this.updateOutput(error.message);
      if (throwOnError) throw error;
      return;
    }

    const imfConfig = this.getImfMetricConfig();
    if (imfConfig.error) {
      this.updateOutput(imfConfig.error);
      if (throwOnError) throw new Error(imfConfig.error);
      return;
    }

    const modelConfig = Config.MODEL_RELEASES.find(
      model => model.labelSpaceId === segmentationSource.labelSpaceId
    ) || this.getSelectedModelConfig();
    const opId = this.beginInferenceOperation('metrics');
    const abortIfStale = () => {
      if (this.isCurrentInferenceOp(opId)) return false;
      if (throwOnError) {
        signal?.throwIfAborted();
        throw new Error('Cancelled');
      }
      return true;
    };

    this.currentModelName = modelConfig.name;
    this.currentLabelSpaceId = segmentationSource.labelSpaceId;
    this.setWorkerButtonsBusy(true);
    this.metricsSummary.hide();
    this._pendingMetrics = null;
    this._metricsSourceId = null;

    try {
      const segmentationInput = await this.createSegmentationInput(segmentationSource);
      if (abortIfStale()) return;
      signal?.throwIfAborted();
      const payload = {
        segmentationInputs: [segmentationInput],
        settings: {
          consolidateSegmentations: false,
          imfMetrics: imfConfig.workerSettings
        }
      };

      if (imfConfig.sourceEntry) {
        payload.metricSourceData = await imfConfig.sourceEntry.file.arrayBuffer();
        if (abortIfStale()) return;
        signal?.throwIfAborted();
      }
      if (imfConfig.fatEntry && imfConfig.waterEntry) {
        payload.dixonFatData = await imfConfig.fatEntry.file.arrayBuffer();
        if (abortIfStale()) return;
        payload.dixonWaterData = await imfConfig.waterEntry.file.arrayBuffer();
        if (abortIfStale()) return;
        signal?.throwIfAborted();
      }

      await this.inferenceExecutor.calculateMetrics(payload);
      if (abortIfStale()) return;
      const normalizedResult = this.inferenceExecutor.getResult('segmentation');
      const displayResult = this.inferenceExecutor.getResult('segmentation_display');
      const derived = {};
      if (normalizedResult?.file && segmentationSource.type === 'uploaded') {
        derived.file = await this.cloneResultFile(
          normalizedResult.file,
          `${segmentationSource.id}_official-labels.nii`
        );
        if (abortIfStale()) return;
        derived.labelEncoding = normalizedResult.provenance?.encoding || segmentationSource.labelEncoding;
      }
      if (displayResult?.file) {
        derived.displayFile = await this.cloneResultFile(
          displayResult.file,
          `${segmentationSource.id}_display.nii`
        );
        if (abortIfStale()) return;
      }
      const editFile = await findEditTarget({ ...segmentationSource, ...derived });
      if (abortIfStale()) return;
      Object.assign(segmentationSource, derived);
      derived.editFile = editFile;
      segmentationSource.editFile = editFile;
      if (segmentationSource.type === 'uploaded') {
        this.uploadedDerivedFiles.set(segmentationSource.id, {
          ...this.uploadedDerivedFiles.get(segmentationSource.id),
          ...derived
        });
      }
      this.refreshResultsPanel();
      this.updateOutput('Metrics ready.');
      signal?.throwIfAborted();
    } catch (error) {
      if (!this.isCurrentInferenceOp(opId)) {
        if (throwOnError) throw error;
        return;
      }
      this.updateOutput(`Error: ${error.message}`);
      this.onInferenceError(error.message);
      if (throwOnError) throw error;
    } finally {
      this.finishInferenceOperation(opId);
    }
  }

  getEntryById(id) {
    return this.fileIOController.getEntries().find(entry => entry.id === id) || null;
  }

  getImfMetricConfig() {
    const enabled = !!document.getElementById('imfToggle')?.checked;
    const defaults = Config.INFERENCE_DEFAULTS.imfMetrics;
    if (!enabled) return { workerSettings: { enabled: false } };

    const mode = document.getElementById('imfModeSelect')?.value || '';
    if (!['threshold', 'dixon', 'both'].includes(mode)) {
      return { error: 'IMF metrics require an anatomical MRI/CT image or a Dixon fat and water image pair.' };
    }

    const usesThreshold = mode === 'threshold' || mode === 'both';
    const usesDixon = mode === 'dixon' || mode === 'both';
    const sourceEntry = usesThreshold
      ? this.getEntryById(document.getElementById('imfSourceSelect')?.value)
      : null;
    const fatEntry = usesDixon
      ? this.getEntryById(document.getElementById('imfFatSelect')?.value)
      : null;
    const waterEntry = usesDixon
      ? this.getEntryById(document.getElementById('imfWaterSelect')?.value)
      : null;

    if (usesThreshold && (!sourceEntry || sourceEntry.role !== 'anatomical')) {
      return { error: 'T1/T2 SE IMF metrics require an anatomical source image.' };
    }
    if (usesDixon && (!fatEntry || fatEntry.role !== 'dixon_fat' || !waterEntry || waterEntry.role !== 'dixon_water')) {
      return { error: 'Dixon IMF metrics require both a Dixon fat image and a Dixon water image.' };
    }

    return {
      sourceEntry,
      fatEntry,
      waterEntry,
      workerSettings: {
        enabled: true,
        mode,
        method: document.getElementById('imfMethodSelect')?.value || defaults.method,
        components: parseInt(document.getElementById('imfComponentsSelect')?.value || defaults.components, 10)
      }
    };
  }

  cancelSegmentation() {
    cancelActiveOperation({
      isInferenceActive: this.isWorkerBusy(),
      isExampleLoading: this.isExampleLoading(),
      cancelExample: () => {
        this._exampleLoading = false;
        this.exampleSelector?.cancel();
      },
      cancelInference: () => {
        this._activeInferenceOpId = null;
        this.inferenceExecutor.cancel();
        this._suppressIntermediateResults = false;
        this._activeWorkerTask = null;
        this._workerBusy = false;
        this.exampleSelector?.setDisabled(false);
        this.setStatusError(false);
        this.progress.reset('Cancelled');
        this.syncRunButtonState();
        this.syncPostprocessingControls();
      },
    });
  }

  // ==================== Results ====================

  handleStageData(data) {
    if (this._suppressIntermediateResults) return;
    if (data.stage !== 'segmentation') return;

    const resultsSection = document.getElementById('resultsSection');
    if (resultsSection) {
      resultsSection.classList.remove('hidden');
      resultsSection.classList.remove('collapsed');
    }

    this.addVolumeToggles();

    const overlayControl = document.getElementById('overlayControl');
    if (overlayControl) overlayControl.classList.toggle('hidden', !this.isViewerAvailable());
  }

  handleDetectedLabels(labelIndices) {
    this._lastDetectedLabelIndices = Array.isArray(labelIndices) ? [...labelIndices] : [];
    if (this._suppressIntermediateResults) return;
    this.showDetectedMuscles(labelIndices);
  }

  refreshResultsPanel() {
    const sources = this.getAvailableSegmentationSources();
    const resultsSection = document.getElementById('resultsSection');
    if (resultsSection) {
      resultsSection.classList.toggle('hidden', sources.length === 0);
      if (sources.length > 0) resultsSection.classList.remove('collapsed');
    }

    this.addVolumeToggles();

    const overlayControl = document.getElementById('overlayControl');
    if (overlayControl) overlayControl.classList.toggle('hidden', sources.length === 0 || !this.isViewerAvailable());
  }

  addVolumeToggles() {
    const container = document.getElementById('stageButtons');
    if (!container) return;
    container.innerHTML = '';

    // Input Image toggle
    const inputRow = document.createElement('div');
    inputRow.className = 'volume-toggle';
    const inputLabel = document.createElement('label');
    inputLabel.className = 'viewer-checkbox';
    const inputCb = document.createElement('input');
    inputCb.type = 'checkbox';
    inputCb.id = 'toggleInput';
    inputCb.checked = this._inputVisible;
    inputCb.disabled = !this.isViewerAvailable() && !this.fallbackPreview?.isSupported?.();
    inputLabel.appendChild(inputCb);
    inputLabel.appendChild(document.createTextNode('Input Image'));
    inputRow.appendChild(inputLabel);
    container.appendChild(inputRow);

    inputCb.addEventListener('change', (e) => this.toggleInputVisibility(e.target.checked));
    const sources = this.getAvailableSegmentationSources();
    if (sources.length === 0) return;

    const segRow = document.createElement('div');
    segRow.className = 'volume-toggle';
    const segLabel = document.createElement('label');
    segLabel.className = 'viewer-checkbox';
    const segCb = document.createElement('input');
    segCb.type = 'checkbox';
    segCb.id = 'toggleSegmentation';
    segCb.checked = this._segmentationVisible;
    segCb.disabled = !this.isViewerAvailable() && !this.fallbackPreview?.isSupported?.();
    segLabel.appendChild(segCb);
    segLabel.appendChild(document.createTextNode('Segmentation overlay'));
    segRow.appendChild(segLabel);
    container.appendChild(segRow);

    const resultList = document.createElement('div');
    resultList.className = 'segmentation-result-list';
    for (const source of sources) {
      const row = document.createElement('div');
      row.className = 'segmentation-result-row nd-volume-toggle';

      const label = document.createElement('label');
      label.className = 'viewer-checkbox segmentation-result-label';
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'activeSegmentation';
      radio.value = source.id;
      radio.checked = source.id === (this.activeSegmentationId || sources[0].id);
      radio.disabled = !this.isViewerAvailable() && !this.fallbackPreview?.isSupported?.();
      radio.addEventListener('change', () => {
        if (radio.checked) void this.showSegmentationSource(source.id);
      });
      label.appendChild(radio);
      label.appendChild(document.createTextNode(source.edited ? `${source.label} (edited)` : source.label));
      row.appendChild(label);

      if (this.canEditSegmentation(source)) {
        const editBtn = document.createElement('button');
        editBtn.className = 'nd-edit-btn';
        editBtn.type = 'button';
        editBtn.textContent = 'Edit';
        editBtn.title = 'Edit in the viewer';
        editBtn.disabled = this.maskEditor.session.state !== 'idle';
        editBtn.addEventListener('click', () => this.editSegmentationSource(source.id));
        row.appendChild(editBtn);
      }

      const dlBtn = document.createElement('button');
      dlBtn.className = 'download-btn segmentation-download-button';
      dlBtn.type = 'button';
      dlBtn.title = 'Download segmentation';
      dlBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg><span>Download</span>';
      dlBtn.addEventListener('click', () => this.downloadSegmentationSource(source.id));

      row.appendChild(dlBtn);
      resultList.appendChild(row);
    }
    container.appendChild(resultList);

    segCb.addEventListener('change', (e) => this.toggleOverlayVisibility(e.target.checked));
  }

  async showSegmentationSource(id) {
    await this.maskEditor.cancel();
    return this.renderSegmentationSource(id);
  }

  async renderSegmentationSource(id) {
    const source = this.getSegmentationSourceById(id);
    if (!source) return;
    if (source.type === 'uploaded' && !source.displayFile) {
      this.updateOutput('Calculate metrics once to validate and decode this uploaded segmentation before previewing it.');
      return;
    }

    this.activeSegmentationId = source.id;
    this.currentModelName = source.modelName || this.currentModelName;
    this.currentLabelSpaceId = source.labelSpaceId || this.currentLabelSpaceId;
    const sourceLabels = getLabelsForLabelSpace(this.currentLabelSpaceId);
    if (sourceLabels && this.isViewerAvailable()) {
      this.viewerController.registerMuscleColormap(generateNiivueColormap(sourceLabels));
    }
    const overlayFile = source.displayFile || source.file;
    const baseFile = source.baseFile || this.fileIOController.getPrimaryImageEntry()?.file || this.inputFile;

    document.querySelectorAll('input[name="activeSegmentation"]').forEach(input => {
      input.checked = input.value === source.id;
    });

    if (this.isViewerAvailable() && baseFile) {
      const overlayOpacity = this._segmentationVisible ? this._overlaySliderValue : 0;
      const canReuseHiddenBase = !this._inputVisible && this.nv?.volumes?.length > 0;
      if (canReuseHiddenBase) {
        await this.viewerController.replaceOverlay(overlayFile, 'musclemap', overlayOpacity);
      } else {
        await this.viewerController.showResultAsOverlay(baseFile, overlayFile, 'musclemap', {
          baseOpacity: this._inputVisible ? 1 : 0,
          overlayOpacity
        });
      }
      this.applyVolumeVisibility();
      this.syncWindowControls();
    } else {
      await this.renderFallbackPreview(overlayFile, { stageName: source.label });
    }

    this.clearMetricsIfSourceChanged(source.id);

    if (source.labelIndices?.length) {
      this.showDetectedMuscles(source.labelIndices);
    } else {
      this._detectedLabels = null;
      this.muscleLegend.hide();
    }

    const metricsSelect = document.getElementById('metricsSegmentationSelect');
    if (metricsSelect && Array.from(metricsSelect.options).some(option => option.value === source.id)) {
      metricsSelect.value = source.id;
    }
    this.updateViewerInfo(this._lastLocationData);
  }

  downloadSegmentationSource(id) {
    const source = this.getSegmentationSourceById(id);
    if (!source?.file) return;

    const name = source.file.name || `${source.id}.nii`;
    this.downloadFile(source.file, name);
    this.updateOutput(`Downloaded segmentation: ${name}`);
  }

  canEditSegmentation(source) {
    return Boolean(source?.editFile && source.baseFile && this.isViewerAvailable());
  }

  async editSegmentationSource(id) {
    const source = this.getSegmentationSourceById(id);
    if (!this.canEditSegmentation(source) || this.maskEditor.session.state !== 'idle') return;
    this.syncEditButtons(false);
    try {
      await this.showSegmentationSource(id);
      const labels = getLabelsForLabelSpace(source.labelSpaceId);
      this.maskEditor.configure(this.maskEditorOptions(labels));
      const started = await this.maskEditor.start({
        stage: source.id,
        file: source.editFile,
        label: source.label,
        overlayIndex: 1,
        // NiiVue 0.x resolves a drawing colormap name only among its built-in maps; an object is used as given.
        colormap: generateNiivueColormap(labels)
      });
      if (!started) this.syncEditButtons(true);
    } catch (error) {
      this.syncEditButtons(true);
      this.updateOutput(`Error: ${error.message}`);
      this.onInferenceError(error.message);
    }
  }

  async applySegmentationEdit(id, edited, original) {
    const source = this.getSegmentationSourceById(id);
    if (!source) return;
    const patch = editedSegmentation(source, edited, original);
    if (source.type === 'uploaded') {
      this.uploadedDerivedFiles.set(id, { ...this.uploadedDerivedFiles.get(id), ...patch });
    } else {
      this.segmentationResults = this.segmentationResults.map(item => (item.id === id ? { ...item, ...patch } : item));
    }
    this.updateOutput(`Applied manual edits to ${source.label}.`);
    this.endSegmentationEdit();
    await this.renderSegmentationSource(id);
  }

  maskEditorOptions(labels = null) {
    return {
      nv: this.nv,
      onApply: (id, edited, { original }) => this.applySegmentationEdit(id, edited, original),
      onCancel: () => this.endSegmentationEdit(),
      onError: (_id, error) => this.onInferenceError(error.message),
      labelNames: editableLabelNames(labels)
    };
  }

  endSegmentationEdit() {
    this.progress.reset();
    this.refreshResultsPanel();
    this.syncPostprocessingControls();
  }

  syncEditButtons(enabled) {
    document.querySelectorAll('#stageButtons .nd-edit-btn').forEach(button => {
      button.disabled = !enabled || this.maskEditor.session.state !== 'idle';
    });
  }

  toggleInputVisibility(visible) {
    this._inputVisible = visible;
    if (!this.isViewerAvailable()) {
      if (visible) void this.renderFallbackPreview(this.inputFile, { stageName: 'Input image' });
      return;
    }
    if (visible) {
      const source = this.getSegmentationSourceById(this.activeSegmentationId);
      if (source?.baseFile && this.viewerController.getCurrentFile?.() !== source.baseFile) {
        void this.showSegmentationSource(source.id);
        return;
      }
    }
    this.viewerController.setBaseOpacity(visible ? 1 : 0);
  }

  applyVolumeVisibility() {
    if (!this.isViewerAvailable()) return;
    this.viewerController.setBaseOpacity(this._inputVisible ? 1 : 0);
    this.viewerController.setOverlayOpacity(this._segmentationVisible ? this._overlaySliderValue : 0);

    const opacitySlider = document.getElementById('overlayOpacity');
    if (opacitySlider) opacitySlider.disabled = !this._segmentationVisible;
    this.updateViewerInfo(this._lastLocationData);
  }

  toggleOverlayVisibility(visible) {
    this._segmentationVisible = visible;
    if (!this.isViewerAvailable()) {
      if (visible) {
        const source = this.getSegmentationSourceById(this.activeSegmentationId) ||
          this.getAvailableSegmentationSources()[0];
        void this.renderFallbackPreview(source?.displayFile || source?.file, { stageName: source?.label || 'Segmentation' });
      }
      this.updateViewerInfo(this._lastLocationData);
      return;
    }
    const opacitySlider = document.getElementById('overlayOpacity');
    if (visible) {
      this.viewerController.setOverlayOpacity(this._overlaySliderValue);
      if (opacitySlider) opacitySlider.disabled = false;
    } else {
      this.viewerController.setOverlayOpacity(0);
      if (opacitySlider) opacitySlider.disabled = true;
    }
    this.updateViewerInfo(this._lastLocationData);
  }

  showDetectedMuscles(labelIndices) {
    const modelLabels = getLabelsForLabelSpace(this.currentLabelSpaceId) ||
      getLabelsForModel(this.currentModelName);
    const allLabels = getMuscleLabels(modelLabels);
    const detected = labelIndices.map(idx => {
      const label = allLabels.find(l => l.index === idx);
      return label || { index: idx, name: getLabelName(idx, modelLabels), color: getLabelColor(idx, modelLabels) };
    });
    this._detectedLabels = detected;
    this.muscleLegend.show(detected, this._pendingMetrics);

    // If metrics already arrived, show summary
    if (this._pendingMetrics) {
      this.metricsSummary.show(this._pendingMetrics, detected);
    }
  }

  handleMetrics(metrics) {
    if (this._suppressIntermediateResults) return;
    this._pendingMetrics = metrics;
    this._metricsSourceId = document.getElementById('metricsSegmentationSelect')?.value ||
      this.activeSegmentationId ||
      null;

    // If detected labels already arrived, update legend with volumes and show summary
    if (this._detectedLabels) {
      this.muscleLegend.show(this._detectedLabels, metrics);
      this.metricsSummary.show(metrics, this._detectedLabels);
    }
  }

  onWorkerInitialized() {
    if (this.inferenceExecutor.webgpuAvailable) {
      const group = document.getElementById('webgpuGroup');
      if (group) group.classList.remove('hidden');
      return;
    }
    // Sliding-window overlap above 50 % multiplies CPU inference time into hours for a body scan.
    const overlapSelect = document.getElementById('overlapSelect');
    if (overlapSelect && parseFloat(overlapSelect.value) > 0.5) {
      overlapSelect.value = '0.5';
      this.updateOutput('WebGPU unavailable · sliding window overlap set to 50% for CPU processing.');
    }
  }

  onInferenceComplete() {
    if (this._suppressIntermediateResults) return;

    this.syncRunButtonState();
    this.progress.end('Complete');

    if (this._activeWorkerTask === 'metrics') {
      this.syncPostprocessingControls();
      return;
    }

    const displayResult = this.inferenceExecutor.getResult('segmentation_display');
    const fullResult = this.inferenceExecutor.getResult('segmentation');
    const overlayFile = displayResult?.file || fullResult?.file;
    if (overlayFile && this.inputFile) {
      if (this.isViewerAvailable()) {
        this.viewerController.showResultAsOverlay(this.inputFile, overlayFile, 'musclemap', {
          baseOpacity: this._inputVisible ? 1 : 0,
          overlayOpacity: this._segmentationVisible ? this._overlaySliderValue : 0
        }).then(() => {
          this.applyVolumeVisibility();
          this.syncWindowControls();
        });
      } else {
        void this.renderFallbackPreview(overlayFile, { stageName: 'Segmentation' });
      }
    }
  }

  onInferenceError(msg) {
    if (this._suppressIntermediateResults) return;
    this.syncRunButtonState();
    if (msg === 'Cancelled') return;
    this.setStatusError(true);
    this.progress.end(msg ? `Error: ${msg}` : 'Error', { success: false });
  }

  disableAllResultTabs() {
    const container = document.getElementById('stageButtons');
    if (container) container.innerHTML = '';
    this._inputVisible = true;
    this._segmentationVisible = true;
    this._overlaySliderValue = 0.5;
  }

  async clearResults({ reloadInput = true } = {}) {
    const fileToReload = reloadInput ? this.inputFile : null;
    await this.maskEditor.cancel();
    this.inferenceExecutor.clearResults();
    this.segmentationResults = [];
    this.activeSegmentationId = null;
    this.disableAllResultTabs();
    this.muscleLegend.hide();
    this.metricsSummary.hide();
    this._pendingMetrics = null;
    this._metricsSourceId = null;
    this._detectedLabels = null;
    this._lastDetectedLabelIndices = [];

    const resultsSection = document.getElementById('resultsSection');
    if (resultsSection) {
      resultsSection.classList.add('hidden');
      resultsSection.classList.add('collapsed');
    }

    const overlayControl = document.getElementById('overlayControl');
    if (overlayControl) overlayControl.classList.add('hidden');

    const opacitySlider = document.getElementById('overlayOpacity');
    if (opacitySlider) {
      opacitySlider.disabled = false;
      opacitySlider.value = 0.5;
    }
    const opacityDisplay = document.getElementById('overlayOpacityValue');
    if (opacityDisplay) opacityDisplay.textContent = '50%';

    if (fileToReload && this.inputFile === fileToReload) {
      if (this.isViewerAvailable()) {
        this.viewerController.loadBaseVolume(fileToReload);
      } else {
        void this.renderFallbackPreview(fileToReload, { stageName: 'Input image' });
      }
    }

    this.updateViewerInfo(this._lastLocationData);
    this.syncPostprocessingControls();
  }

  async resetForInputReplacement() {
    if (this.isWorkerBusy?.()) this.cancelSegmentation();
    this._imfUserMode = null;
    this.fileIOController.clearFiles();
    await this.clearResults({ reloadInput: false });
  }

  // ==================== UI Helpers ====================

  updateOutput(msg) {
    this.console.log(msg);
  }

  setProgress(value, text) {
    this.automationProgress?.({ value, message: text });
    const label = value >= 1 ? 'Complete' : text || (value > 0 ? 'Processing...' : null);
    this.progress.setProgress(value, label);
  }

  clearFiles() {
    this._imfUserMode = null;
    this.fileIOController.clearFiles();
    this.inputFile = null;
    this.clearResults();
  }
}

function startMuscleMapApp() {
  if (!window.app) window.app = new MuscleMapApp();
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', startMuscleMapApp);
} else {
  startMuscleMapApp();
}
