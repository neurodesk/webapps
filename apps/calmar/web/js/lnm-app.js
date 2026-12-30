import { runCurrent } from './modules/current-task.js';
import { prealignVolumes } from '@neurodesk/calmar/alignment';
import { readHeadCt, CT_DISPLAY_WINDOW, CT_MODEL_WINDOW } from '@neurodesk/calmar/ct';
import { atlasOverlap, map as mapReviewedLesion, filterSummaryByMinCluster } from '@neurodesk/calmar/pipeline';
import { createExampleSelector, bindSectionDisclosures, bindInfoTooltips } from '@neurodesk/webapp-components/ui';
bindSectionDisclosures(document);
bindInfoTooltips(document);

import {
  decodeNiftiBuffer as decompressNiftiBuffer,
  isValidNifti1,
  parseNiftiHeader,
  readNiftiHeader,
  readNiftiImageData,
  readSingleImage
} from '@neurodesk/webapp-components/file-io';
import { ViewerController } from '@neurodesk/webapp-components/viewer';
import { registerCalmarAutomation } from './automation.js';
import { CalmarPipeline } from './controllers/CalmarPipeline.js';
import { MaskDrawingController } from './controllers/MaskDrawingController.js';
import { bindPatientBehavior } from './modules/patient-behavior.js';
import { LNM_PIPELINES, getPipelineById } from './app/lnm-tasks.js';
import {
  ATLAS_OPTIONS,
  DEFAULT_ATLAS_OPTION_ID,
  getAtlasOptionById
} from './app/atlas-options.js';
import {
  LESION_MASK_COLORMAP,
  LESION_MASK_COLORMAP_ID,
  SCHAEFER400_COLORMAP,
  YEO7_COLORMAP
} from './app/lnm-labels.js';
import { computeParcelOverlap, summarizeNetworkOverlap } from './modules/parcel-overlap.js';
import {
  loadAtlasFromManifest,
  loadConnectomeFromManifest,
  loadConnectomeChannelsFromManifest,
  decodeNiftiBuffer,
  fetchCacheFirst
} from './modules/atlas-loader.js';
import {
  decodeFcPack
} from './modules/fc-weighted-sum.js';
import { applyThresholdDetailed } from './modules/threshold.js';
import { affineFromHeader, computeAtlasFovCoverage, resampleAffine } from './modules/resample.js';
import { centroidOfMask, applyAffineToVoxel } from './modules/prealign.js';
import { writeNifti1 } from './modules/nifti-writer.js';
import { countMaskVoxels, inspectAndBinarizeMask, resampleBinaryMask, writeBinaryMaskNifti } from './modules/mask-transform.js';
import {
  VOLUME_SPACES,
  atlasOptionSpace,
  atlasVolumeSpace,
  assertSameSpace,
  assertSpace,
  assertVolumeStackSpaces,
  getSpatialMetadata,
  tagSpatialFile
} from './modules/spatial-file.js';
import { serializeOverlapCsv } from './modules/overlap-export.js';
import { renderOverlapTable } from './modules/overlap-render.js';
import {
  loadFunctionProfilesFromManifest,
  rankFunctionalTerms,
  renderFunctionalProfileTable
} from './modules/function-profiles.js';
import { CalmarConsoleOutput } from './modules/ui/CalmarConsoleOutput.js';
import {
  loadKnowledgeBase, kbAssetId, KB_EVIDENCE, reportAtlasEntries, disconnectomeEntry, measureDamage, disconnectomeLesionNifti,
  fractionsByBundle, DisconnectomeClient, evaluateDamage, renderKbReport, clearKbReport, lesionVolumeMl
} from './modules/kb-report.js';
import { collectReportParts, buildReportDocument, printHtmlDocument } from './modules/report-export.js';
import { ProgressManager } from '@neurodesk/webapp-components/ui';
import { ModalManager } from '@neurodesk/webapp-components/ui';
import * as Config from './app/config.js';

const NETWORK_TOP_PERCENT_MAX = 10;
const NETWORK_TOP_PERCENT_STEP = 0.1;
const MASK_DOWNLOAD_CACHE = 'lnm-mask-downloads-v1';
const MASK_DOWNLOAD_PATH = '__lnm_downloads';
const REVIEW_KEEPS_VIEW = 'Confirm the lesion mask or start over before changing the view.';
// The lesion model each kind of structural image is read with.
const T1_LESION_MODEL = 'lnm-stroke-lesion';
const CT_LESION_MODEL = 'calmar-ct-lesion-aisd';
// What a head CT was read from, kept by the image that stands in for it (see headCtStandIn).
const HEAD_CT = new WeakMap();

// NIfTI bytes of a windowed head CT, opened by the viewer on the brain display window.
function writeCtWindowNifti(data, grid, description) {
  const nifti = writeNifti1(data, { ...grid, description });
  const view = new DataView(nifti);
  view.setFloat32(124, CT_DISPLAY_WINDOW.hi, true); // cal_max
  view.setFloat32(128, CT_DISPLAY_WINDOW.lo, true); // cal_min
  return nifti;
}

function splitModelUrl(url) {
  const i = url.lastIndexOf('/');
  return { base: url.slice(0, i), name: url.slice(i + 1) };
}

function arrayBufferToFile(buffer, name, spatial = null) {
  // The worker emits uncompressed NIfTI bytes (createOutputNifti); files
  // ending in .nii are raw, .nii.gz are gzip-compressed. We use .nii.
  const blob = new Blob([buffer], { type: 'application/octet-stream' });
  const file = new File([blob], name, { type: 'application/octet-stream' });
  return spatial ? tagSpatialFile(file, spatial) : file;
}

function downloadSafeFilename(filename) {
  return String(filename || 'lnm-mask.nii').replace(/[^A-Za-z0-9._-]+/g, '_');
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return globalThis.btoa(binary);
}

function binarise(typedArray) {
  const out = new Uint8Array(typedArray.length);
  for (let i = 0; i < typedArray.length; i++) {
    out[i] = typedArray[i] > 0 ? 1 : 0;
  }
  return out;
}

function dimsEqual(a, b) {
  return Array.isArray(a) && Array.isArray(b) &&
    a.length === b.length &&
    a.every((value, index) => value === b[index]);
}

function headerAffineOrNull(header) {
  try {
    return affineFromHeader(header);
  } catch {
    return null;
  }
}

function affineNearlyEqual(a, b, tolerance = 1e-3) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 3 || b.length < 3) return false;
  for (let r = 0; r < 3; r++) {
    if (!Array.isArray(a[r]) || !Array.isArray(b[r]) || a[r].length < 4 || b[r].length < 4) {
      return false;
    }
    for (let c = 0; c < 4; c++) {
      const av = a[r][c];
      const bv = b[r][c];
      if (typeof av !== 'number' || typeof bv !== 'number' || !Number.isFinite(av) || !Number.isFinite(bv)) {
        return false;
      }
      if (Math.abs(av - bv) > tolerance) return false;
    }
  }
  return true;
}

function spacingFromHeader(header) {
  return [
    Math.abs(Number(header?.pixDims?.[1])) || 1,
    Math.abs(Number(header?.pixDims?.[2])) || 1,
    Math.abs(Number(header?.pixDims?.[3])) || 1
  ];
}

function flattenAffine3Rows(affine) {
  return [
    affine[0][0], affine[0][1], affine[0][2], affine[0][3],
    affine[1][0], affine[1][1], affine[1][2], affine[1][3],
    affine[2][0], affine[2][1], affine[2][2], affine[2][3]
  ];
}

function computeLabelSizes(atlasData, labelMap) {
  const sizes = {};
  for (let i = 0; i < atlasData.length; i++) {
    const label = atlasData[i];
    if (label === 0 || !Object.prototype.hasOwnProperty.call(labelMap, label)) continue;
    const network = labelMap[label];
    sizes[network] = (sizes[network] || 0) + 1;
  }
  return sizes;
}

function computeNetworkSizes(atlasData, networkLabels) {
  return computeLabelSizes(atlasData, networkLabels);
}

function summarizeParcelLabelOverlap(parcelResult, parcelLabels) {
  const labelMap = parcelLabels || {};
  const networks = parcelResult.parcels.map(parcel => ({
    network: Object.prototype.hasOwnProperty.call(labelMap, parcel.label)
      ? labelMap[parcel.label]
      : `Parcel ${parcel.label}`,
    voxelsInLesion: parcel.voxelsInLesion,
    fractionOfLesion: parcel.fractionOfLesion,
    parcels: [parcel.label]
  }));
  return { totalLesionVoxels: parcelResult.totalLesionVoxels, networks };
}

function labelMapForAtlas(atlas, atlasOption) {
  if (atlasOption?.weightSource === 'parcel') {
    return atlas.parcelLabels || atlas.manifestEntry?.parcelLabels || atlas.manifestEntry?.labels || {};
  }
  return atlas.networkLabels || atlas.manifestEntry?.networkLabels || {};
}

function summarizeAtlasOverlap(parcelResult, atlas, atlasOption) {
  const labelMap = labelMapForAtlas(atlas, atlasOption);
  if (atlasOption?.weightSource === 'parcel') {
    return summarizeParcelLabelOverlap(parcelResult, labelMap);
  }
  return summarizeNetworkOverlap(parcelResult, labelMap);
}

