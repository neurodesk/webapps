import { createExampleSelector, bindSectionDisclosures } from '@neurodesk/webapp-components/ui';
bindSectionDisclosures(document);

/**
 * VesselBoost - Browser-based blood vessel segmentation
 *
 * Main application class. Orchestrates controllers, viewer, and inference.
 * Pipeline is split into interactive steps that the user runs sequentially.
 */

import { SimpleFileIOController, isNiftiFile } from '@neurodesk/webapp-components/file-io';
import { VesselBoostViewer } from './controllers/VesselBoostViewer.js';
import { VesselBoostPipeline } from './controllers/VesselBoostPipeline.js';
import { ConsoleOutput, bindWindowControls } from '@neurodesk/webapp-components/ui';
import { createMaskEditor } from '@neurodesk/webapp-components/elements/mask-editor';
import { ProgressManager } from '@neurodesk/webapp-components/ui';
import { ModalManager } from '@neurodesk/webapp-components/ui';
import * as Config from './app/config.js';
import { generateNiivueColormap, getLabelName } from './app/labels.js';
import { computeAutoWindow } from '@neurodesk/webapp-components/volume';
import { createNiftiFromVolume, downloadArrayBuffer, downloadFile } from '@neurodesk/webapp-components/file-io';
import { sendHandoff } from '@neurodesk/webapp-components/handoff';
import { registerVesselBoostAutomation } from './automation.js';
import {
  buildEditVolumeStack,
  buildResultVolumeStack,
  buildVesselCharterHandoffFile,
  defaultResultVisibility,
  getResultDisplay,
  isImageResultStage,
  isResultStageVisible
} from './modules/ui/result-display.js';
import {
  getEnabledSteps,
  getFailedOptionalStepBefore,
  getOptionalStepsBefore,
  prepareInputVolume
} from './modules/pipeline-steps.js';

// Steps the footer cancel button can abort; loading and downsampling run to completion.
const ABORTABLE_STEPS = ['n4', 'denoise', 'inference', 'bet'];
const STEP_LABELS = {
  load: 'Loading volume',
  downsample: 'Downsampling',
  n4: 'Bias field correction',
  denoise: 'Denoising',
  inference: 'Vessel segmentation',
  bet: 'Brain extraction'
};

class VesselBoostApp {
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
    this.console = new ConsoleOutput({
      outputElementId: 'consoleOutput',
      lineClass: 'console-line', timeClass: 'console-time', messageClass: 'console-message',
      separator: ' ', levelOn: 'message', levelClass: () => '', mirror: (t) => console.log(t),
    });
    this.progress = new ProgressManager(Config.PROGRESS_CONFIG);

    // State
    this.inputFile = null;
    this.currentResultTab = 'input';
    this.currentRunningStep = null;
    this.abortUICheckpoint = null;
    this._inputVisible = true;
    this._overlaySliderValue = 0.5;
    this._segmentationVisible = true;
    this.viewerLayerVisibility = {
      image: true,
      vessels: true,
      brainmask: false
    };
    this.resultStageVisibility = {};
    this._lastLocationData = null;
    this._handoffController = null;
    this._maskActionPending = false;
    this._pendingImports = 0;
    this._loadGeneration = 0;
    this._activeLoadSignal = null;
    this._preparingStep = false;