function normalizeMinClusterVoxels(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function atlasSpaceName(atlasOption) {
  return atlasOption?.displayName || 'selected atlas';
}

// The knowledge base the report draws on is pinned in the manifest. Its version
// is shown on the page (under the evidence choice, and in About), so anyone can
// tell which snapshot a deployment carries without first generating a report.
// `version` is what the report's provenance line calls the knowledge-base
// version; `sourceCommit` is the exact commit of the KB repository exported.
export function formatKbVersion(manifest, evidence = 'approved') {
  if (!manifest?.kbReport?.annotationAssetId || !Array.isArray(manifest.annotationAssets)) return null;
  const assetId = kbAssetId(manifest, evidence);
  const entry = manifest.annotationAssets.find((asset) => asset.id === assetId && asset.supportStatus === 'supported');
  if (!entry) return null;
  const digest = String(entry.kbContentDigest || '');
  const version = entry.kbCommit ? String(entry.kbCommit) : digest ? `digest ${digest.slice(0, 8)}` : '';
  if (!version) return null;
  const source = /^[0-9a-f]{40}$/.test(entry.kbSourceCommit || '') ? entry.kbSourceCommit : '';
  const sourceCommit = source.slice(0, 7);
  const repository = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(entry.kbRepository || '') ? entry.kbRepository : '';
  const exported = entry.kbExportedOn ? `exported ${entry.kbExportedOn}` : '';
  return {
    digest,
    line: [sourceCommit || entry.kbCommit, digest && `digest ${digest}`, exported].filter(Boolean).join(' · '),
    exportVersion: [version, exported].filter(Boolean).join(', '),
    sourceCommit,
    sourceUrl: source && repository ? `${repository}/commit/${source}` : '',
  };
}

export function formatVersionLabel(version, buildInfo = null) {
  let label = version ? `v${version}` : '';
  const versionText = version || '';
  const bits = [];
  const sha = buildInfo?.sha || '';
  if (sha && !versionText.includes(sha)) bits.push(sha);
  // Production deploys set `branch` to the release tag (e.g. `v0.17.13`),
  // which duplicates the version. Only surface a branch that adds information.
  const branch = buildInfo?.branch || '';
  const isVersionTag = branch === label || branch === versionText || branch === `v${versionText}`;
  if (branch && branch !== 'main' && branch !== 'detached' && !isVersionTag) bits.push(branch);
  if (buildInfo?.dirty) bits.push('dirty');
  if (bits.length) label += ` (${bits.join(', ')})`;
  return label;
}

export class LesionNetworkMappingApp {
  constructor() {
    this.nv = new niivue.Niivue({
      ...Config.VIEWER_CONFIG,
      onLocationChange: (data) => this.updateViewerInfo(data)
    });

    this.technicalConsole = new CalmarConsoleOutput();
    this.progress = new ProgressManager(Config.PROGRESS_CONFIG);
    this.structuralFile = null;
    this.viewerBaseFile = null;
    this._viewerLoad = Promise.resolve();
    this._viewerTurn = 0;
    this._viewerBase = 0;
    this.nativeStructuralFile = null;
    this.deepIslesDwiFile = null;
    this.deepIslesAdcFile = null;
    this.deepIslesB0File = null;
    this.structuralFromDiffusion = null;
    // Set while the structural image is a head CT: { source, brainRangeFile, evidence }.
    this.structuralCt = null;
    // Where the current lesion came from: 'diffusion' (DeepISLES) or 'other'.
    // Prealign and confirmation replace its files, so files cannot tell.
    this.lesionSource = null;
    this.maskOrigin = null;
    this.deepIslesSeedFile = null;
    this.deepIslesSeedCompatibleWithNativeT1 = false;
    this.nativeStructuralInfo = null;
    this.fixedMni160Info = null;
    this.prealignSamplingAffine = null;
    this.lesionFile = null;
    this.overlapResult = null;
    this.brainmaskFile = null;     // populated by handleStageData('brainmask')
    this.nativeBrainmaskFile = null; // brain mask in nativeStructuralFile space for lesion-mask review
    this.lesionMaskFile = null;    // confirmed edited mask on fixed lnm-mni160
    this.lesionMaskConfirmed = false;
    this.autoLesionSeedFile = null;
    this.nativeLesionSeedFile = null;
    this.confirmedNativeLesionFile = null;
    this.maskReviewActive = false;
    this.viewerView = 'multiplanar'; // an image layout, or 'results' for the report in place of the canvas
    this._pendingMaskResume = null;
    this.networkMapFile = null;    // Phase 4: populated by runFcNetworkMap
    this.networkMapData = null;    // Phase 5: raw Float32Array for re-thresholding
    this.networkMapDims = null;
    this.networkMapSpacing = null;
    this.networkMapAffine = null;
    this.networkMapBaseFile = null;
    this.networkMapLabelAtlas = null;
    this.thresholdedMaskFile = null; // Phase 5: thresholded binary NIfTI
    this.patientThresholdedMaskFile = null;
    this.patientAtlasFile = null;
    this.patientAtlasFovCoverage = null;
    this._patientAtlasProjectionId = 0;
    this._pendingPatientAtlasProjection = null;
    this._atlasQcStatusShown = false;
    this.registrationFovCoverage = null;
    this.registrationTemplateFile = null;
    this.registeredT1MniFile = null;
    this.displacementMagnitudeFile = null;
    this.yeoAtlasMni160File = null;
    this.registrationCheckerboardFile = null;
    this.registrationQcMode = 'mni';
    this.registrationBlendValue = 0.5;
    this.affectedNetworkResult = null;
    this.functionProfiles = null;
    this._functionalProfileRenderPromise = Promise.resolve();
    this._resultsGeneration = 0;
    this._importTurn = { structural: 0, lesion: 0, mask: 0, dwi: 0, adc: 0, b0: 0, pipeline: 0 };
    this._workerRun = null;
    // Knowledge-base report (stage 'kb-report'): the evaluation shown in the
    // Results view, the loaded KB, and the disconnectome worker client.
    this.kbReport = null;
    this.knowledgeBase = null;
    this.kbEvidence = 'approved';   // 'approved' | 'drafts' (the #kbEvidenceSelect choice)
    this.disconnectomeClient = null;
    // Where the confirmed lesion mask came from, for the method summary:
    // 'synthstroke' | 'calmar-ct' | 'deepisles' | 'uploaded' | 'blank' | 'atlas-grid' | null.
    this.maskOrigin = null;
    this._thresholdPreviewTimer = null;
    this._thresholdPreviewRenderPromise = Promise.resolve();
    this._thresholdPreviewVersion = 0;
    this._thresholdProjectionWarningShown = false;
    this._inverseWarpQueue = Promise.resolve();
    this.hasRegistrationDisplacement = false;
    this.mniLesionFile = null;       // Phase 6: warped lesion at MNI160 1mm (pre-resample)
    this._perfStats = [];            // Phase 19: per-stage runtime markers
    this._perfRunStart = null;       // Phase 19: total runFullPipeline start
    this._pipelineRunning = false;
    this._pipelineRunToken = 0;
    this._lastStageFailure = null;
    this._stageDataResolvers = new Map();
    this._stepCompleteResolvers = new Map();
    this._preMaskReviewMultiplanarShowRender = null;
    this.manifest = null;          // populated lazily by ensureManifest()
    this.atlasOptions = ATLAS_OPTIONS;
    this.selectedAtlasOptionId = DEFAULT_ATLAS_OPTION_ID;
    // Run analysis is input-driven: structural T1 uses the full auto chain,
    // while researcher-mode atlas-grid masks auto-select the manual network-map path.
    this.selectedPipeline = getPipelineById('lnm-yeo-auto') || LNM_PIPELINES[0];
    this.viewerLayerVisibility = {
      structural: true,
      brainmask: true,
      lesion: true,
      threshold: true,
      atlasQc: true
    };

    this.executor = new CalmarPipeline({
      updateOutput: (msg, options) => this.updateOutput(msg, options),
      setProgress: (frac, label) => this.workerRunIsCurrent() && this.handleWorkerProgress(frac, label),
      onStageData: (data) => this.workerRunIsCurrent() && this.handleStageData(data),
      onStepComplete: (step) => this.workerRunIsCurrent() && this.handleStepComplete(step),
      onError: (msg) => {
        if (!this.workerRunIsCurrent()) return;
        this.updateOutput(`Worker error: ${msg}`);
        this.failStatus(`Error: ${msg}`);
        this._rejectPendingWorkerWaits(msg);
      },
      onInitialized: () => this.updateOutput('Inference worker ready.', { source: 'worker' })
    });
  }

  async init() {
    this.viewerController = new ViewerController({
      nv: this.nv,
      updateOutput: (msg) => this.updateOutput(msg)
    });
    this.maskDrawingController = new MaskDrawingController({
      nv: this.nv,
      defaultColormap: LESION_MASK_COLORMAP,
      updateOutput: (msg) => this.updateOutput(msg)
    });

    this.aboutModal = new ModalManager('aboutModal');
    this.privacyModal = new ModalManager('privacyModal');
    this.reportModal = new ModalManager('reportModal');

    await this.setupViewer();
    this.viewerController.registerSctColormap(YEO7_COLORMAP, 'lnm-yeo7');
    this.viewerController.registerSctColormap(SCHAEFER400_COLORMAP, 'lnm-schaefer400');
    this.viewerController.registerSctColormap(LESION_MASK_COLORMAP, LESION_MASK_COLORMAP_ID);
    this.bindEvents();
    await this.setupExamples();
    this.populateAtlasSelect();
    this.populateVersionLabel();
    // The label is optional. A later workflow can retry a failed manifest load.
    void this.ensureManifest().catch(() => {});
    this.automation = registerCalmarAutomation(this);
    this.updateOutput('Ready.');
  }

  async setupViewer() {
    await this.nv.attachTo('gl1');
    this.nv.setMultiplanarPadPixels(5);
    this.nv.setSliceType(this.nv.sliceTypeMultiplanar);
    this.nv.setInterpolation(true);
    this.nv.drawScene();
  }

  readScanInput(files) {
    return readSingleImage(files, {
      moduleUrl: new URL('../dcm2niix/index.jpeg.js', import.meta.url).href,
      // The input that asked reports the failure, once.
      updateOutput: (message) => {
        if (!message.startsWith('DICOM conversion failed')) this.updateOutput(message);
      }
    });
  }

  async setupExamples() {
    const response = await fetch(new URL('examples.json', document.baseURI));
    if (!response.ok) throw new Error('Could not load the example catalog.');
    const examples = await response.json();
    this.exampleSelector = createExampleSelector({
      scope: document.querySelector('.app-container'),
      examples,
      onLoad: async (example, { fetchFiles, assertCurrent }) => {
        const files = await fetchFiles();
        assertCurrent();
        const input = role => files[example.files.findIndex(file => file.role === role)];
        const structural = input('structural') && await this.headCtStandIn(input('structural'), { assertCurrent });
        assertCurrent();
        const dwi = input('dwi');
        if (!structural && !(dwi && (input('adc') || input('b0')))) {
          throw new Error('The example needs a T1 or a head CT, or DWI/TRACE with ADC or b0.');
        }
        this.clearDiffusionInputs();
        this.clearResults({ full: true });
        this.structuralFromDiffusion = null;
        if (structural) {
          await this.setStructural(structural, { assertCurrent });
          assertCurrent();
        }
        for (const role of ['dwi', 'adc', 'b0']) {
          if (!input(role)) continue;
          await this.setDeepIslesInput(role, input(role), { assertCurrent: this.beginImport(role, assertCurrent) });
          assertCurrent();
        }
        this.patientBehavior?.loadExampleContext(example.patientContext);
      },
      onStatus: (message, error = false) => {
        this.updateOutput(message, error ? { level: 'error' } : undefined);
        this.setStatusText?.(message, { error });
      },
    });
    const input = document.getElementById('structuralFileInput');
    input.closest('.section-content').prepend(this.exampleSelector);
  }

  bindEvents() {
    const setDiffusion = kind => (file, assertCurrent) => this.setDeepIslesInput(kind, file, { assertCurrent });
    for (const [kind, id, label, keep] of [
      ['structural', 'structuralFileInput', 'Structural', file => this.setStructural(file)],
      ['dwi', 'deepIslesDwiFileInput', 'DeepISLES DWI/TRACE', setDiffusion('dwi')],
      ['adc', 'deepIslesAdcFileInput', 'DeepISLES ADC', setDiffusion('adc')],
      ['b0', 'deepIslesB0FileInput', 'DeepISLES b0', setDiffusion('b0')],
      ['lesion', 'lesionFileInput', 'Lesion mask', file => this.setLesion(file)],
    ]) {
      document.getElementById(id)?.addEventListener('change', (event) => {
        let owner = null;
        // Keeping the file replaces the subject or takes the input's turn again: both are this import's own.
        const kept = (file, assertCurrent) => {
          const result = keep(file, assertCurrent);
          owner.renew();
          return result;
        };
        const imported = this.importInput(kind, event.target.files, kept);
        owner = this.owner(kind);
        imported.catch(this.reportFailure(`${label} input failed`, owner));
      });
    }

    const atlasSelect = document.getElementById('atlasSelect');
    if (atlasSelect) {
      atlasSelect.value = this.selectedAtlasOptionId;
      atlasSelect.addEventListener('change', () => this.handleAtlasSelectionChange(atlasSelect.value));
    }

    document.getElementById('captureReportScan')?.addEventListener('click', () => {
      this.showScanConfirmation().catch(this.reportFailure(null, this.owner(), { level: 'error' }));
    });
    document.getElementById('runLesionPreparationButton')?.addEventListener('click', () => {
      if (this._pipelineRunning) return;
      const owner = this.owner();
      this.runLesionPreparation(owner).catch(this.reportFailure(null, owner, { level: 'error' }));
    });
    const kbEvidenceSelect = document.getElementById('kbEvidenceSelect');
    if (kbEvidenceSelect) {
      kbEvidenceSelect.value = this.kbEvidence;
      kbEvidenceSelect.addEventListener('change', () => this.handleKbEvidenceChange(kbEvidenceSelect.value));
    }

    const computeButton = document.getElementById('computeOverlapButton');
    if (computeButton) {
      computeButton.addEventListener('click', () => this.runAtlasOverlap({ showResults: true }));
    }

    const csvButton = document.getElementById('downloadOverlapCsv');
    if (csvButton) {
      csvButton.disabled = true;
      csvButton.addEventListener('click', () => this.exportCsv());
    }

    const runBrainBtn = document.getElementById('runBrainExtractionButton');
    if (runBrainBtn) {
      runBrainBtn.addEventListener('click', () => {
        this.runBrainExtraction().catch(this.reportFailure('Brain extraction failed', this.owner()));
      });
    }
    const downloadBrainBtn = document.getElementById('downloadBrainMaskButton');
    if (downloadBrainBtn) {
      downloadBrainBtn.disabled = true;
      downloadBrainBtn.addEventListener('click', () => this.downloadBrainMask());
    }

    const runLesionBtn = document.getElementById('runLesionSegmentationButton');
    if (runLesionBtn) {
      runLesionBtn.addEventListener('click', () => {
        const owner = this.owner('pipeline', 'mask');
        this.prepareLesionReview({ segment: true, diffusion: false }, owner)
          .catch(this.reportFailure('Lesion segmentation failed', owner));
      });
    }
    const runDeepIslesBtn = document.getElementById('runDeepIslesSegmentationButton');
    if (runDeepIslesBtn) {
      runDeepIslesBtn.addEventListener('click', () => {
        const owner = this.owner('pipeline', 'mask');
        this.prepareLesionReview({ segment: true, diffusion: true }, owner)
          .catch(this.reportFailure('DeepISLES lesion seed failed', owner));
      });
    }
    const manualMaskBtn = document.getElementById('startManualMaskButton');
    if (manualMaskBtn) {
      manualMaskBtn.addEventListener('click', () => {
        this.startLesionMaskReview({ blank: true })
          .catch(this.reportFailure('Manual mask failed', this.owner('pipeline', 'mask')));
      });
    }
    const manualMaskInput = document.getElementById('manualMaskFileInput');
    const openManualMaskInput = () => {
      if (!manualMaskInput) {
        this.updateOutput('Manual mask upload input is unavailable.');
        return;
      }
      manualMaskInput.click();
    };
    for (const id of ['uploadManualMaskButton', 'uploadReviewMaskButton']) {
      const button = document.getElementById(id);
      if (button) button.addEventListener('click', openManualMaskInput);
    }
    if (manualMaskInput) {
      manualMaskInput.addEventListener('change', (event) => {
        const name = event.target.files?.[0]?.name || 'selected files';
        const imported = this.importInput('mask', event.target.files, (file, assertCurrent) => this.startUploadedLesionMaskReview(file, { assertCurrent }));
        imported
          .catch(this.unlessSuperseded(this.owner('mask'), (err) => {
            const msg = err?.code === 'EMPTY_MASK'
              ? `Manual mask input failed for ${name}: ${err.message}`
              : `Manual mask input failed for ${name}: ${err.message}. Choose a NIfTI mask file (.nii or .nii.gz) or a DICOM mask series.`;
            this.updateOutput(msg, { level: 'error' });
            this.failStatus(err?.code === 'EMPTY_MASK' ? err.message : msg);
          }))
          .finally(() => { event.target.value = ''; });
      });
    }
    const downloadLesionBtn = document.getElementById('downloadLesionMaskButton');
    if (downloadLesionBtn) {
      downloadLesionBtn.disabled = true;
      downloadLesionBtn.addEventListener('click', () => {
        this.downloadLesionMask()
          .catch(this.reportFailure('Lesion mask download failed', this.owner()));
      });
    }

    const runRegBtn = document.getElementById('runRegistrationButton');
    if (runRegBtn) {
      runRegBtn.addEventListener('click', () => {
        this.runRegistration().catch(this.reportFailure('Registration failed', this.owner()));
      });
    }

    const checkAtlasAlignmentBtn = document.getElementById('checkAtlasAlignmentButton');
    if (checkAtlasAlignmentBtn) {
      checkAtlasAlignmentBtn.disabled = true;
      checkAtlasAlignmentBtn.addEventListener('click', () => {
        this.showRegistrationQc().catch(this.reportFailure('Atlas alignment QC failed', this.owner()));
      });
    }

    const registrationQcMode = document.getElementById('registrationQcMode');
    if (registrationQcMode) {
      this.registrationQcMode = registrationQcMode.value || this.registrationQcMode;
      registrationQcMode.addEventListener('change', () => {
        this.registrationQcMode = registrationQcMode.value || 'patient';
        if (this.hasRegistrationDisplacement) {
          this.showRegistrationQc().catch(this.reportFailure('Registration QC failed', this.owner()));
        }
      });
    }
    const registrationBlendValue = document.getElementById('registrationBlendValue');
    if (registrationBlendValue) {
      this.registrationBlendValue = this.getRegistrationBlendValue();
      this.updateRegistrationBlendLabel(this.registrationBlendValue);
      const handleRegistrationBlendInput = () => {
        this.handleRegistrationBlendInput().catch(this.reportFailure('Registration blend update failed', this.owner()));
      };
      registrationBlendValue.addEventListener('input', handleRegistrationBlendInput);
      registrationBlendValue.addEventListener('change', handleRegistrationBlendInput);
    }

    const applyRegBtn = document.getElementById('applyRegistrationToLesionButton');
    if (applyRegBtn) {
      applyRegBtn.addEventListener('click', () => {
        this.applyRegistrationToLesion().catch(this.reportFailure('Apply registration failed', this.owner()));
      });
    }

    const prealignBtn = document.getElementById('prealignToMniButton');
    if (prealignBtn) {
      prealignBtn.addEventListener('click', () => {
        this.prealignToMni160().catch(this.reportFailure('Prealign failed', this.owner()));
      });
    }

    const runFullBtn = document.getElementById('runFullPipelineButton');
    if (runFullBtn) {
      runFullBtn.addEventListener('click', () => {
        if (this._pipelineRunning) return;
        const owner = this.owner();
        this.runReportingAnalysis(owner).catch(this.reportFailure('Full pipeline failed', owner));
      });
    }

    // Phase 14: the status-footer cancel terminates the worker. The
    // executor's cancel() rejects pending restores + clears running-step
    // state. ProgressManager shows the cancel only while a worker step runs
    // (handleWorkerProgress / handleStepComplete).
    const cancelBtn = document.getElementById('cancelButton');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', () => {
        this.cancelKbReport();
        this.invalidatePipeline('cancelled by the user');
      });
    }

    const clearBtn = document.getElementById('clearResultsButton');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => this.clearResults({ full: false }));
    }

    const runFcBtn = document.getElementById('computeNetworkMapButton');
    if (runFcBtn) {
      runFcBtn.addEventListener('click', () => {
        this.runFcNetworkMap().catch(this.reportFailure('Network map failed', this.owner()));
      });
    }
    const downloadFcBtn = document.getElementById('downloadNetworkMapButton');
    if (downloadFcBtn) {
      downloadFcBtn.disabled = true;
      downloadFcBtn.addEventListener('click', () => this.downloadNetworkMap());
    }

    const thresholdValue = document.getElementById('networkThresholdValue');
    const thresholdSym = document.getElementById('networkThresholdSymmetric');
    const thresholdMinCluster = document.getElementById('networkThresholdMinCluster');
    const triggerThresholdRecompute = () => {
      this.updateThresholdValueLabel();
      if (this.networkMapData) {
        try { this.applyNetworkThreshold(); }
        catch (err) { this.updateOutput(`Threshold failed: ${err.message}`); }
      }
    };
    const triggerResultsFilterRecompute = () => {
      this.updateThresholdValueLabel();
      if (this.overlapResult) {
        this.renderDirectOverlapTable();
        this.updateDirectFunctionProfile();
      }
      if (this.networkMapData) {
        try { this.applyNetworkThreshold(); }
        catch (err) { this.updateOutput(`Threshold failed: ${err.message}`); }
      } else if (this.affectedNetworkResult) {
        this.renderAffectedNetworkTable();
        this.updateAffectedFunctionProfile();
      }
    };
    if (thresholdValue) thresholdValue.addEventListener('input', triggerThresholdRecompute);
    if (thresholdSym) thresholdSym.addEventListener('change', triggerThresholdRecompute);
    if (thresholdMinCluster) {
      thresholdMinCluster.addEventListener('input', triggerResultsFilterRecompute);
      thresholdMinCluster.addEventListener('change', triggerResultsFilterRecompute);
    }
    this.configureTopPercentThresholdSlider();
    this.updateThresholdValueLabel();

    const downloadThreshBtn = document.getElementById('downloadThresholdedNetworkMapButton');
    if (downloadThreshBtn) {
      downloadThreshBtn.disabled = true;
      downloadThreshBtn.addEventListener('click', () => this.downloadThresholdedNetworkMap());
    }

    const showAtlasQcBtn = document.getElementById('showSubjectAtlasButton');
    if (showAtlasQcBtn) {
      showAtlasQcBtn.disabled = true;
      showAtlasQcBtn.addEventListener('click', () => {
        this.showSubjectSpaceAtlas().catch(this.reportFailure('Subject-space atlas failed', this.owner()));
      });
    }

    const downloadAtlasQcBtn = document.getElementById('downloadSubjectAtlasButton');
    if (downloadAtlasQcBtn) {
      downloadAtlasQcBtn.disabled = true;
      downloadAtlasQcBtn.addEventListener('click', () => this.downloadSubjectSpaceAtlas());
    }

    const copyTechnicalConsole = document.getElementById('copyTechnicalConsole');
    if (copyTechnicalConsole) {
      copyTechnicalConsole.addEventListener('click', () => this.technicalConsole.copyToClipboard());
    }

    const clearTechnicalConsole = document.getElementById('clearTechnicalConsole');
    if (clearTechnicalConsole) {
      clearTechnicalConsole.addEventListener('click', () => this.technicalConsole.clear());
    }

    document.querySelectorAll('.view-tab[data-view]').forEach(button => {
      button.addEventListener('click', () => {
        const view = button.dataset.view;
        if (this.maskReviewActive && view === 'render') {
          this.setViewerView('multiplanar');
          this.updateOutput('3D render view is hidden while reviewing the editable lesion mask.');
          return;
        }
        this.setViewerView(view);
      });
    });

    const overlayOpacity = document.getElementById('overlayOpacity');
    if (overlayOpacity) {
      overlayOpacity.addEventListener('input', (event) => {
        const value = parseFloat(event.target.value);
        this.viewerController.setOverlayOpacity(value);
        const display = document.getElementById('overlayOpacityValue');
        if (display) display.textContent = `${Math.round(value * 100)}%`;
      });
    }

    this.bindViewerLayerToggles();

    const interpolation = document.getElementById('interpolation');
    if (interpolation) {
      interpolation.addEventListener('change', (event) => {
        this.nv.setInterpolation(!event.target.checked);
        this.nv.drawScene();
      });
    }

    const colorbarToggle = document.getElementById('colorbarToggle');
    if (colorbarToggle) {
      colorbarToggle.addEventListener('change', (event) => {
        this.nv.opts.isColorbar = event.target.checked;
        this.nv.drawScene();
      });
    }

    const crosshairToggle = document.getElementById('crosshairToggle');
    if (crosshairToggle) {
      crosshairToggle.addEventListener('change', (event) => {
        this.nv.setCrosshairWidth(event.target.checked ? 1 : 0);
      });
    }

    const colormapSelect = document.getElementById('colormapSelect');
    if (colormapSelect) {
      colormapSelect.addEventListener('change', (event) => {
        if (this.nv.volumes?.[0]) {
          this.nv.volumes[0].colormap = event.target.value;
          this.nv.updateGLVolume();
        }
      });
    }

    this.bindMaskDrawingControls();
    this.patientBehavior = bindPatientBehavior(document);
    const loadSymptoms = async () => {
      const button = document.getElementById('loadPatientSymptoms');
      button.disabled = true;
      try {
        const evidence = this.kbEvidence === 'off' ? 'approved' : this.kbEvidence;
        const { kb } = await loadKnowledgeBase(await this.ensureManifest(), { evidence });
        this.patientBehavior?.setKnowledgeBase(kb);
      } catch (error) {
        document.getElementById('patientSymptomsHint').textContent = 'Symptom labels unavailable. Use Load / refresh to retry.';
        this.updateOutput(`Behavioural KB labels: ${error.message}`);
      } finally {
        button.disabled = false;
      }
    };
    document.getElementById('loadPatientSymptoms')?.addEventListener('click', loadSymptoms);
    document.getElementById('patientBehaviorOptions')?.addEventListener('toggle', event => {
      if (event.target.open && document.getElementById('patientObservedSymptoms').disabled) void loadSymptoms();
    });
    this.bindModalButton('aboutButton', this.aboutModal);
    this.bindModalButton('privacyButton', this.privacyModal);
    this.bindCloseButton('closeAbout', this.aboutModal);
    this.bindCloseButton('closePrivacy', this.privacyModal);
    this.bindModalButton('downloadReportButton', this.reportModal);
    this.bindCloseButton('closeReport', this.reportModal);
    document.getElementById('reportPrintButton')?.addEventListener('click', () => this.exportReport('print'));
    document.getElementById('reportHtmlButton')?.addEventListener('click', () => this.exportReport('html'));
    const imagePart = document.querySelector('#reportParts [data-report-part="image"]');
    imagePart?.addEventListener('change', () => {
      for (const radio of document.querySelectorAll('#reportImageOptions input')) radio.disabled = !imagePart.checked;
    });
  }

  getAtlasOption() {
    return getAtlasOptionById(this.selectedAtlasOptionId, this.atlasOptions) ||
      this.atlasOptions[0] ||
      ATLAS_OPTIONS[0];
  }

  getAtlasColormap(atlasOption = this.getAtlasOption()) {
    if (atlasOption?.id === 'schaefer400') return SCHAEFER400_COLORMAP;
    if (atlasOption?.id === 'yeo7') return YEO7_COLORMAP;
    return null;
  }

  populateAtlasSelect() {
    const select = document.getElementById('atlasSelect');
    if (!select) return;
    const existing = new Set(Array.from(select.options).map(option => option.value));
    for (const option of this.atlasOptions) {
      if (existing.has(option.id)) continue;
      const item = document.createElement('option');
      item.value = option.id;
      item.textContent = option.displayName;
      select.appendChild(item);
    }
    select.value = this.selectedAtlasOptionId;
  }

  handleAtlasSelectionChange(value) {
    const option = getAtlasOptionById(value, this.atlasOptions);
    if (!option) return;
    this.selectedAtlasOptionId = option.id;
    this.clearDerivedResults();
    this.patientAtlasFile = null;
    this.patientAtlasFovCoverage = null;
    this._patientAtlasProjectionId += 1;
    this.functionProfiles = null;
    this.removeViewerOverlay('atlas-qc');
    this.clearAtlasQcStatus(`Atlas set to ${option.displayName}.`);
    this.refreshViewerLayerControls();
    this.updateOutput(`Atlas set to ${option.displayName}.`);
  }

  bindModalButton(buttonId, modal) {
    const button = document.getElementById(buttonId);
    if (button) button.addEventListener('click', () => modal.open());
  }

  bindCloseButton(buttonId, modal) {
    const button = document.getElementById(buttonId);
    if (button) button.addEventListener('click', () => modal.close());
  }

  bindMaskDrawingControls() {
    const bindClick = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('click', fn);
    };
    bindClick('maskPaintButton', () => this.setMaskDrawingTool('paint'));
    bindClick('maskLassoButton', () => this.setMaskDrawingTool('lasso'));
    bindClick('maskWandButton', () => this.setMaskDrawingTool('wand'));
    bindClick('maskEraseButton', () => this.setMaskDrawingTool('erase'));
    bindClick('maskEraseClusterButton', () => this.setMaskDrawingTool('eraseCluster'));
    bindClick('maskUndoButton', () => this.maskDrawingController?.undo());
    bindClick('maskBlankButton', () => {
      this.startLesionMaskReview({ blank: true })
        .catch(this.reportFailure('Blank mask failed', this.owner('pipeline', 'mask')));
    });
    bindClick('maskSmoothButton', () => {
      if (!this.maskDrawingController?.smoothDrawing()) {
        this.updateOutput('Smooth mask needs an editable drawing.');
      }
    });
    bindClick('maskInterpolateButton', () => {
      const axis = Number(document.getElementById('maskInterpolateAxis')?.value || 0);
      if (!this.maskDrawingController?.interpolateAcrossSlices(axis)) {
        this.updateOutput('Interpolate needs at least two drawn slices on the selected axis.');
      }
    });
    bindClick('confirmLesionMaskButton', () => {
      this.confirmLesionDrawing({ resumePipeline: true })
        .catch(this.reportFailure('Confirm lesion mask failed', this.owner('pipeline', 'mask')));
    });
    bindClick('downloadEditedLesionMaskButton', () => {
      this.downloadEditedLesionMask()
        .catch(this.reportFailure('Edited mask download failed', this.owner()));
    });

    const brush = document.getElementById('maskBrushSize');
    if (brush) {
      brush.addEventListener('input', () => {
        const size = this.maskDrawingController?.setBrushSize(brush.value) || 1;
        const label = document.getElementById('maskBrushSizeLabel');
        if (label) label.textContent = `${size} vox`;
      });
    }
    const filled = document.getElementById('maskFilledToggle');
    if (filled) {
      filled.addEventListener('change', () => {
        this.maskDrawingController?.setFilled(filled.checked);
      });
    }
    const shape = document.getElementById('maskShapeSelect');
    if (shape) {
      shape.addEventListener('change', () => {
        this.maskDrawingController?.setPenShape(shape.value);
      });
    }
    const tolerance = document.getElementById('maskWandTolerance');
    const radius = document.getElementById('maskWandRadius');
    const singleSlice = document.getElementById('maskWandSingleSlice');
    const brainOnly = document.getElementById('maskWandBrainOnly');
    const updateWand = () => {
      const settings = this.maskDrawingController?.setWandOptions?.({
        tolerance: tolerance?.value, radius: radius?.value, singleSlice: singleSlice?.checked,
        brainOnly: brainOnly?.disabled ? this.maskDrawingController.wandSettings.brainOnly : brainOnly?.checked,
      });
      if (settings) {
        tolerance.value = settings.tolerance;
        radius.value = settings.radius;
      }
    };
    for (const control of [tolerance, radius, singleSlice, brainOnly]) control?.addEventListener('change', updateWand);
    this.nv?.canvas?.addEventListener('wheel', () => queueMicrotask(() => {
      if (!this.nv.opts.clickToSegment || !tolerance) return;
      const percent = this.nv.opts.clickToSegmentPercent * 100;
      const bounded = Math.max(1, Math.min(50, percent));
      tolerance.value = Number(bounded.toFixed(1));
      this.maskDrawingController.wandSettings.tolerance = bounded;
      this.nv.opts.clickToSegmentPercent = bounded / 100;
      if (bounded !== percent) {
        this.nv.clickToSegmentIsGrowing = false;
        this.nv.refreshDrawing?.(true, false);
      }
    }));
    this.refreshMaskDrawingControls();
  }

  setMaskDrawingTool(tool) {
    this.maskDrawingController?.ensureDrawing();
    this.maskDrawingController?.setTool(tool);
    for (const id of ['maskPaintButton', 'maskLassoButton', 'maskWandButton', 'maskEraseButton', 'maskEraseClusterButton']) {
      const el = document.getElementById(id);
      if (el) {
        el.classList.remove('active');
        el.setAttribute('aria-pressed', 'false');
      }
    }
    const activeId = tool === 'erase'
      ? 'maskEraseButton'
      : tool === 'eraseCluster'
        ? 'maskEraseClusterButton'
        : tool === 'lasso' ? 'maskLassoButton' : tool === 'wand' ? 'maskWandButton' : 'maskPaintButton';
    const active = document.getElementById(activeId);
    active?.classList.add('active');
    active?.setAttribute('aria-pressed', 'true');
    for (const id of ['maskBrushSize', 'maskShapeSelect', 'maskFilledToggle']) {
      const control = document.getElementById(id);
      if (control) control.disabled = ['lasso', 'wand'].includes(tool);
    }
    document.getElementById('maskWandControls')?.classList.toggle('hidden', tool !== 'wand');
    const filled = document.getElementById('maskFilledToggle');
    if (filled) filled.checked = !!this.nv?.opts?.isFilledPen;
    const brush = document.getElementById('maskBrushSize');
    if (brush) brush.value = this.nv?.opts?.penSize || 1;
    const label = document.getElementById('maskBrushSizeLabel');
    if (label) label.textContent = `${this.nv?.opts?.penSize || 1} vox`;
    const shape = document.getElementById('maskShapeSelect');
    if (shape) {
      const types = this.maskDrawingController?.getPenTypes?.();
      const type = this.nv?.document?.opts?.penType ?? this.nv?.opts?.penType;
      shape.value = types && type === types.RECTANGLE ? 'rectangle' : types && type === types.ELLIPSE ? 'ellipse' : 'pen';
    }
  }

  refreshMaskDrawingControls() {
    const brainOnly = document.getElementById('maskWandBrainOnly');
    const mask = this.maskDrawingController?.brainMask;
    const hasBrainMask = !!mask && mask.image === this.nv?.volumes?.[0];
    if (brainOnly) {
      brainOnly.disabled = !hasBrainMask;
      brainOnly.checked = hasBrainMask && this.maskDrawingController.wandSettings.brainOnly;
    }
    document.getElementById('maskWandBrainHint')?.classList.toggle('hidden', hasBrainMask);
    this.refreshPrimaryAction();
    const toolbar = document.getElementById('maskDrawingToolbar');
    const available = !!(
      this.maskReviewActive &&
      (this.nativeStructuralFile || this.structuralFile || this.autoLesionSeedFile || this.confirmedNativeLesionFile)
    );
    if (toolbar) toolbar.classList.toggle('hidden', !available);
    const banner = document.getElementById('maskApprovalBanner');
    if (banner) {
      banner.classList.toggle('hidden', !available);
      const copy = banner.querySelector?.('.mask-approval-copy span');
      if (copy) {
        copy.textContent = (available && this.lesionMaskWarning)
          ? this.lesionMaskWarning
          : 'Review the lesion mask before analysis continues.';
      }
    }
    const confirm = document.getElementById('confirmLesionMaskButton');
    if (confirm) confirm.disabled = !available;
    const uploadReview = document.getElementById('uploadReviewMaskButton');
    if (uploadReview) uploadReview.disabled = !available;
    const download = document.getElementById('downloadEditedLesionMaskButton');
    const downloadAvailable = !!(this.confirmedNativeLesionFile || (this.maskReviewActive && this.maskDrawingController?.hasDrawing));
    if (download) download.disabled = !downloadAvailable;
    const status = document.getElementById('maskReviewStatus');
    if (status) {
      status.textContent = this.maskReviewActive
        ? 'Review lesion mask'
        : this.lesionMaskConfirmed
          ? 'Mask confirmed'
          : available
            ? 'Mask tools ready'
            : '';
    }
  }

  refreshPrimaryAction() {
    const reportingReady = !this.maskReviewActive && (
      this.lesionMaskConfirmed || (this.lesionFile && !this.structuralFile && !this.diffusionSeedReady())
    );
    const busy = Boolean(this._pipelineRunning);
    for (const [id, primary] of [
      ['runLesionPreparationButton', !reportingReady],
      ['runFullPipelineButton', !!reportingReady],
    ]) {
      const button = document.getElementById(id);
      if (!button) continue;
      button.classList.toggle('btn-primary', primary);
      button.classList.toggle('btn-secondary', !primary);
      button.disabled = busy;
    }
  }

  getViewerLayerControlConfig() {
    return [
      { layer: 'structural', id: 'layerToggleT1', stages: ['structural'] },
      { layer: 'brainmask', id: 'layerToggleBrainMask', stages: ['brainmask'] },
      { layer: 'lesion', id: 'layerToggleLesionMask', stages: ['segmentation', 'lesion'] },
      { layer: 'threshold', id: 'layerToggleThresholdMap', stages: ['threshold-preview'] },
      { layer: 'atlasQc', id: 'layerToggleAtlasQc', stages: ['atlas-qc'] }
    ];
  }

  bindViewerLayerToggles() {
    for (const config of this.getViewerLayerControlConfig()) {
      const el = document.getElementById(config.id);
      if (!el) continue;
      el.addEventListener('change', (event) => {
        this.viewerLayerVisibility[config.layer] = !!event.target.checked;
        if (event.target.checked) {
          const owner = this.owner();
          this.ensureViewerLayerLoaded(config.layer)
            .then(() => {
              if (!this.isCurrent(owner)) return;
              this.applyViewerLayerVisibility(config.layer);
              if (config.layer === 'atlasQc') this.syncAtlasQcStatus();
              this.refreshViewerLayerControls();
            })
            .catch(this.unlessSuperseded(owner, (err) => {
              this.viewerLayerVisibility[config.layer] = false;
              this.updateOutput(`Could not show ${this.getViewerLayerLabel(config.layer)}: ${err.message}`);
              this.refreshViewerLayerControls();
            }));
        } else {
          this.applyViewerLayerVisibility(config.layer);
          if (config.layer === 'atlasQc') {
            this.clearAtlasQcStatus('Atlas alignment QC overlay hidden.');
          }
          this.refreshViewerLayerControls();
        }
      });
    }
    this.refreshViewerLayerControls();
  }

  isViewerStageLoaded(stage) {
    if (!stage || !this.viewerController?.getVolumeIndexForStage) return false;
    return this.viewerController.getVolumeIndexForStage(stage) !== null;
  }

  getViewerLayerAvailable(layer, config = null) {
    const layerConfig = config || this.getViewerLayerControlConfig().find(item => item.layer === layer);
    const stageLoaded = layerConfig?.stages?.some(stage => this.isViewerStageLoaded(stage)) || false;
    if (layer === 'lesion') {
      return stageLoaded || !!(
        (this.maskReviewActive && this.maskDrawingController?.hasDrawing) ||
        this.confirmedNativeLesionFile ||
        this.lesionMaskFile ||
        this.lesionFile
      );
    }
    if (stageLoaded) return true;
    switch (layer) {
      case 'structural':
        return !!this.structuralFile;
      case 'brainmask':
        return !!this.getBrainmaskFileForActiveViewer();
      case 'threshold':
        return !!(this.patientThresholdedMaskFile || this.thresholdedMaskFile);
      case 'atlasQc':
        return !!(
          this.patientAtlasFile ||
          (this.structuralFile && this.hasRegistrationDisplacement && this.executor?.runInverseWarpMask)
        );
      default:
        return false;
    }
  }

  isViewerLayerLoaded(layer, config = null) {
    const layerConfig = config || this.getViewerLayerControlConfig().find(item => item.layer === layer);
    const stageLoaded = layerConfig?.stages?.some(stage => this.isViewerStageLoaded(stage)) || false;
    if (layer === 'lesion') {
      return stageLoaded || !!(this.maskReviewActive && this.maskDrawingController?.hasDrawing);
    }
    return stageLoaded;
  }

  getViewerLayerLabel(layer) {
    return {
      structural: 'T1',
      brainmask: 'brain mask',
      lesion: 'lesion mask',
      threshold: 'threshold map',
      atlasQc: 'atlas'
    }[layer] || layer;
  }

  ensureViewerLayerLoaded(layer) {
    const assertCurrent = this.owner('pipeline', 'mask');
    return runCurrent(assertCurrent, function* () {
      if (this.isViewerLayerLoaded(layer)) return;
      if (layer === 'structural') {
        if (!this.structuralFile) throw new Error('No structural T1 is available.');
        (yield this.loadViewerBaseVolume(this.structuralFile, {
          stage: 'structural',
          visible: this.layerVisible('structural')
        }, assertCurrent));
        return;
      }
      if (!this.isViewerStageLoaded('structural')) {
        throw new Error('Load a structural T1 base before adding overlays.');
      }
      if (layer === 'brainmask') {
        const brainmaskFile = this.getBrainmaskFileForActiveViewer();
        if (!brainmaskFile) {
          throw new Error(this.maskReviewActive
            ? 'No native-space brain mask is available for mask review.'
            : 'No brain mask is available.');
        }
        this.assertViewerOverlaySpace(brainmaskFile, 'Brain mask overlay');
        (yield this.loadViewerOverlay(brainmaskFile, 'green', 0.4, {
          stage: 'brainmask',
          visible: this.layerVisible('brainmask')
        }, assertCurrent));
        return;
      }
      if (layer === 'lesion') {
        if (this.maskReviewActive && this.maskDrawingController?.hasDrawing) return;
        const lesionOverlay = this.getLesionFileForActiveViewer();
        if (!lesionOverlay) throw new Error('No lesion mask is available.');
        this.assertViewerOverlaySpace(lesionOverlay, 'Lesion mask overlay');
        (yield this.loadViewerOverlay(lesionOverlay, LESION_MASK_COLORMAP_ID, 0.5, {
          stage: this.getLesionViewerStage(lesionOverlay),
          visible: this.layerVisible('lesion')
        }, assertCurrent));
        return;
      }
      if (layer === 'threshold') {
        const thresholdFile = this.patientThresholdedMaskFile || this.thresholdedMaskFile;
        if (!thresholdFile) throw new Error('No threshold map is available.');
        this.assertViewerOverlaySpace(thresholdFile, 'Threshold map overlay');
        (yield this.loadViewerOverlay(thresholdFile, 'red', 0.65, {
          stage: 'threshold-preview',
          visible: this.layerVisible('threshold')
        }, assertCurrent));
        return;
      }
      if (layer === 'atlasQc') {
        const startedAtlasId = this.selectedAtlasOptionId;
        if (!this.patientAtlasFile) {
          (yield this.projectAtlasToPatientSpace());
        }
        if (this.selectedAtlasOptionId !== startedAtlasId) {
          throw new DOMException('The selected atlas changed.', 'AbortError');
        }
        if (!this.patientAtlasFile) {
          throw new Error('No atlas projection is available.');
        }
        const expectedProjectionId = this._patientAtlasProjectionId;
        const assertAtlasCurrent = this.atlasQcTurn(assertCurrent, startedAtlasId, expectedProjectionId);
        this.assertViewerOverlaySpace(this.patientAtlasFile, 'Atlas QC overlay');
        const loaded = (yield this.loadViewerOverlay(this.patientAtlasFile, this.getAtlasOption().colormap, 0.45, {
          stage: 'atlas-qc',
          visible: this.layerVisible('atlasQc')
        }, assertAtlasCurrent));
        assertAtlasCurrent();
        if (loaded === false) {
          throw new Error('Could not display atlas QC overlay in viewer.');
        }
        if (this.layerVisible('atlasQc')) {
          const fov = this.patientAtlasFovCoverage?.atlasId === startedAtlasId ? this.patientAtlasFovCoverage : null;
          this.setAtlasQcStatus(
            fov?.unobservedVoxels > 0
              ? this.formatFovCoverageStatus(fov)
              : 'Atlas alignment QC overlay displayed.'
          );
        } else {
          this.applyViewerLayerVisibility('atlasQc');
          this.clearAtlasQcStatus('Atlas alignment QC overlay hidden.');
        }
      }
    }.call(this));
  }

  refreshViewerLayerControls() {
    for (const config of this.getViewerLayerControlConfig()) {
      const el = document.getElementById(config.id);
      if (!el) continue;
      const available = this.getViewerLayerAvailable(config.layer, config);
      el.disabled = !available;
      el.checked = available &&
        this.isViewerLayerLoaded(config.layer, config) &&
        this.viewerLayerVisibility[config.layer] !== false;
    }
    this.refreshSubjectAtlasControls();
  }

  refreshSubjectAtlasControls() {
    const canProject = !!(
      this.structuralFile &&
      this.hasRegistrationDisplacement &&
      this.executor?.runInverseWarpMask
    );
    // These replace the viewer's base, which an open mask review keeps (`assertReviewKeepsBase`).
    const review = this.maskReviewActive;
    const showBtn = document.getElementById('showSubjectAtlasButton');
    if (showBtn) showBtn.disabled = !canProject || review;
    const checkBtn = document.getElementById('checkAtlasAlignmentButton');
    if (checkBtn) checkBtn.disabled = !canProject || review;
    for (const id of ['registrationQcMode', 'registrationBlendValue']) {
      const control = document.getElementById(id);
      if (control) control.disabled = review;
    }
    const downloadBtn = document.getElementById('downloadSubjectAtlasButton');
    if (downloadBtn) downloadBtn.disabled = !this.patientAtlasFile;
  }

  applyViewerLayerVisibility(layer = null) {
    if (this.viewerController?.setStageVisible) {
      for (const config of this.getViewerLayerControlConfig()) {
        if (layer && config.layer !== layer) continue;
        const visible = this.viewerLayerVisibility[config.layer] !== false;
        for (const stage of config.stages) {
          this.viewerController.setStageVisible(stage, visible);
        }
      }
    }
    if (!layer || layer === 'lesion') this.applyMaskDrawingVisibility();
  }

  layerVisible(layer) {
    return this.viewerLayerVisibility[layer] !== false;
  }

  resultsViewAvailable() {
    return !!this.overlapResult && !this.maskReviewActive;
  }

  setViewerView(view) {
    if (!view) return;
    if (view === 'results' && !this.resultsViewAvailable()) return;
    this.viewerView = view;
    document.querySelectorAll('.view-tab[data-view]').forEach(tab => {
      tab.classList.toggle('active', tab.dataset.view === view);
    });
    const report = document.getElementById('resultsReport');
    if (report) report.hidden = view !== 'results';
    if (view !== 'results') this.viewerController?.setViewType?.(view);
  }

  // The report also gives way during mask review: the drawing tools need the canvas.
  refreshResultsView() {
    this.refreshPrimaryAction();
    const atlasOption = this.getAtlasOption();
    document.getElementById('thresholdControls')?.classList.toggle('hidden', !atlasOption?.connectomeAssetId);
    const minClusterLabel = document.querySelector?.('label[for="networkThresholdMinCluster"]');
    if (minClusterLabel) {
      minClusterLabel.textContent = atlasOption?.id === 'arterial'
        ? 'Min overlap per territory (voxels)'
        : atlasOption && !atlasOption.connectomeAssetId
          ? 'Min overlap per region (voxels)'
          : 'Min cluster size (voxels)';
    }
    const available = this.resultsViewAvailable();
    const tab = document.querySelector('.view-tab[data-view="results"]');
    if (tab) tab.disabled = !available;
    const download = document.getElementById('downloadReportButton');
    if (download) download.disabled = !available;
    this.renderMethodSummary();
    if (!available && this.viewerView === 'results') this.setViewerView('multiplanar');
  }

  /**
   * The Method paragraph at the top of the Results view: what this run did,
   * in order, with the models and atlases it used, from the app's state and
   * the manifest. Empty (and hidden) without an overlap result.
   */
  renderMethodSummary() {
    const section = document.getElementById('resultsMethod');
    const text = document.getElementById('resultsMethodText');
    if (!section || !text) return;
    const summary = this.overlapResult ? this.describeMethod() : '';
    text.replaceChildren();
    if (summary) {
      const intro = summary.indexOf(': ');
      const caution = summary.indexOf('. Every result');
      const steps = summary.slice(intro + 2, caution < 0 ? undefined : caution).split(/; (?=\d+\))/);
      text.appendChild(document.createTextNode(summary.slice(0, intro + 2)));
      const list = document.createElement('ol');
      for (const step of steps) {
        const item = document.createElement('li');
        item.textContent = step.replace(/^\d+\) /, '');
        list.appendChild(item);
      }
      text.appendChild(list);
      if (caution >= 0) text.appendChild(document.createTextNode(summary.slice(caution + 2)));
    }
    section.classList.toggle('hidden', !summary);
  }

  describeMethod() {
    const manifest = this.manifest || {};
    const assetEntry = (id) => {
      for (const key of ['modelAssets', 'atlasAssets', 'connectomeAssets', 'annotationAssets']) {
        const entry = (manifest[key] || []).find((a) => a.id === id);
        if (entry) return entry;
      }
      return null;
    };
    const version = (id) => {
      const entry = assetEntry(id);
      return entry ? (entry.sourceVersion || entry.id) : id;
    };
    const ctEntry = assetEntry(CT_LESION_MODEL);
    const ctTerms = ctEntry?.licence ? `, ${ctEntry.licence}` : '';
    const steps = [];
    const structural = this.structuralFromDiffusion ? `a ${this.structuralFromDiffusion} image standing in for the structural scan`
      : (this.structuralCt ? 'the head CT (0 to 100 HU window; skull and air taken out of the mask by their density)' : 'the structural image');
    if (this.brainmaskFile || this.nativeBrainmaskFile) steps.push(`brain extraction of ${structural} with SynthStrip (${version('lnm-synthstrip')})`);
    const origin = {
      synthstroke: `an automatic lesion seed from SynthStroke (${version('lnm-stroke-lesion')}, 8-axis test-time augmentation) on the T1, reviewed and confirmed by the user`,
      'calmar-ct': `an automatic lesion seed from the CALMaR CT model (${version(CT_LESION_MODEL)}${ctTerms}, 8-axis test-time augmentation) on the head CT read through a 0 to 100 HU window, reviewed and confirmed by the user`,
      deepisles: `an automatic lesion seed from DeepISLES SEALS (${version('lnm-deepisles-seals-fold0')}) on the diffusion images, reviewed and confirmed by the user`,
      uploaded: 'an uploaded lesion mask, reviewed and confirmed by the user on the structural image',
      blank: 'a lesion mask drawn by the user on the structural image',
      'atlas-grid': 'a lesion mask supplied already on the atlas grid (no segmentation or registration in this run)',
    }[this.maskOrigin];
    if (origin) steps.push(origin);
    if (this.mniLesionFile) {
      steps.push(`registration to MNI space (MNI152NLin2009cAsym, 1 mm) by PCA pre-alignment and SynthMorph (${version('lnm-synthmorph-mni')}), the confirmed mask warped with the same transform`);
    }
    const atlasOption = this.overlapResult?.atlasOption || this.getAtlasOption();
    if (atlasOption) {
      const fov = this.registrationFovCoverage?.atlasId === atlasOption.id ? this.registrationFovCoverage : null;
      const unitPlural = atlasOption?.id === 'arterial' ? 'territory' : 'region';
      steps.push(
        `direct overlap of the warped mask with the ${atlasSpaceName(atlasOption)} atlas` +
        (fov?.unobservedVoxels > 0
          ? ` (${fov.unobservedVoxels.toLocaleString('en-US')} labeled atlas voxels fall outside the MNI160 registration field of view and are unobserved; ROI covered % uses full ${unitPlural} volumes)`
          : '')
      );
      if (this.networkMapFile) {
        const connectome = version(atlasOption.connectomeAssetId);
        const symmetric = document.getElementById('networkThresholdSymmetric')?.checked;
        const top = document.getElementById('networkThresholdValue')?.value;
        const minCluster = document.getElementById('networkThresholdMinCluster')?.value;
        steps.push(`a lesion-network map as the overlap-weighted sum of normative functional-connectivity maps (${connectome})`
          + (top ? `, thresholded to the strongest ${top}% of voxels${symmetric ? ' by |t|' : ''}${minCluster ? ` with clusters below ${minCluster} voxels removed` : ''}` : ''));
      }
    }
    const kb = this.knowledgeBase?.kb?.version;
    const context = this.kbReport?.context;
    if (this.kbEvidence !== 'off' && this.kbReport && kb) {
      const atlases = context?.measured?.length ? context.measured.join(' and ') : 'the hosted label atlases';
      steps.push(`the knowledge-base report: the warped mask measured on ${atlases} through the aphasia knowledge base's curated atlas mapping`
        + (context?.missingAtlases?.length ? ` (${context.missingAtlases.join(', ')} not hosted in this build)` : '')
        + (context?.disconnectomeError || !this.kbReport.fractions ? '' : `, and scored against the ENIGMA tractography atlas with nii2tvx (fraction of each bundle's streamlines through the lesion)`)
        + `; findings come from knowledge base ${kb.commit ? `version ${kb.commit}` : `digest ${kb.contentDigest}`} (${kb.findings} findings from ${kb.papers} papers, ${(kb.statuses || []).join(', ')} entries), weighted by lesion share, finding strength, evidence class, extraction confidence and lesion-mapping design`);
    }
    if (!steps.length) return '';
    const list = steps.map((step, index) => `${index + 1}) ${step}`).join('; ');
    return `This run performed, in this browser and without uploading any data: ${list}. `
      + 'Every result is a group-level association or a measurement on this image, not a diagnosis or a prediction for this person; '
      + 'a human reviewed the lesion mask, and registration quality should be checked in the viewer before the atlas results are read.';
  }

  /**
   * The 3-plane crosshair on the lesion from the NiiVue canvas, with and/or
   * without the lesion mask, as PNG data URLs. The viewer's layout, crosshair
   * and layer visibility are restored afterwards.
   */
  captureLesionImages(mode = 'with-mask') {
    const nv = this.nv;
    const canvas = nv?.canvas;
    if (!nv || !canvas || typeof canvas.toDataURL !== 'function') return [];
    const lesionIndex = ['lesion', 'segmentation'].map(stage => this.viewerController?.getVolumeIndexForStage?.(stage)).find(index => index !== null && index !== undefined);
    if (lesionIndex === undefined || !nv.volumes?.[lesionIndex]) return [];
    const previousCrosshair = nv.scene?.crosshairPos ? [...nv.scene.crosshairPos] : null;
    const wanted = mode === 'both' ? ['with-mask', 'without-mask'] : [mode];
    const images = [];
    const previousSliceType = nv.opts?.sliceType;
    const lesionVisible = this.viewerLayerVisibility?.lesion !== false;
    const otherLayers = ['brainmask', 'network-map', 'threshold-preview', 'atlas-qc'].map(stage => [stage, this.viewerController?.isStageVisible?.(stage) !== false]);
    try {
      for (const [stage] of otherLayers) this.viewerController?.setStageVisible?.(stage, false);
      if (typeof nv.setSliceType === 'function' && nv.sliceTypeMultiplanar !== undefined) nv.setSliceType(nv.sliceTypeMultiplanar);
      if (!this.centerCrosshairOnLesion()) return [];
      for (const variant of wanted) {
        const show = variant === 'with-mask';
        for (const stage of ['segmentation', 'lesion']) this.viewerController?.setStageVisible?.(stage, show);
        nv.drawScene?.();
        const baseName = this.viewerBaseFile?.name || this.structuralFile?.name;
        const label = baseName && this.viewerBaseFile !== this.lesionFile
          ? `${show ? 'Lesion mask over' : 'Without the mask:'} ${baseName}; crosshair on the lesion`
          : 'Lesion mask only; no anatomical scan is shown';
        images.push({ label, dataUrl: canvas.toDataURL('image/png') });
      }
    } finally {
      if (previousCrosshair) nv.scene.crosshairPos = previousCrosshair;
      for (const [stage, visible] of otherLayers) this.viewerController?.setStageVisible?.(stage, visible);
      for (const stage of ['segmentation', 'lesion']) this.viewerController?.setStageVisible?.(stage, lesionVisible);
      if (previousSliceType !== undefined && typeof nv.setSliceType === 'function') nv.setSliceType(previousSliceType);
      nv.drawScene?.();
    }
    return images;
  }

  /** Move the crosshair to the centroid of the lesion overlay currently loaded in the viewer (best effort). */
  centerCrosshairOnLesion() {
    const nv = this.nv;
    const index = ['lesion', 'segmentation'].map((stage) => this.viewerController?.getVolumeIndexForStage?.(stage)).find((i) => i !== null && i !== undefined);
    const volume = index !== undefined ? nv?.volumes?.[index] : null;
    const dims = volume?.hdr?.dims || volume?.dims;
    if (!volume?.img || !dims || typeof nv.mm2frac !== 'function') return false;
    const [nx, ny, nz] = [dims[1], dims[2], dims[3]];
    let sx = 0; let sy = 0; let sz = 0; let n = 0;
    const img = volume.img;
    for (let k = 0; k < nz; k += 1) for (let j = 0; j < ny; j += 1) for (let i = 0; i < nx; i += 1) {
      if (img[i + nx * (j + ny * k)] > 0) { sx += i; sy += j; sz += k; n += 1; }
    }
    if (!n) return false;
    try {
      // A multi-component lesion's centroid can be outside every component.
      // Choose a real foreground voxel nearest that centroid so slices show it.
      const centroid = [sx / n, sy / n, sz / n];
      let nearest = null;
      let distance = Infinity;
      for (let index = 0; index < nx * ny * nz; index++) {
        if (!(img[index] > 0)) continue;
        const voxel = [index % nx, Math.floor(index / nx) % ny, Math.floor(index / (nx * ny))];
        const squared = voxel.reduce((sum, value, axis) => sum + (value - centroid[axis]) ** 2, 0);
        if (squared < distance) {
          distance = squared;
          nearest = voxel;
        }
      }
      const mm = applyAffineToVoxel(affineFromHeader(volume.hdr), nearest);
      nv.scene.crosshairPos = nv.mm2frac(mm);
      nv.drawScene?.();
      return true;
    } catch (err) {
      this.updateOutput(`Crosshair not centred on the lesion: ${err.message}`, { level: 'warning' });
      return false;
    }
  }

  /** Build the report from the ticked sections and print it (Save as PDF) or download it as HTML. */
  async exportReport(kind = 'print') {
    const status = document.getElementById('reportModalStatus');
    const note = (text) => { if (status) status.textContent = text; };
    if (!this.overlapResult) {
      note('Run an analysis first.');
      return null;
    }
    const selected = [...document.querySelectorAll('#reportParts [data-report-part]')].filter((box) => box.checked).map((box) => box.dataset.reportPart);
    const imageMode = document.querySelector('#reportImageOptions input:checked')?.value || 'with-mask';
    this.renderMethodSummary();
    const parts = collectReportParts(document, selected);
    let images = [];
    let imageWarning = '';
    if (selected.includes('image')) {
      try {
        images = this.captureLesionImages(imageMode);
      } catch (err) {
        this.updateOutput(`Lesion image not captured: ${err.message}`, { level: 'warning' });
      }
      if (!images.length) {
        imageWarning = 'Lesion images omitted. Choose View scan with lesion mask, then export again.';
        note(imageWarning);
        this.updateOutput(imageWarning, { level: 'warning' });
      }
    }
    if (!parts.length && !images.length) {
      note(imageWarning || 'Nothing selected.');
      return null;
    }
    const html = buildReportDocument({
      title: 'CALMaR report',
      subtitle: `CALMaR ${Config.VERSION}`,
      parts, images, imageWarning,
    });
    const filename = `calmar-report-${new Date().toISOString().slice(0, 10)}.html`;
    this.updateOutput(`Report built: ${parts.map((p) => p.label).join(', ')}${images.length ? `, ${images.length} image${images.length === 1 ? '' : 's'}` : ''}.`);
    if (kind === 'html') {
      await this.triggerBrowserDownload(new File([html], filename, { type: 'text/html' }), filename);
      note(`Saved ${filename}.${imageWarning ? ` ${imageWarning}` : ''}`);
      return html;
    }
    note('Opening the print dialog; choose "Save as PDF" there.');
    try {
      await printHtmlDocument(document, html);
      note(imageWarning);
    } catch (err) {
      note(`Printing is not available here (${err.message}); use Download HTML and print that file.`);
      this.updateOutput(`Report print failed: ${err.message}`, { level: 'warning' });
    }
    return html;
  }

  showResultsView() {
    document.getElementById('resultsSection')?.classList.remove('collapsed');
    this.refreshResultsView();
    this.setViewerView('results');
  }

  setMaskReview3DRenderEnabled(enabled) {
    if (!this.nv?.opts) return;
    const showRenderNever = globalThis.niivue?.SHOW_RENDER?.NEVER ?? 0;
    if (!enabled) {
      if (this._preMaskReviewMultiplanarShowRender === null) {
        this._preMaskReviewMultiplanarShowRender = this.nv.opts.multiplanarShowRender;
      }
      this.nv.opts.multiplanarShowRender = showRenderNever;
      if (this.nv.opts.sliceType === this.nv.sliceTypeRender) {
        this.setViewerView('multiplanar');
      } else {
        this.nv.drawScene?.();
      }
      return;
    }
    if (this._preMaskReviewMultiplanarShowRender !== null) {
      this.nv.opts.multiplanarShowRender = this._preMaskReviewMultiplanarShowRender;
      this._preMaskReviewMultiplanarShowRender = null;
      this.nv.drawScene?.();
    }
  }

  tagFileSpace(file, { space, role, sourceStage, dims, affine } = {}) {
    return tagSpatialFile(file, {
      space,
      role,
      sourceStage,
      dims,
      affine
    });
  }

  tagDecodedFileSpace(file, decoded, spatial = {}) {
    return this.tagFileSpace(file, {
      ...spatial,
      dims: decoded?.dims,
      affine: decoded?.header ? affineFromHeader(decoded.header) : undefined
    });
  }

  // The one way a base, an overlay, a stack or a drawing reaches the viewer.
  // A load has two parts. Fetching and decoding happen away from the viewer
  // and can take any time, or never end. The commit puts the decoded image
  // into NiiVue and writes the viewer's app state in one synchronous step,
  // immediately after `check()`: the viewer turn (`resetViewerQueue`) and the
  // caller's `assertCurrent` must both still be current, with no await between
  // the check and the commit. So a superseded load never reaches the viewer,
  // and there is nothing to undo. `run(check)` hands `check` to the controller
  // (`assertCurrent`), which calls it just before its commit. Loads of one
  // turn run in the order asked, so an overlay cannot commit before its base.
  viewerLoad(run, { assertCurrent } = {}) {
    const turn = this._viewerTurn;
    const check = () => {
      if (turn !== this._viewerTurn) throw new DOMException('The viewer was reset.', 'AbortError');
      assertCurrent?.();
    };
    const load = this._viewerLoad.then(() => {
      check();
      return run(check);
    });
    this._viewerLoad = load.catch(() => {});
    return load;
  }

  // A clear and a new structural image leave nothing to wait for. The viewer
  // is emptied at once and a new queue starts; a load of the old turn, also
  // one whose decode never ends, holds neither the viewer nor the new queue,
  // and its check fails when it gets as far as its commit.
  resetViewerQueue() {
    this._viewerTurn += 1;
    this._viewerLoad = Promise.resolve();
    this.maskDrawingController?.close?.({ clearDrawing: true });
    this.clearViewer();
  }

  // `_viewerBase` counts base changes: an overlay belongs to the base that was
  // shown when its load started and is dropped if that base is gone.
  clearViewer() {
    this.viewerController?.clearVolumes?.();
    this.viewerBaseFile = null;
    this._viewerBase += 1;
  }

  // The layer controls follow what the viewer holds, so they are read again with every new base.
  commitViewerBase(file, { hasAtlasQc = false } = {}) {
    this.viewerBaseFile = file;
    this._viewerBase += 1;
    if (!hasAtlasQc) {
      this.clearAtlasQcStatus('Viewer updated.');
    }
    this.refreshViewerLayerControls();
  }

  get maskReviewActive() {
    return this._maskReviewActive === true;
  }

  // Every path that ends a review sets this to false, so this is the one
  // place a review ends, whatever ended it: confirmation, Start over, a new
  // image, a withdrawn image, prealign or a failed drawing.
  set maskReviewActive(active) {
    const ended = this._maskReviewActive === true && !active;
    this._maskReviewActive = Boolean(active);
    if (ended) this.reviewEnded();
  }

  // What a review held back is derived from the current state again: the
  // controls that replace the base, the Results view, the 3D tile, and the
  // threshold preview for whatever threshold map there is now.
  reviewEnded() {
    this.setMaskReview3DRenderEnabled(true);
    this.refreshResultsView();
    this.refreshSubjectAtlasControls();
    this.scheduleThresholdPreviewOverlay();
  }

  // While a mask review is open its image stays the viewer's base: the
  // drawing lives on that image's grid, for as long as it is open. This is
  // the one place that holds it, at the commit of every base and stack. A new
  // structural image, Start over and confirmation end the review first.
  assertReviewKeepsBase(file) {
    if (!this.maskReviewActive || file === this.nativeStructuralFile) return;
    throw new Error(REVIEW_KEEPS_VIEW);
  }

  loadViewerBaseVolume(file, options = {}, assertCurrent = this.owner('pipeline', 'mask')) {
    return this.viewerLoad(check => this.viewerController.loadBaseVolume(file, {
      ...options,
      assertCurrent: () => {
        check();
        this.assertReviewKeepsBase(file);
      },
      onCommit: () => this.commitViewerBase(file)
    }), { assertCurrent });
  }

  // A result overlay belongs to the run current when it is asked for, so one
  // decoded after Clear results or a new structural image is not shown. A
  // stage holds one overlay: a load asked twice (a layer toggled on, off and
  // on while it loads) finds its file in place, and another file replaces it
  // in the same step that inserts the new one (`replaceStage`). The checks
  // have no side effects: the controller asks them more than once.
  loadViewerOverlay(file, colormap, opacity, options, assertCurrent = this.pipelineTurn()) {
    const viewer = this.viewerController;
    return this.viewerLoad((check) => {
      if (this.viewerOverlayFile(options.stage) === file) return true;
      const base = this._viewerBase;
      return viewer.loadOverlay(file, colormap, opacity, {
        ...options,
        replaceStage: true,
        assertCurrent: () => {
          check();
          if (base !== this._viewerBase || this.nv?.volumes?.length === 0) throw new DOMException('The viewer base changed.', 'AbortError');
        }
      });
    }, { assertCurrent });
  }

  viewerOverlayFile(stage) {
    const index = this.viewerController?.getVolumeIndexForStage?.(stage) ?? null;
    return index === null ? null : this.viewerController.volumeFiles?.[index] ?? null;
  }

  // Takes a stage's overlay out; with `file`, only if the stage still holds
  // that file, so a stale owner never removes its successor.
  removeViewerOverlay(stage, file) {
    if (file && this.viewerOverlayFile(stage) !== file) return;
    this.viewerController?.removeVolumeForStage?.(stage);
  }

  // A stack replaces the base and every overlay in one step.
  loadViewerVolumeStack(entries = [], assertCurrent = this.owner('pipeline', 'mask')) {
    return this.viewerLoad(check => this.viewerController.loadVolumeStack(entries, {
      assertCurrent: () => {
        check();
        this.assertReviewKeepsBase(null);
      },
      onCommit: () => this.commitViewerBase(entries[0]?.file || null, {
        hasAtlasQc: entries.some(entry => entry?.stage === 'atlas-qc')
      })
    }), { assertCurrent });
  }

  // A drawing is made only on the review's own image: the volume NiiVue shows
  // as the base must be the one loaded from that file, on its grid.
  assertReviewBase(baseFile) {
    const shown = this.nv?.volumes?.[0]?.hdr?.dims;
    const grid = this.nativeStructuralInfo?.dims;
    const own = this.viewerBaseFile === baseFile && this.viewerController.currentBaseFile === baseFile;
    if (own && shown && grid && grid.every((size, axis) => size === shown[axis + 1])) return;
    throw new Error('The viewer does not show the image under review.');
  }

  getActiveViewerBaseFile() {
    return this.viewerBaseFile || this.structuralFile;
  }

  structuralSpace() {
    return getSpatialMetadata(this.structuralFile)?.space ||
      (this.structuralFile && this.structuralFile === this.nativeStructuralFile ? VOLUME_SPACES.NATIVE_T1 : null);
  }

  assertViewerOverlaySpace(overlayFile, context) {
    return assertSameSpace(this.getActiveViewerBaseFile(), overlayFile, context);
  }

  assertViewerStackSpaces(entries, context) {
    return assertVolumeStackSpaces(entries, context);
  }

  getBrainmaskFileForActiveViewer() {
    const baseFile = this.getActiveViewerBaseFile();
    const baseSpace = getSpatialMetadata(baseFile)?.space;
    if (baseFile === this.nativeStructuralFile || baseSpace === VOLUME_SPACES.NATIVE_T1) {
      if (this.nativeBrainmaskFile) return this.nativeBrainmaskFile;
      return this.structuralFile === this.nativeStructuralFile ? this.brainmaskFile : null;
    }
    if (this.maskReviewActive) {
      if (this.nativeBrainmaskFile) return this.nativeBrainmaskFile;
      return this.structuralFile === this.nativeStructuralFile ? this.brainmaskFile : null;
    }
    return this.brainmaskFile;
  }

  getLesionFileForActiveViewer() {
    if (this.maskReviewActive) return null;
    const baseFile = this.getActiveViewerBaseFile();
    const baseSpace = getSpatialMetadata(baseFile)?.space;
    if (
      this.confirmedNativeLesionFile &&
      (baseFile === this.nativeStructuralFile || baseSpace === VOLUME_SPACES.NATIVE_T1)
    ) {
      return this.confirmedNativeLesionFile;
    }
    return this.lesionMaskFile || this.lesionFile || this.confirmedNativeLesionFile;
  }

  getLesionViewerStage(file) {
    return (file === this.lesionMaskFile || file === this.confirmedNativeLesionFile)
      ? 'segmentation'
      : 'lesion';
  }

  renderConfirmedNativeLesionOverlay(assertCurrent = this.owner('pipeline', 'mask')) {
    return runCurrent(assertCurrent, function* () {
      if (!this.confirmedNativeLesionFile || !this.viewerController?.loadOverlay) return;
      const baseFile = this.nativeStructuralFile || this.structuralFile;
      if (!baseFile) return;
      if (this.getActiveViewerBaseFile() !== baseFile) {
        yield this.loadViewerBaseVolume(baseFile, {
          stage: 'structural',
          visible: this.layerVisible('structural')
        }, assertCurrent);
      }
      this.assertViewerOverlaySpace(this.confirmedNativeLesionFile, 'Confirmed lesion mask overlay');
      yield this.loadViewerOverlay(this.confirmedNativeLesionFile, LESION_MASK_COLORMAP_ID, 0.5, {
        stage: 'segmentation',
        visible: this.layerVisible('lesion')
      }, assertCurrent);
    }.call(this));
  }

  applyMaskDrawingVisibility() {
    if (!this.maskDrawingController?.setVisible) return;
    this.maskDrawingController.setVisible(this.maskReviewActive && this.layerVisible('lesion'));
  }

  loadReviewBrainMask(file, assertCurrent = this.owner('pipeline', 'mask')) {
    return runCurrent(assertCurrent, function* () {
      try {
        yield this.maskDrawingController?.loadBrainMaskFile?.(file, assertCurrent);
      } catch (err) {
        this.reportFailure('Wand brain-mask restriction unavailable', assertCurrent)(err);
      }
      this.refreshMaskDrawingControls();
    }.call(this));
  }

  // Phase 13 + Phase 40: populate every visible version slot from
  // Config.VERSION. Best-effort augment with build-info.json (written
  // by web/run.sh for local dev + by .github/workflows/ for deploys)
  // to surface the commit SHA / branch / dirty flag.
  //
  //   local dev    -> "v0.17.0 (abc1234, dirty)" on main
  //   staging      -> "v0.17.0-staging+abc1234"  (sed'd by deploy-pages.yml)
  //                   with build-info.json SHA suppressed as duplicate
  //   production   -> "v0.17.0" (release-tag build; build-info.json may
  //                   carry the tag SHA)
  //
  // build-info.json is fetched best-effort — a 404 falls back to just
  // VERSION, so the static deploy works whether or not the file exists.
  async populateVersionLabel() {
    let buildInfo = null;
    try {
      const r = await fetch('build-info.json', { cache: 'no-store' });
      if (r.ok) {
        buildInfo = await r.json();
      }
    } catch (e) { /* best-effort: silent fallback to VERSION */ }
    const label = formatVersionLabel(Config.VERSION, buildInfo);
    const ids = ['aboutAppVersion', 'appVersion'];
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el) el.textContent = label;
    }
  }

  renderKbVersion() {
    const approved = formatKbVersion(this.manifest);
    const selected = this.kbEvidence === 'off' ? null : formatKbVersion(this.manifest, this.kbEvidence);
    const note = document.getElementById('kbVersionNote');
    if (note) {
      note.textContent = selected ? `Knowledge base ${selected.line}` : '';
      note.hidden = !selected;
    }
    // About names the approved snapshot: its version, then where it came from.
    const about = document.getElementById('aboutKbVersion');
    if (about) {
      about.textContent = approved?.exportVersion || 'not available';
    }
    const source = document.getElementById('aboutKbSource');
    if (source) {
      source.textContent = '';
      if (approved?.sourceUrl) {
        const link = document.createElement('a');
        link.href = approved.sourceUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = `commit ${approved.sourceCommit}`;
        source.append(link);
      }
      if (approved?.digest) source.append(`${source.childNodes.length ? ' · ' : ''}digest ${approved.digest}`);
      if (!source.childNodes.length) source.textContent = 'not available';
    }
  }

  // `assertCurrent` is the cancellation check of the example load that asked.
  async setStructural(file, { fromDiffusion = null, assertCurrent: assertLoadCurrent, adoptingForRunToken = null } = {}) {
    if (!file) return;
    if (this.nativeStructuralFile && this.nativeStructuralFile !== file && !this.structuralFromDiffusion) {
      this.patientBehavior?.reset();
    }
    // Replacing a structural image the user loaded starts a new subject, so
    // diffusion inputs from the previous one must not seed it. Adding a T1
    // after a diffusion stand-in keeps them.
    if (this.nativeStructuralFile && !this.structuralFromDiffusion) this.clearDiffusionInputs();
    // A mask still being read was drawn for the previous image.
    this.cancelImports('mask');
    this._preparingMaskReview = null;
    // A diffusion stand-in is not the user's choice: a T1 still being read
    // stays current and replaces the stand-in when it arrives.
    const assertCurrent = fromDiffusion ? undefined : this.beginImport('structural', assertLoadCurrent);
    // A run on the previous image must not deliver its results to this one,
    // and what the viewer was still loading belonged to the previous image.
    // Adopting a diffusion stand-in on behalf of the starting run cancels prior
    // pipeline turns without dropping the run's own pre-flight lock.
    const adoptingForCurrentRun = Boolean(
      fromDiffusion && adoptingForRunToken !== null && adoptingForRunToken === this._pipelineRunToken
    );
    const cancelledRun = adoptingForCurrentRun
      ? (this.cancelImports('pipeline'), false)
      : this.invalidatePipeline('the structural image changed');
    this.resetViewerQueue();
    // Recorded before any await, so a T1 loaded meanwhile is never marked.
    this.structuralFromDiffusion = fromDiffusion;
    this.structuralCt = HEAD_CT.get(file) || null;
    this.tagFileSpace(file, {
      space: VOLUME_SPACES.NATIVE_T1,
      role: 'structural',
      sourceStage: 'input'
    });
    this.structuralFile = file;
    this.nativeStructuralFile = file;
    this.nativeStructuralInfo = null;
    this.fixedMni160Info = null;
    this.prealignSamplingAffine = null;
    this.deepIslesSeedFile = null;
    this.deepIslesSeedCompatibleWithNativeT1 = false;
    this.autoLesionSeedFile = null;
    this.lesionSource = null;
    this.maskOrigin = null;
    this.nativeLesionSeedFile = null;
    this.confirmedNativeLesionFile = null;
    this.lesionMaskFile = null;
    this.lesionMaskConfirmed = false;
    this.maskReviewActive = false;
    this.brainmaskFile = null;
    this.nativeBrainmaskFile = null;
    this.mniLesionFile = null;
    // A lesion the user loaded on its own atlas grid stays; anything else came from the previous T1.
    if (this.lesionFile !== this.userLesionFile) this.lesionFile = null;
    for (const id of ['downloadBrainMaskButton', 'downloadLesionMaskButton']) {
      const el = document.getElementById(id);
      if (el) el.disabled = true;
    }
    this.setMaskReview3DRenderEnabled(true);
    this.clearDerivedResults();
    this._pendingMaskResume = null;
    this.hasRegistrationDisplacement = false;
    this.patientAtlasFile = null;
    this.registeredT1MniFile = null;
    this.displacementMagnitudeFile = null;
    this.registrationCheckerboardFile = null;
    this._thresholdProjectionWarningShown = false;
    try {
      await this.loadViewerBaseVolume(file, {
        stage: 'structural',
        visible: this.layerVisible('structural')
      }, assertCurrent);
    } catch (err) {
      const current = this.isCurrent(assertCurrent);
      if (this.nativeStructuralFile === file && !current) this.withdrawStructural();
      // Clear results reset the viewer under this load and loads the image again itself.
      if (err.name !== 'AbortError' || !current || this.nativeStructuralFile !== file) throw err;
    }
    assertCurrent?.();
    if (this.nativeStructuralFile !== file) throw new DOMException('The structural image was replaced.', 'AbortError');
    this.refreshViewerLayerControls();
    this.refreshMaskDrawingControls();
    this.updateOutput(this.structuralCt
      ? `Head CT ready: ${this.structuralCt.source.name}. It is in Hounsfield units, so it is shown and analysed through the ${CT_MODEL_WINDOW.lo} to ${CT_MODEL_WINDOW.hi} HU soft-tissue window, and lesion candidates come from the CT model.`
      : `Structural image ready: ${file.name}`);
    if (!cancelledRun && !fromDiffusion) {
      this.setStatusText(this.structuralCt
        ? `Head CT ready: ${this.structuralCt.source.name}`
        : `Structural image ready: ${file.name}`);
    }
    // Phase 31: auto-promote the pipeline selection. A structural T1
    // means the explicit Run analysis action should use the full auto chain.
    this._autoPromotePipeline('lnm-yeo-auto');
  }

  // A replaced turn ends with an AbortError. That is the expected end of a
  // superseded import, review or run, so it is never logged as a failure.
  reportFailure(label, assertCurrent, options) {
    return this.unlessSuperseded(assertCurrent, (err) => {
      this.updateOutput(label ? `${label}: ${err.message}` : err.message, options);
    });
  }

  superseded(err) {
    return err?.name === 'AbortError';
  }

  // Whatever handles the end of an action does nothing once the action was
  // superseded: no state, no layer, no control, no status, no log line. Its
  // successor owns all of those by then. Supersession is decided by
  // ownership: `assertCurrent` is the check the action captured when it
  // started (`owner()`, an import's or a review's check, `pipelineTurn()`),
  // so an ordinary error from superseded work, such as a failed file read,
  // is dropped like an AbortError from a nested turn. Every handler goes
  // through this or `reportFailure`, and neither works without a check.
  unlessSuperseded(assertCurrent, handle) {
    if (typeof assertCurrent !== 'function' || typeof handle !== 'function') {
      throw new TypeError('unlessSuperseded needs the check of the action it handles.');
    }
    return (err) => {
      if (this.superseded(err) || !this.isCurrent(assertCurrent)) return undefined;
      return handle(err);
    };
  }

  // An action owns the subject it started on: the returned check passes while
  // none of the named turns has moved. An action that replaces the subject
  // itself (a new structural image, an input that clears the results, a
  // diffusion stand-in) calls `renew()` in the same synchronous step, so it
  // still owns what it loaded and its later failure is still reported.
  owner(...kinds) {
    const names = kinds.length ? kinds : ['pipeline'];
    const now = () => names.map(kind => this._importTurn[kind]);
    let turns = now();
    const assertCurrent = () => {
      if (now().some((turn, index) => turn !== turns[index])) {
        throw new DOMException('The action was replaced.', 'AbortError');
      }
    };
    assertCurrent.renew = () => {
      turns = now();
    };
    return assertCurrent;
  }

  // The newest import of an input (structural, lesion, mask, dwi, adc, b0) is
  // the current one. A newer file in that input replaces it, and so does
  // whatever clears the input (`cancelImports`); an import in another input
  // does not. The returned check throws once the import is replaced;
  // `assertLoadCurrent` adds the cancellation of the example load that asked for it.
  // Nothing of an import is written after an await without this check: helpers
  // return what they read and the import writes it, and the viewer is reached
  // through `viewerLoad`, which makes the check when the load starts and lands.
  beginImport(kind, assertLoadCurrent) {
    if (kind === 'mask' && !this.maskReviewActive) this.setMaskReview3DRenderEnabled(true);
    if (kind === 'mask' && this._preparingMaskReview) {
      if (this._pipelineRunning) this.endStatus('Stopped');
      this.stopPreparingMaskReview();
    }
    const turn = ++this._importTurn[kind];
    this.releaseWorkerWaits();
    // Review-owned worker replies will now be dropped. Settle their waits as
    // part of replacing the review, so the abandoned pipeline can stop too.
    const waiting = this.executor?.running || this.executor?.workerInitializing || this._stageDataResolvers.size || this._stepCompleteResolvers.size;
    if (kind === 'mask' && waiting && !this.isCurrent(this._workerRun)) {
      this.invalidatePipeline('the lesion review changed');
    }
    return () => {
      assertLoadCurrent?.();
      if (turn !== this._importTurn[kind]) {
        throw new DOMException(`The ${kind} import was replaced.`, 'AbortError');
      }
    };
  }

  cancelImports(...kinds) {
    for (const kind of kinds) this._importTurn[kind] += 1;
    this.releaseWorkerWaits();
  }

  stopPreparingMaskReview() {
    this._preparingMaskReview = null;
    this.maskReviewActive = false;
    this.resetViewerQueue();
    this.refreshMaskDrawingControls();
  }

  isCurrent(assertCurrent) {
    try {
      assertCurrent?.();
      return true;
    } catch {
      return false;
    }
  }

  // A structural image whose import was replaced while NiiVue loaded it, with
  // nothing loaded in its place (the example was cancelled, or the newer file
  // could not be read): it had already been written, so it is taken out of
  // the app and the viewer together.
  withdrawStructural() {
    // A review waiting behind this image's load has nothing left to draw on.
    this.cancelImports('mask');
    this._preparingMaskReview = null;
    this.invalidatePipeline('the structural image changed');
    this.structuralFile = null;
    this.nativeStructuralFile = null;
    this.nativeStructuralInfo = null;
    this.structuralFromDiffusion = null;
    this.structuralCt = null;
    this.maskReviewActive = false;
    this.setMaskReview3DRenderEnabled(true);
    this.clearViewer();
    this.showRemainingInput();
    this.refreshViewerLayerControls();
    this.refreshMaskDrawingControls();
  }

  // With no structural image, a lesion mask or else the DWI/TRACE is the viewer base.
  // The lesion mask has a layer toggle and is shown as that was left; the DWI/TRACE has none.
  showRemainingInput() {
    const [file, options] = this.lesionFile
      ? [this.lesionFile, { stage: 'lesion', visible: this.layerVisible('lesion') }]
      : [this.deepIslesDwiFile, { stage: 'deepisles-dwi' }];
    if (!file || this.structuralFile) return;
    this.loadViewerBaseVolume(file, options).catch(this.reportFailure('Viewer reload failed', this.owner()));
  }

  // Results belong to the generation they were computed for (`clearDerivedResults`).
  resultsTurn() {
    const generation = this._resultsGeneration;
    return () => {
      if (generation !== this._resultsGeneration) throw new DOMException('The results were replaced.', 'AbortError');
    };
  }

  // A pipeline run belongs to the structural image it started on. The turn is
  // taken when a stage starts and replaced by `invalidatePipeline`; a stage
  // calls the returned check after every await, before it writes or sends work
  // to the worker, and the worker's replies are checked against the run that
  // sent the work (`_workerRun`).
  pipelineTurn() {
    const turn = this._importTurn.pipeline;
    return () => {
      if (turn !== this._importTurn.pipeline) {
        throw new DOMException('The run was replaced.', 'AbortError');
      }
    };
  }

  workerRunIsCurrent() {
    return this.isCurrent(this._workerRun);
  }

  // Work goes to the worker only for a current run, and the worker's replies
  // are then that run's.
  sendToWorker(assertRun, send) {
    assertRun();
    this._workerRun = assertRun;
    return send();
  }

  // The structural image changed or the results were cleared: the worker job
  // is cancelled, replies still on their way are dropped, every waiting stage
  // ends with an AbortError and the status bar goes back to idle.
  invalidatePipeline(reason) {
    const preparingDiffusion = this._deepIslesRunning;
    const preparingReview = !!this._preparingMaskReview;
    this.cancelImports('pipeline');
    if (preparingReview) {
      this.cancelImports('mask');
      this.stopPreparingMaskReview();
    }
    if (!this.maskReviewActive) this.setMaskReview3DRenderEnabled(true);
    const waiting = this._stageDataResolvers.size + this._stepCompleteResolvers.size > 0;
    if (!this._pipelineRunning && !this.executor?.running && !this.executor?.workerInitializing && !waiting && !preparingDiffusion && !preparingReview) return false;
    try {
      this.executor.cancel();
    } catch (err) {
      this.updateOutput(`Cancel failed: ${err.message}`);
    }
    this._rejectPendingWorkerWaits(new DOMException(`The run was replaced: ${reason}.`, 'AbortError'));
    this._pipelineRunToken += 1;
    this._pipelineRunning = false;
    this._statusOwner = null;
    this.setStatusError(false);
    this.progress?.reset('Cancelled');
    this.refreshPrimaryAction();
    this.updateOutput(`Analysis stopped: ${reason}.`, { level: 'warning' });
    return true;
  }

  // A file the user chose: read (DICOM is converted), then kept only if still current.
  async importInput(kind, files, keep) {
    const assertCurrent = this.beginImport(kind);
    let file = await this.readScanInput(files);
    assertCurrent();
    if (file && kind === 'structural') {
      file = await this.headCtStandIn(file, { assertCurrent });
      assertCurrent();
    }
    return file ? keep(file, assertCurrent) : null;
  }

  // The structural input takes a T1 or a head CT. A CT is recognised by its
  // Hounsfield units (air around the head, bone in it) and replaced, before it
  // becomes the structural image, by the same volume cut to the soft-tissue
  // window: brain extraction, alignment and registration were built for images
  // whose brain fills the intensity range, and on raw CT the skull and the air
  // set that range. The stand-in remembers the CT it came from. Anything that
  // is not clearly a CT is returned as it is. `assertCurrent` is the caller's
  // check after its own awaits: a file that was replaced while it was read
  // writes nothing to the log.
  async headCtStandIn(file, { assertCurrent = () => {} } = {}) {
    const isEligibleVolume = (header) => {
      const dimCount = header.dims[0];
      if (dimCount !== 3 && !(dimCount === 4 && header.dims[4] === 1)) return false;
      const voxelCount = header.nx * header.ny * header.nz;
      return Number.isSafeInteger(voxelCount) && voxelCount > 0 && voxelCount <= 150_000_000;
    };
    let decoded;
    try {
      // Bound decompression by checking the 352-byte header prefix first when the File supports slicing.
      if (typeof file.slice === 'function') {
        const preHeader = await readNiftiHeader(file);
        assertCurrent();
        if (!isEligibleVolume(preHeader)) return file;
      }
      const uncompressed = await decompressNiftiBuffer(await file.arrayBuffer());
      assertCurrent();
      if (!isValidNifti1(uncompressed)) return file;
      const header = parseNiftiHeader(uncompressed);
      if (!isEligibleVolume(header)) return file;
      decoded = readNiftiImageData(uncompressed);
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      assertCurrent();
      return file; // not an image this can read: the structural input reports it
    }
    assertCurrent();
    // readNiftiImageData already applied endianness and NIfTI-1 scl_slope/scl_inter scaling.
    const read = readHeadCt(decoded.data);
    if (!read.ct) {
      if (read.evidence.kind === 'offset-1024') {
        this.updateOutput(`${file.name} looks like a CT stored 1024 above Hounsfield units. It is read as a T1; convert it from DICOM again to use the CT route.`, { level: 'warning' });
      }
      return file;
    }
    // Normalise metre/micrometre spatial units to millimetres before writing the NIfTI-1 stand-in.
    const unitScale = { 1: 1000, 2: 1, 3: 0.001 }[decoded.header.xyztUnits & 7] || 1;
    const scaledAffine = unitScale === 1
      ? decoded.header.affine
      : decoded.header.affine.map((row, rowIndex) =>
          rowIndex < 3 ? Array.from(row, value => value * unitScale) : Array.from(row)
        );
    const grid = {
      dims: decoded.dims,
      spacing: decoded.header.voxelSize.map(value => (Math.abs(value) || 1) * unitScale),
      affine: flattenAffine3Rows(scaledAffine)
    };
    const name = file.name.replace(/(\.nii)?(\.gz)?$/i, '');
    const standIn = arrayBufferToFile(writeCtWindowNifti(read.windowed, grid, `Head CT, ${CT_MODEL_WINDOW.lo} to ${CT_MODEL_WINDOW.hi} HU window`), `${name}_ct-window.nii`);
    HEAD_CT.set(standIn, {
      source: file,
      evidence: read.evidence,
      // Which voxels can be brain by their density: trims the brain mask once the Hounsfield values are gone.
      brainRangeFile: arrayBufferToFile(writeNifti1(read.brainRange, { ...grid, description: 'Head CT, density within brain range' }), `${name}_ct-brain-range.nii`)
    });
    return standIn;
  }

  // `assertCurrent` comes from `beginImport`; it is called after every
  // await, before anything of the file is kept or shown.
  async setDeepIslesInput(kind, file, { assertCurrent } = {}) {
    if (!file) return null;
    const label = { dwi: 'DWI/TRACE', adc: 'ADC', b0: 'b0' }[kind];
    if (!label) {
      throw new Error(`Unknown DeepISLES input kind '${kind}'.`);
    }
    assertCurrent ??= this.beginImport(kind);
    // A DeepISLES run on the old inputs must not deliver its seed.
    const cancelledRun = this._deepIslesRunning
      ? this.invalidatePipeline(`the ${label} input changed`)
      : false;
    const decoded = await decodeNiftiBuffer(await file.arrayBuffer());
    assertCurrent();
    this.tagDecodedFileSpace(file, decoded, {
      space: VOLUME_SPACES.NATIVE_DWI,
      role: `deepisles-${kind}`,
      sourceStage: 'deepisles-input'
    });
    const previous = { dwi: this.deepIslesDwiFile, adc: this.deepIslesAdcFile, b0: this.deepIslesB0File }[kind];
    // Any change to the diffusion inputs invalidates a DeepISLES lesion and
    // everything after it; replacing the source of a structural stand-in
    // invalidates that too. A lesion drawn or segmented on the T1 does not
    // depend on the diffusion inputs and stays.
    const standInReplaced = !!previous && this.structuralFromDiffusion === previous;
    if (standInReplaced || this.lesionSource === 'diffusion') {
      this.clearResults({ full: standInReplaced });
      // The atlas-grid lesion was warped from the DeepISLES mask.
      this.lesionFile = null;
    }
    if (standInReplaced) this.structuralFromDiffusion = null;
    if (kind === 'dwi') this.deepIslesDwiFile = file;
    else if (kind === 'adc') this.deepIslesAdcFile = file;
    else this.deepIslesB0File = file;
    try {
      await this.showDeepIslesInput(file, kind, assertCurrent);
    } catch (err) {
      const current = this.isCurrent(assertCurrent);
      // Replaced by an import that loaded nothing: the input is not kept without its display.
      const slot = { dwi: 'deepIslesDwiFile', adc: 'deepIslesAdcFile', b0: 'deepIslesB0File' }[kind];
      if (this[slot] === file && !current) this[slot] = null;
      // A new structural image took over the viewer: the input itself stays.
      if (err.name !== 'AbortError' || !current) throw err;
    }
    assertCurrent();
    this.updateOutput(`DeepISLES ${label} input ready: ${file.name}`);
    if (!cancelledRun) this.setStatusText(`DeepISLES ${label} input ready: ${file.name}`);
    return file;
  }

  // Display only. With a T1 or lesion loaded, the DWI/ADC is an overlay so the
  // base, and every space check against it, stays the T1 or lesion.
  async showDeepIslesInput(file, kind, assertCurrent) {
    if (this.maskReviewActive) return;
    if (!this.structuralFile && !this.lesionFile) {
      await this.loadViewerBaseVolume(file, { stage: `deepisles-${kind}` }, assertCurrent);
    } else {
      await this.loadViewerOverlay(file, 'hot', 0.7, { stage: 'deepisles-input', scalar: true }, () => {
        assertCurrent?.();
        if (this.maskReviewActive) throw new DOMException('A mask review took over the viewer.', 'AbortError');
      });
    }
    this.refreshViewerLayerControls();
  }

  deepIslesSeedCanReviewOnNativeT1(owner = this.owner('pipeline', 'mask')) {
    return runCurrent(owner, function* () {
      if (!this.deepIslesDwiFile || !this.nativeStructuralFile) return false;
      const native = yield this.ensureNativeStructuralInfo(owner);
      const dwiMeta = getSpatialMetadata(this.deepIslesDwiFile);
      if (!dwiMeta?.dims || !dwiMeta?.affine) return false;
      return dimsEqual(dwiMeta.dims, native.dims) && affineNearlyEqual(dwiMeta.affine, native.affine, 1e-3);
    }.call(this));
  }

  async setLesion(file) {
    if (!file) return;
    if (!this.structuralFile && this.userLesionFile && this.userLesionFile !== file) this.patientBehavior?.reset();
    const assertCurrent = this.beginImport('lesion');
    this.lesionSource = 'other';
    this.maskOrigin = 'atlas-grid';
    if (!this.structuralFile) {
      this.tagFileSpace(file, {
        role: 'lesion',
        sourceStage: 'input'
      });
    }
    this.lesionFile = file;
    this.userLesionFile = this.structuralFile ? null : file;
    this.clearDerivedResults();
    try {
      if (this.structuralFile) {
        this.assertViewerOverlaySpace(file, 'Lesion mask overlay');
        await this.loadViewerOverlay(file, LESION_MASK_COLORMAP_ID, 0.5, {
          stage: 'lesion',
          visible: this.layerVisible('lesion')
        }, assertCurrent);
      } else {
        await this.loadViewerBaseVolume(file, {
          stage: 'lesion',
          visible: this.layerVisible('lesion')
        }, assertCurrent);
      }
    } catch (err) {
      // Replaced by an import that loaded nothing: the mask is not kept without its display.
      if (this.lesionFile === file && !this.isCurrent(assertCurrent)) {
        this.lesionFile = null;
        this.userLesionFile = null;
        this.refreshViewerLayerControls();
      }
      throw err;
    }
    assertCurrent();
    this.refreshViewerLayerControls();
    this.updateOutput(`Lesion mask ready: ${file.name}`);
    this.setStatusText(`Lesion mask ready: ${file.name}`);
    // Phase 31: a manual lesion mask without a structural T1 means the
    // user wants the manual-mask network-map chain (overlap + FC +
    // threshold). With a structural already loaded we leave the auto
    // pipeline selected.
    if (!this.structuralFile) {
      this._autoPromotePipeline('lnm-network-map');
    }
  }

  // Phase 31 + selector cleanup: Run analysis is driven by the loaded input.
  // Structural T1 promotes to the full auto chain; a researcher-mode Yeo mask
  // promotes to the manual network-map path.
  _autoPromotePipeline(pipelineId) {
    const pipeline = getPipelineById(pipelineId);
    if (!pipeline) return;
    this.selectedPipeline = pipeline;
  }

  async runYeoOverlap() {
    return this.runAtlasOverlap();
  }

  async runAtlasOverlap({ showResults = false } = {}) {
    const owner = this.owner('pipeline', 'mask');
    if (!this.lesionFile) {
      this.updateOutput('Drop a lesion mask before computing overlap.');
      return;
    }
    const generation = this._resultsGeneration;
    const atlasOption = this.getAtlasOption();
    this.updateOutput(`Loading ${atlasSpaceName(atlasOption)} atlas...`);
    const atlas = await loadAtlasFromManifest(atlasOption.overlapAtlasAssetId, { subcorticalAssetId: atlasOption.subcorticalAtlasAssetId });
    owner();
    if (generation !== this._resultsGeneration) return this.discardStaleResult('Overlap');
    const overlapSpace = atlasOptionSpace(atlasOption, 'overlap');
    assertSpace(this.lesionFile, overlapSpace, 'Direct lesion overlap');
    this.updateOutput('Decoding lesion mask...');
    const lesionBuf = await this.lesionFile.arrayBuffer();
    owner();
    const lesion = await decodeNiftiBuffer(lesionBuf);
    owner();

    if (!dimsEqual(lesion.dims, atlas.dims)) {
      this.updateOutput(`Lesion dims ${lesion.dims.join('x')} do not match atlas ${atlas.dims.join('x')}. Re-register or warp the mask to the selected atlas first.`);
      return { stopPipeline: true };
    }
    const lesionAffine = headerAffineOrNull(lesion.header);
    const atlasAffine = headerAffineOrNull(atlas.header);
    if (!lesionAffine || !atlasAffine || !affineNearlyEqual(lesionAffine, atlasAffine, 1e-3)) {
      this.updateOutput(`Lesion affine does not match ${atlasSpaceName(atlasOption)}. Re-register or warp the mask to the selected atlas first.`);
      return { stopPipeline: true };
    }
    if (generation !== this._resultsGeneration) return this.discardStaleResult('Overlap');
    this.tagDecodedFileSpace(this.lesionFile, lesion, {
      space: overlapSpace,
      role: 'lesion',
      sourceStage: this.lesionFile === this.userLesionFile ? 'input' : 'atlas-overlap'
    });

    const inspected = inspectAndBinarizeMask(lesion.data);
    this.recordLesionMaskInspection(inspected, this.lesionFile?.name);
    if (inspected.keptCount === 0) {
      throw new Error(`The lesion mask "${this.lesionFile.name}" has no voxels >= ${inspected.appliedThreshold}. Load a non-empty mask before running analysis.`);
    }
    const lesionBin = inspected.mask;
    const { parcelResult, summary, networkSizes } = atlasOverlap(lesionBin, atlas, atlasOption);
    this.overlapResult = { parcelResult, summary, atlas, networkSizes, atlasOption };
    document.getElementById('resultsSection').classList.remove('collapsed');
    this.refreshResultsView();
    this.showAtlasCoverageNote(parcelResult.voxelsOutsideAtlas, parcelResult.totalLesionVoxels);

    this.renderDirectOverlapTable();
    this.clearAffectedNetworkTable();
    const csvButton = document.getElementById('downloadOverlapCsv');
    if (csvButton) csvButton.disabled = false;

    this.updateOutput(
      `Overlap computed for ${summary.networks.length} ${atlasOption.weightSource === 'parcel' ? 'parcels' : 'networks'} ` +
      `(${parcelResult.totalLesionVoxels - parcelResult.voxelsOutsideAtlas} of ` +
      `${parcelResult.totalLesionVoxels} lesion voxels assigned to ${atlasSpaceName(atlasOption)} ` +
      `labels; ${parcelResult.voxelsOutsideAtlas} unlabeled).`
    );
    if (showResults) this.setViewerView('results');
    await this.updateDirectFunctionProfile();
    owner();
    if (generation !== this._resultsGeneration) return this.discardStaleResult('Overlap');
  }

  /**
   * Stage 'kb-report': cited knowledge-base evidence for the warped lesion.
   *
   * Input is the MNI-space lesion: `mniLesionFile` (MNI160 1 mm from the warp
   * bridge) or, on the manual atlas-grid branch, `lesionFile`. The lesion is
   * copied by world coordinates onto each hosted report atlas (HarvardOxford,
   * AAL, JHU, XTRACT; `manifest.kbReport.reportAtlases`) for the damage rows,
   * and onto the FSL MNI152 1 mm grid for the ENIGMA disconnectome (nii2tvx
   * in `disconnectome-worker.js`). The shared port in
   * `packages/calmar/src/kb-evidence.js` turns both into the report; the
   * Results view shows it below the connectivity-map sections. The stage is
   * optional: a failure is logged and leaves the other results intact. Like
   * the other result stages it checks `_resultsGeneration` after every await.
   */
  /**
   * Switch the knowledge-base report between approved findings and approved +
   * unreviewed drafts. The other export is loaded on the next report; when a
   * report is already shown it is recomputed for the same lesion.
   */
  async handleKbEvidenceChange(value) {
    const request = {};
    this._kbEvidenceRequest = request;
    const owner = this.owner('pipeline', 'mask');
    this.cancelKbReport();
    if (value === 'off') {
      this.kbEvidence = 'off';
      this.renderKbVersion();
      clearKbReport(document);
      this.patientBehavior?.render();
      this.renderMethodSummary();
      return;
    }
    const evidence = KB_EVIDENCE.includes(value) ? value : 'approved';
    if (evidence === this.kbEvidence) return;
    if (evidence === 'drafts') {
      const manifest = await this.ensureManifest();
      if (this._kbEvidenceRequest !== request || !this.isCurrent(owner)) return;
      if (!manifest?.kbReport || !kbAssetId(manifest, 'drafts')) {
        const select = document.getElementById('kbEvidenceSelect');
        if (select) {
          select.value = this.kbEvidence;
          const option = select.querySelector('option[value="drafts"]');
          if (option) option.disabled = true;
        }
        this.updateOutput('This build hosts no knowledge-base export with drafts; the report keeps approved findings only.', { level: 'warning' });
        return;
      }
    }
    this.kbEvidence = evidence;
    this.knowledgeBase = null;
    this.renderKbVersion();
    this.updateOutput(evidence === 'drafts'
      ? 'Knowledge-base evidence: approved findings plus unreviewed drafts (each draft is marked in the report).'
      : 'Knowledge-base evidence: approved findings only.');
    if (this.overlapResult || this.kbReport) {
      try {
        await this.runKbReport();
      } catch (error) {
        if (this._kbEvidenceRequest !== request || !this.isCurrent(owner)) return;
        this.updateOutput(`Knowledge-base report failed: ${error.message}`, { level: 'error' });
      }
    }
  }

  cancelKbReport() {
    this._kbAbortController?.abort();
    this._kbAbortController = null;
    this.disconnectomeClient?.terminate?.();
  }

  async runKbReport() {
    if (this._kbAbortController) this.cancelKbReport();
    if (this.kbEvidence === 'off') return;
    const controller = new AbortController();
    this._kbAbortController = controller;
    try {
      return await this.buildKbReport(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return { stopPipeline: true };
      throw error;
    } finally {
      if (this._kbAbortController === controller) this._kbAbortController = null;
    }
  }

  async buildKbReport(signal) {
    if (this.kbEvidence === 'off') return;
    const requestedEvidence = this.kbEvidence;
    const sourceFile = this.mniLesionFile || this.lesionFile;
    if (!sourceFile) {
      this.updateOutput('Knowledge-base report skipped: no MNI-space lesion mask is available yet.', { level: 'warning' });
      return;
    }
    const generation = this._resultsGeneration;
    const manifest = await this.ensureManifest();
    if (signal.aborted) return { stopPipeline: true };
    if (this.kbEvidence !== requestedEvidence) return;
    if (generation !== this._resultsGeneration) return this.discardStaleResult('Knowledge-base report');
    if (!manifest.kbReport) {
      this.updateOutput('Knowledge-base report skipped: the manifest declares no kbReport block.', { level: 'warning' });
      return;
    }
    this.updateOutput('Loading the aphasia knowledge base...');
    if (!this.knowledgeBase || this.knowledgeBase.evidence !== this.kbEvidence) {
      const evidence = this.kbEvidence;
      const { kb, entry } = await loadKnowledgeBase(manifest, { evidence, signal });
      if (signal.aborted) return { stopPipeline: true };
      this.knowledgeBase = { kb, entry, evidence };
    }
    if (signal.aborted) return { stopPipeline: true };
    if (this.kbEvidence !== requestedEvidence) return;
    if (generation !== this._resultsGeneration) return this.discardStaleResult('Knowledge-base report');
    const { kb } = this.knowledgeBase;

    this.updateOutput('Decoding the MNI-space lesion for the knowledge-base report...');
    const decoded = await decodeNiftiBuffer(await sourceFile.arrayBuffer());
    if (signal.aborted) return { stopPipeline: true };
    if (this.kbEvidence !== requestedEvidence) return;
    if (generation !== this._resultsGeneration) return this.discardStaleResult('Knowledge-base report');
    const inspectedKb = inspectAndBinarizeMask(decoded.data);
    this.recordLesionMaskInspection(inspectedKb, sourceFile?.name);
    if (inspectedKb.keptCount === 0) {
      throw new Error(`The lesion mask "${sourceFile.name}" has no voxels >= ${inspectedKb.appliedThreshold}; knowledge-base report cannot run on an empty mask.`);
    }
    const lesion = { data: inspectedKb.mask, dims: decoded.dims, affine: affineFromHeader(decoded.header) };
    // Lesion size first (Huygelier et al. 2025): the volume of the MNI-space mask, as the Python report measures it.
    const volumeMl = lesionVolumeMl(lesion.data, lesion.affine);
    this.updateOutput(`Lesion volume on the MNI grid: ${volumeMl.toFixed(1)} mL.`);

    const atlases = [];
    const missingAtlases = [];
    for (const { name, entry } of reportAtlasEntries(manifest)) {
      if (!entry) {
        missingAtlases.push(name);
        continue;
      }
      this.updateOutput(`Loading the ${name} atlas for the knowledge-base report...`);
      const atlas = await loadAtlasFromManifest(entry.id, { manifest, signal });
      if (signal.aborted) return { stopPipeline: true };
      if (this.kbEvidence !== requestedEvidence) return;
      if (generation !== this._resultsGeneration) return this.discardStaleResult('Knowledge-base report');
      atlases.push({ name, atlas });
    }
    if (missingAtlases.length) {
      this.updateOutput(
        `Knowledge-base report: ${missingAtlases.join(', ')} not hosted in this build; their units are reported as not measured.`,
        { level: 'warning' }
      );
    }
    const damage = measureDamage(lesion, atlases);
    for (const [name, info] of Object.entries(damage.perAtlas)) {
      this.updateOutput(`  ${name}: ${info.rows} labels overlapped (${info.totalLesionVoxels} lesion voxels on its grid)`);
    }

    let fractions = null;
    const context = {
      measured: damage.measured, unmeasured: damage.unmeasured, missingAtlases,
      jhuOverlap: atlases.some(({ name }) => name === 'JHU') ? damage.rowsByAtlas.JHU || [] : null,
    };
    const disco = disconnectomeEntry(manifest);
    if (disco) {
      try {
        const { buffer, voxels } = disconnectomeLesionNifti(lesion, disco.grid);
        this.updateOutput(`Scoring ${voxels} lesion voxels on the MNI152 1 mm grid against the ENIGMA tract atlas...`);
        if (!this.disconnectomeClient) {
          this.disconnectomeClient = new DisconnectomeClient(`js/disconnectome-worker.js?v=${Config.VERSION}`);
        }
        const { tracts, fractions: values } = await this.disconnectomeClient.query(buffer, {
          atlasKey: disco.entry.cacheKey,
          atlasBytes: async () => {
            this.updateOutput(`Downloading the ENIGMA tract atlas (${(disco.entry.sizeBytes / 1e6).toFixed(1)} MB, cached afterwards)...`);
            const cache = typeof caches !== 'undefined' ? await caches.open('lnm-assets-v1') : null;
            return fetchCacheFirst(disco.entry.sourceUrl, disco.entry.cacheKey, cache, {
              signal,
              label: 'ENIGMA tract atlas',
              checksum: disco.entry.checksum,
              sizeBytes: disco.entry.sizeBytes,
              onProgress: ({ received, total }) => !signal.aborted && this.handleWorkerProgress(total ? received / total : 0, 'Downloading tract atlas')
            });
          }
        });
        if (signal.aborted) return { stopPipeline: true };
        if (this.kbEvidence !== requestedEvidence) return;
        if (generation !== this._resultsGeneration) return this.discardStaleResult('Knowledge-base report');
        fractions = fractionsByBundle(tracts, values);
        const hit = Object.values(fractions).filter((v) => Number.isFinite(v) && v >= 0.5).length;
        this.updateOutput(`Disconnectome: ${tracts.length} bundles scored, ${hit} with at least half their streamlines through the lesion.`);
        context.disconnectomeLabel = disco.entry.source?.citation ? 'ENIGMA Symmetric tractography atlas' : disco.entry.sourceVersion;
        context.bundles = disco.entry.bundles;
        context.disconnectomeNote = `Disconnectome: ${context.disconnectomeLabel} (${disco.entry.bundles} bundles, nii2tvx), ` +
          'fraction of each bundle\'s streamlines passing through the lesion resampled onto the FSL MNI152 1 mm grid.';
      } catch (err) {
        if (signal.aborted) return { stopPipeline: true };
        if (this.kbEvidence !== requestedEvidence) return;
        if (generation !== this._resultsGeneration) return this.discardStaleResult('Knowledge-base report');
        context.disconnectomeError = err.message;
        context.disconnectomeNote = `Disconnectome: not computed (${err.message}).`;
        this.updateOutput(`Disconnectome not computed: ${err.message}`, { level: 'warning' });
      }
    } else {
      context.disconnectomeNote = 'Disconnectome: no tract atlas is declared in this build.';
    }

    const result = evaluateDamage(kb, damage.rowsByAtlas, { fractions, lesionVolumeMl: volumeMl });
    if (signal.aborted) return { stopPipeline: true };
    if (this.kbEvidence !== requestedEvidence) return;
    if (generation !== this._resultsGeneration) return this.discardStaleResult('Knowledge-base report');
    this.kbReport = { result, context, rowsByAtlas: damage.rowsByAtlas, fractions };
    renderKbReport(document, result, { kb, context });
    this.patientBehavior?.setKnowledgeBase(kb);
    this.renderMethodSummary();
    this.updateOutput(
      `Knowledge-base report: ${result.rows.length} findings for ${result.location.regions.length} damaged anatomies, ` +
      `${result.location.summaries.length} symptom summaries, ` +
      `${result.whiteMatter ? result.whiteMatter.tracts.length : 0} tracts with findings, ${result.therapy.length} therapies.`
    );
  }

  async ensureFunctionProfiles() {
    if (this.functionProfiles) return this.functionProfiles;
    const atlasOption = this.getAtlasOption();
    if (!atlasOption?.functionProfileAssetId) {
      throw new Error(`${atlasSpaceName(atlasOption)} has no functional profile asset.`);
    }
    const manifest = await this.ensureManifest();
    const { profiles } = await loadFunctionProfilesFromManifest(
      atlasOption.functionProfileAssetId,
      { manifest }
    );
    if (this.getAtlasOption() === atlasOption) this.functionProfiles = profiles;
    return profiles;
  }

  clearFunctionProfileTable(resultId, tableId) {
    const resultEl = document.getElementById(resultId);
    if (resultEl) resultEl.classList.add('hidden');
    const tableEl = document.getElementById(tableId);
    if (tableEl) tableEl.innerHTML = '';
  }

  getResultsMinClusterVoxels() {
    const minClEl = document.getElementById('networkThresholdMinCluster');
    if (minClEl) return normalizeMinClusterVoxels(minClEl.value);
    return 0;
  }

  filterSummaryForResults(summary) {
    return filterSummaryByMinCluster(summary, this.getResultsMinClusterVoxels());
  }

  minClusterEmptyLabel(fallback) {
    const minClusterVoxels = this.getResultsMinClusterVoxels();
    return minClusterVoxels > 1
      ? `No atlas labels with >= ${minClusterVoxels} voxels`
      : fallback;
  }

  getDisplayOverlapSummary() {
    if (!this.overlapResult?.summary) return null;
    const displaySummary = this.filterSummaryForResults(this.overlapResult.summary);
    this.overlapResult.displaySummary = displaySummary;
    return displaySummary;
  }

  getDisplayAffectedSummary() {
    if (!this.affectedNetworkResult?.summary) return null;
    const displaySummary = this.filterSummaryForResults(this.affectedNetworkResult.summary);
    this.affectedNetworkResult.displaySummary = displaySummary;
    return displaySummary;
  }

  directOverlapHelpText(atlasOption) {
    let copy = `${atlasSpaceName(atlasOption)}: lesion and atlas are compared on the atlas grid. Lesion % = overlapping voxels / all lesion voxels × 100. ROI covered % = overlapping voxels / all voxels in that atlas region × 100. ROI means region of interest.`;
    if (atlasOption?.id === 'harvardoxford') {
      copy += ' Cortical labels combine both hemispheres; subcortical labels are sided. Named subcortical structures take precedence; broad tissue and ventricular labels are excluded.';
    } else if (atlasOption?.id === 'arterial') {
      copy += ' Thirty sided supra- and infratentorial arterial territories (Liu et al., 2023) at 1 mm MNI152 (1 mm³ per voxel); lateral ventricles are unlabeled and remain in the whole-lesion denominator.';
    }
    return copy;
  }

  renderDirectOverlapTable() {
    if (!this.overlapResult) return null;
    const tableEl = document.getElementById('networkOverlapTable');
    const atlasOption = this.overlapResult.atlasOption || this.getAtlasOption();
    const help = document.getElementById('directOverlapHelp');
    if (help) help.textContent = this.directOverlapHelpText(atlasOption);
    const displaySummary = this.getDisplayOverlapSummary();
    if (tableEl) {
      renderOverlapTable(tableEl, displaySummary, {
        colormap: this.getAtlasColormap(atlasOption),
        percentHeader: 'Lesion %',
        networkSizes: this.overlapResult.networkSizes,
        emptyLabel: this.minClusterEmptyLabel('No overlap')
      });
    }
    return displaySummary;
  }

  renderAffectedNetworkTable() {
    if (!this.affectedNetworkResult) return null;
    const tableEl = document.getElementById('affectedNetworkTable');
    const resultEl = document.getElementById('affectedNetworkResults');
    const atlasOption = this.affectedNetworkResult.atlasOption || this.getAtlasOption();
    const displaySummary = this.getDisplayAffectedSummary();
    if (tableEl) {
      renderOverlapTable(tableEl, displaySummary, {
        colormap: this.getAtlasColormap(atlasOption),
        percentHeader: 'Map %',
        emptyLabel: this.minClusterEmptyLabel('No affected voxels')
      });
    }
    if (resultEl) resultEl.classList.remove('hidden');
    return displaySummary;
  }

  async renderFunctionProfileForSummary(summary, {
    resultId,
    tableId,
    emptyLabel = 'No functional associations'
  }) {
    const resultEl = document.getElementById(resultId);
    const tableEl = document.getElementById(tableId);
    if (!resultEl || !tableEl) return null;
    if (!summary || !Array.isArray(summary.networks) || summary.networks.length === 0) {
      this.clearFunctionProfileTable(resultId, tableId);
      return null;
    }

    const generation = this._resultsGeneration;
    const profiles = await this.ensureFunctionProfiles();
    if (generation !== this._resultsGeneration) return null;
    const ranked = rankFunctionalTerms(summary, profiles, {
      topN: 8,
      minScore: 0.01
    });
    const atlasOption = this.getAtlasOption();
    renderFunctionalProfileTable(tableEl, ranked, {
      sourceLabel: profiles.sourceLabel || 'Neurosynth v7 via NiMARE',
      emptyLabel,
      driverHeader: atlasOption?.weightSource === 'parcel'
        ? 'Atlas label drivers'
        : 'Network drivers'
    });
    resultEl.classList.remove('hidden');
    return ranked;
  }

  updateDirectFunctionProfile() {
    if (!this.getAtlasOption()?.functionProfileAssetId) {
      this.clearFunctionProfileTable('directFunctionProfileResults', 'directFunctionProfileTable');
      return Promise.resolve(null);
    }
    this._functionalProfileRenderPromise = this._functionalProfileRenderPromise
      .then(() => this.renderFunctionProfileForSummary(this.getDisplayOverlapSummary(), {
        resultId: 'directFunctionProfileResults',
        tableId: 'directFunctionProfileTable',
        emptyLabel: 'No direct-overlap functional associations'
      }))
      .catch(this.unlessSuperseded(this.resultsTurn(), (err) => {
        this.clearFunctionProfileTable('directFunctionProfileResults', 'directFunctionProfileTable');
        this.updateOutput(`Functional profiles unavailable: ${err.message}`);
        return null;
      }));
    return this._functionalProfileRenderPromise;
  }

  updateAffectedFunctionProfile() {
    if (!this.getAtlasOption()?.functionProfileAssetId) {
      this.clearFunctionProfileTable('mapFunctionProfileResults', 'mapFunctionProfileTable');
      return Promise.resolve(null);
    }
    this._functionalProfileRenderPromise = this._functionalProfileRenderPromise
      .then(() => this.renderFunctionProfileForSummary(this.getDisplayAffectedSummary(), {
        resultId: 'mapFunctionProfileResults',
        tableId: 'mapFunctionProfileTable',
        emptyLabel: 'No connectivity-map functional associations'
      }))
      .catch(this.unlessSuperseded(this.resultsTurn(), (err) => {
        this.clearFunctionProfileTable('mapFunctionProfileResults', 'mapFunctionProfileTable');
        this.updateOutput(`Functional profiles unavailable: ${err.message}`);
        return null;
      }));
    return this._functionalProfileRenderPromise;
  }

  // ---- Phase 2a.1.4b: brain extraction wiring ----

  async ensureManifest() {
    if (this.manifest) return this.manifest;
    this.manifestRequest ??= this.loadManifest().finally(() => {
      this.manifestRequest = null;
    });
    return this.manifestRequest;
  }

  async loadManifest() {
    const response = await fetch('./models/manifest.json');
    if (!response.ok) {
      throw new Error(`Failed to load manifest: HTTP ${response.status}`);
    }
    this.manifest = await response.json();
    if (Array.isArray(this.manifest.atlasOptions) && this.manifest.atlasOptions.length > 0) {
      this.atlasOptions = this.manifest.atlasOptions;
      if (!getAtlasOptionById(this.selectedAtlasOptionId, this.atlasOptions)) {
        this.selectedAtlasOptionId = this.atlasOptions[0].id;
      }
      this.populateAtlasSelect();
    }
    this.renderKbVersion();
    return this.manifest;
  }

  ensureNativeStructuralInfo(assertCurrent = this.pipelineTurn()) {
    return runCurrent(assertCurrent, function* () {
      if (this.nativeStructuralInfo) return this.nativeStructuralInfo;
      const file = this.nativeStructuralFile || this.structuralFile;
      if (!file || typeof file.arrayBuffer !== 'function') {
        throw new Error('Native structural image is not available.');
      }
      const decoded = yield decodeNiftiBuffer(yield file.arrayBuffer());
      if (file !== (this.nativeStructuralFile || this.structuralFile)) {
        throw new DOMException('The structural image was replaced.', 'AbortError');
      }
      this.nativeStructuralFile = file;
      this.tagDecodedFileSpace(file, decoded, {
        space: VOLUME_SPACES.NATIVE_T1,
        role: 'structural',
        sourceStage: 'native-structural'
      });
      this.nativeStructuralInfo = {
        dims: decoded.dims,
        affine: affineFromHeader(decoded.header),
        spacing: spacingFromHeader(decoded.header)
      };
      return this.nativeStructuralInfo;
    }.call(this));
  }

  ensureFixedMni160Info(assertCurrent = this.pipelineTurn()) {
    return runCurrent(assertCurrent, function* () {
      if (this.fixedMni160Info) return this.fixedMni160Info;
      const mni160 = yield loadAtlasFromManifest('lnm-mni160');
      this.fixedMni160Info = {
        dims: mni160.dims,
        affine: affineFromHeader(mni160.header),
        spacing: [1, 1, 1]
      };
      return this.fixedMni160Info;
    }.call(this));
  }

  runBrainExtraction(assertRun = this.pipelineTurn()) {
    return runCurrent(assertRun, function* () {
      if (!this.structuralFile) {
        this.updateOutput('Drop a structural image first.');
        return;
      }
      const manifest = yield this.ensureManifest();
      const entry = manifest.modelAssets?.find(a => a.id === 'lnm-synthstrip');
      if (!entry) throw new Error("Manifest is missing the 'lnm-synthstrip' model asset.");
      if (entry.supportStatus !== 'supported') {
        throw new Error(`'lnm-synthstrip' is ${entry.supportStatus}; cannot run brain extraction.`);
      }
      const { base, name } = splitModelUrl(entry.sourceUrl);
      // A pending T1 base load must finish so the brain mask overlays the T1.
      yield this._viewerLoad;

      this.updateOutput('Starting SynthStrip brain extraction...');
      const brainmaskReady = this._waitForStageData('brainmask', assertRun);
      const brainmaskStepDone = this._waitForStepComplete('brainmask', assertRun);
      const inputBuffer = yield this.structuralFile.arrayBuffer();
      // On a CT still on its own grid, skull and air are taken out of the mask by their density.
      const brainRangeBuffer = this.structuralCt && this.structuralFile === this.nativeStructuralFile
        ? yield this.structuralCt.brainRangeFile.arrayBuffer()
        : null;
      yield this.sendToWorker(assertRun, () => this.executor.loadVolume(inputBuffer, {}, { assertCurrent: assertRun }));
      yield this.sendToWorker(assertRun, () => this.executor.runSynthStrip({
        modelAssetId: entry.id,
        modelName: name || 'synthstrip.onnx',
        modelBaseUrl: base,
        cacheKey: entry.cacheKey,
        checksum: entry.checksum,
        sizeBytes: entry.sizeBytes,
        brainRangeBuffer,
        // SynthStrip 'fast' mode caps the resample target at 2mm (instead of
        // 1mm). For 1-2mm inputs this is a no-op resample and brings the
        // conformed inference volume down to ~7-8M voxels — within the WASM
        // 4GB heap. 1mm-mode produces ~12-15M voxels and reliably ORT-OOMs
        // in headless Chromium; the higher-quality path is a future option.
        fast: true,
        dilate: false
      }, assertRun));
      yield Promise.all([brainmaskReady, brainmaskStepDone]);
    }.call(this), { onSettled: error => this.finishWorkerTask(assertRun, error) });
  }

  handleWorkerProgress(frac, label) {
    this.automationProgress?.({ value: frac, message: label });
    if (!this.progress) return;
    if (label === 'Cancelled') {
      this._pipelineRunToken += 1;
      this._pipelineRunning = false;
      this.setStatusError(false);
      this.progress.reset('Cancelled');
      this.refreshPrimaryAction();
      return;
    }
    if (label === 'Failed') {
      this.failStatus('Failed');
      return;
    }
    this.setStatusError(false);
    this.progress.setProgress(frac, label);
    // Phase 14: offer the cancel × while the worker is mid-run.
    this.progress.setCancellable(typeof frac === 'number' && frac >= 0 && frac < 1);
  }

  _acquirePipelineLock(inheritedRunToken = null) {
    if (inheritedRunToken !== null) {
      return this._pipelineRunning && inheritedRunToken === this._pipelineRunToken
        ? { runToken: inheritedRunToken, ownsLock: false }
        : null;
    }
    if (this._pipelineRunning) return null;
    const runToken = ++this._pipelineRunToken;
    this._pipelineRunning = true;
    this.refreshPrimaryAction();
    return { runToken, ownsLock: true };
  }

  _releasePipelineLock(runToken) {
    if (this._pipelineRunToken !== runToken || !this._pipelineRunning) return;
    this._pipelineRunning = false;
    this.refreshPrimaryAction();
  }

  // Status footer: a run begins with an indeterminate bar, elapsed timer
  // and (once the worker reports progress) the cancel ×.
  // The returned token owns the status bar until the status is ended, failed
  // or reset by whatever replaced the run.
  beginStatus(text, { runToken = null } = {}) {
    if (runToken === null || runToken !== this._pipelineRunToken) {
      this._pipelineRunToken += 1;
    }
    this._pipelineRunning = true;
    this._statusOwner = {};
    this._atlasQcStatusShown = false;
    this.setStatusError(false);
    this.progress.begin(text, { cancellable: false });
    // Node test harnesses must not be kept alive by the elapsed counter.
    this.progress.timer?.unref?.();
    this.refreshPrimaryAction();
    return this._statusOwner;
  }

  ownsStatus(token) {
    return this._statusOwner === token;
  }

  endStatus(text) {
    this._pipelineRunning = false;
    this._statusOwner = null;
    this._atlasQcStatusShown = false;
    this.setStatusError(false);
    const suffix = this.lesionMaskThresholdNote && !String(text || '').includes(this.lesionMaskThresholdNote)
      ? ` (${this.lesionMaskThresholdNote})`
      : '';
    this.progress.end(`${text}${suffix}`);
    this.refreshPrimaryAction();
  }

  failStatus(text) {
    this._pipelineRunning = false;
    this._statusOwner = null;
    this._atlasQcStatusShown = false;
    this.progress.end(text, { success: false });
    this.setStatusError(true);
    this.refreshPrimaryAction();
  }

  setStatusText(text, { error = false } = {}) {
    if (!text || this._pipelineRunning) return;
    this._atlasQcStatusShown = false;
    if (error) {
      this.progress?.setError?.(text);
    } else {
      this.setStatusError(false);
      this.progress?.setText?.(text);
    }
  }

  setAtlasQcStatus(text) {
    if (!text || this._pipelineRunning) return;
    this._atlasQcStatusShown = true;
    this.progress?.setText?.(text);
  }

  clearAtlasQcStatus(text = '') {
    if (!this._atlasQcStatusShown) return;
    this._atlasQcStatusShown = false;
    if (!this._pipelineRunning && text) {
      this.progress?.setText?.(text);
    }
  }

  syncAtlasQcStatus(atlasId = this.selectedAtlasOptionId) {
    if (!this.isViewerLayerLoaded('atlasQc') || !this.layerVisible('atlasQc')) {
      this.clearAtlasQcStatus('Atlas alignment QC overlay hidden.');
      return;
    }
    const fov = this.patientAtlasFovCoverage?.atlasId === atlasId ? this.patientAtlasFovCoverage : null;
    this.setAtlasQcStatus(
      fov?.unobservedVoxels > 0
        ? this.formatFovCoverageStatus(fov)
        : 'Atlas alignment QC overlay displayed.'
    );
  }

  atlasQcTurn(baseAssert, expectedAtlasId = this.selectedAtlasOptionId, expectedProjectionId = this._patientAtlasProjectionId) {
    return () => {
      baseAssert?.();
      if (
        this.selectedAtlasOptionId !== expectedAtlasId ||
        this._patientAtlasProjectionId !== expectedProjectionId
      ) {
        throw new DOMException('The selected atlas changed.', 'AbortError');
      }
    };
  }

  setStatusError(isError) {
    document.getElementById('statusText')?.classList?.toggle('error', Boolean(isError));
  }

  _waitForStageData(stage, owner) {
    return this._waitFor(this._stageDataResolvers, stage, owner);
  }

  _waitForStepComplete(step, owner) {
    return this._waitFor(this._stepCompleteResolvers, step, owner);
  }

  _waitFor(resolvers, key, owner) {
    const wait = new Promise((resolve, reject) => {
      const waiters = resolvers.get(key) || [];
      waiters.push({ resolve, reject, owner });
      resolvers.set(key, waiters);
    });
    // A run replaced before it awaits this must not leave an unhandled rejection.
    wait.catch(() => {});
    return wait;
  }

  finishWorkerTask(owner, error) {
    this.releaseWorkerWaits(owner);
    // The worker may already belong to a replacement by the time cleanup runs.
    if (error && this._workerRun === owner && (this.executor.running || this.executor.workerInitializing || this.executor.workerSession)) {
      try {
        this.executor.cancel();
        // An error reply already set running=false; its failed instance still owns resources.
        this.executor.terminateWorker?.();
      } catch (err) { this.reportFailure('Cancel failed', owner)(err); }
    }
  }

  // These waits belong to a task, even before that task sends its first command.
  // Cleanup runs outside the guarded generator and never touches another task's worker.
  releaseWorkerWaits(owner) {
    const error = new DOMException('The worker task ended.', 'AbortError');
    for (const resolvers of [this._stageDataResolvers, this._stepCompleteResolvers]) {
      for (const [key, waiters] of resolvers) {
        const keep = waiters.filter(waiter => {
          if (owner ? waiter.owner !== owner : this.isCurrent(waiter.owner)) return true;
          waiter.reject(error);
          return false;
        });
        if (keep.length) resolvers.set(key, keep);
        else resolvers.delete(key);
      }
    }
  }

  _resolveStageData(stage, data) {
    const waiters = this._stageDataResolvers.get(stage);
    if (!waiters?.length) return;
    this._stageDataResolvers.delete(stage);
    for (const waiter of waiters) waiter.resolve(data);
  }

  _resolveStepComplete(step) {
    const waiters = this._stepCompleteResolvers.get(step);
    if (!waiters?.length) return;
    this._stepCompleteResolvers.delete(step);
    for (const waiter of waiters) waiter.resolve(step);
  }

  _rejectPendingWorkerWaits(message) {
    const err = message instanceof Error ? message : new Error(String(message || 'Worker failed'));
    for (const waiters of this._stageDataResolvers.values()) {
      for (const waiter of waiters) waiter.reject(err);
    }
    for (const waiters of this._stepCompleteResolvers.values()) {
      for (const waiter of waiters) waiter.reject(err);
    }
    this._stageDataResolvers.clear();
    this._stepCompleteResolvers.clear();

  }

  handleStepComplete(step) {
    this.updateOutput(`Worker step '${step}' complete.`);
    // Phase 14: a completed step ends the cancellable window.
    this.progress?.setCancellable(false);
    this._resolveStepComplete(step);
  }

  handleStageData(data) {
    if (!data || !data.stage) return;
    if (data.stage === 'brainmask' && data.niftiData) {
      const file = arrayBufferToFile(data.niftiData, 'brainmask.nii');
      this.tagFileSpace(file, {
        space: this.structuralSpace() || VOLUME_SPACES.NATIVE_T1,
        role: 'brainmask',
        sourceStage: 'brainmask'
      });
      this.brainmaskFile = file;
      if (this.structuralFile === this.nativeStructuralFile) {
        this.nativeBrainmaskFile = file;
      }
      if (this.maskReviewActive) {
        this.loadReviewBrainMask(this.getBrainmaskFileForActiveViewer())
          ?.catch(this.reportFailure('Wand brain mask', this.owner('pipeline', 'mask')));
      }
      // Render as a translucent overlay over the structural; if the user
      // dropped a lesion manually before the structural, the lesion stage
      // re-renders normally on its next setLesion() call.
      // The overlay is cosmetic: a render failure must not strand the waiter below.
      if (this.structuralFile) {
        const owner = this.owner('pipeline', 'mask');
        runCurrent(owner, function* () {
            this.assertViewerOverlaySpace(file, 'Brain mask overlay');
            yield this.loadViewerOverlay(file, 'green', 0.4, {
              stage: 'brainmask',
              visible: this.layerVisible('brainmask')
            }, owner);
          }.call(this))
          .catch(this.reportFailure('Brain mask render error', owner));
      }
      const btn = document.getElementById('downloadBrainMaskButton');
      if (btn) btn.disabled = false;
      this.refreshViewerLayerControls();
      this.updateOutput('Brain mask ready.');
      this._resolveStageData(data.stage, data);
      return;
    }
    if (data.stage === 'segmentation' && data.niftiData) {
      const isDeepIslesSeed = data.taskId === 'lnm-deepisles-seed';
      const file = arrayBufferToFile(data.niftiData, isDeepIslesSeed ? 'deepisles-lesion-seed.nii' : 'lesion.nii');
      this.tagFileSpace(file, {
        space: isDeepIslesSeed && !this.deepIslesSeedCompatibleWithNativeT1
          ? VOLUME_SPACES.NATIVE_DWI
          : (isDeepIslesSeed ? VOLUME_SPACES.NATIVE_T1 : (this.structuralSpace() || VOLUME_SPACES.MNI160)),
        role: 'lesion-seed',
        sourceStage: isDeepIslesSeed ? 'deepisles-segmentation' : 'segmentation'
      });
      if (isDeepIslesSeed) this.deepIslesSeedFile = file;
      this.lesionSource = isDeepIslesSeed ? 'diffusion' : 'other';
      this.maskOrigin = isDeepIslesSeed ? 'deepisles' : (this.structuralCt ? 'calmar-ct' : 'synthstroke');
      this.autoLesionSeedFile = file;
      this.lesionMaskFile = null;
      this.lesionMaskConfirmed = false;
      const btn = document.getElementById('downloadLesionMaskButton');
      if (btn) btn.disabled = false;
      this.refreshViewerLayerControls();
      this.refreshMaskDrawingControls();
      this.updateOutput(isDeepIslesSeed
        ? 'DeepISLES lesion seed ready.'
        : 'Automatic lesion seed ready for manual review.');
      this._resolveStageData(data.stage, data);
      return;
    }
    // Phase 6.2: warp-mask emits the lesion warped onto MNI160 1mm. The
    // stage data is the NIfTI ArrayBuffer; applyRegistrationToLesion()
    // awaits it via a one-shot resolver before resampling onto the selected atlas grid.
    if (data.stage === 'mni-lesion' && data.niftiData) {
      this.mniLesionFile = arrayBufferToFile(data.niftiData, 'lesion-mni1mm.nii', {
        space: VOLUME_SPACES.MNI160,
        role: 'lesion',
        sourceStage: 'mni-lesion'
      });
      this.updateOutput('Lesion warped to MNI160 1mm.');
      this._resolveStageData(data.stage, data);
      return;
    }
    if (data.stage === 'registered-t1-mni160' && data.niftiData) {
      this.registeredT1MniFile = arrayBufferToFile(data.niftiData, 'lnm-registered-t1-mni160.nii', {
        space: VOLUME_SPACES.MNI160,
        role: 'structural',
        sourceStage: 'registered-t1-mni160'
      });
      this.registrationCheckerboardFile = null;
      this.updateOutput('Registered T1 QC volume ready on the MNI160 grid.');
      this._resolveStageData(data.stage, data);
      return;
    }
    if (data.stage === 'registration-displacement-mag' && data.niftiData) {
      this.displacementMagnitudeFile = arrayBufferToFile(data.niftiData, 'lnm-registration-displacement-mag.nii', {
        space: VOLUME_SPACES.MNI160,
        role: 'registration-displacement',
        sourceStage: 'registration-displacement-mag'
      });
      this.updateOutput('Registration displacement QC map ready.');
      this._resolveStageData(data.stage, data);
      return;
    }
    if (data.stage === 'threshold-patient' && data.niftiData) {
      this.patientThresholdedMaskFile = arrayBufferToFile(data.niftiData, 'lnm-network-map-thresh-patient.nii', {
        space: this.structuralSpace() || VOLUME_SPACES.MNI160,
        role: 'threshold-map',
        sourceStage: 'threshold-patient'
      });
      this.refreshViewerLayerControls();
      this.updateOutput('Threshold map projected to patient T1 space.');
      this._resolveStageData(data.stage, data);
      return;
    }
    if (data.stage === 'atlas-patient' && data.niftiData) {
      const pending = this._pendingPatientAtlasProjection;
      this._pendingPatientAtlasProjection = null;
      if (
        !pending ||
        pending.id !== this._patientAtlasProjectionId ||
        pending.atlasOption.id !== this.selectedAtlasOptionId
      ) {
        const label = pending?.atlasOption ? atlasSpaceName(pending.atlasOption) : 'Stale atlas';
        this.updateOutput(`${label} QC projection discarded: the selected atlas changed or results were reset.`, { level: 'warning' });
        this._resolveStageData(data.stage, { ...data, discarded: true });
        return;
      }
      const atlasOption = pending.atlasOption;
      this.patientAtlasFovCoverage = pending.fovCoverage || null;
      this.patientAtlasFile = arrayBufferToFile(data.niftiData, `lnm-${atlasOption.id}-atlas-patient.nii`, {
        space: this.structuralSpace() || VOLUME_SPACES.MNI160,
        role: 'atlas-qc',
        sourceStage: 'atlas-patient'
      });
      this.refreshViewerLayerControls();
      this.updateOutput(`${atlasSpaceName(atlasOption)} atlas projected to patient T1 space.`);
      this._resolveStageData(data.stage, data);
    }
  }

  downloadBrainMask() {
    if (!this.brainmaskFile) {
      this.updateOutput('No brain mask available yet.');
      return;
    }
    const url = URL.createObjectURL(this.brainmaskFile);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'lnm-brainmask.nii';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  // Phase 2a.2.3: lesion-segmentation entry point. Reads the manifest
  // entry for 'lnm-stroke-lesion', dispatches the SCT-derived
  // run-inference op (see web/js/inference-worker.js stepInference). The
  // worker fetches + runs the SynthStroke baseline ONNX, applies the
  // sliding-window pipeline, and emits a 'segmentation' stageData NIfTI.
  // A head CT goes to the CT model instead: the T1 model finds nothing on CT.
  runLesionSegmentation(assertRun = this.pipelineTurn()) {
    return runCurrent(assertRun, function* () {
      if (!this.structuralFile) {
        this.updateOutput('Drop a structural image first.');
        return;
      }
      const manifest = yield this.ensureManifest();
      const modelId = this.structuralCt ? CT_LESION_MODEL : T1_LESION_MODEL;
      const entry = manifest.modelAssets?.find(a => a.id === modelId);
      if (!entry) throw new Error(`Manifest is missing the '${modelId}' model asset.`);
      if (entry.supportStatus !== 'supported') {
        throw new Error(`'${modelId}' is ${entry.supportStatus}; cannot run lesion segmentation.`);
      }
      const { base, name } = splitModelUrl(entry.sourceUrl);

      this.updateOutput(this.structuralCt
        ? `Starting lesion segmentation with the CT model (${entry.licence}).`
        : 'Starting lesion segmentation...');
      yield this.prepareViewerForLesionSegmentation(assertRun);
      const segmentationReady = this._waitForStageData('segmentation', assertRun);
      const segmentationStepDone = this._waitForStepComplete('inference', assertRun);
      const inputBuffer = yield this.structuralFile.arrayBuffer();
      yield this.sendToWorker(assertRun, () => this.executor.loadVolume(inputBuffer, {}, { assertCurrent: assertRun }));
      yield this.sendToWorker(assertRun, () => this.executor.runInference({
        taskId: 'lnm-segment-only',
        modelAssetId: entry.id,
        modelName: name || `${modelId}.onnx`,
        modelBaseUrl: base,
        cacheKey: entry.cacheKey,
        checksum: entry.checksum,
        sizeBytes: entry.sizeBytes,
        supportStatus: entry.supportStatus,
        patchSize: entry.patchSize || [128, 128, 128],
        threshold: entry.probabilityThreshold ?? 0.4,
        minComponentSize: entry.minComponentSize ?? 30,
        preprocessing: entry.preprocessing || {},
        // Test-time augmentation (8-axis flip averaging) is enabled to suppress
        // spurious activations that are not robust to reflection — notably the
        // in-brain cerebellum/posterior-fossa false positives SynthStroke can
        // emit. On the prealigned MNI160 input, TTA at overlap 0.25 removes the
        // cerebellar FP cluster while preserving ~95% of the true lesion (vs the
        // no-TTA baseline that kept the FP); raising overlap further only costs
        // recall. TTA is ~8x the patch inference cost but bounded, and uses the
        // existing static-128 ONNX (no 192^3 re-export). Overlap stays at 0.25;
        // both are read from the manifest so they can be tuned without code.
        overlap: entry.overlap ?? 0.25,
        testTimeAugmentation: entry.testTimeAugmentation ?? true
      }, assertRun));
      yield Promise.all([segmentationReady, segmentationStepDone]);
    }.call(this), { onSettled: error => this.finishSegmentation(assertRun, error) });
  }

  // With diffusion data and no structural image, the b0 (or else the
  // DWI/TRACE) stands in: SynthStrip, prealign and SynthMorph do not depend
  // on contrast. The lesion seed then needs SEALS, so ADC or b0 is required.
  // `owner` is the action that asked: the stand-in replaces the subject on its behalf.
  async ensureStructuralForDiffusion(owner, { runToken = null } = {}) {
    if (this.structuralFile || !this.deepIslesDwiFile) return;
    if (!this.diffusionSeedReady()) {
      throw new Error('DWI/TRACE needs ADC or b0 for the lesion seed; add one, or a structural T1.');
    }
    const source = this.deepIslesB0File || this.deepIslesDwiFile;
    this.updateOutput(`No structural image: using the ${source === this.deepIslesB0File ? 'b0' : 'DWI/TRACE'} as the structural image.`);
    const adopted = this.setStructural(
      new File([source], source.name, { type: source.type }),
      { fromDiffusion: source, adoptingForRunToken: runToken }
    );
    owner?.renew();
    await adopted;
  }

  clearDiffusionInputs() {
    this.cancelImports('dwi', 'adc', 'b0');
    this.deepIslesDwiFile = null;
    this.deepIslesAdcFile = null;
    this.deepIslesB0File = null;
    this.deepIslesSeedFile = null;
    this.deepIslesSeedCompatibleWithNativeT1 = false;
    for (const id of ['deepIslesDwiFileInput', 'deepIslesAdcFileInput', 'deepIslesB0FileInput']) {
      const input = document.getElementById(id);
      if (input) input.value = '';
    }
  }

  get _deepIslesRunning() {
    return !!this._deepIslesRun && this.isCurrent(this._deepIslesRun);
  }

  diffusionSeedReady() {
    return !!(this.deepIslesDwiFile && (this.deepIslesAdcFile || this.deepIslesB0File));
  }

  runDeepIslesSegmentation(owner = this.owner()) {
    return runCurrent(owner, function* () {
      yield this.ensureStructuralForDiffusion(owner);
      if (!this.deepIslesDwiFile) {
        throw new Error('DeepISLES requires a DWI/TRACE input.');
      }
      if (!this.diffusionSeedReady()) {
        throw new Error('DeepISLES requires ADC or b0 with the DWI/TRACE.');
      }
      const b0File = this.deepIslesAdcFile ? null : this.deepIslesB0File;
      const manifest = yield this.ensureManifest();
      const entry = manifest.modelAssets?.find(a => a.id === 'lnm-deepisles-seals-fold0');
      if (!entry) throw new Error("Manifest is missing the 'lnm-deepisles-seals-fold0' model asset.");
      if (entry.supportStatus !== 'supported') {
        throw new Error(`'lnm-deepisles-seals-fold0' is ${entry.supportStatus || 'unvalidated'}; cannot run DeepISLES.`);
      }
      const { base, name } = splitModelUrl(entry.sourceUrl);
      const seedOnNativeT1 = yield this.deepIslesSeedCanReviewOnNativeT1(owner);
      this.deepIslesSeedCompatibleWithNativeT1 = seedOnNativeT1;
      // A brain mask already on the DWI grid (b0 or TRACE as structural) is
      // reused; otherwise the worker runs SynthStrip on the DWI/TRACE.
      const brainMaskFile = this.deepIslesSeedCompatibleWithNativeT1 ? this.nativeBrainmaskFile : null;
      const synthStripEntry = manifest.modelAssets?.find(a => a.id === 'lnm-synthstrip');
      const synthStripUrl = synthStripEntry ? splitModelUrl(synthStripEntry.sourceUrl) : null;

      this.updateOutput(b0File
        ? 'Starting DeepISLES lesion seed (DWI/TRACE + ADC computed from b0)...'
        : 'Starting DeepISLES lesion seed (DWI/TRACE + ADC)...');
      yield this.prepareViewerForLesionSegmentation(owner);
      const segmentationReady = this._waitForStageData('segmentation', owner);
      const segmentationStepDone = this._waitForStepComplete('inference', owner);
      this._deepIslesRun = owner;
      try {
        const settings = {
          taskId: 'lnm-deepisles-seed',
          modelAssetId: entry.id,
          modelName: name || 'lnm-deepisles-seals-fold0-128-fp16.onnx',
          modelBaseUrl: base,
          cacheKey: entry.cacheKey,
          checksum: entry.checksum,
          sizeBytes: entry.sizeBytes,
          supportStatus: entry.supportStatus,
          channelOrder: entry.preprocessing?.channelOrder || ['TRACE', 'ADC'],
          testTimeAugmentation: entry.testTimeAugmentation ?? true,
          dwiBuffer: yield this.deepIslesDwiFile.arrayBuffer(),
          adcBuffer: this.deepIslesAdcFile ? yield this.deepIslesAdcFile.arrayBuffer() : null,
          b0Buffer: b0File ? yield b0File.arrayBuffer() : null,
          brainMaskBuffer: brainMaskFile ? yield brainMaskFile.arrayBuffer() : null,
          synthStrip: synthStripUrl && {
            modelBaseUrl: synthStripUrl.base,
            modelName: synthStripUrl.name || 'synthstrip.onnx',
            cacheKey: synthStripEntry.cacheKey,
            checksum: synthStripEntry.checksum,
            sizeBytes: synthStripEntry.sizeBytes
          }
        };
        yield this.sendToWorker(owner, () => this.executor.runDeepIslesInference(settings, owner));
        yield Promise.all([segmentationReady, segmentationStepDone]);
      } catch (err) {
        this._deepIslesRun = null;
        throw err;
      }
      this._deepIslesRun = null;
      if (!this.deepIslesSeedCompatibleWithNativeT1) {
        this.updateOutput('DeepISLES seed is on the DWI grid; it is shown on the structural image by scanner coordinates. Check it during review.');
      }
    }.call(this), { onSettled: error => this.finishSegmentation(owner, error) });
  }

  finishSegmentation(owner, error) {
    this.finishWorkerTask(owner, error);
    if (this.isCurrent(owner) && !this.maskReviewActive) this.setMaskReview3DRenderEnabled(true);
  }

  prepareViewerForLesionSegmentation(assertRun = this.pipelineTurn()) {
    return runCurrent(assertRun, function* () {
      this.viewerLayerVisibility.brainmask = false;
      this.setMaskReview3DRenderEnabled(false);

      const displayFile = this.nativeStructuralFile || this.structuralFile;
      if (displayFile && displayFile !== this.getActiveViewerBaseFile()) {
        this.clearViewer();
        yield this.loadViewerBaseVolume(displayFile, {
          stage: 'structural',
          visible: this.layerVisible('structural')
        }, assertRun);
      } else {
        this.applyViewerLayerVisibility('brainmask');
      }
      this.refreshViewerLayerControls();
    }.call(this));
  }

  async downloadLesionMask() {
    const file = this.confirmedNativeLesionFile || this.lesionMaskFile || this.autoLesionSeedFile;
    if (!file) {
      this.updateOutput('No lesion mask available yet.');
      return;
    }
    const filename = this.confirmedNativeLesionFile ? 'lnm-lesion-edited-native.nii' : 'lnm-lesion-seed.nii';
    await this.triggerBrowserDownload(file, filename);
  }

  async downloadEditedLesionMask() {
    const file = this.confirmedNativeLesionFile ||
      this.exportActiveNativeDrawingFile('lnm-lesion-edited-native.nii');
    if (!file) return;
    const filename = 'lnm-lesion-edited-native.nii';
    await this.triggerBrowserDownload(file, filename);
  }

  async fileBytesForDownload(file, filename) {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (!bytes.byteLength) {
      throw new Error(`${filename} export is empty`);
    }
    return bytes;
  }

  async triggerBrowserDownload(file, filename) {
    const bytes = await this.fileBytesForDownload(file, filename);
    this.updateOutput(`Prepared mask download: ${filename} (${bytes.byteLength} bytes).`);
    const serverDownload = await this.createServerDownload(bytes, filename);
    if (serverDownload?.saved) return;
    if (!serverDownload?.url) {
      // An anchor with download can bypass the worker. Navigating the workspace
      // itself can abort in-flight fetches or replace an unsaved drawing on a 404.
      const frame = document.createElement('iframe');
      const cached = await this.createCachedDownloadUrl(bytes, filename, () => frame.remove());
      if (cached) {
        frame.hidden = true;
        frame.setAttribute('aria-hidden', 'true');
        frame.tabIndex = -1;
        frame.src = cached;
        document.body.appendChild(frame);
        return;
      }
    }
    const a = document.createElement('a');
    a.href = serverDownload?.url || this.createDataDownloadUrl(bytes);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async createServerDownload(bytes, filename) {
    const fetchFn = globalThis.fetch;
    if (typeof fetchFn !== 'function') return null;
    let url;
    try {
      url = new URL(globalThis.location?.href || 'http://localhost/');
    } catch (_) {
      return null;
    }
    const localHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
    if (!localHosts.has(url.hostname)) return null;
    try {
      const safeName = downloadSafeFilename(filename);
      const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const downloadUrl = new URL(`${MASK_DOWNLOAD_PATH}/${token}/${encodeURIComponent(safeName)}`, url.href);
      const response = await fetchFn(downloadUrl.href, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-LNM-Filename': safeName,
          'X-LNM-Stage-Only': '1'
        },
        body: bytes
      });
      if (!response?.ok) {
        throw new Error(`HTTP ${response?.status || 'error'}`);
      }
      const payload = await response.json().catch(() => null);
      return { url: payload?.url ? new URL(payload.url, url.href).href : downloadUrl.href };
    } catch (err) {
      this.updateOutput(`Local download route unavailable: ${err.message || err}. Trying browser download.`);
      return null;
    }
  }

  async createCachedDownloadUrl(bytes, filename, onExpire) {
    try {
      if (typeof caches === 'undefined' || !globalThis.navigator?.serviceWorker?.controller) return null;
      const safeName = downloadSafeFilename(filename);
      const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const url = new URL(`${MASK_DOWNLOAD_PATH}/${token}/${encodeURIComponent(safeName)}`, globalThis.location?.href || 'http://localhost/');
      const cache = await caches.open(MASK_DOWNLOAD_CACHE);
      await cache.put(url.href, new Response(bytes, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${safeName}"`,
          'Content-Length': String(bytes.byteLength),
          'Cache-Control': 'no-store'
        }
      }));
      if (typeof setTimeout === 'function') {
        // Removing the frame too early can cancel a download that is starting.
        setTimeout(() => {
          cache.delete(url.href).catch(() => {});
          onExpire?.();
        }, 10 * 60 * 1000);
      }
      if (!await cache.match(url.href)) throw new Error('The staged attachment was evicted.');
      return url.href;
    } catch (err) {
      this.updateOutput(`Cached download unavailable: ${err.message || err}. Trying inline download.`);
      return null;
    }
  }

  createDataDownloadUrl(bytes) {
    return `data:application/octet-stream;base64,${bytesToBase64(bytes)}`;
  }

  exportActiveNativeDrawingFile(name = 'lnm-lesion-edited-native.nii') {
    if (!this.maskDrawingController?.hasDrawing) {
      this.updateOutput('No edited lesion mask available yet.');
      return null;
    }
    const native = this.nativeStructuralInfo;
    if (!native?.dims || !native?.affine) {
      throw new Error('Native structural geometry is not available for mask download.');
    }
    const drawing = this.maskDrawingController.copyNativeDrawingBitmap(native);
    if (!(drawing instanceof Uint8Array)) {
      throw new Error('No editable lesion drawing is available.');
    }
    const expected = native.dims[0] * native.dims[1] * native.dims[2];
    if (drawing.length !== expected) {
      throw new Error(
        `Edited lesion mask dimensions do not match the native T1 ` +
        `(${drawing.length} voxels vs ${native.dims.join('x')}).`
      );
    }
    const nativeNifti = writeBinaryMaskNifti(drawing, {
      dims: native.dims,
      affine: native.affine,
      spacing: native.spacing || [1, 1, 1],
      description: 'LNM edited lesion mask on native T1 grid'
    });
    return arrayBufferToFile(nativeNifti, name, {
      space: VOLUME_SPACES.NATIVE_T1,
      role: 'lesion',
      sourceStage: 'mask-download-native',
      dims: native.dims,
      affine: native.affine
    });
  }

  resampleSeedMaskToNative(seedFile, assertCurrent = this.owner('pipeline', 'mask')) {
    return runCurrent(assertCurrent, function* () {
      if (!seedFile) return null;
      const seedMeta = getSpatialMetadata(seedFile);
      const seedSpace = seedMeta?.space;
      const seedSpaces = [VOLUME_SPACES.MNI160, VOLUME_SPACES.NATIVE_T1, VOLUME_SPACES.NATIVE_DWI];
      if (seedSpace && !seedSpaces.includes(seedSpace)) {
        throw new Error(`Editable lesion seed source: expected ${seedSpaces.join(', ')}, got ${seedSpace}.`);
      }
      const native = yield this.ensureNativeStructuralInfo(assertCurrent);
      const seed = yield decodeNiftiBuffer(yield seedFile.arrayBuffer());
      const headerAffine = affineFromHeader(seed.header);
      let seedAffine = seedMeta?.affine || headerAffine;
      if (seedSpace === VOLUME_SPACES.MNI160) {
        seedAffine = this.prealignSamplingAffine || seedAffine;
      } else if (!seedSpace && this.prealignSamplingAffine && this.fixedMni160Info && dimsEqual(seed.dims, this.fixedMni160Info.dims)) {
        seedAffine = this.prealignSamplingAffine;
      }
      const inspected = inspectAndBinarizeMask(seed.data);
      this.recordLesionMaskInspection(inspected, seedFile?.name);
      if (inspected.keptCount === 0) {
        const err = new Error(`The mask "${seedFile.name}" has no voxels on this image (0 voxels >= ${inspected.appliedThreshold}).`);
        err.code = 'EMPTY_MASK';
        throw err;
      }
      const nativeMask = resampleBinaryMask({
        data: inspected.mask,
        srcDims: seed.dims,
        srcAffine: seedAffine,
        dstDims: native.dims,
        dstAffine: native.affine
      });
      if (countMaskVoxels(nativeMask) === 0) {
        const err = new Error(`The mask "${seedFile.name}" has no voxels on this image (does not overlap the structural T1).`);
        err.code = 'EMPTY_MASK';
        throw err;
      }
      const nativeNifti = writeBinaryMaskNifti(nativeMask, {
        dims: native.dims,
        affine: native.affine,
        spacing: native.spacing || [1, 1, 1],
        description: 'LNM editable lesion seed projected to native T1 grid'
      });
      return arrayBufferToFile(nativeNifti, 'lnm-lesion-seed-native.nii', {
        space: VOLUME_SPACES.NATIVE_T1,
        role: 'lesion-seed',
        sourceStage: 'mask-review'
      });
    }.call(this));
  }

  startUploadedLesionMaskReview(file, { assertCurrent } = {}) {
    assertCurrent ??= this.beginImport('mask');
    return runCurrent(assertCurrent, function* () {
      if (!file) return null;
      const baseFile = this.nativeStructuralFile || this.structuralFile;
      if (!baseFile) {
        this.updateOutput('Drop a structural T1 before loading a manual lesion mask.');
        return null;
      }
      const decoded = yield decodeNiftiBuffer(yield file.arrayBuffer());
      this.tagDecodedFileSpace(file, decoded, {
        space: VOLUME_SPACES.NATIVE_T1,
        role: 'lesion-seed',
        sourceStage: 'mask-upload'
      });
      this.lesionSource = 'other';
      this.maskOrigin = 'uploaded';
      this.autoLesionSeedFile = null;
      this.deepIslesSeedFile = null;
      const seed = yield this.startLesionMaskReview({ seedFile: file, assertCurrent });
      this.updateOutput(`Manual lesion mask ready for editing: ${file.name}`);
      return seed;
    }.call(this));
  }

  prepareLesionReview({ segment = false, diffusion = this.diffusionSeedReady() } = {}, owner = this.owner('pipeline', 'mask')) {
    return runCurrent(owner, function* () {
      if (segment) {
        if (diffusion) {
          yield this.runDeepIslesSegmentation(owner);
        } else {
          // The CT lesion model expects the prealigned 1 mm MNI160 grid, so a
          // direct Advanced -> Auto seed mask click on a native CT prepares it first.
          if (this.structuralCt && !this.prealignSamplingAffine && this.structuralFile === this.nativeStructuralFile) {
            if (!this.brainmaskFile) yield this.runBrainExtraction(owner);
            yield this.prealignToMni160({ skipIfAligned: true, assertCurrent: owner });
          }
          yield this.runLesionSegmentation(owner);
        }
      }
      const review = this.startLesionMaskReview({ seedFile: this.autoLesionSeedFile });
      owner.renew();
      yield review;
      return { pausedForMaskReview: true };
    }.call(this));
  }

  // `assertCurrent` is an uploaded mask's check (`beginImport('mask')`); any
  // other review takes a turn of its own, which replaces an upload that is
  // still being read and ends this review once something replaces it.
  startLesionMaskReview({ seedFile = null, blank = false, assertCurrent } = {}) {
    assertCurrent ??= this.beginImport('mask');
    return runCurrent(assertCurrent, function* () {
      const baseFile = this.nativeStructuralFile || this.structuralFile;
      if (!baseFile) {
        this.updateOutput('Drop a structural T1 before editing a lesion mask.');
        return null;
      }
      this._preparingMaskReview = assertCurrent;
      try {
        this.nativeStructuralFile = baseFile;
        this.tagFileSpace(baseFile, {
          space: VOLUME_SPACES.NATIVE_T1,
          role: 'structural',
          sourceStage: 'mask-review'
        });
        yield this.ensureNativeStructuralInfo(assertCurrent);
        this.maskReviewActive = true;
        this.refreshResultsView();
        this.lesionMaskConfirmed = false;
        this.lesionMaskFile = null;
        this.viewerLayerVisibility.brainmask = false;
        if (this.viewerController?.clearVolumes) {
          this.clearViewer();
        } else {
          this.viewerController?.removeVolumeForStage?.('brainmask');
        }
        this.setMaskReview3DRenderEnabled(false);
        yield this.loadViewerBaseVolume(baseFile, {
          stage: 'structural',
          visible: this.layerVisible('structural')
        }, assertCurrent);
        const brainmaskFile = this.getBrainmaskFileForActiveViewer();
        yield this.loadReviewBrainMask(brainmaskFile, assertCurrent);
        if (brainmaskFile && this.layerVisible('brainmask')) {
          try {
            this.assertViewerOverlaySpace(brainmaskFile, 'Mask-review brain-mask overlay');
            yield this.loadViewerOverlay(brainmaskFile, 'green', 0.4, {
              stage: 'brainmask',
              visible: true
            }, assertCurrent);
          } catch (err) {
            this.reportFailure('Mask-review brain mask render warning', assertCurrent)(err);
          }
        }

        if (blank) {
          // A manual mask replaces the automatic seed, so review re-entry cannot restore it.
          this.lesionSource = 'other';
          this.maskOrigin = 'blank';
          this.autoLesionSeedFile = null;
          this.deepIslesSeedFile = null;
          this.showLesionMaskWarning(null);
        }
        const seed = blank ? null : yield this.resampleSeedMaskToNative(seedFile || this.autoLesionSeedFile, assertCurrent);
        if (seed) this.nativeLesionSeedFile = seed;
        // The drawing is created or loaded in the step that checked the turn and
        // the base. A review that cannot get its drawing ends, so that it can be
        // started again; one that was replaced is its replacement's to end.
        yield this.viewerLoad((check) => {
          const onReviewBase = () => {
            check();
            this.assertReviewBase(baseFile);
          };
          return seed
            ? this.maskDrawingController.loadSeedFile(seed, onReviewBase)
            : this.maskDrawingController.startBlank(onReviewBase);
        }, { assertCurrent });

        this.setMaskDrawingTool('paint');
        this.applyMaskDrawingVisibility();
        this.refreshViewerLayerControls();
        this.refreshMaskDrawingControls();
        this.updateOutput('Review/edit the lesion mask, then confirm it to continue analysis.');
        this._preparingMaskReview = null;
        return seed;
      } catch (err) {
        this._preparingMaskReview = null;
        this.maskReviewActive = false;
        this.maskDrawingController?.close?.({ clearDrawing: true });
        this.refreshViewerLayerControls();
        this.refreshMaskDrawingControls();
        throw err;
      }
    }.call(this));
  }

  confirmLesionDrawing({ resumePipeline = false } = {}) {
    const assertRun = this.owner('pipeline', 'mask');
    return runCurrent(assertRun, function* () {
      if (!this.maskDrawingController?.hasDrawing) {
        const review = this.startLesionMaskReview({ seedFile: this.autoLesionSeedFile, blank: !this.autoLesionSeedFile });
        assertRun.renew();
        yield review;
      }
      const nativeFile = this.exportActiveNativeDrawingFile('lnm-lesion-edited-native.nii');
      if (!nativeFile) throw new Error('No editable lesion drawing is available.');

      const native = yield decodeNiftiBuffer(yield nativeFile.arrayBuffer());
      if (countMaskVoxels(native.data) === 0) {
        throw new Error('The lesion mask has no voxels on this image (0 drawn voxels). Paint or upload a non-empty lesion mask before confirming.');
      }

      if (!this.prealignSamplingAffine || !this.fixedMni160Info) {
        yield this.prealignToMni160({ skipIfAligned: true, confirming: true, assertCurrent: assertRun });
      }
      const fixed = yield this.ensureFixedMni160Info(assertRun);
      this.confirmedNativeLesionFile = this.tagDecodedFileSpace(nativeFile, native, {
        space: VOLUME_SPACES.NATIVE_T1,
        role: 'lesion',
        sourceStage: 'mask-confirm-native'
      });
      const nativeAffine = affineFromHeader(native.header);
      const mniMask = resampleBinaryMask({
        data: native.data,
        srcDims: native.dims,
        srcAffine: nativeAffine,
        dstDims: fixed.dims,
        dstAffine: this.prealignSamplingAffine || fixed.affine
      });
      if (countMaskVoxels(mniMask) === 0) {
        throw new Error('The confirmed lesion mask has no voxels after projection onto the MNI160 grid.');
      }
      const mniNifti = writeBinaryMaskNifti(mniMask, {
        dims: fixed.dims,
        affine: fixed.affine,
        spacing: fixed.spacing || [1, 1, 1],
        description: 'LNM confirmed edited lesion mask on fixed lnm-mni160 grid'
      });

      this.lesionMaskFile = arrayBufferToFile(mniNifti, 'lnm-lesion-confirmed-mni160.nii', {
        space: VOLUME_SPACES.MNI160,
        role: 'lesion',
        sourceStage: 'mask-confirm-mni160',
        dims: fixed.dims,
        affine: fixed.affine
      });
      this.lesionMaskConfirmed = true;
      this.maskReviewActive = false;
      this.setMaskReview3DRenderEnabled(true);
      this.clearDerivedResults({ preserveMaskWarning: true });
      this.maskDrawingController.close({ clearDrawing: true });
      yield this.renderConfirmedNativeLesionOverlay(assertRun);
      const btn = document.getElementById('downloadLesionMaskButton');
      if (btn) btn.disabled = false;
      this.refreshViewerLayerControls();
      this.refreshMaskDrawingControls();
      this.updateOutput('Edited lesion mask confirmed on the fixed MNI160 grid.');

      if (resumePipeline) yield this.resumePipelineAfterMaskConfirmation(assertRun);
      return this.lesionMaskFile;
    }.call(this));
  }

  resumePipelineAfterMaskConfirmation(owner = this.owner('pipeline', 'mask')) {
    return runCurrent(owner, function* () {
      if (!this._pendingMaskResume) return;
      const pending = this._pendingMaskResume;
      this._pendingMaskResume = null;
      this.updateOutput('Resuming analysis with confirmed lesion mask...');
      const status = yield this._runPipelineWithStatus(pending.pipeline, pending.nextStageIndex, 'Resuming analysis…');
      if (status === 'complete') this.logPipelineComplete();
    }.call(this));
  }

  decodeLoadedConnectome(loadResult, requestedLabels = null) {
    if (loadResult.arrayBuffer) {
      const pack = decodeFcPack(loadResult.arrayBuffer, {
        voxelOrder: loadResult.manifestEntry.voxelOrder,
        ...loadResult.index
      });
      if (!requestedLabels || requestedLabels.length === 0) return pack;
      const channelLabels = loadResult.index.channelLabels || loadResult.index.parcelLabels || {};
      const orderedKeys = Object.keys(channelLabels).sort((a, b) => Number(a) - Number(b));
      const wanted = new Set(requestedLabels.map(String));
      const tMaps = [];
      const selectedLabels = {};
      for (let i = 0; i < orderedKeys.length; i++) {
        const label = orderedKeys[i];
        if (!wanted.has(label)) continue;
        selectedLabels[label] = channelLabels[label];
        tMaps.push(pack.tMaps[i]);
      }
      return { ...pack, tMaps, channelLabels: selectedLabels };
    }

    const tMaps = [];
    const selectedLabels = {};
    const dims = loadResult.index.shape?.slice(1);
    for (const { shard, arrayBuffer, neededLabels } of loadResult.shards || []) {
      const shardLabels = (shard.channelLabels || []).map(String);
      const shardIndex = {
        ...loadResult.index,
        ...shard,
        shape: [shardLabels.length, ...dims],
        channelLabels: Object.fromEntries(shardLabels.map(label => [
          label,
          loadResult.index.channelLabels?.[label] || `Parcel ${label}`
        ])),
        voxelsPerMap: dims[0] * dims[1] * dims[2]
      };
      const pack = decodeFcPack(arrayBuffer, shardIndex);
      for (const label of neededLabels) {
        const i = shardLabels.indexOf(String(label));
        if (i < 0) continue;
        selectedLabels[label] = shardIndex.channelLabels[label];
        tMaps.push(pack.tMaps[i]);
      }
    }
    return {
      tMaps,
      channelLabels: selectedLabels,
      voxelsPerMap: dims[0] * dims[1] * dims[2]
    };
  }

  // Phase 4.4+: atlas-aware lesion network map. Pure main-thread math: a
  // per-voxel linear combination of precomputed FC maps. Yeo weights by
  // seven network overlaps; Schaefer weights by parcel overlaps and can
  // lazy-load only the hit parcel channels.
  async runFcNetworkMap() {
    const owner = this.owner('pipeline', 'mask');
    const generation = this._resultsGeneration;
    const overlap = this.overlapResult;
    if (!overlap) {
      this.updateOutput('Run "Compute overlap" first to get atlas weights.');
      return;
    }
    const atlasOption = overlap.atlasOption || this.getAtlasOption();
    if (!atlasOption.connectomeAssetId) {
      document.getElementById('networkThresholdSummary').textContent = 'This atlas supports direct overlap only; no matching normative connectivity maps are available.';
      return;
    }
    if (!overlap.parcelResult.parcels.length) {
      this.updateOutput(`No labelled ${atlasSpaceName(atlasOption)} parcels overlap the lesion; network map skipped.`);
      return;
    }
    const manifest = await this.ensureManifest();
    owner();
    const connectomeEntry = manifest.connectomeAssets?.find(
      asset => asset.id === atlasOption.connectomeAssetId
    );
    if (!connectomeEntry) {
      throw new Error(`Connectome asset not found: ${atlasOption.connectomeAssetId}`);
    }
    if (connectomeEntry.supportStatus !== 'supported') {
      this.updateOutput(
        `${atlasSpaceName(atlasOption)} group-FC pack is not supported yet; ` +
        'direct lesion overlap is ready, but network-map and threshold stages were skipped.'
      );
      return { stopPipeline: true };
    }
    this.updateOutput(`Loading ${atlasSpaceName(atlasOption)} group-FC pack...`);
    // Phase 37: surface download progress for the heavy FC pack
    // (~30 MB cold; cache hit is instant). The callback is throttled
    // to one progress message per ~512 KB to avoid spamming the
    // console + status bar.
    let lastTick = 0;
    let requestedLabels = null;
    if (atlasOption.weightSource === 'parcel') {
      requestedLabels = overlap.parcelResult.parcels.map(parcel => String(parcel.label));
    }
    const progressOptions = {
      onProgress: ({ received, total, label }) => {
        if (!this.isCurrent(owner) || generation !== this._resultsGeneration) return;
        if (received - lastTick < 512 * 1024 && received !== total) return;
        lastTick = received;
        const mb = (received / 1048576).toFixed(1);
        if (total) {
          const totalMb = (total / 1048576).toFixed(0);
          const pct = Math.round((received / total) * 100);
          this.handleWorkerProgress(pct / 100, `Downloading ${label} (${mb}/${totalMb} MB)`);
        } else {
          this.updateOutput(`Downloading ${label}: ${mb} MB`);
        }
      }
    };
    const loadResult = requestedLabels?.length
      ? await loadConnectomeChannelsFromManifest(
        atlasOption.connectomeAssetId,
        requestedLabels,
        { ...progressOptions, manifest }
      )
      : await loadConnectomeFromManifest(atlasOption.connectomeAssetId, { ...progressOptions, manifest });
    owner();
    const { index, manifestEntry } = loadResult;
    const pack = this.decodeLoadedConnectome(loadResult, requestedLabels);
    const dims = index.shape.slice(1);
    const atlasAssetId =
      index.atlasAssetId ||
      manifestEntry.atlasAssetId ||
      atlasOption.affectedAtlasAssetId ||
      atlasOption.overlapAtlasAssetId;
    const networkMapSpace = atlasVolumeSpace(atlasAssetId);
    const atlas = await loadAtlasFromManifest(atlasAssetId);
    owner();
    if (generation !== this._resultsGeneration) return this.discardStaleResult('Network map');
    if (!dimsEqual(dims, atlas.dims)) {
      throw new Error(
        `FC pack grid ${dims.join('x')} does not match ${atlasAssetId} atlas ` +
        `${atlas.dims.join('x')}`
      );
    }
    const atlasAffine = affineFromHeader(atlas.header);
    const flatAffine = flattenAffine3Rows(atlasAffine);
    const mapped = await mapReviewedLesion({
      overlap: overlap,
      atlasOption,
      reviewed: true,
      threshold: {
        mode: 'percentile',
        value: 1 - (Number(document.getElementById('networkThresholdValue')?.value ?? 5) / 100),
        symmetric: document.getElementById('networkThresholdSymmetric')?.checked ?? true,
        minClusterVoxels: this.getResultsMinClusterVoxels()
      }
    }, {
      connectome: async () => ({ pack, index, reference: atlas })
    });
    owner();
    const weights = mapped.weights;
    this.updateOutput(
      `Computing network map: weights=[${
        Array.from(weights).slice(0, 12).map(w => w.toFixed(2)).join(', ')
      }${
        weights.length > 12 ? ', ...' : ''
      }]`
    );
    const fcMap = mapped.data;
    if (generation !== this._resultsGeneration) return this.discardStaleResult('Network map');

    // Stash for Phase 5 re-thresholding without recomputing the FC sum.
    this.networkMapData = fcMap;
    this.networkMapDims = dims;
    this.networkMapLabelAtlas = atlas;
    const spacingMm = manifestEntry.atlasResolutionMm || atlas.manifestEntry?.resolutionMm || 2;
    this.networkMapSpacing = [spacingMm, spacingMm, spacingMm];
    this.networkMapAffine = flatAffine;

    // Wrap as a NIfTI for download / overlay. The selected connectome
    // declares the atlas-space grid used for the FC pack.
    const niftiBuffer = writeNifti1(fcMap, {
      dims,
      spacing: this.networkMapSpacing,
      affine: this.networkMapAffine,
      description: `LNM ${atlasSpaceName(atlasOption)} FC weighted sum`
    });
    this.networkMapFile = arrayBufferToFile(niftiBuffer, 'lnm-network-map.nii', {
      space: networkMapSpace,
      role: 'network-map',
      sourceStage: 'fc-weighted-sum',
      dims,
      affine: atlasAffine
    });

    const mapFile = this.networkMapFile;
    await this.displayNetworkMapOnAtlasTemplate(atlas, flatAffine);
    owner();
    if (generation !== this._resultsGeneration) {
      // A newer run may already own the network-map stage; remove only this run's overlay.
      this.removeViewerOverlay('network-map', mapFile);
      return this.discardStaleResult('Network map');
    }
    const dlBtn = document.getElementById('downloadNetworkMapButton');
    if (dlBtn) dlBtn.disabled = false;

    // Quick stats: range + voxels above |t| > 5 (rough significance bar).
    let mn = Infinity, mx = -Infinity, above = 0;
    for (let i = 0; i < fcMap.length; i++) {
      const v = fcMap[i];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      if (Math.abs(v) > 5) above += 1;
    }
    this.updateOutput(
      `Network map ready: t-range [${mn.toFixed(1)}, ${mx.toFixed(1)}], ` +
      `${above.toLocaleString()} voxels with |t|>5.`
    );
  }

  downloadNetworkMap() {
    if (!this.networkMapFile) {
      this.updateOutput('No network map available yet.');
      return;
    }
    const url = URL.createObjectURL(this.networkMapFile);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'lnm-network-map.nii';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  buildAtlasBrainMaskBaseFile(atlas, flatAffine) {
    const base = new Float32Array(atlas.data.length);
    for (let i = 0; i < atlas.data.length; i++) {
      base[i] = atlas.data[i] > 0 ? 1 : 0;
    }
    const atlasAffine = atlas.header ? affineFromHeader(atlas.header) : flatAffine;
    const niftiBuffer = writeNifti1(base, {
      dims: atlas.dims,
      spacing: this.networkMapSpacing,
      affine: flatAffine,
      description: 'LNM atlas brain mask display base'
    });
    return arrayBufferToFile(niftiBuffer, 'lnm-atlas-brain-mask.nii', {
      space: atlasVolumeSpace(atlas.manifestEntry?.id || this.getAtlasOption().affectedAtlasAssetId || this.getAtlasOption().overlapAtlasAssetId),
      role: 'atlas-brain-mask',
      sourceStage: 'network-map-display',
      dims: atlas.dims,
      affine: atlasAffine
    });
  }

  buildYeoBrainMaskBaseFile(atlas, flatAffine) {
    return this.buildAtlasBrainMaskBaseFile(atlas, flatAffine);
  }

  displayNetworkMapOnAtlasTemplate(atlas, flatAffine) {
    const owner = this.owner('pipeline', 'mask');
    return runCurrent(owner, function* () {
      if (!this.networkMapFile) return;
      try {
        this.networkMapBaseFile = this.buildAtlasBrainMaskBaseFile(atlas, flatAffine);
        const entries = [
          { file: this.networkMapBaseFile, stage: 'atlas-brain-mask' }
        ];
        if (this.lesionFile) {
          try {
            assertSameSpace(this.networkMapBaseFile, this.lesionFile, 'Network-map lesion overlay');
            entries.push({
              file: this.lesionFile,
              colormap: LESION_MASK_COLORMAP_ID,
              opacity: 0.35,
              stage: 'lesion',
              visible: this.layerVisible('lesion')
            });
          } catch (err) {
            this.updateOutput(`Lesion overlay skipped on network map: ${err.message}`);
          }
        }
        entries.push({
          file: this.networkMapFile,
          colormap: 'blue2red',
          opacity: 0.5,
          stage: 'network-map',
          scalar: true,
          symmetricCal: true
        });
        this.assertViewerStackSpaces(entries, 'Network-map atlas-space stack');
        (yield this.loadViewerVolumeStack(entries, owner));
        this.applyViewerLayerVisibility();
        this.refreshViewerLayerControls();
        this.updateOutput('Network map displayed on the selected atlas grid.');
      } catch (err) {
        this.reportFailure('Network-map render error', owner)(err);
      }
    }.call(this));
  }

  async displayNetworkMapOnYeoTemplate(atlas, flatAffine) {
    return this.displayNetworkMapOnAtlasTemplate(atlas, flatAffine);
  }

  configureTopPercentThresholdSlider({ resetValue = false } = {}) {
    const valueEl = document.getElementById('networkThresholdValue');
    if (!valueEl) return;
    valueEl.min = '0';
    valueEl.max = String(NETWORK_TOP_PERCENT_MAX);
    valueEl.step = String(NETWORK_TOP_PERCENT_STEP);
    if (resetValue) valueEl.value = '5';
  }

  updateThresholdValueLabel() {
    const valueEl = document.getElementById('networkThresholdValue');
    const labelEl = document.getElementById('networkThresholdValueLabel');
    if (!valueEl || !labelEl) return;
    const v = Number(valueEl.value);
    labelEl.textContent = `${v.toFixed(Number.isInteger(v) ? 0 : 1)}%`;
  }

  // Phase 5: re-threshold the cached network map, update the
  // thresholded-mask download, and schedule a live binary preview overlay.
  // The scalar FC t-map stays visible as context; the red preview overlay
  // is replaced as the top-percent slider / cluster controls change.
  //
  // Reads the threshold UI controls:
  //   #networkThresholdValue   range slider, 0..10 top % of voxels.
  //   #networkThresholdSymmetric  checkbox: rank by |t| magnitude.
  //   #networkThresholdMinCluster number input.
  applyNetworkThreshold() {
    if (!this.networkMapData) {
      this.clearAffectedNetworkTable();
      this.updateOutput('Compute the network map first.');
      return null;
    }
    const valueEl = document.getElementById('networkThresholdValue');
    const symEl = document.getElementById('networkThresholdSymmetric');
    const rawValue = valueEl ? Number(valueEl.value) : 5;
    const symmetric = symEl ? !!symEl.checked : true;
    const minClusterVoxels = this.getResultsMinClusterVoxels();
    // The UI label is "Top voxels": 5 means keep the strongest 5%.
    // The pure threshold engine takes a percentile cutoff q where q=0.95
    // keeps roughly the top 5%, so invert the UI value here.
    const topPercent = Math.max(0, Math.min(NETWORK_TOP_PERCENT_MAX, rawValue));
    const value = 1 - (topPercent / 100);
    const thresholdResult = applyThresholdDetailed(this.networkMapData, this.networkMapDims, {
      mode: 'percentile', value, symmetric, minClusterVoxels
    });
    const mask = thresholdResult.mask;
    const count = thresholdResult.count;
    const cutoff = thresholdResult.threshold;
    const niftiBuffer = writeNifti1(mask, {
      dims: this.networkMapDims,
      spacing: this.networkMapSpacing,
      affine: this.networkMapAffine,
      description: `LNM thresholded topPercent=${topPercent} q=${value} magnitude=${symmetric} cluster>=${minClusterVoxels}`
    });
    const networkMapMeta = getSpatialMetadata(this.networkMapFile);
    this.thresholdedMaskFile = arrayBufferToFile(niftiBuffer, 'lnm-network-map-thresh.nii', {
      space: networkMapMeta?.space || atlasOptionSpace(this.overlapResult?.atlasOption || this.getAtlasOption(), 'affected'),
      role: 'threshold-map',
      sourceStage: 'threshold',
      dims: this.networkMapDims,
      affine: this.networkMapAffine
    });
    this.patientThresholdedMaskFile = null;
    const dlBtn = document.getElementById('downloadThresholdedNetworkMapButton');
    if (dlBtn) dlBtn.disabled = false;
    const summaryEl = document.getElementById('networkThresholdSummary');
    if (summaryEl) {
      const clusterText = minClusterVoxels > 1
        ? `; cluster≥${minClusterVoxels} removed ${thresholdResult.removedByCluster.toLocaleString()} voxels`
        : '';
      const topLabel = topPercent.toFixed(Number.isInteger(topPercent) ? 0 : 1);
      summaryEl.textContent =
        `${count.toLocaleString()} voxels survive top ${topLabel}%` +
        (symmetric ? ' (|t|)' : ' (t)') +
        `; cutoff ${cutoff.toPrecision(3)}` +
        clusterText;
    }
    this.updateAffectedNetworkTable(mask);
    this.refreshViewerLayerControls();
    this.scheduleThresholdPreviewOverlay();
    return mask;
  }

  updateAffectedNetworkTable(mask) {
    this.affectedNetworkResult = null;
    const atlasOption = this.overlapResult?.atlasOption || this.getAtlasOption();
    const atlas = this.networkMapLabelAtlas || this.overlapResult?.atlas;

    if (!mask || !atlas) {
      this.clearAffectedNetworkTable();
      return null;
    }
    if (this.thresholdedMaskFile && atlas.manifestEntry?.id) {
      assertSpace(this.thresholdedMaskFile, atlasVolumeSpace(atlas.manifestEntry.id), 'Affected-map labeling');
    }
    if (!dimsEqual(this.networkMapDims, atlas.dims)) {
      this.clearAffectedNetworkTable();
      this.updateOutput(
        `Affected-network labels unavailable: threshold map dims ` +
        `${this.networkMapDims?.join('x') || 'unknown'} do not match atlas ` +
        `${atlas.dims.join('x')}.`
      );
      return null;
    }

    const parcelResult = computeParcelOverlap({
      lesion: mask,
      atlas: atlas.data,
      dims: atlas.dims
    });
    const summary = summarizeAtlasOverlap(parcelResult, atlas, atlasOption);
    this.affectedNetworkResult = { parcelResult, summary, atlas, atlasOption };
    this.renderAffectedNetworkTable();
    this.updateAffectedFunctionProfile();
    return this.affectedNetworkResult;
  }

  clearAffectedNetworkTable() {
    this.affectedNetworkResult = null;
    const resultEl = document.getElementById('affectedNetworkResults');
    if (resultEl) resultEl.classList.add('hidden');
    const tableEl = document.getElementById('affectedNetworkTable');
    if (tableEl) tableEl.innerHTML = '';
    this.clearFunctionProfileTable('mapFunctionProfileResults', 'mapFunctionProfileTable');
  }

  cancelThresholdPreviewOverlay({ removeOverlay = false } = {}) {
    this._thresholdPreviewVersion += 1;
    if (this._thresholdPreviewTimer !== null) {
      clearTimeout(this._thresholdPreviewTimer);
      this._thresholdPreviewTimer = null;
    }
    if (removeOverlay) this.removeViewerOverlay('threshold-preview');
  }

  scheduleThresholdPreviewOverlay() {
    if (!this.thresholdedMaskFile) return;
    this.cancelThresholdPreviewOverlay();
    const version = this._thresholdPreviewVersion;
    const owner = this.thresholdPreviewTurn(version);
    this._thresholdPreviewTimer = setTimeout(() => {
      this._thresholdPreviewTimer = null;
      this._thresholdPreviewRenderPromise = this._thresholdPreviewRenderPromise
        .catch(() => {})
        .then(() => this.renderThresholdPreviewOverlay(version))
        .catch(this.reportFailure('Threshold preview failed', owner));
    }, 75);
  }

  async renderThresholdPreviewOverlay(version = this._thresholdPreviewVersion) {
    const file = this.thresholdedMaskFile;
    if (version !== this._thresholdPreviewVersion || !file) return;
    if (!this.viewerController || this.maskReviewActive) return;
    const assertCurrent = this.thresholdPreviewTurn(version);
    if (this.canProjectThresholdToPatientSpace()) {
      try {
        await this.projectThresholdToPatientSpace(version);
        if (!this.isCurrent(assertCurrent) || !this.patientThresholdedMaskFile) return;
        await this.renderPatientLayerStack();
        return;
      } catch (err) {
        if (this.superseded(err) || !this.isCurrent(assertCurrent)) return;
        this.patientThresholdedMaskFile = null;
        this.refreshViewerLayerControls();
        this.reportFailure('Patient-space threshold projection failed', assertCurrent)(err);
      }
    } else {
      this.noteThresholdProjectionUnavailable();
    }
    await this.renderAtlasThresholdPreviewOverlay(version);
  }

  // A preview belongs to its version and to the subject it was asked for.
  thresholdPreviewTurn(version) {
    const assertRun = this.owner('pipeline', 'mask');
    return () => {
      assertRun();
      if (version !== this._thresholdPreviewVersion) throw new DOMException('The threshold preview was replaced.', 'AbortError');
    };
  }

  canProjectThresholdToPatientSpace() {
    return !!(
      this.structuralFile &&
      this.thresholdedMaskFile &&
      this.networkMapAffine &&
      this.hasRegistrationDisplacement &&
      this.executor?.runInverseWarpMask
    );
  }

  noteThresholdProjectionUnavailable() {
    this.patientThresholdedMaskFile = null;
    this.refreshViewerLayerControls();
    if (!this.thresholdedMaskFile || this._thresholdProjectionWarningShown) return;
    if (!this.structuralFile) {
      this.updateOutput('Patient-space threshold map unavailable: no structural T1 is loaded; showing atlas-space threshold preview.');
    } else if (!this.hasRegistrationDisplacement) {
      this.updateOutput('Patient-space threshold map unavailable: run registration first; showing atlas-space threshold preview.');
    }
    this._thresholdProjectionWarningShown = true;
  }

  async projectThresholdToPatientSpace(version) {
    const owner = this.thresholdPreviewTurn(version);
    const { mask, dims } = await this.resampleThresholdMaskToStructuralGrid();
    owner();
    if (version !== this._thresholdPreviewVersion) return null;

    const maskBuffer = mask.buffer.slice(mask.byteOffset, mask.byteOffset + mask.byteLength);
    await this.runInverseWarpStage({
      maskBuffer,
      maskDims: dims,
      stage: 'threshold-patient',
      description: 'Threshold map projected to patient T1 space'
    }, 'threshold-patient', owner);
    return this.patientThresholdedMaskFile;
  }

  runInverseWarpStage(settings, stage, assertRun = this.pipelineTurn(), { shouldDispatch, onDispatch, onSettled } = {}) {
    const run = this._inverseWarpQueue.catch(() => {}).then(() => runCurrent(assertRun, function* () {
      if (shouldDispatch && !shouldDispatch()) {
        return { discarded: true, skippedBeforeDispatch: true };
      }
      const stageReady = this._waitForStageData(stage, assertRun);
      const inverseWarpDone = this._waitForStepComplete('inverse-warp-mask', assertRun);
      onDispatch?.();
      yield this.sendToWorker(assertRun, () => this.executor.runInverseWarpMask(settings, assertRun));
      const [stageResult] = yield Promise.all([stageReady, inverseWarpDone]);
      return stageResult;
    }.call(this), {
      onSettled: error => {
        onSettled?.(error);
        this.finishWorkerTask(assertRun, error);
      }
    }));
    this._inverseWarpQueue = run.catch(() => {});
    return run;
  }

  async resampleThresholdMaskToStructuralGrid() {
    if (!this.thresholdedMaskFile) {
      throw new Error('No thresholded network map is available.');
    }
    if (!this.structuralFile) {
      throw new Error('No structural T1 is available.');
    }
    assertSpace(this.thresholdedMaskFile, getSpatialMetadata(this.networkMapFile)?.space || atlasOptionSpace(this.overlapResult?.atlasOption || this.getAtlasOption(), 'affected'), 'Patient threshold projection source');
    assertSpace(this.structuralFile, VOLUME_SPACES.MNI160, 'Patient threshold projection structural reference');
    const [thresholdBuf, structuralBuf, mni160] = await Promise.all([
      this.thresholdedMaskFile.arrayBuffer(),
      this.structuralFile.arrayBuffer(),
      loadAtlasFromManifest('lnm-mni160')
    ]);
    const threshold = await decodeNiftiBuffer(thresholdBuf);
    const structural = await decodeNiftiBuffer(structuralBuf);
    if (!dimsEqual(structural.dims, mni160.dims)) {
      throw new Error(
        `Patient-space threshold projection requires structural dims to match ` +
        `the lnm-mni160 registration grid (${mni160.dims.join('x')}); ` +
        `got ${structural.dims.join('x')}.`
      );
    }
    const thresholdMask = threshold.data instanceof Uint8Array
      ? threshold.data
      : binarise(threshold.data);
    const thresholdAffine = affineFromHeader(threshold.header);
    const mni160Affine = affineFromHeader(mni160.header);
    const resampled = resampleAffine(
      thresholdMask,
      threshold.dims, thresholdAffine,
      mni160.dims, mni160Affine,
      'nearest'
    );
    const mask = resampled instanceof Uint8Array ? resampled : binarise(resampled);
    return { mask, dims: mni160.dims };
  }

  async projectAtlasToMni160Grid() {
    const atlasOption = this.getAtlasOption();
    const [atlas, mni160] = await Promise.all([
      loadAtlasFromManifest(atlasOption.overlapAtlasAssetId, { subcorticalAssetId: atlasOption.subcorticalAtlasAssetId }),
      loadAtlasFromManifest('lnm-mni160')
    ]);
    const atlasAffine = affineFromHeader(atlas.header);
    const mni160Affine = affineFromHeader(mni160.header);
    const OutputCtor = atlasOption.id === 'schaefer400' ? Uint16Array : Uint8Array;
    const atlasLabels = new OutputCtor(atlas.data.length);
    for (let i = 0; i < atlas.data.length; i++) {
      const label = Math.round(Number(atlas.data[i]) || 0);
      atlasLabels[i] = label > 0 ? label : 0;
    }
    const resampled = resampleAffine(
      atlasLabels,
      atlas.dims, atlasAffine,
      mni160.dims, mni160Affine,
      'nearest'
    );
    const fovCoverage = {
      atlasId: atlasOption.id,
      ...computeAtlasFovCoverage(
        atlas.data,
        atlas.dims,
        atlasAffine,
        mni160.dims,
        mni160Affine,
        labelMapForAtlas(atlas, atlasOption)
      )
    };
    return {
      labels: resampled instanceof OutputCtor ? resampled : new OutputCtor(resampled),
      dims: mni160.dims,
      affine: mni160Affine,
      atlasOption,
      fovCoverage
    };
  }

  async projectYeoAtlasToMni160Grid() {
    return this.projectAtlasToMni160Grid();
  }

  projectAtlasToPatientSpace() {
    const assertCurrent = this.owner('pipeline', 'mask');
    return runCurrent(assertCurrent, function* () {
      if (!this.structuralFile) {
        throw new Error('No structural T1 is available.');
      }
      if (!this.hasRegistrationDisplacement) {
        throw new Error('Run MNI registration first.');
      }
      const projectionId = ++this._patientAtlasProjectionId;
      const { labels, dims, atlasOption, fovCoverage } = (yield this.projectAtlasToMni160Grid());
      if (projectionId !== this._patientAtlasProjectionId || this.selectedAtlasOptionId !== atlasOption.id) {
        this.updateOutput(`${atlasSpaceName(atlasOption)} QC projection discarded: the selected atlas changed or results were reset.`, { level: 'warning' });
        return null;
      }
      const maskBuffer = labels.buffer.slice(labels.byteOffset, labels.byteOffset + labels.byteLength);
      const stageResult = (yield this.runInverseWarpStage({
        maskBuffer,
        maskDims: dims,
        stage: 'atlas-patient',
        description: `${atlasSpaceName(atlasOption)} atlas projected to patient T1 space`,
        labelMap: true,
        labelDataType: labels instanceof Uint16Array ? 'uint16' : 'uint8'
      }, 'atlas-patient', assertCurrent, {
        shouldDispatch: () => projectionId === this._patientAtlasProjectionId && this.selectedAtlasOptionId === atlasOption.id,
        onDispatch: () => {
          this._pendingPatientAtlasProjection = { id: projectionId, atlasOption, fovCoverage };
        },
        onSettled: () => {
          if (this._pendingPatientAtlasProjection?.id === projectionId) {
            this._pendingPatientAtlasProjection = null;
          }
        }
      }));
      if (stageResult?.skippedBeforeDispatch) {
        this.updateOutput(`${atlasSpaceName(atlasOption)} QC projection discarded: the selected atlas changed or results were reset.`, { level: 'warning' });
        return null;
      }
      if (stageResult?.discarded || projectionId !== this._patientAtlasProjectionId || this.selectedAtlasOptionId !== atlasOption.id) {
        return null;
      }
      return this.patientAtlasFile;
    }.call(this));
  }

  showSubjectSpaceAtlas() {
    const assertCurrent = this.owner('pipeline', 'mask');
    return runCurrent(assertCurrent, function* () {
      const startedAtlasId = this.selectedAtlasOptionId;
      if (!this.patientAtlasFile) {
        this.updateOutput(`Projecting ${atlasSpaceName(this.getAtlasOption())} atlas to patient T1 space for visual alignment QC...`);
        (yield this.projectAtlasToPatientSpace());
      }
      if (!this.patientAtlasFile || this.selectedAtlasOptionId !== startedAtlasId) {
        return null;
      }
      const expectedProjectionId = this._patientAtlasProjectionId;
      const assertAtlasCurrent = this.atlasQcTurn(assertCurrent, startedAtlasId, expectedProjectionId);
      this.viewerLayerVisibility.atlasQc = true;
      let displayed;
      try {
        displayed = (yield this.renderPatientLayerStack({
          includeAtlas: true,
          includeThreshold: false,
          expectedAtlasId: startedAtlasId,
          expectedProjectionId
        }));
        assertAtlasCurrent();
      } catch (err) {
        if (this.superseded(err)) return null;
        throw err;
      }
      if (displayed === false) {
        this.viewerLayerVisibility.atlasQc = false;
        this.refreshViewerLayerControls();
        this.updateOutput('Could not display atlas alignment QC overlay in viewer.', { level: 'error' });
        return null;
      }
      this.refreshViewerLayerControls();
      if (this.layerVisible('atlasQc')) {
        const fov = this.patientAtlasFovCoverage?.atlasId === startedAtlasId ? this.patientAtlasFovCoverage : null;
        const fovNote = this.formatFovCoverageNote(fov);
        this.updateOutput(
          'Atlas alignment QC overlay displayed. This is a visual check, not an automated pass/fail score.' +
          (fovNote ? ` ${fovNote}` : '')
        );
        this.setAtlasQcStatus(
          fov?.unobservedVoxels > 0
            ? this.formatFovCoverageStatus(fov)
            : 'Atlas alignment QC overlay displayed.'
        );
      } else {
        this.applyViewerLayerVisibility('atlasQc');
        this.clearAtlasQcStatus('Atlas alignment QC overlay hidden.');
      }
      return this.patientAtlasFile;
    }.call(this));
  }

  getRegistrationBlendValue() {
    const el = document.getElementById('registrationBlendValue');
    const raw = el?.value ?? this.registrationBlendValue ?? 0.5;
    const value = Number(raw);
    if (!Number.isFinite(value)) return 0.5;
    return Math.max(0, Math.min(1, value));
  }

  formatRegistrationBlendLabel(value = this.registrationBlendValue) {
    const numeric = Number(value);
    const blend = Number.isFinite(numeric) ? Math.max(0, Math.min(1, numeric)) : 0.5;
    if (blend <= 0) return 'MNI template';
    if (blend >= 1) return 'Registered patient';
    return `${Math.round(blend * 100)}% patient`;
  }

  updateRegistrationBlendLabel(value = this.registrationBlendValue) {
    const el = document.getElementById('registrationBlendLabel');
    if (el) el.textContent = this.formatRegistrationBlendLabel(value);
  }

  applyRegistrationBlend(value = this.getRegistrationBlendValue()) {
    const numeric = Number(value);
    const blend = Number.isFinite(numeric) ? Math.max(0, Math.min(1, numeric)) : 0.5;
    this.registrationBlendValue = blend;
    this.updateRegistrationBlendLabel(blend);
    if (!this.viewerController?.setStageOpacity) return false;
    const applied = this.viewerController.setStageOpacity('registered-t1-mni160', blend, {
      apply: true,
      redraw: true
    });
    return !!applied;
  }

  async handleRegistrationBlendInput() {
    const blend = this.getRegistrationBlendValue();
    if (this.applyRegistrationBlend(blend)) return;
    if (!this.hasRegistrationDisplacement || !this.registeredT1MniFile) return;
    const modeEl = document.getElementById('registrationQcMode');
    if (modeEl) modeEl.value = 'mni';
    this.registrationQcMode = 'mni';
    await this.renderMniRegistrationQc();
  }

  getRegistrationQcMode() {
    const el = document.getElementById('registrationQcMode');
    const mode = el?.value || this.registrationQcMode || 'mni';
    return ['patient', 'mni', 'checkerboard', 'displacement'].includes(mode) ? mode : 'mni';
  }

  async showRegistrationQc(mode = this.getRegistrationQcMode()) {
    this.registrationQcMode = mode;
    if (mode === 'patient') {
      return this.showSubjectSpaceAtlas();
    }
    if (!this.hasRegistrationDisplacement) {
      throw new Error('Run MNI registration first.');
    }
    if (mode === 'mni') return this.renderMniRegistrationQc();
    if (mode === 'checkerboard') return this.renderCheckerboardRegistrationQc();
    if (mode === 'displacement') return this.renderDisplacementRegistrationQc();
    return this.showSubjectSpaceAtlas();
  }

  async ensureRegistrationTemplateFile() {
    if (this.registrationTemplateFile) return this.registrationTemplateFile;
    const mni160 = await loadAtlasFromManifest('lnm-mni160');
    const affine = flattenAffine3Rows(affineFromHeader(mni160.header));
    const data = mni160.data instanceof Float32Array
      ? Float32Array.from(mni160.data)
      : Float32Array.from(mni160.data, Number);
    const niftiBuffer = writeNifti1(data, {
      dims: mni160.dims,
      spacing: [1, 1, 1],
      affine,
      description: 'LNM fixed MNI160 registration QC template'
    });
    this.registrationTemplateFile = arrayBufferToFile(niftiBuffer, 'lnm-mni160-template.nii', {
      space: VOLUME_SPACES.MNI160,
      role: 'registration-template',
      sourceStage: 'registration-template',
      dims: mni160.dims,
      affine: affineFromHeader(mni160.header)
    });
    return this.registrationTemplateFile;
  }

  async ensureYeoAtlasMni160File() {
    if (this.yeoAtlasMni160File) return this.yeoAtlasMni160File;
    const { labels, dims, affine } = await this.projectYeoAtlasToMni160Grid();
    const niftiBuffer = writeNifti1(labels, {
      dims,
      spacing: [1, 1, 1],
      affine: flattenAffine3Rows(affine),
      description: 'LNM Yeo7 label atlas resampled to fixed MNI160 grid'
    });
    this.yeoAtlasMni160File = arrayBufferToFile(niftiBuffer, 'lnm-yeo7-atlas-mni160.nii', {
      space: VOLUME_SPACES.MNI160,
      role: 'atlas-qc',
      sourceStage: 'atlas-mni160',
      dims,
      affine
    });
    return this.yeoAtlasMni160File;
  }

  ensureRegistrationCheckerboardFile(blockSize = 8) {
    const assertCurrent = this.owner('pipeline', 'mask');
    return runCurrent(assertCurrent, function* () {
      if (this.registrationCheckerboardFile) return this.registrationCheckerboardFile;
      if (!this.registeredT1MniFile) {
        throw new Error('Registered T1 QC volume is not available; rerun MNI registration.');
      }
      (yield this.ensureRegistrationTemplateFile());
      const [templateBuf, registeredBuf] = (yield Promise.all([
        this.registrationTemplateFile.arrayBuffer(),
        this.registeredT1MniFile.arrayBuffer()
      ]));
      const template = (yield decodeNiftiBuffer(templateBuf));
      const registered = (yield decodeNiftiBuffer(registeredBuf));
      if (!dimsEqual(template.dims, registered.dims)) {
        throw new Error(
          `Registration checkerboard requires matching dims; ` +
          `template=${template.dims.join('x')} registered=${registered.dims.join('x')}`
        );
      }
      const [X, Y, Z] = template.dims;
      const out = new Float32Array(template.data.length);
      for (let z = 0; z < Z; z++) {
        for (let y = 0; y < Y; y++) {
          for (let x = 0; x < X; x++) {
            const i = x + y * X + z * X * Y;
            const useRegistered = (
              Math.floor(x / blockSize) +
              Math.floor(y / blockSize) +
              Math.floor(z / blockSize)
            ) % 2 === 0;
            out[i] = Number(useRegistered ? registered.data[i] : template.data[i]) || 0;
          }
        }
      }
      const niftiBuffer = writeNifti1(out, {
        dims: template.dims,
        spacing: [1, 1, 1],
        affine: flattenAffine3Rows(affineFromHeader(template.header)),
        description: 'LNM registration QC checkerboard: fixed MNI template and registered T1'
      });
      this.registrationCheckerboardFile = arrayBufferToFile(niftiBuffer, 'lnm-registration-checkerboard.nii', {
        space: VOLUME_SPACES.MNI160,
        role: 'registration-checkerboard',
        sourceStage: 'registration-checkerboard',
        dims: template.dims,
        affine: affineFromHeader(template.header)
      });
      return this.registrationCheckerboardFile;
    }.call(this));
  }

  renderMniRegistrationQc() {
    const assertCurrent = this.owner('pipeline', 'mask');
    return runCurrent(assertCurrent, function* () {
      if (!this.registeredT1MniFile) {
        throw new Error('Registered T1 QC volume is not available; rerun MNI registration.');
      }
      const templateFile = (yield this.ensureRegistrationTemplateFile());
      const blend = this.getRegistrationBlendValue();
      this.registrationBlendValue = blend;
      this.updateRegistrationBlendLabel(blend);
      const entries = [
        { file: templateFile, stage: 'registration-template' },
        {
          file: this.registeredT1MniFile,
          colormap: 'gray',
          opacity: blend,
          scalar: true,
          stage: 'registered-t1-mni160'
        }
      ];
      this.assertViewerStackSpaces(entries, 'MNI registration QC stack');
      (yield this.loadViewerVolumeStack(entries, assertCurrent));
      this.applyViewerLayerVisibility();
      this.applyRegistrationBlend(blend);
      this.refreshViewerLayerControls();
      this.updateOutput('Registration QC: MNI-space registered T1 and fixed template displayed. Use the Patient/MNI blend slider for visual QC.');
    }.call(this));
  }

  renderCheckerboardRegistrationQc() {
    const assertCurrent = this.owner('pipeline', 'mask');
    return runCurrent(assertCurrent, function* () {
      const checkerboardFile = (yield this.ensureRegistrationCheckerboardFile());
      const entries = [
        { file: checkerboardFile, stage: 'registration-checkerboard' }
      ];
      this.assertViewerStackSpaces(entries, 'Registration checkerboard stack');
      (yield this.loadViewerVolumeStack(entries, assertCurrent));
      this.applyViewerLayerVisibility();
      this.refreshViewerLayerControls();
      this.updateOutput('Registration QC: checkerboard of fixed MNI template and registered T1 displayed.');
    }.call(this));
  }

  renderDisplacementRegistrationQc() {
    const assertCurrent = this.owner('pipeline', 'mask');
    return runCurrent(assertCurrent, function* () {
      if (!this.displacementMagnitudeFile) {
        throw new Error('Displacement magnitude QC map is not available; rerun MNI registration.');
      }
      const entries = [
        { file: (yield this.ensureRegistrationTemplateFile()), stage: 'registration-template' }
      ];
      if (this.registeredT1MniFile) {
        const blend = this.getRegistrationBlendValue();
        this.registrationBlendValue = blend;
        this.updateRegistrationBlendLabel(blend);
        entries.push({
          file: this.registeredT1MniFile,
          colormap: 'gray',
          opacity: blend,
          scalar: true,
          stage: 'registered-t1-mni160'
        });
      }
      entries.push({
        file: this.displacementMagnitudeFile,
        colormap: 'blue2red',
        opacity: 0.65,
        scalar: true,
        stage: 'registration-displacement'
      });
      this.assertViewerStackSpaces(entries, 'Registration displacement QC stack');
      (yield this.loadViewerVolumeStack(entries, assertCurrent));
      this.applyRegistrationBlend(this.registrationBlendValue);
      this.refreshViewerLayerControls();
      this.updateOutput('Registration QC: SynthMorph displacement magnitude displayed on the fixed MNI template.');
    }.call(this));
  }

  renderPatientLayerStack({ includeAtlas = false, includeThreshold = true, expectedAtlasId = null, expectedProjectionId = null } = {}) {
    const assertCurrent = this.owner('pipeline', 'mask');
    return runCurrent(assertCurrent, function* () {
      if (!this.structuralFile) return;
      const entries = [{
        file: this.structuralFile,
        stage: 'structural',
        visible: this.layerVisible('structural')
      }];
      if (includeAtlas && this.patientAtlasFile) {
        entries.push({
          file: this.patientAtlasFile,
          colormap: this.getAtlasOption().colormap,
          opacity: 0.45,
          stage: 'atlas-qc',
          visible: this.layerVisible('atlasQc')
        });
      }
      if (includeThreshold && this.patientThresholdedMaskFile) {
        entries.push({
          file: this.patientThresholdedMaskFile,
          colormap: 'red',
          opacity: 0.65,
          stage: 'threshold-preview',
          visible: this.layerVisible('threshold')
        });
      }
      const stackAssert = includeAtlas
        ? this.atlasQcTurn(
          assertCurrent,
          expectedAtlasId || this.selectedAtlasOptionId,
          expectedProjectionId ?? this._patientAtlasProjectionId
        )
        : assertCurrent;
      this.assertViewerStackSpaces(entries, 'Patient-space viewer stack');
      const loaded = (yield this.loadViewerVolumeStack(entries, stackAssert));
      stackAssert();
      if (loaded === false) {
        return false;
      }
      this.applyViewerLayerVisibility();
      this.refreshViewerLayerControls();
      this.updateOutput(includeAtlas
        ? 'Patient-space atlas QC stack displayed.'
        : 'Final patient-space view displayed: structural T1 with threshold map.');
      return true;
    }.call(this));
  }

  renderAtlasThresholdPreviewOverlay(version) {
    if (version !== this._thresholdPreviewVersion || !this.thresholdedMaskFile) return Promise.resolve();
    const assertCurrent = this.thresholdPreviewTurn(version);
    return runCurrent(assertCurrent, function* () {
      const file = this.thresholdedMaskFile;
      if (version !== this._thresholdPreviewVersion || !file) return;
      try {
        (yield this.loadViewerOverlay(file, 'red', 0.65, {
          stage: 'threshold-preview',
          visible: this.layerVisible('threshold')
        }, assertCurrent));
        this.refreshViewerLayerControls();
      } catch (err) {
        this.reportFailure('Threshold preview render error', assertCurrent)(err);
      }
    }.call(this));
  }

  downloadThresholdedNetworkMap() {
    if (!this.thresholdedMaskFile) {
      // Try to (re)compute first.
      this.applyNetworkThreshold();
      if (!this.thresholdedMaskFile) return;
    }
    const url = URL.createObjectURL(this.thresholdedMaskFile);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'lnm-network-map-thresh.nii';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  downloadSubjectSpaceAtlas() {
    if (!this.patientAtlasFile) {
      this.updateOutput('No patient-space atlas available yet.');
      return;
    }
    const url = URL.createObjectURL(this.patientAtlasFile);
    const a = document.createElement('a');
    a.href = url;
    a.download = this.patientAtlasFile.name || `lnm-${this.getAtlasOption().id}-atlas-patient.nii`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  // Phase 3.4: SynthMorph MNI registration. Looks up the model + reference
  // in the manifest, posts to the worker. The worker stashes the integrated
  // displacement field on its state for the lnm-yeo-auto bridge (Phase 3.5)
  // to apply via runWarpMask.
  runRegistration() {
    const assertRun = this.owner('pipeline', 'mask');
    return runCurrent(assertRun, function* () {
      if (!this.structuralFile) {
        this.updateOutput('Drop a structural image first.');
        return;
      }
      const manifest = (yield this.ensureManifest());
      assertRun();
      const model = manifest.modelAssets?.find(a => a.id === 'lnm-synthmorph-mni');
      const ref = manifest.atlasAssets?.find(a => a.id === 'lnm-mni160');
      if (!model || model.supportStatus !== 'supported') {
        throw new Error("Manifest entry 'lnm-synthmorph-mni' is not supported.");
      }
      if (!ref || ref.supportStatus !== 'supported') {
        throw new Error("Manifest entry 'lnm-mni160' is not supported.");
      }
      const m = splitModelUrl(model.sourceUrl);
      const modelFileName = (model.filename || m.name || 'lnm-synthmorph-mni.onnx').split('/').pop();
      const modelLocalUrl = new URL(`models/_dev_cache/${modelFileName}`, window.location.href).href;

      this.updateOutput('Starting MNI registration (SynthMorph deformable)...');
      this.patientAtlasFile = null;
      this.registeredT1MniFile = null;
      this.displacementMagnitudeFile = null;
      this.registrationCheckerboardFile = null;
      this.refreshViewerLayerControls();
      const registrationReady = this._waitForStepComplete('register', assertRun);
      const inputBuffer = (yield this.structuralFile.arrayBuffer());
      assertRun();
      assertSpace(this.structuralFile, VOLUME_SPACES.MNI160, 'MNI registration structural input');
      (yield this.sendToWorker(assertRun, () => this.executor.loadVolume(inputBuffer, {}, { assertCurrent: assertRun })));
      assertRun();
      let brainMaskBuffer = null;
      let brainMaskDims = null;
      if (this.brainmaskFile) {
        assertSpace(this.brainmaskFile, VOLUME_SPACES.MNI160, 'MNI registration brain-mask input');
        const brainmask = (yield decodeNiftiBuffer((yield this.brainmaskFile.arrayBuffer())));
        const mask = binarise(brainmask.data);
        brainMaskBuffer = mask.buffer.slice(mask.byteOffset, mask.byteOffset + mask.byteLength);
        brainMaskDims = brainmask.dims;
      }
      (yield this.sendToWorker(assertRun, () => this.executor.runRegistration({
        modelAssetId: model.id,
        modelName: m.name || modelFileName,
        modelBaseUrl: m.base,
        modelCacheKey: model.cacheKey,
        modelChecksum: model.checksum,
        modelSizeBytes: model.sizeBytes,
        modelLocalUrl,
        modelInputDims: model.browserRuntime?.inputDims || model.inputShape?.slice(1, 4),
        svfDims: model.browserRuntime?.svfDims || model.svfShape?.slice(1, 4),
        executionProviders: model.browserRuntime?.executionProviders,
        referenceAssetId: ref.id,
        referenceUrl: ref.sourceUrl,
        referenceCacheKey: ref.cacheKey,
        referenceChecksum: ref.checksum,
        referenceSizeBytes: ref.sizeBytes,
        brainMaskBuffer,
        brainMaskDims,
        nbSteps: 7
      }, assertRun)));
      (yield registrationReady);
      assertRun();
      this.hasRegistrationDisplacement = true;
      this._thresholdProjectionWarningShown = false;
      this.refreshViewerLayerControls();
    }.call(this), { onSettled: error => this.finishWorkerTask(assertRun, error) });
  }

  // Phase 16.2: in-browser affine pre-registration (centroid match) so
  // arbitrary clinical T1s can flow into the SynthMorph deformable
  // stage, which hard-requires 160x160x192 1mm input. Runs SynthStrip
  // first if no brainmask is present, computes the brain centroid in
  // source world coords, then resamples the T1 + brainmask onto the
  // MNI160 1mm grid with the centroid placed at MNI voxel (80, 80, 96).
  // The lesion seg + lesion file are cleared because they were
  // computed in the old space; user re-runs them on the aligned grid.
  prealignToMni160({ skipIfAligned = false, confirming = false, assertCurrent } = {}) {
    const assertPipeline = this.pipelineTurn();
    const assertRun = () => {
      assertPipeline();
      assertCurrent?.();
    };
    return runCurrent(assertRun, function* () {
      if (!this.structuralFile) {
        this.updateOutput('Drop a structural T1 first.');
        return;
      }
      let mni160Ref;
      const getMni160Ref = () => mni160Ref ??= loadAtlasFromManifest('lnm-mni160');

      // Phase 34: idempotent fast-path. If the structural is already at
      // exactly the SynthMorph-required fixed lnm-mni160 pose, prealign
      // has nothing to do — used by runFullPipeline's auto chain so users
      // with already-aligned T1s don't pay the cost. Dims alone are not
      // sufficient: an oblique 160x160x192 prealign output must still be
      // canonicalised onto the fixed template affine.
      if (skipIfAligned) {
        const [probeBuf, mni160] = yield Promise.all([
          this.structuralFile.arrayBuffer(),
          getMni160Ref()
        ]);
        const probe = yield decodeNiftiBuffer(probeBuf);
        const probeAffine = affineFromHeader(probe.header);
        const mni160Affine = affineFromHeader(mni160.header);
        const isAligned = dimsEqual(probe.dims, mni160.dims) &&
          affineNearlyEqual(probeAffine, mni160Affine);
        if (isAligned) {
          this.tagDecodedFileSpace(this.structuralFile, probe, {
            space: VOLUME_SPACES.MNI160,
            role: 'structural',
            sourceStage: 'prealign-skip'
          });
          if (!this.nativeStructuralFile) this.nativeStructuralFile = this.structuralFile;
          if (!this.nativeStructuralInfo) {
            this.nativeStructuralInfo = {
              dims: probe.dims,
              affine: probeAffine,
              spacing: spacingFromHeader(probe.header)
            };
          }
          this.fixedMni160Info = { dims: mni160.dims, affine: mni160Affine, spacing: [1, 1, 1] };
          this.prealignSamplingAffine = mni160Affine;
          this.updateOutput('Structural already matches lnm-mni160, skipping prealign.');
          return;
        }
      }
      // The prealigned image replaces the base under an open review's drawing.
      // Confirmation has written the drawing out before it asks for this.
      if (this.maskReviewActive && !confirming) throw new Error(REVIEW_KEEPS_VIEW);

      if (!this.brainmaskFile) {
        this.updateOutput('Running brain extraction (prealign needs the brain mask)...');
        yield this.runBrainExtraction(assertRun);
        if (!this.brainmaskFile) {
          throw new Error('Brain extraction did not produce a mask; prealign aborted.');
        }
      }

      this.updateOutput('Decoding T1 + brainmask for prealign...');
      const t1Buf = yield this.structuralFile.arrayBuffer();
      const t1 = yield decodeNiftiBuffer(t1Buf);
      const t1Affine = affineFromHeader(t1.header);
      this.tagDecodedFileSpace(this.structuralFile, t1, {
        space: this.structuralSpace() || VOLUME_SPACES.NATIVE_T1,
        role: 'structural',
        sourceStage: 'prealign-input'
      });
      if (!this.nativeStructuralFile) this.nativeStructuralFile = this.structuralFile;
      if (!this.nativeStructuralInfo) {
        this.nativeStructuralInfo = {
          dims: t1.dims,
          affine: t1Affine,
          spacing: spacingFromHeader(t1.header)
        };
      }

      const maskBuf = yield this.brainmaskFile.arrayBuffer();
      const mask = yield decodeNiftiBuffer(maskBuf);
      this.tagDecodedFileSpace(this.brainmaskFile, mask, {
        space: this.structuralSpace() || VOLUME_SPACES.NATIVE_T1,
        role: 'brainmask',
        sourceStage: 'prealign-input'
      });
      if (!dimsEqual(mask.dims, t1.dims)) {
        throw new Error(
          `prealign: brain mask dims ${mask.dims.join('x')} != T1 dims ${t1.dims.join('x')}`
        );
      }

      // PCA principal-axis alignment (Phase 26): rotates the brain so its
      // principal axes line up with MNI canonical axes, plus the centroid
      // translation. For nearly-isotropic brains the rotation is small;
      // for clinical T1s acquired off-axis it can be substantial.
      const mni160 = yield getMni160Ref();
      const mni160Affine = affineFromHeader(mni160.header);
      this.fixedMni160Info = { dims: mni160.dims, affine: mni160Affine, spacing: [1, 1, 1] };
      const aligned = prealignVolumes({ data: t1.data, dims: t1.dims, affine: t1Affine }, mask.data, { data: mni160.data, dims: mni160.dims, affine: mni160Affine });
      const { samplingAffine: dstAffine, dims: mniDims, eigenvalues } = aligned;
      this.prealignSamplingAffine = dstAffine;
      const cVox = centroidOfMask(mask.data, t1.dims);
      const cWorld = applyAffineToVoxel(t1Affine, cVox);
      this.updateOutput(
        `Prealign (PCA): centroid src voxel (${cVox.map(v => v.toFixed(1)).join(', ')}) ` +
        `-> world (${cWorld.map(v => v.toFixed(1)).join(', ')}) mm; ` +
        `eigenvalues=[${eigenvalues.map(e => e.toFixed(1)).join(', ')}].`
      );

      // Resample T1 (trilinear) and brainmask (nearest, binary).
      const t1Resampled = aligned.data;
      const maskBin = aligned.brainMask;

      const flatAff = flattenAffine3Rows(mni160Affine);
      // A CT keeps its display window through the alignment.
      const t1Nifti = (this.structuralCt ? writeCtWindowNifti : (data, grid, description) => writeNifti1(data, { ...grid, description }))(
        t1Resampled, { dims: mniDims, spacing: [1, 1, 1], affine: flatAff }, 'LNM prealign: resampled to fixed lnm-mni160 1mm');
      const maskNifti = writeNifti1(maskBin, {
        dims: mniDims, spacing: [1, 1, 1], affine: flatAff,
        description: 'LNM prealign brainmask resampled to fixed lnm-mni160 1mm'
      });

      this.structuralFile = arrayBufferToFile(t1Nifti, 'lnm-prealign-t1.nii', {
        space: VOLUME_SPACES.MNI160,
        role: 'structural',
        sourceStage: 'prealign',
        dims: mniDims,
        affine: mni160Affine
      });
      if (!this.nativeBrainmaskFile) this.nativeBrainmaskFile = this.brainmaskFile;
      this.brainmaskFile = arrayBufferToFile(maskNifti, 'lnm-prealign-brainmask.nii', {
        space: VOLUME_SPACES.MNI160,
        role: 'brainmask',
        sourceStage: 'prealign',
        dims: mniDims,
        affine: mni160Affine
      });
      this.hasRegistrationDisplacement = false;
      this._thresholdProjectionWarningShown = false;
      // Stale results from the pre-prealign space.
      this.lesionMaskFile = null;
      this.lesionMaskConfirmed = false;
      this.autoLesionSeedFile = null;
      this.nativeLesionSeedFile = null;
      this.confirmedNativeLesionFile = null;
      this.maskReviewActive = false;
      this.setMaskReview3DRenderEnabled(true);
      this.lesionFile = null;
      this.mniLesionFile = null;
      this.clearDerivedResults();
      this.patientAtlasFile = null;
      this.registeredT1MniFile = null;
      this.displacementMagnitudeFile = null;
      this.registrationCheckerboardFile = null;

      // Refresh viewer with the aligned T1 + brainmask overlay.
      yield this.loadViewerBaseVolume(this.structuralFile, {
        stage: 'structural',
        visible: this.layerVisible('structural')
      }, assertRun);
      try {
        this.assertViewerOverlaySpace(this.brainmaskFile, 'Prealign brain-mask overlay');
        yield this.loadViewerOverlay(this.brainmaskFile, 'green', 0.4, {
          stage: 'brainmask',
          visible: this.layerVisible('brainmask')
        }, assertRun);
      } catch (err) {
        // Non-fatal: the overlay is cosmetic.
        this.reportFailure('Brainmask overlay re-render warning', assertRun)(err);
      }
      this.refreshViewerLayerControls();
      this.updateOutput('Prealign complete: T1 + brainmask resampled to 160x160x192 1mm.');
      return this.structuralFile;
    }.call(this));
  }

  // Phase 6.2: bridge Register -> selected-atlas overlap. Decodes the segmentation NIfTI
  // produced by runLesionSegmentation, hands the F-order Uint8 voxels to the
  // worker (which applies the integrated displacement field stashed by
  // runRegistration), then resamples the warped 1mm output onto the selected
  // atlas grid via affine resample. Sets `this.lesionFile` so a follow-up
  // runAtlasOverlap()/runFcNetworkMap()/applyNetworkThreshold() chain runs
  // unmodified.
  applyRegistrationToLesion() {
    const assertRun = this.owner('pipeline', 'mask');
    return runCurrent(assertRun, function* () {
      if (!this.lesionMaskFile) {
        this.updateOutput('Confirm the edited lesion mask first.');
        return null;
      }
      if (!this.lesionMaskConfirmed) {
        this.updateOutput('Review and confirm the lesion mask before warping it.');
        return null;
      }
      assertSpace(this.lesionMaskFile, VOLUME_SPACES.MNI160, 'Warp lesion source');
      this.updateOutput('Decoding lesion mask for warp...');
      const lesionBuf = (yield this.lesionMaskFile.arrayBuffer());
      const decoded = (yield decodeNiftiBuffer(lesionBuf));
      assertRun();
      if (decoded.dims[0] !== 160 || decoded.dims[1] !== 160 || decoded.dims[2] !== 192) {
        throw new Error(
          `applyRegistrationToLesion: expected 160x160x192 lesion mask; got ${decoded.dims.join('x')}. ` +
          `Run registration on a 160x160x192 1mm structural first.`
        );
      }
      const maskU8 = new Uint8Array(decoded.data.length);
      for (let i = 0; i < decoded.data.length; i++) maskU8[i] = decoded.data[i] > 0 ? 1 : 0;
      // Copy to a transferable ArrayBuffer (worker takes ownership).
      const transferBuf = maskU8.buffer.slice(0);

      this.mniLesionFile = null;
      const mniLesionPromise = this._waitForStageData('mni-lesion', assertRun);
      (yield this.sendToWorker(assertRun, () => this.executor.runWarpMask({
        maskBuffer: transferBuf,
        maskDims: [160, 160, 192]
      }, assertRun)));
      const { niftiData: mniLesionBuf } = (yield mniLesionPromise);
      assertRun();

      const atlasOption = this.getAtlasOption();
      // Resample the 1mm warped lesion onto the selected atlas grid.
      this.updateOutput(`Resampling warped lesion onto ${atlasSpaceName(atlasOption)} grid...`);
      const warped = (yield decodeNiftiBuffer(mniLesionBuf));
      assertRun();
      if (this.mniLesionFile) {
        this.tagDecodedFileSpace(this.mniLesionFile, warped, {
          space: VOLUME_SPACES.MNI160,
          role: 'lesion',
          sourceStage: 'mni-lesion'
        });
      }
      const warpedAffine = affineFromHeader(warped.header);
      const atlas = (yield loadAtlasFromManifest(atlasOption.overlapAtlasAssetId, { subcorticalAssetId: atlasOption.subcorticalAtlasAssetId }));
      assertRun();
      const atlasAffine = affineFromHeader(atlas.header);
      const warpedU8 = warped.data instanceof Uint8Array
        ? warped.data
        : binarise(warped.data);
      const atlasMask = resampleAffine(
        warpedU8,
        warped.dims, warpedAffine,
        atlas.dims, atlasAffine,
        'nearest'
      );
      const registrationFovCoverage = {
        atlasId: atlasOption.id,
        ...computeAtlasFovCoverage(
          atlas.data,
          atlas.dims,
          atlasAffine,
          warped.dims,
          warpedAffine,
          labelMapForAtlas(atlas, atlasOption)
        )
      };

      // Wrap the atlas-grid mask as a NIfTI and adopt it as the lesion file.
      const flatAffine = flattenAffine3Rows(atlasAffine);
      const atlasNifti = writeNifti1(atlasMask, {
        dims: atlas.dims,
        spacing: [atlas.manifestEntry?.resolutionMm || 2, atlas.manifestEntry?.resolutionMm || 2, atlas.manifestEntry?.resolutionMm || 2],
        affine: flatAffine,
        description: `LNM lesion warped + resampled to ${atlasSpaceName(atlasOption)} grid`
      });
      const atlasFile = arrayBufferToFile(atlasNifti, `lnm-lesion-${atlasOption.id}.nii`, {
        space: atlasOptionSpace(atlasOption, 'overlap'),
        role: 'lesion',
        sourceStage: 'atlas-lesion',
        dims: atlas.dims,
        affine: atlasAffine
      });
      this.clearDerivedResults();
      this.registrationFovCoverage = registrationFovCoverage;
      this.lesionFile = atlasFile;
      this.refreshViewerLayerControls();
      this.updateOutput(
        `Lesion ready on ${atlasSpaceName(atlasOption)} grid for overlap. ` +
        'Patient-space lesion overlay left unchanged.'
      );
      return atlasFile;
    }.call(this), { onSettled: error => this.finishWorkerTask(assertRun, error) });
  }

  // Phase 15: pipeline-driven runFullPipeline. Iterates the selected
  // pipeline's stages and dispatches each via _runStage. The auto-detect
  // shortcut for manually-dropped Yeo-grid lesion masks survives as a
  // precondition gate when the pipeline starts with parcel-overlap.
  //
  // Stages declared as required:false are still run when their module is
  // implemented (e.g. threshold runs with the pipeline's `defaults` if
  // present, falling back to whatever the UI has set).
  runLesionPreparation(owner = this.owner(), { runToken: inheritedRunToken = null } = {}) {
    const lock = this._acquirePipelineLock(inheritedRunToken);
    if (!lock) return Promise.resolve();
    const { runToken, ownsLock } = lock;
    return runCurrent(owner, function* () {
      yield this.ensureStructuralForDiffusion(owner, { runToken });
      if (!this.structuralFile) {
        this.updateOutput('Load a structural or supported diffusion image first.');
        return;
      }
      const source = getPipelineById('lnm-yeo-auto');
      const pipeline = { ...source, stages: source.stages.filter(stage => ['brain-extraction', 'prealign', 'inference-pipeline'].includes(stage.module)) };
      this._perfStats = [];
      this._perfRunStart = this._now();
      yield this._runPipelineWithStatus(pipeline, 0, 'Running lesion segmentation…', { runToken });
      // Acceptance ends preparation; reporting always requires its own button.
      this._pendingMaskResume = null;
    }.call(this), {
      stopWhenSuperseded: true,
      onSettled: ownsLock ? () => this._releasePipelineLock(runToken) : undefined,
    });
  }

  async runReportingAnalysis(owner = this.owner(), { runToken: inheritedRunToken = null } = {}) {
    const lock = this._acquirePipelineLock(inheritedRunToken);
    if (!lock) return;
    const { runToken, ownsLock } = lock;
    try {
      if (this.maskReviewActive || ((this.structuralFile || this.diffusionSeedReady()) && !this.lesionMaskConfirmed)) {
        this.updateOutput('Review and accept the lesion mask before running reporting analysis.', { level: 'warning' });
        if (this.maskReviewActive) this.setViewerView('multiplanar');
        return;
      }
      if (!this.structuralFile) return await this.runFullPipeline(owner, { runToken });
      const source = getPipelineById('lnm-yeo-auto');
      const pipeline = { ...source, stages: source.stages.filter(stage => ['registration', 'parcel-overlap', 'fc-weighted-sum', 'threshold', 'kb-report'].includes(stage.module)) };
      this._perfStats = [];
      this._perfRunStart = this._now();
      await this._runPipelineWithStatus(pipeline, 0, 'Running reporting analysis…', { runToken });
    } finally {
      if (ownsLock) this._releasePipelineLock(runToken);
    }
  }

  showScanConfirmation(owner = this.owner('pipeline', 'mask')) {
    return runCurrent(owner, function* () {
      this.viewerLayerVisibility.lesion = true;
      if (this.confirmedNativeLesionFile && (this.nativeStructuralFile || this.structuralFile)) {
        yield this.renderConfirmedNativeLesionOverlay();
      } else if (this.lesionFile) {
        const base = this.networkMapBaseFile || this.structuralFile;
        if (base) {
          this.assertViewerStackSpaces([{ file: base }, { file: this.lesionFile }], 'Scan confirmation');
          yield this.loadViewerVolumeStack([
            { file: base, stage: 'structural', colormap: 'gray', visible: true },
            { file: this.lesionFile, stage: 'lesion', colormap: LESION_MASK_COLORMAP_ID, opacity: 0.5, visible: true }
          ], owner);
        } else {
          yield this.loadViewerBaseVolume(this.lesionFile, { stage: 'lesion', visible: true }, owner);
        }
      }
      for (const stage of ['segmentation', 'lesion']) this.viewerController?.setStageVisible?.(stage, true);
      this.setViewerView('multiplanar');
      this.centerCrosshairOnLesion();
      this.refreshViewerLayerControls();
    }.call(this));
  }

  runFullPipeline(owner = this.owner(), { runToken: inheritedRunToken = null } = {}) {
    const lock = this._acquirePipelineLock(inheritedRunToken);
    if (!lock) return Promise.resolve();
    const { runToken, ownsLock } = lock;
    return runCurrent(owner, function* () {
      try {
        yield this.ensureStructuralForDiffusion(owner, { runToken });
      } catch (err) {
        this.updateOutput(err.message);
        return;
      }
      const pipeline = this.selectedPipeline;
      if (!pipeline || !Array.isArray(pipeline.stages) || pipeline.stages.length === 0) {
        this.updateOutput('No pipeline selected.');
        return;
      }
      this.updateOutput(`=== Running ${pipeline.displayName} ===`);

      // Precondition gate based on the first stage's input expectation.
      const firstModule = pipeline.stages[0]?.module;
      if (firstModule === 'parcel-overlap') {
        // Manual-mask path — needs a lesion already aligned to the selected atlas.
        if (!this.lesionFile) {
          this.updateOutput('Drop an atlas-grid lesion mask first.');
          return;
        }
        const onAtlasGrid = yield this._lesionFileMatchesAtlasGrid();
        if (!onAtlasGrid) {
          const atlasOption = this.getAtlasOption();
          this.updateOutput(
            `Lesion mask is not on the ${atlasSpaceName(atlasOption)} grid. Use a pipeline ` +
            'that includes registration, or pre-register the mask externally.'
          );
          return;
        }
      } else if (firstModule === 'brain-extraction' || firstModule === 'inference-pipeline') {
        // Auto path — needs a structural T1.
        if (!this.structuralFile) {
          this.updateOutput('Drop a structural T1 first.');
          return;
        }
      }

      this._perfStats = [];
      this._perfRunStart = this._now();
      const status = yield this._runPipelineWithStatus(pipeline, 0, 'Running analysis…', { runToken });
      if (status === 'complete') this.logPipelineComplete();
    }.call(this), {
      stopWhenSuperseded: true,
      onSettled: ownsLock ? () => this._releasePipelineLock(runToken) : undefined,
    });
  }

  async _runPipelineWithStatus(pipeline, startIndex, text, { runToken = null } = {}) {
    const assertRun = this.pipelineTurn();
    const statusOwner = this.beginStatus(text, { runToken });
    let status;
    try {
      status = await this._runPipelineStages(pipeline, startIndex, assertRun);
    } catch (err) {
      if (this.isCurrent(assertRun) && this.ownsStatus(statusOwner)) this.failStatus(`Analysis failed: ${err.message}`);
      throw err;
    }
    // A replaced run left the status bar to `invalidatePipeline`, or to the run after it.
    if (!this.isCurrent(assertRun)) return 'stopped';
    if (!this.ownsStatus(statusOwner)) return status;
    if (status === 'complete') {
      this.endStatus('Complete');
      if (this.overlapResult) this.showResultsView();
    } else if (status === 'paused') this.endStatus('Review and confirm the lesion mask');
    else if (status === 'failed') this.failStatus(this._lastStageFailure || 'Analysis failed');
    else this.endStatus('Stopped');
    return status;
  }

  async _runPipelineStages(pipeline, startIndex = 0, assertRun = this.pipelineTurn()) {
    let stageIndex = -1;
    for (const stage of pipeline.stages) {
      stageIndex += 1;
      if (stageIndex < startIndex) continue;
      const stageStart = this._now();
      try {
        const result = await this._runStage(stage);
        if (!this.isCurrent(assertRun)) return 'stopped';
        if (result?.pausedForMaskReview) {
          this._pendingMaskResume = { pipeline, nextStageIndex: stageIndex + 1 };
          this.updateOutput('Pipeline paused for manual lesion-mask review.');
          return 'paused';
        }
        if (result?.stopPipeline || !this.isCurrent(assertRun)) {
          return 'stopped';
        }
      } catch (err) {
        if (this.superseded(err) || !this.isCurrent(assertRun)) return 'stopped';
        this.updateOutput(`Stage '${stage.id}' (${stage.module}) failed: ${err.message}`);
        this._lastStageFailure = `${stage.id} failed: ${err.message}`;
        return 'failed';
      }
      const elapsedMs = this._now() - stageStart;
      this._perfStats.push({ id: stage.id, module: stage.module, ms: elapsedMs });
      this.updateOutput(`[perf] ${stage.id} (${stage.module}): ${this._formatMs(elapsedMs)}`);
    }
    return 'complete';
  }

  logPipelineComplete() {
    const totalMs = this._now() - this._perfRunStart;
    this.updateOutput(
      `=== Pipeline complete in ${this._formatMs(totalMs)} ` +
      `(${this._perfStats.length} stage${this._perfStats.length === 1 ? '' : 's'}) ===`
    );
  }

  // Phase 19: monotonic clock; falls back to Date.now in non-browser
  // environments (the contract test imports the module under Node, so
  // performance.now is always defined there too — but we keep the guard
  // for older runtimes / shims).
  _now() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  _formatMs(ms) {
    if (ms < 1000) return `${ms.toFixed(0)} ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`;
    return `${(ms / 60_000).toFixed(2)} min`;
  }

  // Phase 15: stage dispatch. Maps a pipeline stage's `module` to the
  // existing orchestrator method. Unknown modules throw so a manifest
  // typo surfaces immediately rather than silently skipping.
  _runStage(stage, owner = this.owner('pipeline', 'mask')) {
    return runCurrent(owner, function* () {
      if (!stage || !stage.module) {
        throw new Error('_runStage: stage must declare a module');
      }
      switch (stage.module) {
        case 'brain-extraction':
          if (this.brainmaskFile) {
            this.updateOutput('Brain mask already present, skipping brain-extraction.');
            return;
          }
          return yield this.runBrainExtraction(owner);
        case 'prealign':
          // Phase 34: idempotent prealign. Skip if the structural is
          // already at the SynthMorph-required pose (160x160x192 1mm).
          // prealignToMni160() handles the dim probe + early return.
          return yield this.prealignToMni160({ skipIfAligned: true, assertCurrent: owner });
        case 'inference-pipeline':
          if (this.lesionMaskFile && this.lesionMaskConfirmed) {
            this.updateOutput('Confirmed lesion mask already present, skipping segmentation.');
            return;
          }
          return yield this.prepareLesionReview({ segment: !this.maskReviewActive && !this.autoLesionSeedFile }, owner);
        case 'registration':
          // The bridge (apply-warp + selected-atlas resample) is the natural
          // companion of the SynthMorph registration step. We chain them
          // here so a pipeline doesn't have to declare the bridge as a
          // separate stage.
          yield this.runRegistration();
          return yield this.applyRegistrationToLesion();
        case 'parcel-overlap':
          return yield this.runAtlasOverlap();
        case 'fc-weighted-sum':
          return yield this.runFcNetworkMap();
        case 'threshold':
          // Direct-overlap-only atlases have no connectivity map; leave the
          // user's overlap voxel cutoff untouched so table and CSV stay in sync.
          if (!this.getAtlasOption()?.connectomeAssetId) return;
          // applyNetworkThreshold is sync and reads UI controls. If the
          // stage carries `defaults`, push them into the controls before
          // computing so the selected pipeline's defaults are honoured when the
          // user hasn't touched the threshold UI.
          this._applyThresholdDefaults(stage.defaults);
          this.applyNetworkThreshold();
          return;
        case 'kb-report':
          return yield this.runKbReport();
        default:
          throw new Error(`_runStage: unknown module '${stage.module}'`);
      }
    }.call(this));
  }

  _applyThresholdDefaults(defaults) {
    if (!defaults || typeof defaults !== 'object') return;
    const valueEl = document.getElementById('networkThresholdValue');
    const symEl = document.getElementById('networkThresholdSymmetric');
    const minClEl = document.getElementById('networkThresholdMinCluster');
    this.configureTopPercentThresholdSlider();
    if (valueEl && typeof defaults.value === 'number') {
      // Slider stores the raw top-percent UI value (5 = strongest 5%).
      valueEl.value = String(defaults.value);
    }
    if (symEl && typeof defaults.symmetric === 'boolean') symEl.checked = defaults.symmetric;
    if (minClEl && typeof defaults.minClusterVoxels === 'number') {
      minClEl.value = String(normalizeMinClusterVoxels(defaults.minClusterVoxels));
    }
    this.updateThresholdValueLabel();
  }

  // Phase 21: clear all intermediate pipeline state so the user can start
  // a fresh run without reloading the page. Resets every result slot, the
  // viewer, and the threshold UI surface; preserves the structural file
  // (the user usually wants to re-run on the same input) unless `full`
  // is set.
  discardStaleResult(name) {
    this.updateOutput(`${name} discarded: the case or atlas changed while it was computed.`, { level: 'warning' });
    return { stopPipeline: true };
  }

  /** Forget the overlap, network map and threshold derived from the current lesion. */
  clearDerivedResults({ preserveMaskWarning = false } = {}) {
    this.cancelKbReport();
    this._resultsGeneration += 1;
    this.overlapResult = null;
    this.registrationFovCoverage = null;
    this.affectedNetworkResult = null;
    this.networkMapFile = null;
    this.networkMapData = null;
    this.networkMapDims = null;
    this.networkMapSpacing = null;
    this.networkMapAffine = null;
    this.networkMapBaseFile = null;
    this.networkMapLabelAtlas = null;
    this.thresholdedMaskFile = null;
    this.patientThresholdedMaskFile = null;
    this.cancelThresholdPreviewOverlay({ removeOverlay: true });
    for (const id of ['downloadOverlapCsv', 'downloadNetworkMapButton', 'downloadThresholdedNetworkMapButton', 'downloadReportButton']) {
      const el = document.getElementById(id);
      if (el) el.disabled = true;
    }
    const tbody = document.querySelector('#networkOverlapTable tbody');
    if (tbody) tbody.innerHTML = '';
    this.clearFunctionProfileTable('directFunctionProfileResults', 'directFunctionProfileTable');
    const summaryEl = document.getElementById('networkThresholdSummary');
    if (summaryEl) summaryEl.textContent = 'Run analysis first to enable thresholding.';
    this.clearAffectedNetworkTable();
    if (!preserveMaskWarning) this.showLesionMaskWarning(null);
    this.showAtlasCoverageNote(0, 0);
    this.kbReport = null;
    clearKbReport(document);
    this.refreshResultsView();
  }

  clearResults({ full = false } = {}) {
    this.cancelImports('mask');
    this._preparingMaskReview = null;
    if (full) this.cancelImports('structural', 'lesion');
    this.invalidatePipeline('the results were cleared');
    this.maskDrawingController?.close?.({ clearDrawing: true });
    document.getElementById('resultsSection').classList.add('collapsed');
    this.clearDerivedResults();
    this.brainmaskFile = null;
    this.nativeBrainmaskFile = null;
    this.lesionMaskFile = null;
    this.lesionMaskConfirmed = false;
    this.autoLesionSeedFile = null;
    this.deepIslesSeedFile = null;
    this.deepIslesSeedCompatibleWithNativeT1 = false;
    this.lesionSource = null;
    this.maskOrigin = null;
    this.nativeLesionSeedFile = null;
    this.confirmedNativeLesionFile = null;
    this.maskReviewActive = false;
    this.setMaskReview3DRenderEnabled(true);
    this._pendingMaskResume = null;
    this.patientAtlasFile = null;
    this.patientAtlasFovCoverage = null;
    this._patientAtlasProjectionId += 1;
    this.clearAtlasQcStatus(full ? 'Drag and drop files' : 'Results cleared.');
    this.registeredT1MniFile = null;
    this.displacementMagnitudeFile = null;
    this.registrationCheckerboardFile = null;
    this.hasRegistrationDisplacement = false;
    this._thresholdProjectionWarningShown = false;
    this.mniLesionFile = null;
    if (full) {
      this.patientBehavior?.reset();
      this.structuralFile = null;
      this.structuralCt = null;
      this.viewerBaseFile = null;
      this.nativeStructuralFile = null;
      this.nativeStructuralInfo = null;
      this.fixedMni160Info = null;
      this.prealignSamplingAffine = null;
      this.lesionFile = null;
    } else if (this.structuralCt && this.nativeStructuralFile && this.structuralFile !== this.nativeStructuralFile) {
      this.structuralFile = this.nativeStructuralFile;
      this.prealignSamplingAffine = null;
    }

    // Re-disable every download / threshold-output button so the UI matches
    // the cleared state.
    const buttonIds = [
      'downloadBrainMaskButton',
      'downloadLesionMaskButton',
      'downloadEditedLesionMaskButton',
      'checkAtlasAlignmentButton',
      'showSubjectAtlasButton',
      'downloadSubjectAtlasButton'
    ];
    for (const id of buttonIds) {
      const el = document.getElementById(id);
      if (el) el.disabled = true;
    }

    if (this.executor && typeof this.executor.clearResults === 'function') {
      this.executor.clearResults();
    }

    // What the viewer was still loading showed the cleared results: nothing
    // waits for it, and the input that stays is loaded again.
    this.resetViewerQueue();
    if (!full && this.structuralFile) {
      this.loadViewerBaseVolume(this.structuralFile, {
        stage: 'structural',
        visible: this.layerVisible('structural')
      })
        .catch(this.reportFailure('Viewer reload after reset failed', this.owner()));
    } else if (!full) {
      this.showRemainingInput();
    }
    this.refreshViewerLayerControls();
    this.refreshMaskDrawingControls();
    this.updateOutput(full ? 'All state cleared.' : 'Results cleared (structural retained).');
  }

  async _lesionFileMatchesYeoGrid() {
    return this._lesionFileMatchesAtlasGrid();
  }

  async _lesionFileMatchesAtlasGrid() {
    if (!this.lesionFile) return false;
    const owner = this.owner('pipeline', 'lesion');
    try {
      const buf = await this.lesionFile.arrayBuffer();
      const decoded = await decodeNiftiBuffer(buf);
      const atlas = await loadAtlasFromManifest(this.getAtlasOption().overlapAtlasAssetId);
      const lesionAffine = headerAffineOrNull(decoded.header);
      const atlasAffine = headerAffineOrNull(atlas.header);
      return dimsEqual(decoded.dims, atlas.dims) &&
        Boolean(lesionAffine && atlasAffine && affineNearlyEqual(lesionAffine, atlasAffine, 1e-3));
    } catch (err) {
      this.reportFailure('Could not inspect lesion file', owner)(err);
      return false;
    }
  }

  showYeoLabelCoverageNote(outside, total) {
    return this.showAtlasCoverageNote(outside, total);
  }

  formatFovCoverageNote(fovCoverage) {
    if (!fovCoverage || !(fovCoverage.unobservedVoxels > 0)) return '';
    const regions = (fovCoverage.clippedRegions || [])
      .slice(0, 4)
      .map(region => `${region.name} ${(region.unobservedFraction * 100).toFixed(1)}%`);
    const extraCount = Math.max(0, (fovCoverage.clippedRegions?.length || 0) - regions.length);
    const summary = regions.length
      ? ` (${regions.join(', ')}${extraCount > 0 ? `, +${extraCount} more` : ''})`
      : '';
    const unitSingular = fovCoverage.atlasId === 'arterial' ? 'territory' : 'region';
    return `Registration FOV limit (MNI160 grid): ${fovCoverage.unobservedVoxels.toLocaleString('en-US')} labeled atlas voxels fall outside the registration field of view and are unobserved${summary}; ROI covered % divides by the full ${unitSingular} volume.`;
  }

  formatFovCoverageStatus(fovCoverage) {
    if (!fovCoverage || !(fovCoverage.unobservedVoxels > 0)) return '';
    const count = fovCoverage.unobservedVoxels.toLocaleString('en-US');
    const regionCount = fovCoverage.clippedRegions?.length || 0;
    const isArterial = fovCoverage.atlasId === 'arterial';
    const unit = regionCount === 1
      ? (isArterial ? 'territory' : 'region')
      : (isArterial ? 'territories' : 'regions');
    const suffix = regionCount > 0 ? ` (${regionCount} ${unit})` : '';
    return `Atlas QC displayed: ${count} labeled voxels clipped outside MNI160 FOV${suffix}.`;
  }

  recordLesionMaskInspection(inspected, fileName = null) {
    if (!inspected?.warning) return;
    const message = fileName ? `${fileName}: ${inspected.warning}` : inspected.warning;
    this.updateOutput(message, { level: 'warning' });
    const note = inspected.probScale
      ? `thresholded >= ${inspected.appliedThreshold} (${inspected.probScale} map)`
      : !inspected.isBinary
        ? `thresholded >= ${inspected.appliedThreshold}`
        : null;
    this.showLesionMaskWarning(message, note);
  }

  showLesionMaskWarning(warning, thresholdNote = null) {
    this.lesionMaskWarning = warning || null;
    this.lesionMaskThresholdNote = thresholdNote || null;
    const el = document.getElementById('lesionMaskWarning');
    if (!el) return;
    if (warning) {
      el.textContent = warning;
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  }

  showAtlasCoverageNote(outside, total) {
    const el = document.getElementById('outsideAtlasWarning');
    if (!el) return;
    const atlasOption = this.overlapResult?.atlasOption || this.getAtlasOption();
    const parts = [];
    if (outside > 0 && total > 0) {
      const assigned = total - outside;
      parts.push(
        atlasOption?.id === 'arterial'
          ? `${assigned} of ${total} lesion voxels fall inside ${atlasSpaceName(atlasOption)}; ${outside} are outside labeled arterial territory.`
          : `${assigned} of ${total} lesion voxels are assigned to ${atlasSpaceName(atlasOption)} labels; ${outside} are unlabeled by this atlas.`
      );
    }
    const fov = this.registrationFovCoverage?.atlasId === atlasOption?.id ? this.registrationFovCoverage : null;
    const fovNote = this.formatFovCoverageNote(fov);
    if (fovNote) parts.push(fovNote);
    if (parts.length > 0) {
      el.textContent = parts.join(' ');
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  }

  exportCsv() {
    if (!this.overlapResult) return;
    const csv = serializeOverlapCsv(this.getDisplayOverlapSummary(), {
      networkSizes: this.overlapResult.networkSizes
    });
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'lnm-overlap.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  updateOutput(message, options = {}) {
    this.technicalConsole.log(message, {
      level: this.logLevelForMessage(message, options),
      source: options.source || 'app'
    });
  }

  logLevelForMessage(message, options = {}) {
    if (options.level) return options.level;
    const text = String(message || '');
    if (/\b(failed|failure|error|cannot|could not|rejected|mismatch|does not match)\b/i.test(text)) {
      return 'error';
    }
    if (/\b(warning|unavailable|cancelled|aborted)\b/i.test(text)) {
      return 'warning';
    }
    return 'info';
  }

  updateViewerInfo(data) {
    const primary = document.getElementById('viewerInfoPrimary');
    if (primary) primary.textContent = data?.string || '';
    const label = document.getElementById('viewerInfoLabel');
    if (label) label.textContent = '';
  }
}

const app = new LesionNetworkMappingApp();
if (typeof window !== 'undefined') window.app = app;
document.addEventListener('DOMContentLoaded', () => app.init());