    this.init();
  }

  async init() {
    // Version display
    const versionEl = document.getElementById('appVersion');
    if (versionEl) versionEl.textContent = `v${Config.VERSION}`;
    const aboutVersionEl = document.getElementById('aboutAppVersion');
    if (aboutVersionEl) aboutVersionEl.textContent = `v${Config.VERSION}`;

    // Controllers
    this.fileIOController = new SimpleFileIOController({
      dcm2niixModuleUrl: new URL('../dcm2niix/index.jpeg.js', import.meta.url).href,
      updateOutput: (msg) => this.updateOutput(msg),
      onFileLoaded: (file) => this.onFileLoaded(file, { signal: this._activeLoadSignal })
    });

    this.viewerController = new VesselBoostViewer({
      nv: this.nv,
      updateOutput: (msg) => this.updateOutput(msg)
    });

    this.inferenceExecutor = new VesselBoostPipeline({
      updateOutput: (msg) => this.updateOutput(msg),
      setProgress: (val, text) => this.setProgress(val, text),
      onStageData: (data) => this.handleStageData(data),
      onComplete: () => this.onInferenceComplete(),
      onError: (msg) => this.onInferenceError(msg),
      onInitialized: () => this.onWorkerInitialized(),
      onStepComplete: (step) => this.onStepComplete(step),
      onVolumeInfo: (info) => this.onVolumeInfo(info),
      onBrainMaskOverlay: (file) => {
        this._brainMaskOverlayFile = file;
        this.ensureResultStageVisibility('brainmask');
        if (this.isResultStageVisible('brainmask')) {
          void this.renderVisibleResults();
        }
        this.rebuildResultsList();
        this.refreshResultsSection();
        this.refreshViewerLayerControls();
      }
    });

    this.maskEditor = createMaskEditor({
      nv: this.nv,
      onApply: (stage, file, { original }) => this.onMaskApplied(stage, file, original),
      onCancel: () => this.onMaskEditClosed(),
      onError: (_stage, error) => this.onMaskEditError(error)
    });
    this.maskEditor.addEventListener('nd-mask-edit-end', () => this.setEditButtonsEnabled(true));
    this.maskEditor.addEventListener('nd-mask-edit-start', (event) => {
      this.cancelPendingHandoff('reset');
      this.setEditButtonsEnabled(false);
      this.progress.setText(event.detail.message);
    });
    document.querySelector('main.app-main > .viewer-toolbar').after(this.maskEditor);

    // Modals
    this.aboutModal = new ModalManager('aboutModal');
    this.privacyModal = new ModalManager('privacyModal');

    // Register custom colormap
    const colormapData = generateNiivueColormap();

    // Setup
    await this.setupViewer();

    // Register colormap after viewer is ready
    this.viewerController.registerColormap('vesselboost', colormapData);

    this.setupEventListeners();
    await this.setupExamples();
    this.setupInfoTooltips();

    // Start ONNX initialization in background
    this.inferenceExecutor.initialize();
    this.automation = registerVesselBoostAutomation(this);
  }

  async setupViewer() {
    await this.nv.attachTo('gl1');
    this.nv.setMultiplanarPadPixels(5);
    this.nv.setSliceType(this.nv.sliceTypeMultiplanar);
    this.nv.setInterpolation(true);
    this.nv.drawScene();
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
    if (!this._segmentationVisible) return '';
    const segmentationIndex = this.viewerController?.getVolumeIndexForStage('segmentation');
    if (segmentationIndex === null || segmentationIndex === undefined) return '';

    const rawValue = data?.values?.[segmentationIndex]?.value;
    if (!Number.isFinite(rawValue)) return '';

    const labelIndex = Math.round(rawValue);
    if (labelIndex <= 0) return '';

    return getLabelName(labelIndex);
  }

  // ==================== Event Listeners ====================

  async setupExamples() {
    const response = await fetch(new URL('examples.json', document.baseURI));
    if (!response.ok) throw new Error('Could not load the example catalog.');
    const examples = await response.json();
    this._lastInputWasExample = false;
    this.exampleSelector = createExampleSelector({
      scope: document.querySelector('.app-container'),
      examples,
      onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
        const load = async () => {
          const files = await fetchFiles();
          assertCurrent();
          this._loadingExample = true;
          this._activeLoadSignal = signal || null;
          try {
            await this.fileIOController._acceptFile(files[0], true);
          } finally {
            this._loadingExample = false;
            this._activeLoadSignal = null;
          }
          assertCurrent();
          const modelSelect = document.getElementById('modelSelect');
          const declaredModel = example.automation?.parameters?.model;
          if (modelSelect && declaredModel && Array.from(modelSelect.options ?? []).some(o => o.value === declaredModel)) {
            modelSelect.value = declaredModel;
            modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
          }
          this._lastInputWasExample = true;
        };
        return typeof this.runFileImport === 'function' ? this.runFileImport(load) : load();
      },
      onStatus: (message) => this.updateOutput(message),
    });
    const input = document.getElementById('fileInput');
    input.closest('.section-content').prepend(this.exampleSelector);
  }

  setupEventListeners() {
    const fileInput = document.getElementById('fileInput');
    if (fileInput) {
      fileInput.addEventListener('change', (e) => {
        if (!e.target.files?.length) return;
        this.runFileImport(() => this.fileIOController.handleFiles(e.target.files)).catch(() => {});
      });
    }

    this.setupDropZone();

    // Step buttons
    const runDownsample = document.getElementById('runDownsampleBtn');
    if (runDownsample) runDownsample.addEventListener('click', () => this.runDownsample());

    const skipDownsample = document.getElementById('skipDownsampleBtn');
    if (skipDownsample) skipDownsample.addEventListener('click', () => this.skipDownsample());

    const runN4 = document.getElementById('runN4Btn');
    if (runN4) runN4.addEventListener('click', () => this.runN4());

    const skipN4 = document.getElementById('skipN4Btn');
    if (skipN4) skipN4.addEventListener('click', () => this.skipN4());

    const runBET = document.getElementById('runBETBtn');
    if (runBET) runBET.addEventListener('click', () => this.runBET());

    const skipBET = document.getElementById('skipBETBtn');
    if (skipBET) skipBET.addEventListener('click', () => this.skipBET());

    const applyBET = document.getElementById('applyBETBtn');
    if (applyBET) applyBET.addEventListener('click', () => this.applyBrainMask());

    const dilateBET = document.getElementById('dilateBETBtn');
    if (dilateBET) dilateBET.addEventListener('click', () => this.dilateBrainMask());

    const erodeBET = document.getElementById('erodeBETBtn');
    if (erodeBET) erodeBET.addEventListener('click', () => this.erodeBrainMask());

    // BET method dropdown: toggle FI visibility
    const betMethodSelect = document.getElementById('betMethodSelect');
    if (betMethodSelect) {
      betMethodSelect.addEventListener('change', () => {
        const fiGroup = document.getElementById('betFiGroup');
        if (fiGroup) {
          fiGroup.style.display = betMethodSelect.value.startsWith('synthstrip') ? 'none' : '';
        }
      });
    }

    const runDenoise = document.getElementById('runDenoiseBtn');
    if (runDenoise) runDenoise.addEventListener('click', () => this.runDenoise());

    const skipDenoise = document.getElementById('skipDenoiseBtn');
    if (skipDenoise) skipDenoise.addEventListener('click', () => this.skipDenoise());

    const runBtn = document.getElementById('runSegmentation');
    if (runBtn) runBtn.addEventListener('click', () => this.runSegmentation());

    const cancelBtn = document.getElementById('cancelButton');
    if (cancelBtn) cancelBtn.addEventListener('click', () => this.abortCurrentStep());

    const copyConsole = document.getElementById('copyConsole');
    if (copyConsole) copyConsole.addEventListener('click', async () => {
      const ok = await this.console.copyToClipboard();
      if (ok) { copyConsole.textContent = 'Copied!'; setTimeout(() => { copyConsole.textContent = 'Copy'; }, 1500); }
    });

    const clearConsole = document.getElementById('clearConsole');
    if (clearConsole) clearConsole.addEventListener('click', () => this.console.clear());

    document.querySelectorAll('.view-tab[data-view]').forEach(btn => {
      btn.addEventListener('click', () => {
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
        if (this._segmentationVisible) {
          this.viewerController.setStageOpacity('segmentation', val, { apply: true, redraw: true });
        }
        const display = document.getElementById('overlayOpacityValue');
        if (display) display.textContent = `${Math.round(val * 100)}%`;
      });
    }

    this.setupWindowControls();
    this.bindPipelineInvalidationControls();

    const interpToggle = document.getElementById('interpolation');
    if (interpToggle) {
      interpToggle.addEventListener('change', (e) => {
        this.nv.setInterpolation(!e.target.checked);
        this.nv.drawScene();
      });
    }

    const colorbarToggle = document.getElementById('colorbarToggle');
    if (colorbarToggle) {
      colorbarToggle.addEventListener('change', (e) => {
        this.nv.opts.isColorbar = e.target.checked;
        this.nv.drawScene();
      });
    }

    const crosshairToggle = document.getElementById('crosshairToggle');
    if (crosshairToggle) {
      crosshairToggle.addEventListener('change', (e) => {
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
        if (this.nv.volumes?.length) {
          this.nv.volumes[0].colormap = e.target.value;
          this.nv.updateGLVolume();
        }
      });
    }

    const openInVesselCharter = document.getElementById('openInVesselCharter');
    if (openInVesselCharter) openInVesselCharter.addEventListener('click', () => { void this.openInVesselCharter(); });

    const clearResults = document.getElementById('clearResults');
    if (clearResults) clearResults.addEventListener('click', () => this.clearResults());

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

  _resetExampleModelIfNeeded(restoreDefaultModel) {
    if (restoreDefaultModel) {
      const modelSelect = document.getElementById('modelSelect');
      const defaultModel = Config.MODELS[0]?.id || 'manual';
      if (modelSelect && modelSelect.value !== defaultModel) {
        modelSelect.value = defaultModel;
        modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    this._lastInputWasExample = false;
  }

  setupDropZone() {
    const zone = document.getElementById('inputDropZone');
    if (!zone) return;

    zone.addEventListener('dragover', (e) => {
      e.preventDefault();
      zone.classList.add('dragover');
    });

    zone.addEventListener('dragleave', () => {
      zone.classList.remove('dragover');
    });

    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      zone.classList.remove('dragover');
      const items = e.dataTransfer?.items;
      if (!items?.length) return;
      this.runFileImport(() => {
        const files = Array.from(items, item => item.getAsFile?.()).filter(Boolean);
        if (files.some(isNiftiFile)) return this.fileIOController.handleFiles(files);
        return this.fileIOController.dicomController.convertDropItems(items);
      }).catch(() => {});
    });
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

  bindPipelineInvalidationControls() {
    const bind = (id, step, eventName = 'change') => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener(eventName, () => this.invalidatePipelineFrom(step));
    };

    bind('downsampleFactor', 'downsample');
    bind('denoiseMethodSelect', 'denoise');
    bind('modelSelect', 'inference');
    bind('overlapSelect', 'inference');
    bind('thresholdInput', 'inference', 'input');
    bind('minSizeInput', 'inference', 'input');
    bind('betMethodSelect', 'bet');
    bind('betFiInput', 'bet', 'input');
  }

  invalidatePipelineFrom(step) {
    if (this.inferenceExecutor.isRunning()) return;
    if (!this.inputFile) return;
    if (!this.isStepEnabled(step) && this.inferenceExecutor.getStepStatus(step) === 'pending') return;
    const invalidated = this.inferenceExecutor.invalidateFromStep(step, { includeSelf: true });
    if (!invalidated.nodes.length && !invalidated.stages.length) return;
    this.applyInvalidationToUI(invalidated, step);
  }

  applyInvalidationToUI(invalidated, changedStep) {
    for (const stage of invalidated.stages) {
      delete this.resultStageVisibility[stage];
    }

    for (const node of invalidated.nodes) {
      if (!Config.PIPELINE_STEPS.includes(node)) continue;
      this.updateStepBadge(node, node === changedStep ? 'pending' : '');
    }

    this.syncStepControls();

    if (invalidated.stages.includes('segmentation')) {
      this.cancelPendingHandoff('reset');
      this._segmentationVisible = true;
      const overlayControl = document.getElementById('overlayControl');
      if (overlayControl) overlayControl.classList.add('hidden');
    }
    if (invalidated.stages.includes('bet') || invalidated.stages.includes('brainmask')) {
      if (invalidated.stages.includes('brainmask')) this._brainMaskOverlayFile = null;
      if (invalidated.stages.includes('bet') && this.currentResultTab === 'bet') {
        this.currentResultTab = 'input';
      }
      const applyGroup = document.getElementById('applyBETGroup');
      if (applyGroup) applyGroup.classList.add('hidden');
    }

    this.rebuildResultsList();
    this.refreshResultsSection();
    this.refreshViewerLayerControls();
    void this.renderVisibleResults();
  }

  refreshResultsSection() {
    const resultsSection = document.getElementById('resultsSection');
    if (!resultsSection) return;
    if (this.inferenceExecutor.getStageOrder().length > 0) {
      resultsSection.classList.remove('hidden');
      resultsSection.classList.remove('collapsed');
    } else {
      resultsSection.classList.add('hidden');
      resultsSection.classList.add('collapsed');
    }
  }

  refreshViewerLayerControls() {
    // The visible control surface is the Results stage list. This no-op keeps
    // stage refresh call sites compact while avoiding a duplicate toggle strip.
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

  applyAutoContrast() {
    if (!this.nv.volumes.length) return;
    const vol = this.nv.volumes[0];

    // computeAutoWindow operates on vol.img which may be raw typed data
    // (e.g. Int16Array), but vol.cal_min/cal_max are in scaled space
    // (after NIfTI scl_slope/scl_inter). Convert using global_min/max.
    const { low, high, min: rawMin, max: rawMax } = computeAutoWindow(vol.img);

    let scaledLow = low;
    let scaledHigh = high;
    const rawRange = rawMax - rawMin;
    const scaledRange = vol.global_max - vol.global_min;
    if (rawRange > 0 && scaledRange > 0) {
      // Linear mapping: raw → scaled
      const slope = scaledRange / rawRange;
      const inter = vol.global_min - rawMin * slope;
      scaledLow = low * slope + inter;
      scaledHigh = high * slope + inter;
    }

    vol.cal_min = scaledLow;
    vol.cal_max = scaledHigh;
    this.nv.updateGLVolume();
    this.syncWindowControls();
  }

  syncWindowControls() {
    this.windowControls?.sync();
  }

  syncSlidersToVolume() {
    this.windowControls?.syncSliders();
  }

  downloadCurrentVolume() {
    if (!this.nv.volumes?.length) {
      this.updateOutput('No volume loaded');
      return;
    }
    // The current file can be an overlay. This action saves volume zero.
    const file = this.viewerController?.currentBaseFile;
    if (file) {
      downloadFile(file);
      this.updateOutput(`Downloaded: ${file.name}`);
      return;
    }
    const vol = this.nv.volumes[0];
    // NiiVue 0.68 also stores lossy signed int64 conversions as doubles.
    if (vol.img instanceof Float64Array) {
      this.updateOutput('Original file unavailable. Reload the 64-bit scan before downloading.');
      return;
    }
    const name = (vol.name || 'volume').replace(/\.nii(?:\.gz)?$/i, '');
    downloadArrayBuffer(createNiftiFromVolume(vol), `${name}.nii`);
    this.updateOutput(`Downloaded: ${name}.nii`);
  }


  saveScreenshot() {
    let filename = 'vesselboost_screenshot.png';
    if (this.nv.volumes?.length) {
      const name = (this.nv.volumes[0].name || 'volume').replace(/\.(nii|nii\.gz)$/i, '');
      filename = `${name}_screenshot.png`;
    }
    this.nv.saveScene(filename);
    this.updateOutput(`Screenshot saved: ${filename}`);
  }

  // ==================== File Handling ====================

  async onFileLoaded(file, { signal } = {}) {
    const generation = ++this._loadGeneration;
    await this.resetForNewFile();
    if (generation !== this._loadGeneration) return;
    signal?.throwIfAborted();

    this.setStepRunning('load');
    const abortLoad = () => {
      if (generation !== this._loadGeneration) return;
      this._loadGeneration += 1;
      if (this.inferenceExecutor.isRunning()) {
        this.inferenceExecutor.cancel();
      }
      this.progress.reset('Cancelled');
      this.syncStepControls();
    };
    signal?.addEventListener('abort', abortLoad, { once: true });

    try {
      const { inputData, viewerFile } = await prepareInputVolume(file);
      if (generation !== this._loadGeneration) return;
      signal?.throwIfAborted();

      this.inputFile = viewerFile;
      this._inputVisible = true;
      this.inferenceExecutor.setSourceFile(viewerFile, inputData);
      await this.viewerController.loadBaseVolume(viewerFile, { stage: 'input', visible: true });
      if (generation !== this._loadGeneration) return;
      signal?.throwIfAborted();

      this.applyDefaultBaseColormap();
      this.syncWindowControls();
      this.applyAutoContrast();
      this.refreshViewerLayerControls();

      // Send uncompressed NIfTI to worker and await 'load' completion before resolving.
      const loadDone = this.inferenceExecutor.waitForStep('load');
      loadDone.catch(() => {});
      await this.inferenceExecutor.loadVolume(inputData);
      await loadDone;
      if (generation !== this._loadGeneration) return;
      signal?.throwIfAborted();

      if (!this.inferenceExecutor.wasmAvailable) {
        throw new Error('Required VesselBoost preprocessing WASM is not initialized.');
      }
      if (!this._loadingExample && this._lastInputWasExample) {
        this._resetExampleModelIfNeeded(true);
      }
      this.syncStepControls();
    } catch (error) {
      if (generation !== this._loadGeneration) {
        signal?.throwIfAborted();
        return;
      }
      if (!error?.reportedByWorker && error?.name !== 'AbortError') {
        this.onInferenceError(error?.message || String(error));
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', abortLoad);
    }
  }

  async resetForNewFile() {
    this.cancelPendingHandoff('superseded');
    this._maskActionPending = false;
    this._preparingStep = false;
    if (this.inferenceExecutor.isRunning()) {
      this.inferenceExecutor.cancel();
    }

    this.inputFile = null;
    this.currentResultTab = 'input';
    this.currentRunningStep = null;
    this.abortUICheckpoint = null;
    this._inputVisible = true;
    this._segmentationVisible = true;
    this.viewerLayerVisibility = { image: true, vessels: true, brainmask: false };
    this.resultStageVisibility = {};
    this._overlaySliderValue = 0.5;
    this._lastLocationData = null;

    this.console.clear();
    this.progress.reset();
    this.resetStatusDisplay();
    this.resetProcessingInputs();
    this.resetViewerControls();

    await this.resetAllSteps();
    this.updateViewerInfo(null);
  }

  captureAbortUICheckpoint(step) {
    const sectionEnabled = {};
    const buttonsEnabled = {};

    for (const pipelineStep of ['n4', 'denoise', 'inference', 'bet']) {
      sectionEnabled[pipelineStep] = this.isStepEnabled(pipelineStep);
      buttonsEnabled[pipelineStep] = this.areStepButtonsEnabled(pipelineStep);
    }

    const applyGroup = document.getElementById('applyBETGroup');
    const applyBtn = document.getElementById('applyBETBtn');

    return {
      step,
      sectionEnabled,
      buttonsEnabled,
      applyBETVisible: applyGroup ? !applyGroup.classList.contains('hidden') : false,
      applyBETDisabled: applyBtn ? applyBtn.disabled : false,
      currentResultTab: this.currentResultTab || 'input',
      inputVisible: this._inputVisible,
      segmentationVisible: this._segmentationVisible,
      resultStageVisibility: { ...this.resultStageVisibility },
      overlaySliderValue: this._overlaySliderValue
    };
  }

  beginAbortableStep(step) {
    this.currentRunningStep = step;
    this.abortUICheckpoint = this.captureAbortUICheckpoint(step);
    this.inferenceExecutor.captureCheckpoint(step);
  }

  async abortCurrentStep() {
    if (this.cancelPendingHandoff('user-cancel')) return;
    if (!this.currentRunningStep || !this.inferenceExecutor.isRunning()) return;

    const abortedStep = this.currentRunningStep;
    const checkpoint = this.abortUICheckpoint;
    this.progress.setText('Aborting...');
    this.resetAbortControls();

    try {
      const restoreResult = await this.inferenceExecutor.abortCurrentStep();
      if (!restoreResult) return;
      await this.restoreUIFromAbortCheckpoint(checkpoint, abortedStep);
    } catch (error) {
      this.onInferenceError(error?.message || String(error));
    } finally {
      this.currentRunningStep = null;
      this.abortUICheckpoint = null;
    }
  }

  async restoreUIFromAbortCheckpoint(checkpoint, abortedStep) {
    this.setStatusError(false);
    this.progress.reset('Cancelled');
    this.resetAbortControls();

    for (const step of Config.PIPELINE_STEPS) {
      this.updateStepBadge(step, this.inferenceExecutor.getStepStatus(step));
    }

    if (abortedStep) {
      this.updateStepBadge(abortedStep, 'pending');
    }

    this.syncStepControls();

    const resultsSection = document.getElementById('resultsSection');
    if (resultsSection) {
      if (this.inferenceExecutor.getStageOrder().length > 0) {
        resultsSection.classList.remove('hidden');
        resultsSection.classList.remove('collapsed');
      } else {
        resultsSection.classList.add('hidden');
        resultsSection.classList.add('collapsed');
      }
    }

    const overlayControl = document.getElementById('overlayControl');
    if (overlayControl) {
      overlayControl.classList.toggle('hidden', !this.inferenceExecutor.getResult('segmentation'));
    }

    const applyGroup = document.getElementById('applyBETGroup');
    if (applyGroup) {
      applyGroup.classList.toggle('hidden', !checkpoint?.applyBETVisible);
    }
    const applyBtn = document.getElementById('applyBETBtn');
    if (applyBtn) {
      applyBtn.disabled = checkpoint?.applyBETDisabled ?? false;
    }

    this.currentResultTab = checkpoint?.currentResultTab || 'input';
    this._segmentationVisible = checkpoint?.segmentationVisible ?? true;
    this.resultStageVisibility = { ...(checkpoint?.resultStageVisibility || this.resultStageVisibility) };
    this._overlaySliderValue = checkpoint?.overlaySliderValue ?? 0.5;

    this.rebuildResultsList();

    const targetStage = (this.currentResultTab === 'input' || this.inferenceExecutor.getResult(this.currentResultTab))
      ? this.currentResultTab
      : 'input';

    if (targetStage !== 'input') {
      await this.renderVisibleResults();
    } else if (this.inputFile && targetStage) {
      await this.viewStage(targetStage);
    }

    this._inputVisible = checkpoint?.inputVisible ?? true;
    this.viewerController.setBaseOpacity(this._inputVisible ? 1 : 0);

    const opacitySlider = document.getElementById('overlayOpacity');
    if (opacitySlider) {
      opacitySlider.disabled = !this._segmentationVisible;
      opacitySlider.value = String(this._overlaySliderValue);
    }
    const opacityDisplay = document.getElementById('overlayOpacityValue');
    if (opacityDisplay) opacityDisplay.textContent = `${Math.round(this._overlaySliderValue * 100)}%`;

    if (this._segmentationVisible) {
      this.viewerController.setStageOpacity('segmentation', this._overlaySliderValue, { apply: true, redraw: true });
    } else {
      this.viewerController.setStageVisible('segmentation', false);
    }

    this.progress.setText('Cancelled');
    this.updateViewerInfo(this._lastLocationData);
  }

  // ==================== Pipeline Step Methods ====================

  updateDownsampleInfo() {
    const info = this.inferenceExecutor.getVolumeInfo();
    const el = document.getElementById('downsampleInfo');
    if (!el || !info) return;
    const dims = info.rasDims;
    const spacing = info.rasSpacing;
    const totalVoxels = dims[0] * dims[1] * dims[2];
    el.textContent = `Resolution: ${dims[0]}x${dims[1]}x${dims[2]} (${spacing.map(v => v.toFixed(3)).join('x')}mm), ${(totalVoxels / 1e6).toFixed(1)}M voxels`;
  }

  async ensureOptionalStepsSkippedBefore(targetStep) {
    const failedStep = getFailedOptionalStepBefore(
      targetStep,
      (step) => this.inferenceExecutor.getStepStatus(step)
    );
    if (failedStep) {
      throw new Error(`Cannot continue while ${STEP_LABELS[failedStep] || failedStep} has failed. Retry or explicitly skip it first.`);
    }

    const optionalSteps = getOptionalStepsBefore(targetStep);
    if (!optionalSteps.length) return;

    this.setAllStepButtonsEnabled(false);
    for (const step of optionalSteps) {
      const status = this.inferenceExecutor.getStepStatus(step);
      if (status === 'complete' || status === 'skipped') continue;
      if (status !== 'pending') {
        throw new Error(`Cannot skip ${STEP_LABELS[step] || step} in state "${status}". Retry or explicitly skip it first.`);
      }
      const hadDownsample = step === 'downsample' && this.inferenceExecutor.hasWorkerDownsample();
      const stepDone = this.inferenceExecutor.waitForStep(step);
      stepDone.catch(() => {});
      if (step === 'downsample') {
        await this.inferenceExecutor.skipDownsample();
        await stepDone;
        if (hadDownsample && this.inputFile) {
          await this.viewerController.loadBaseVolume(this.inputFile, {
            stage: 'input',
            visible: this.viewerLayerVisibility.image !== false
          });
          this.currentResultTab = 'input';
          this._inputVisible = true;
          this.applyDefaultBaseColormap();
          this.syncWindowControls();
          this.applyAutoContrast();
        }
      } else if (step === 'n4') {
        await this.inferenceExecutor.skipN4();
        await stepDone;
      } else if (step === 'denoise') {
        await this.inferenceExecutor.skipDenoise();
        await stepDone;
      }
    }
  }

  async runDownsample() {
    if (this.inferenceExecutor.isRunning() || this._preparingStep || !this.inputFile || !this.inferenceExecutor.wasmAvailable) return;
    const factorSelect = document.getElementById('downsampleFactor');
    const factor = factorSelect ? parseInt(factorSelect.value) : 2;
    const invalidated = this.inferenceExecutor.invalidateFromStep('downsample', { includeSelf: true });
    this.applyInvalidationToUI(invalidated, 'downsample');
    this.setStepRunning('downsample');
    await this.inferenceExecutor.downsample(factor);
  }

  async skipDownsample() {
    if (this.inferenceExecutor.isRunning() || this._preparingStep || !this.inputFile || !this.inferenceExecutor.wasmAvailable) return;
    const invalidated = this.inferenceExecutor.invalidateFromStep('downsample', { includeSelf: true });
    this.applyInvalidationToUI(invalidated, 'downsample');
    this.setAllStepButtonsEnabled(false);
    this.inferenceExecutor.skipDownsample();
    if (this.inputFile) {
      await this.viewerController.loadBaseVolume(this.inputFile, {
        stage: 'input',
        visible: this.viewerLayerVisibility.image !== false
      });
      this.currentResultTab = 'input';
      this._inputVisible = true;
      this.applyDefaultBaseColormap();
      this.syncWindowControls();
      this.applyAutoContrast();
    }
  }

  async runN4() {
    if (this.inferenceExecutor.isRunning() || this._preparingStep || !this.inputFile || !this.inferenceExecutor.wasmAvailable) return;
    this._preparingStep = true;
    try {
      await this.ensureOptionalStepsSkippedBefore('n4');
      this.beginAbortableStep('n4');
      const invalidated = this.inferenceExecutor.invalidateFromStep('n4', { includeSelf: true });
      this.applyInvalidationToUI(invalidated, 'n4');
      this.setStepRunning('n4');
      await this.inferenceExecutor.runN4();
    } finally {
      this._preparingStep = false;
      this.syncStepControls();
    }
  }

  async skipN4() {
    if (this.inferenceExecutor.isRunning() || this._preparingStep || !this.inputFile || !this.inferenceExecutor.wasmAvailable) return;
    const invalidated = this.inferenceExecutor.invalidateFromStep('n4', { includeSelf: true });
    this.applyInvalidationToUI(invalidated, 'n4');
    this.setAllStepButtonsEnabled(false);
    this.inferenceExecutor.skipN4();
    const downsampleResult = this.inferenceExecutor.getResult('downsample');
    const baseFile = downsampleResult?.file || this.inputFile;
    if (baseFile) {
      await this.viewerController.loadBaseVolume(baseFile, {
        stage: downsampleResult?.file ? 'downsample' : 'input',
        visible: this.viewerLayerVisibility.image !== false
      });
      this.currentResultTab = downsampleResult?.file ? 'downsample' : 'input';
      this._inputVisible = true;
      this.applyDefaultBaseColormap();
      this.syncWindowControls();
      this.applyAutoContrast();
    }
  }

  async runBET() {
    if (this.inferenceExecutor.isRunning() || this._preparingStep || !this.inputFile || !this.inferenceExecutor.wasmAvailable) return;
    const methodSelect = document.getElementById('betMethodSelect');
    const method = methodSelect ? methodSelect.value : 'bet';
    const betFiInput = document.getElementById('betFiInput');
    const fi = betFiInput ? parseFloat(betFiInput.value) : 0.5;
    this.beginAbortableStep('bet');
    const invalidated = this.inferenceExecutor.invalidateFromStep('bet', { includeSelf: true });
    this.applyInvalidationToUI(invalidated, 'bet');
    this.setStepRunning('bet');
    const modelBaseUrl = new URL(Config.MODEL_BASE_URL, window.location.href).href;
    await this.inferenceExecutor.runBET(fi, method, modelBaseUrl);
  }

  async skipBET() {
    if (this.inferenceExecutor.isRunning() || this._preparingStep || !this.inputFile || !this.inferenceExecutor.wasmAvailable) return;
    this.cancelPendingHandoff('reset');
    const invalidated = this.inferenceExecutor.invalidateFromStep('bet', { includeSelf: true });
    this.applyInvalidationToUI(invalidated, 'bet');
    this.setAllStepButtonsEnabled(false);
    this.inferenceExecutor.skipBET();
  }

  async applyBrainMask() {
    if (this.inferenceExecutor.isRunning()) return;
    this.cancelPendingHandoff('reset');
    const applyBtn = document.getElementById('applyBETBtn');
    if (applyBtn) applyBtn.disabled = true;
    this._maskActionPending = true;
    this.updateVesselCharterButton();
    try {
      await this.inferenceExecutor.applyBrainMask();
    } finally {
      this._maskActionPending = false;
      this.updateVesselCharterButton();
    }
  }

  async dilateBrainMask() {
    if (this.inferenceExecutor.isRunning()) return;
    this.cancelPendingHandoff('reset');
    const dilateBtn = document.getElementById('dilateBETBtn');
    if (dilateBtn) dilateBtn.disabled = true;
    this._maskActionPending = true;
    this.updateVesselCharterButton();
    try {
      await this.inferenceExecutor.dilateBrainMask(1);
    } finally {
      this._maskActionPending = false;
      this.updateVesselCharterButton();
    }
  }

  async erodeBrainMask() {
    if (this.inferenceExecutor.isRunning()) return;
    this.cancelPendingHandoff('reset');
    const erodeBtn = document.getElementById('erodeBETBtn');
    if (erodeBtn) erodeBtn.disabled = true;
    this._maskActionPending = true;
    this.updateVesselCharterButton();
    try {
      await this.inferenceExecutor.erodeBrainMask(1);
    } finally {
      this._maskActionPending = false;
      this.updateVesselCharterButton();
    }
  }

  async runDenoise() {
    if (this.inferenceExecutor.isRunning() || this._preparingStep || !this.inputFile || !this.inferenceExecutor.wasmAvailable) return;
    const methodSelect = document.getElementById('denoiseMethodSelect');
    const method = methodSelect ? methodSelect.value : 'bilateral';
    this._preparingStep = true;
    try {
      await this.ensureOptionalStepsSkippedBefore('denoise');
      this.beginAbortableStep('denoise');
      const invalidated = this.inferenceExecutor.invalidateFromStep('denoise', { includeSelf: true });
      this.applyInvalidationToUI(invalidated, 'denoise');
      this.setStepRunning('denoise');
      await this.inferenceExecutor.runDenoise(method);
    } finally {
      this._preparingStep = false;
      this.syncStepControls();
    }
  }

  async skipDenoise() {
    if (this.inferenceExecutor.isRunning() || this._preparingStep || !this.inputFile || !this.inferenceExecutor.wasmAvailable) return;
    const invalidated = this.inferenceExecutor.invalidateFromStep('denoise', { includeSelf: true });
    this.applyInvalidationToUI(invalidated, 'denoise');
    this.setAllStepButtonsEnabled(false);
    this.inferenceExecutor.skipDenoise();
    // Reload the latest preprocessing base (N4 > downsample > input)
    const n4Result = this.inferenceExecutor.getResult('n4');
    const downsampleResult = this.inferenceExecutor.getResult('downsample');
    const baseFile = n4Result?.file || downsampleResult?.file || this.inputFile;
    if (baseFile) {
      await this.viewerController.loadBaseVolume(baseFile, {
        stage: n4Result?.file ? 'n4' : (downsampleResult?.file ? 'downsample' : 'input'),
        visible: this.viewerLayerVisibility.image !== false
      });
      this.currentResultTab = n4Result?.file ? 'n4' : (downsampleResult?.file ? 'downsample' : 'input');
      this._inputVisible = true;
      this.applyDefaultBaseColormap();
      this.syncWindowControls();
      this.applyAutoContrast();
    }
  }

  async runSegmentation() {
    if (this.inferenceExecutor.isRunning() || this._preparingStep || !this.inputFile || !this.inferenceExecutor.wasmAvailable) return;

    const overlapSelect = document.getElementById('overlapSelect');
    const overlap = overlapSelect ? parseFloat(overlapSelect.value) : Config.INFERENCE_DEFAULTS.overlap;

    const thresholdInput = document.getElementById('thresholdInput');
    const threshold = thresholdInput ? parseFloat(thresholdInput.value) : Config.INFERENCE_DEFAULTS.probabilityThreshold;

    const minSizeInput = document.getElementById('minSizeInput');
    const minComponentSize = minSizeInput ? parseInt(minSizeInput.value, 10) : Config.INFERENCE_DEFAULTS.minComponentSize;

    // Get selected model from dropdown
    const modelSelect = document.getElementById('modelSelect');
    const selectedModelId = modelSelect ? modelSelect.value : 'manual';
    const selectedModel = Config.MODELS.find(m => m.id === selectedModelId) || Config.MODELS[0];

    const modelBaseUrl = new URL(Config.MODEL_BASE_URL, window.location.href).href;
    this._preparingStep = true;
    try {
      await this.ensureOptionalStepsSkippedBefore('inference');
      this.beginAbortableStep('inference');

      const invalidated = this.inferenceExecutor.invalidateFromStep('inference', { includeSelf: true });
      this.applyInvalidationToUI(invalidated, 'inference');

      this.setStepRunning('inference');
      await this.inferenceExecutor.runInference({
        overlap,
        threshold,
        minComponentSize,
        modelName: selectedModel.name,
        patchSize: selectedModel.patchSize,
        modelBaseUrl
      });
    } finally {
      this._preparingStep = false;
      this.syncStepControls();
    }
  }

  // ==================== Step UI Management ====================

  setStepRunning(step) {
    this.cancelPendingHandoff('superseded');
    this.updateStepBadge(step, 'running');
    this.setAllStepButtonsEnabled(false);
    const cancellable = ABORTABLE_STEPS.includes(step) && this.currentRunningStep === step;
    this.setStatusError(false);
    this.progress.begin(`${STEP_LABELS[step] || 'Processing'}...`, { cancellable });
    this.updateVesselCharterButton();
  }

  setAllStepButtonsEnabled(enabled) {
    for (const step of Config.PIPELINE_STEPS) {
      if (step === 'load') continue;
      this.setStepButtonsEnabled(step, enabled);
    }
  }

  syncStepControls() {
    const { sections, buttons } = getEnabledSteps({
      hasInput: Boolean(this.inputFile),
      wasmAvailable: Boolean(this.inferenceExecutor.wasmAvailable),
      loadStatus: this.inferenceExecutor.getStepStatus('load'),
      inferenceStatus: this.inferenceExecutor.getStepStatus('inference'),
      stepStatuses: {
        downsample: this.inferenceExecutor.getStepStatus('downsample'),
        n4: this.inferenceExecutor.getStepStatus('n4'),
        denoise: this.inferenceExecutor.getStepStatus('denoise'),
      },
      isRunning: this.inferenceExecutor.isRunning() || this._preparingStep,
    });
    for (const step of Config.PIPELINE_STEPS) {
      if (step === 'load') continue;
      this.setStepEnabled(step, sections.has(step));
      this.setStepButtonsEnabled(step, buttons.has(step));
    }
  }

  setStatusError(isError) {
    document.getElementById('statusText')?.classList.toggle('error', Boolean(isError));
  }

  getStepSectionId(step) {
    const sectionMap = {
      'load': null,
      'downsample': 'stepDownsampleSection',
      'n4': 'stepN4Section',
      'bet': 'stepBETSection',
      'denoise': 'stepDenoiseSection',
      'inference': 'stepInferenceSection'
    };
    return sectionMap[step] || null;
  }

  getStepButtonIds(step) {
    const buttonMap = {
      'downsample': ['runDownsampleBtn', 'skipDownsampleBtn'],
      'n4': ['runN4Btn', 'skipN4Btn'],
      'bet': ['runBETBtn', 'skipBETBtn'],
      'denoise': ['runDenoiseBtn', 'skipDenoiseBtn'],
      'inference': ['runSegmentation']
    };
    return buttonMap[step] || [];
  }

  isStepEnabled(step) {
    const sectionId = this.getStepSectionId(step);
    if (!sectionId) return false;
    const section = document.getElementById(sectionId);
    return !!section && !section.classList.contains('step-disabled');
  }

  areStepButtonsEnabled(step) {
    const buttonIds = this.getStepButtonIds(step);
    if (buttonIds.length === 0) return false;
    return buttonIds.every(id => {
      const btn = document.getElementById(id);
      return !!btn && !btn.disabled;
    });
  }

  resetAbortControls() {
    this.progress.setCancellable(false);
  }

  async resetAllSteps() {
    await this.maskEditor.cancel();

    // Reset worker state
    if (this.inferenceExecutor.isReady()) {
      await this.inferenceExecutor.resetWorkerState();
    }

    this.currentRunningStep = null;
    this.abortUICheckpoint = null;

    // Reset all UI step sections
    for (const step of Config.PIPELINE_STEPS) {
      this.updateStepBadge(step, '');
      this.setStepEnabled(step, false);
      this.setStepButtonsEnabled(step, false);
    }

    // Reset results
    this.inferenceExecutor.clearResults();
    this.disableAllResultTabs();

    const resultsSection = document.getElementById('resultsSection');
    if (resultsSection) {
      resultsSection.classList.add('hidden');
      resultsSection.classList.add('collapsed');
    }

    const overlayControl = document.getElementById('overlayControl');
    if (overlayControl) overlayControl.classList.add('hidden');

    const applyGroup = document.getElementById('applyBETGroup');
    if (applyGroup) applyGroup.classList.add('hidden');

    this.resetAbortControls();
  }

  resetStatusDisplay() {
    this.setStatusError(false);
    this.progress.reset('Ready');
  }

  resetProcessingInputs() {
    // Reset downsample
    const downsampleFactor = document.getElementById('downsampleFactor');
    if (downsampleFactor) downsampleFactor.value = '2';
    const downsampleInfo = document.getElementById('downsampleInfo');
    if (downsampleInfo) downsampleInfo.textContent = 'Loading volume info...';

    // Reset BET method to SynthStrip (default)
    const betMethodSelect = document.getElementById('betMethodSelect');
    if (betMethodSelect) {
      betMethodSelect.value = 'synthstrip';
      const fiGroup = document.getElementById('betFiGroup');
      if (fiGroup) fiGroup.style.display = 'none';
    }

    const betFiInput = document.getElementById('betFiInput');
    if (betFiInput) betFiInput.value = String(Config.INFERENCE_DEFAULTS.fractionalIntensity);

    const overlapSelect = document.getElementById('overlapSelect');
    if (overlapSelect) overlapSelect.value = String(Config.INFERENCE_DEFAULTS.overlap);

    const thresholdInput = document.getElementById('thresholdInput');
    if (thresholdInput) thresholdInput.value = String(Config.INFERENCE_DEFAULTS.probabilityThreshold);

    const minSizeInput = document.getElementById('minSizeInput');
    if (minSizeInput) minSizeInput.value = String(Config.INFERENCE_DEFAULTS.minComponentSize);
  }

  resetViewerControls() {
    document.querySelectorAll('.view-tab[data-view]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.view === 'multiplanar');
    });
    this.viewerController.setViewType('multiplanar');

    const rangeMin = document.getElementById('rangeMin');
    if (rangeMin) rangeMin.value = '0';
    const rangeMax = document.getElementById('rangeMax');
    if (rangeMax) rangeMax.value = '100';
    const rangeSelected = document.getElementById('rangeSelected');
    if (rangeSelected) {
      rangeSelected.style.left = '0%';
      rangeSelected.style.width = '100%';
    }

    const windowMin = document.getElementById('windowMin');
    if (windowMin) windowMin.value = '';
    const windowMax = document.getElementById('windowMax');
    if (windowMax) windowMax.value = '';

    const overlayControl = document.getElementById('overlayControl');
    if (overlayControl) overlayControl.classList.add('hidden');

    const applyGroup = document.getElementById('applyBETGroup');
    if (applyGroup) applyGroup.classList.add('hidden');

    const opacitySlider = document.getElementById('overlayOpacity');
    if (opacitySlider) {
      opacitySlider.disabled = false;
      opacitySlider.value = '0.5';
    }
    const opacityDisplay = document.getElementById('overlayOpacityValue');
    if (opacityDisplay) opacityDisplay.textContent = '50%';

    const colormapSelect = document.getElementById('colormapSelect');
    if (colormapSelect) colormapSelect.value = 'gray';

    const interpolationToggle = document.getElementById('interpolation');
    if (interpolationToggle) interpolationToggle.checked = false;
    this.nv.setInterpolation(true);

    const colorbarToggle = document.getElementById('colorbarToggle');
    if (colorbarToggle) colorbarToggle.checked = false;
    this.nv.opts.isColorbar = false;

    const crosshairToggle = document.getElementById('crosshairToggle');
    if (crosshairToggle) crosshairToggle.checked = true;
    this.nv.setCrosshairWidth(Config.VIEWER_CONFIG.crosshairWidth ?? 1);

    const downloadBtn = document.getElementById('downloadCurrentVolume');
    if (downloadBtn) downloadBtn.disabled = true;

    this.nv.drawScene();
  }

  applyDefaultBaseColormap() {
    const colormapSelect = document.getElementById('colormapSelect');
    const colormap = colormapSelect?.value || 'gray';
    if (!this.nv.volumes?.length) return;
    this.nv.volumes[0].colormap = colormap;
    this.nv.updateGLVolume();
  }

  async onStepComplete(step) {
    const status = this.inferenceExecutor.getStepStatus(step);
    this.updateStepBadge(step, status);

    if (this.currentRunningStep === step) {
      this.currentRunningStep = null;
      this.abortUICheckpoint = null;
    }

    if (!this._preparingStep) {
      this.progress.end(`${STEP_LABELS[step] || 'Step'} complete`);
    }

    if (step === 'load') {
      this.updateDownsampleInfo();
    }

    this.syncStepControls();

    // Handle post-segmentation BET preview and mask adjustment updates
    switch (step) {
      case 'bet': {
        const applyGroup = document.getElementById('applyBETGroup');
        if (status === 'skipped') {
          // Hide apply button when BET is skipped/undone
          if (applyGroup) applyGroup.classList.add('hidden');
          // Show segmentation overlay (reverted to previous mask state)
          const segResult = this.inferenceExecutor.getResult('segmentation');
          const segFile = segResult?.file;
          const downsampleResult = this.inferenceExecutor.getResult('downsample');
          const betBaseFile = downsampleResult?.file || this.inputFile;
          if (segFile && betBaseFile) {
            await this.viewerController.loadVolumeStack([
              {
                file: betBaseFile,
                stage: downsampleResult?.file ? 'downsample' : 'input',
                visible: this.viewerLayerVisibility.image !== false
              },
              {
                file: segFile,
                colormap: 'vesselboost',
                opacity: 1.0,
                stage: 'segmentation',
                visible: this.viewerLayerVisibility.vessels !== false
              }
            ]);
            this._inputVisible = false;
            this.viewerController.setBaseOpacity(0);
            this._segmentationVisible = true;
            this._overlaySliderValue = 1.0;
            this.viewerController.setStageOpacity('segmentation', 1.0, { apply: true, redraw: true });
            const opacitySlider = document.getElementById('overlayOpacity');
            if (opacitySlider) opacitySlider.value = 1.0;
            const opacityDisplay = document.getElementById('overlayOpacityValue');
            if (opacityDisplay) opacityDisplay.textContent = '100%';
            this.syncWindowControls();
          }
        } else {
          // Show brain extraction result with segmentation overlay
          const betResult = this.inferenceExecutor.getResult('bet');
          const segResult = this.inferenceExecutor.getResult('segmentation');
          if (betResult?.file) {
            this.setExclusiveVisibleImageStage('bet');
            await this.viewerController.loadBaseVolume(betResult.file, {
              stage: 'bet',
              visible: this.viewerLayerVisibility.image !== false
            });
            this.currentResultTab = 'bet';
            this._inputVisible = true;
            this.applyDefaultBaseColormap();
            this.syncWindowControls();
            this.applyAutoContrast();
            // Overlay segmentation on the brain-extracted image
            if (segResult?.file) {
              await this.viewerController.loadOverlay(segResult.file, 'vesselboost', 0.5, {
                stage: 'segmentation',
                visible: this.viewerLayerVisibility.vessels !== false
              });
              this._segmentationVisible = true;
              this._overlaySliderValue = 0.5;
              const opacitySlider = document.getElementById('overlayOpacity');
              if (opacitySlider) opacitySlider.value = 0.5;
              const opacityDisplay = document.getElementById('overlayOpacityValue');
              if (opacityDisplay) opacityDisplay.textContent = '50%';
            }
          }
          if (applyGroup) applyGroup.classList.remove('hidden');
          const applyBtn = document.getElementById('applyBETBtn');
          if (applyBtn) applyBtn.disabled = false;
          const dilateBtn = document.getElementById('dilateBETBtn');
          if (dilateBtn) dilateBtn.disabled = false;
          const erodeBtn = document.getElementById('erodeBETBtn');
          if (erodeBtn) erodeBtn.disabled = false;
        }
        await this.renderVisibleResults();
        this.rebuildResultsList();
        break;
      }
      case 'apply-brain-mask': {
        // Show brain-extracted image as base with updated segmentation as overlay
        const betResult = this.inferenceExecutor.getResult('bet');
        const segResult = this.inferenceExecutor.getResult('segmentation');
        if (betResult?.file) {
          await this.viewerController.loadBaseVolume(betResult.file, {
            stage: 'bet',
            visible: this.viewerLayerVisibility.image !== false
          });
          this.currentResultTab = 'bet';
          this._inputVisible = true;
          this.applyDefaultBaseColormap();
          this.syncWindowControls();
          this.applyAutoContrast();
          if (segResult?.file) {
            await this.viewerController.loadOverlay(segResult.file, 'vesselboost', 0.5, {
              stage: 'segmentation',
              visible: this.viewerLayerVisibility.vessels !== false
            });
            this._segmentationVisible = true;
            this._overlaySliderValue = 0.5;
            const opacitySlider = document.getElementById('overlayOpacity');
            if (opacitySlider) opacitySlider.value = 0.5;
            const opacityDisplay = document.getElementById('overlayOpacityValue');
            if (opacityDisplay) opacityDisplay.textContent = '50%';
          }
        }
        this.rebuildResultsList();
        // Keep dilation/erosion controls visible for further adjustments
        const dilateBtn = document.getElementById('dilateBETBtn');
        if (dilateBtn) dilateBtn.disabled = false;
        const erodeBtn = document.getElementById('erodeBETBtn');
        if (erodeBtn) erodeBtn.disabled = false;
        const applyBtn = document.getElementById('applyBETBtn');
        if (applyBtn) applyBtn.disabled = false;
        await this.renderVisibleResults();
        this.rebuildResultsList();
        break;
      }
      case 'dilate-brain-mask': {
        // Refresh the BET preview with dilated mask + segmentation overlay
        const betResult = this.inferenceExecutor.getResult('bet');
        const segResult = this.inferenceExecutor.getResult('segmentation');
        if (betResult?.file) {
          await this.viewerController.loadBaseVolume(betResult.file, {
            stage: 'bet',
            visible: this.viewerLayerVisibility.image !== false
          });
          this.currentResultTab = 'bet';
          this._inputVisible = true;
          this.applyDefaultBaseColormap();
          this.syncWindowControls();
          this.applyAutoContrast();
          if (segResult?.file) {
            await this.viewerController.loadOverlay(segResult.file, 'vesselboost', 0.5, {
              stage: 'segmentation',
              visible: this.viewerLayerVisibility.vessels !== false
            });
            this._segmentationVisible = true;
            this._overlaySliderValue = 0.5;
            const opacitySlider = document.getElementById('overlayOpacity');
            if (opacitySlider) opacitySlider.value = 0.5;
            const opacityDisplay = document.getElementById('overlayOpacityValue');
            if (opacityDisplay) opacityDisplay.textContent = '50%';
          }
        }
        const dilateBtn = document.getElementById('dilateBETBtn');
        if (dilateBtn) dilateBtn.disabled = false;
        const erodeBtn = document.getElementById('erodeBETBtn');
        if (erodeBtn) erodeBtn.disabled = false;
        const applyBtn = document.getElementById('applyBETBtn');
        if (applyBtn) applyBtn.disabled = false;
        await this.renderVisibleResults();
        this.rebuildResultsList();
        break;
      }
      case 'erode-brain-mask': {
        // Refresh the BET preview with eroded mask + segmentation overlay
        const betResult = this.inferenceExecutor.getResult('bet');
        const segResult = this.inferenceExecutor.getResult('segmentation');
        if (betResult?.file) {
          await this.viewerController.loadBaseVolume(betResult.file, {
            stage: 'bet',
            visible: this.viewerLayerVisibility.image !== false
          });
          this.currentResultTab = 'bet';
          this._inputVisible = true;
          this.applyDefaultBaseColormap();
          this.syncWindowControls();
          this.applyAutoContrast();
          if (segResult?.file) {
            await this.viewerController.loadOverlay(segResult.file, 'vesselboost', 0.5, {
              stage: 'segmentation',
              visible: this.viewerLayerVisibility.vessels !== false
            });
            this._segmentationVisible = true;
            this._overlaySliderValue = 0.5;
            const opacitySlider = document.getElementById('overlayOpacity');
            if (opacitySlider) opacitySlider.value = 0.5;
            const opacityDisplay = document.getElementById('overlayOpacityValue');
            if (opacityDisplay) opacityDisplay.textContent = '50%';
          }
        }
        const dilateBtnE = document.getElementById('dilateBETBtn');
        if (dilateBtnE) dilateBtnE.disabled = false;
        const erodeBtnE = document.getElementById('erodeBETBtn');
        if (erodeBtnE) erodeBtnE.disabled = false;
        const applyBtnE = document.getElementById('applyBETBtn');
        if (applyBtnE) applyBtnE.disabled = false;
        await this.renderVisibleResults();
        this.rebuildResultsList();
        break;
      }
    }

    // Load stage data into viewer for preprocessing steps
    // (stageData is already handled in handleStageData)
  }

  onVolumeInfo(info) {
    this.updateDownsampleInfo();
  }

  updateStepBadge(step, status) {
    const badgeMap = {
      'load': 'stepN4Badge', // load doesn't have its own badge, reusing
      'downsample': 'stepDownsampleBadge',
      'n4': 'stepN4Badge',
      'bet': 'stepBETBadge',
      'denoise': 'stepDenoiseBadge',
      'inference': 'stepInferenceBadge'
    };
    // Load step doesn't have a visible badge
    if (step === 'load') return;

    const badge = document.getElementById(badgeMap[step]);
    if (!badge) return;

    badge.className = 'step-badge';
    badge.textContent = '';

    switch (status) {
      case 'running':
        badge.classList.add('badge-running');
        badge.textContent = 'Running';
        break;
      case 'complete':
        badge.classList.add('badge-complete');
        badge.textContent = 'Done';
        break;
      case 'skipped':
        badge.classList.add('badge-skipped');
        badge.textContent = 'Skipped';
        break;
      case 'pending':
        badge.classList.add('badge-pending');
        badge.textContent = 'Pending';
        break;
      case 'failed':
        badge.classList.add('badge-skipped');
        badge.textContent = 'Failed';
        break;
    }
  }

  setStepEnabled(step, enabled) {
    const sectionId = this.getStepSectionId(step);
    if (!sectionId) return;

    const section = document.getElementById(sectionId);
    if (!section) return;

    if (enabled) {
      section.classList.remove('step-disabled');
    } else {
      section.classList.add('step-disabled');
    }
  }

  setStepButtonsEnabled(step, enabled) {
    const buttons = this.getStepButtonIds(step);
    if (!buttons) return;

    for (const id of buttons) {
      const btn = document.getElementById(id);
      if (btn) btn.disabled = !enabled;
    }
  }

  resetUIDownstream(fromStep) {
    const steps = ['downsample', 'n4', 'denoise', 'inference', 'bet'];
    const idx = steps.indexOf(fromStep);
    if (idx < 0) return;

    for (let i = idx + 1; i < steps.length; i++) {
      // BET re-run does NOT reset downstream
      if (fromStep === 'bet') break;
      this.updateStepBadge(steps[i], '');
      this.setStepEnabled(steps[i], false);
      this.setStepButtonsEnabled(steps[i], false);
    }
  }

  // ==================== Results ====================

  async handleStageData(data) {
    if (data.stage === 'segmentation') {
      this.cancelPendingHandoff('reset');
    }
    const resultsSection = document.getElementById('resultsSection');
    if (resultsSection) {
      resultsSection.classList.remove('hidden');
      resultsSection.classList.remove('collapsed');
    }

    this.ensureResultStageVisibility(data.stage);
    if (isImageResultStage(data.stage)) {
      this.setExclusiveVisibleImageStage(data.stage);
    } else if (data.stage === 'segmentation') {
      this.setResultStageVisibleState('segmentation', true);
    }

    await this.renderVisibleResults();
    this.rebuildResultsList();

    if (data.stage === 'segmentation') {
      const overlayControl = document.getElementById('overlayControl');
      if (overlayControl) overlayControl.classList.remove('hidden');
    }
    this.refreshViewerLayerControls();
  }

  ensureResultStageVisibility(stage) {
    if (!getResultDisplay(stage)) return;
    if (!Object.prototype.hasOwnProperty.call(this.resultStageVisibility, stage)) {
      this.setResultStageVisibleState(stage, defaultResultVisibility(stage));
    }
  }

  setResultStageVisibleState(stage, visible) {
    if (!getResultDisplay(stage)) return;
    this.resultStageVisibility[stage] = !!visible;
    if (stage === 'segmentation') {
      this._segmentationVisible = !!visible;
      this.viewerLayerVisibility.vessels = !!visible;
    }
    if (stage === 'brainmask') {
      this.viewerLayerVisibility.brainmask = !!visible;
    }
  }

  setExclusiveVisibleImageStage(stage) {
    if (!isImageResultStage(stage)) return;
    for (const resultStage of this.inferenceExecutor.getStageOrder()) {
      if (isImageResultStage(resultStage)) {
        this.setResultStageVisibleState(resultStage, resultStage === stage);
      }
    }
    this.setResultStageVisibleState(stage, true);
    this.currentResultTab = stage;
    this._inputVisible = true;
    this.viewerLayerVisibility.image = true;
  }

  isResultStageVisible(stage) {
    return isResultStageVisible(stage, this.resultStageVisibility);
  }

  async setResultStageVisible(stage, visible) {
    this.ensureResultStageVisibility(stage);
    this.setResultStageVisibleState(stage, visible);
    if (visible && isImageResultStage(stage)) {
      this.currentResultTab = stage;
      this._inputVisible = true;
      this.viewerLayerVisibility.image = true;
    }
    await this.renderVisibleResults();
    this.rebuildResultsList();
    this.refreshViewerLayerControls();
  }

  async renderVisibleResults() {
    await this.maskEditor.cancel();
    return this.renderResultStack();
  }

  async renderResultStack() {
    const stages = this.inferenceExecutor.getStageOrder();
    const results = this.inferenceExecutor.getResults();
    const stack = buildResultVolumeStack({
      stages,
      results,
      visibility: this.resultStageVisibility,
      preferredBaseStage: this.currentResultTab,
      segmentationOpacity: this._overlaySliderValue
    });

    if (!stack.length) {
      if (stages.some(stage => getResultDisplay(stage) && results[stage]?.file)) {
        this.viewerController.clearVolumes();
        this._inputVisible = false;
      }
      this.updateOverlayControlState();
      this.updateResultButtonStates();
      this.updateViewerInfo(this._lastLocationData);
      return false;
    }

    const ok = await this.viewerController.loadVolumeStack(stack);
    if (!ok) return false;

    const baseEntry = stack[0];
    if (isImageResultStage(baseEntry.stage)) {
      this.currentResultTab = baseEntry.stage;
      this._inputVisible = baseEntry.visible !== false;
      this.viewerLayerVisibility.image = this._inputVisible;
      if (baseEntry.visible !== false) {
        this.applyDefaultBaseColormap();
        this.syncWindowControls();
        this.applyAutoContrast();
      }
    } else {
      this._inputVisible = true;
    }

    this._segmentationVisible = this.isResultStageVisible('segmentation');
    this.viewerLayerVisibility.vessels = this._segmentationVisible;
    this.viewerLayerVisibility.brainmask = this.isResultStageVisible('brainmask');
    this.updateOverlayControlState();
    this.updateResultButtonStates();
    this.updateViewerInfo(this._lastLocationData);
    return true;
  }

  updateOverlayControlState() {
    const hasSegmentation = !!this.inferenceExecutor.getResult('segmentation');
    const overlayControl = document.getElementById('overlayControl');
    if (overlayControl) overlayControl.classList.toggle('hidden', !hasSegmentation);

    const opacitySlider = document.getElementById('overlayOpacity');
    if (opacitySlider) {
      opacitySlider.disabled = !hasSegmentation || !this.isResultStageVisible('segmentation');
      opacitySlider.value = String(this._overlaySliderValue);
    }

    const opacityDisplay = document.getElementById('overlayOpacityValue');
    if (opacityDisplay) opacityDisplay.textContent = `${Math.round(this._overlaySliderValue * 100)}%`;
  }

  updateResultButtonStates() {
    const container = document.getElementById('stageButtons');
    if (!container) return;
    container.querySelectorAll('.view-btn').forEach(btn => {
      const stage = btn.dataset.stage;
      btn.classList.toggle('active', this.isResultStageVisible(stage));
      btn.title = `${this.isResultStageVisible(stage) ? 'Hide' : 'Show'} ${Config.STAGE_NAMES[stage] || stage}`;
    });
  }

  rebuildResultsList() {
    const container = document.getElementById('stageButtons');
    if (!container) return;
    container.innerHTML = '';

    const stages = this.inferenceExecutor.getStageOrder();
    const dlSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
    const viewSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';

    // Build all rows with uniform layout: eye icon + label + download button
    const allStages = [...stages];

    for (const stage of allStages) {
      if (!getResultDisplay(stage)) continue;
      this.ensureResultStageVisibility(stage);

      const row = document.createElement('div');
      row.className = 'volume-toggle';

      const viewBtn = document.createElement('button');
      viewBtn.className = 'view-btn';
      viewBtn.title = `${this.isResultStageVisible(stage) ? 'Hide' : 'Show'} ${Config.STAGE_NAMES[stage] || stage}`;
      viewBtn.innerHTML = viewSvg;
      viewBtn.dataset.stage = stage;
      viewBtn.classList.toggle('active', this.isResultStageVisible(stage));
      viewBtn.addEventListener('click', () => {
        this.setResultStageVisible(stage, !this.isResultStageVisible(stage));
      });
      row.appendChild(viewBtn);

      const result = this.inferenceExecutor.getResult(stage);
      const name = Config.STAGE_NAMES[stage] || stage;
      const label = document.createElement('span');
      label.className = 'stage-label';
      label.textContent = result?.edited === true ? `${name} (edited)` : name;
      row.appendChild(label);

      if (result?.editable === true) {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'nd-edit-btn';
        editBtn.textContent = 'Edit';
        editBtn.title = 'Edit in the viewer';
        editBtn.disabled = this.maskEditor.session.state !== 'idle';
        editBtn.addEventListener('click', () => this.editResult(stage));
        row.appendChild(editBtn);
      }

      // Download button (not for input — user already has the file)
      if (stage !== 'input') {
        const dlBtn = document.createElement('button');
        dlBtn.className = 'download-btn';
        dlBtn.title = `Download ${Config.STAGE_NAMES[stage] || stage}`;
        dlBtn.innerHTML = dlSvg;
        dlBtn.addEventListener('click', () => this.inferenceExecutor.downloadStage(stage));
        row.appendChild(dlBtn);
      }

      container.appendChild(row);
    }
    this.updateVesselCharterButton();
  }

  async runFileImport(work) {
    this.cancelPendingHandoff('reset');
    this._pendingImports += 1;
    this.updateVesselCharterButton();
    try {
      return await work();
    } finally {
      this._pendingImports = Math.max(0, this._pendingImports - 1);
      this.updateVesselCharterButton();
    }
  }

  cancelPendingHandoff(mode = 'reset') {
    const controller = this._handoffController;
    if (!controller) return false;
    this._handoffController = null;
    controller.abort();
    this.updateVesselCharterButton();
    if (mode === 'user-cancel') {
      this.progress.reset('Cancelled');
    } else if (mode === 'reset') {
      this.progress.reset('Ready');
    }
    return true;
  }

  updateVesselCharterButton() {
    const group = document.getElementById('vesselCharterActions');
    const button = document.getElementById('openInVesselCharter');
    if (!button) return;
    const hasSegmentation = Boolean(this.inferenceExecutor.getResult('segmentation')?.file);
    if (group) group.hidden = !hasSegmentation;
    button.hidden = !hasSegmentation;
    button.disabled = !hasSegmentation
      || Boolean(this._handoffController)
      || this._maskActionPending
      || this._pendingImports > 0
      || this.inferenceExecutor.isRunning()
      || this.maskEditor.session.state !== 'idle';
  }

  async openInVesselCharter() {
    const segResult = this.inferenceExecutor.getResult('segmentation');
    if (
      !segResult?.file
      || this._handoffController
      || this._maskActionPending
      || this._pendingImports > 0
      || this.inferenceExecutor.isRunning()
      || this.maskEditor.session.state !== 'idle'
    ) {
      return;
    }
    const file = buildVesselCharterHandoffFile(segResult.file, this.inputFile, {
      edited: segResult.edited === true
    });
    if (!file) return;
    const controller = new AbortController();
    this._handoffController = controller;
    this.updateVesselCharterButton();
    this.setStatusError(false);
    this.progress.begin('Opening segmentation in VesselCharter…');
    try {
      await sendHandoff({
        target: 'vesselcharter',
        source: { app: 'vesselboost', title: 'VesselBoost' },
        files: [file],
        signal: controller.signal,
      });
      this.progress.setCancellable(false);
      // Re-enable cleanly if the browser restores this page from bfcache via Back.
      window.addEventListener('pageshow', (event) => {
        if (!event.persisted || this._handoffController !== controller) return;
        this._handoffController = null;
        this.progress.end(`Sent ${file.name} to VesselCharter`);
        this.updateVesselCharterButton();
      }, { once: true });
    } catch (error) {
      if (this._handoffController === controller) {
        this._handoffController = null;
      }
      this.updateVesselCharterButton();
      if (controller.signal.aborted || error?.name === 'AbortError') {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.setStatusError(true);
      this.progress.end(message, { success: false });
      this.updateOutput(`VesselCharter handoff failed: ${message}`);
    }
  }

  async editResult(stage) {
    const result = this.inferenceExecutor.getResult(stage);
    if (!result?.file || this.inferenceExecutor.isRunning()) return;
    this.cancelPendingHandoff('reset');
    this._maskActionPending = true;
    this.setEditButtonsEnabled(false);
    this.setStatusError(false);
    try {
      const { visibility, baseStage, stack } = buildEditVolumeStack({
        stage,
        sourceFile: this.inputFile,
        stages: this.inferenceExecutor.getStageOrder(),
        results: this.inferenceExecutor.getResults(),
        visibility: this.resultStageVisibility,
        preferredBaseStage: this.currentResultTab,
        segmentationOpacity: this._overlaySliderValue
      });
      for (const [visibleStage, visible] of Object.entries(visibility)) this.setResultStageVisibleState(visibleStage, visible);
      if (isImageResultStage(baseStage)) this.currentResultTab = baseStage;
      if (!await this.viewerController.loadVolumeStack(stack)) throw new Error(`Could not show ${Config.STAGE_NAMES[stage] || stage} over its image`);
      this.applyDefaultBaseColormap();
      this.syncWindowControls();
      this.applyAutoContrast();
      this.updateResultButtonStates();
      this.refreshViewerLayerControls();
      const started = await this.maskEditor.start({
        stage,
        file: result.file,
        label: Config.STAGE_NAMES[stage] || stage,
        overlayIndex: stack.findIndex(entry => entry.stage === stage)
      });
      if (!started) this.setEditButtonsEnabled(true);
    } catch (error) {
      this.onMaskEditError(error);
    } finally {
      this._maskActionPending = false;
      this.updateVesselCharterButton();
    }
  }

  async onMaskApplied(stage, file, original) {
    if (stage === 'segmentation') {
      this.cancelPendingHandoff('reset');
    }
    this.inferenceExecutor.replaceWithEdit(stage, file, original);
    this.updateOutput(`Applied manual edits to ${file.name}`);
    this.progress.setText('Ready');
    await this.renderResultStack();
    this.rebuildResultsList();
    this.refreshViewerLayerControls();
  }

  onMaskEditClosed() {
    this.setEditButtonsEnabled(true);
    this.progress.setText('Ready');
  }

  onMaskEditError(error) {
    this.setEditButtonsEnabled(true);
    const message = error?.message || String(error);
    this.updateOutput(`Mask editing failed: ${message}`);
    this.progress.end(`Error: ${message}`, { success: false });
    this.setStatusError(true);
  }

  setEditButtonsEnabled(enabled) {
    document.querySelectorAll('#stageButtons .nd-edit-btn').forEach(btn => { btn.disabled = !enabled || this.maskEditor.session.state !== 'idle'; });
    this.updateVesselCharterButton();
  }

  async viewStage(stage) {
    if (!this.inferenceExecutor.getResult(stage)?.file) return;
    await this.setResultStageVisible(stage, true);
  }

  toggleInputVisibility(visible) {
    this._inputVisible = visible;
    this.viewerController.setBaseOpacity(visible ? 1 : 0);
  }

  toggleOverlayVisibility(visible) {
    this.setResultStageVisible('segmentation', visible);
  }

  onWorkerInitialized() {
    // If WASM preprocessing not available, auto-select SynthStrip Fast and disable BET option
    const betMethodSelect = document.getElementById('betMethodSelect');
    if (betMethodSelect && !this.inferenceExecutor.wasmAvailable) {
      betMethodSelect.value = 'synthstrip-fast';
      // Disable the BET option
      const betOption = betMethodSelect.querySelector('option[value="bet"]');
      if (betOption) betOption.disabled = true;
      // Hide FI group (not needed for SynthStrip)
      const fiGroup = document.getElementById('betFiGroup');
      if (fiGroup) fiGroup.style.display = 'none';
    }
    this.syncStepControls();
  }

  async onInferenceComplete() {
    this.currentRunningStep = null;
    this.abortUICheckpoint = null;
    this.progress.end('Complete');
    this.syncStepControls();

    const fullResult = this.inferenceExecutor.getResult('segmentation');
    if (fullResult?.file) {
      this._overlaySliderValue = 0.5;
      this.setResultStageVisibleState('segmentation', true);
      await this.renderVisibleResults();
      this.rebuildResultsList();
    }
  }

  onInferenceError(msg) {
    this.currentRunningStep = null;
    this.abortUICheckpoint = null;
    this._preparingStep = false;
    this.setStatusError(true);
    this.progress.end(msg ? `Error: ${msg}` : 'Error', { success: false });

    // Reflect failed steps clearly in the sidebar while clearing any leftover running badges
    for (const step of Config.PIPELINE_STEPS) {
      const status = this.inferenceExecutor.getStepStatus(step);
      if (status === 'failed') {
        this.updateStepBadge(step, 'failed');
      } else if (status === 'running') {
        this.updateStepBadge(step, 'pending');
      }
    }
    this.syncStepControls();
    this.updateVesselCharterButton();
  }

  disableAllResultTabs() {
    const container = document.getElementById('stageButtons');
    if (container) container.innerHTML = '';
    this.resultStageVisibility = {};
    this._segmentationVisible = true;
    this._overlaySliderValue = 0.5;
  }

  async clearResults() {
    this.cancelPendingHandoff('reset');
    this._maskActionPending = false;
    await this.maskEditor.cancel();
    this.inferenceExecutor.clearResults();
    this.disableAllResultTabs();
    this.updateVesselCharterButton();
    this.currentResultTab = 'input';
    this._inputVisible = true;
    this.viewerLayerVisibility = { image: true, vessels: true, brainmask: false };
    this.resultStageVisibility = {};

    const resultsSection = document.getElementById('resultsSection');
    if (resultsSection) {
      resultsSection.classList.add('hidden');
      resultsSection.classList.add('collapsed');
    }

    const overlayControl = document.getElementById('overlayControl');
    if (overlayControl) overlayControl.classList.add('hidden');

    const applyGroup = document.getElementById('applyBETGroup');
    if (applyGroup) applyGroup.classList.add('hidden');

    const opacitySlider = document.getElementById('overlayOpacity');
    if (opacitySlider) {
      opacitySlider.disabled = false;
      opacitySlider.value = 0.5;
    }
    const opacityDisplay = document.getElementById('overlayOpacityValue');
    if (opacityDisplay) opacityDisplay.textContent = '50%';

    if (this.inputFile) {
      this.viewerController.loadBaseVolume(this.inputFile, {
        stage: 'input',
        visible: this.viewerLayerVisibility.image !== false
      });
    }

    this.updateViewerInfo(this._lastLocationData);
    this.refreshViewerLayerControls();
  }

  // ==================== UI Helpers ====================

  updateOutput(msg) {
    this.console.log(msg);
  }

  setProgress(value, text) {
    const label = value >= 1 ? 'Complete' : text || (value > 0 ? 'Processing...' : null);
    this.progress.setProgress(value, label);
  }

  clearFiles() {
    this.fileIOController.clearFiles();
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.app = new VesselBoostApp();
});
