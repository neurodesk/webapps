import { PipelineExecutor } from '@neurodesk/webapp-components/inference';
import { StepPipelineState } from '@neurodesk/webapp-components/pipeline';
import { VERSION } from '../app/config.js';
import {
  analysisVolumeSpace,
  getSpatialMetadata,
  readNiftiSpatialMetadata,
  spatialGridId,
  tagSpatialFile,
  VOLUME_SPACES,
} from '../modules/spatial-file.js';

export const VESSELBOOST_GRAPH_DEPENDENCIES = Object.freeze({
  load: [],
  downsample: ['load'],
  n4: ['downsample'],
  denoise: ['n4'],
  inference: ['denoise'],
  bet: ['n4', 'inference'],
});

export class VesselBoostPipeline extends PipelineExecutor {
  constructor(options = {}) {
    super({
      ...options,
      workerUrl: `js/inference-worker.js?v=${VERSION}`,
      workerType: 'module',
      version: VERSION,
      steps: ['load', 'downsample', 'n4', 'denoise', 'inference', 'bet'],
      hiddenArtifacts: {
        n4State: { preN4Data: null },
        betState: { brainMask: null, preBETMask: null },
        denoiseState: { preDenoiseData: null },
        segmentationState: { segLabelsRAS: null, segMinComponentSize: 10 },
      },
    });
    this.graph = new StepPipelineState({
      dependencies: VESSELBOOST_GRAPH_DEPENDENCIES,
    });
    this.currentStepParams = {};
    this.sourceSpatial = null;
    this.sourceFile = null;
    this.brainMaskOverlayFile = null;
    this.executionProvider = 'wasm';
    this.stepExecutionProviders = {};
    this._workerHasDownsample = false;
    this._workerPristine = true;
    this._stepWaiters = new Map();
    this.checkpointExtension = {
      captureHost: () => ({
        graph: this.graph.snapshot(),
        currentStepParams: clone(this.currentStepParams),
        sourceSpatial: clone(this.sourceSpatial),
        workerHasDownsample: this._workerHasDownsample,
        workerPristine: this._workerPristine,
        executionProvider: this.executionProvider,
        stepExecutionProviders: clone(this.stepExecutionProviders),
      }),
      extendRestoreRequest: async ({ results }) => ({
        downsampleResultData: results.downsample?.file ? await results.downsample.file.arrayBuffer() : null,
        n4ResultData: results.n4?.file ? await results.n4.file.arrayBuffer() : null,
        denoiseResultData: results.nlm?.file ? await results.nlm.file.arrayBuffer() : null,
      }),
      restoreHost: snapshot => {
        this.graph.restore(snapshot.graph);
        this.currentStepParams = clone(snapshot.currentStepParams || {});
        this.sourceSpatial = clone(snapshot.sourceSpatial || null);
        this._workerHasDownsample = Boolean(snapshot.workerHasDownsample || this.results.downsample?.file);
        this._workerPristine = snapshot.workerPristine ?? false;
        this.executionProvider = snapshot.executionProvider || 'wasm';
        this.stepExecutionProviders = clone(snapshot.stepExecutionProviders || {});
      },
    };
  }

  getPipelineGraph() { return this.graph; }
  hasWorkerDownsample() { return this._workerHasDownsample; }
  getExecutionProvider(step = 'inference') {
    return this.stepExecutionProviders[step] || (step === 'inference' ? this.executionProvider : 'wasm');
  }

  waitForStep(step) {
    return new Promise((resolve, reject) => {
      const list = this._stepWaiters.get(step) || [];
      list.push({ resolve, reject });
      this._stepWaiters.set(step, list);
    });
  }

  _resolveStepWaiters(step) {
    const list = this._stepWaiters.get(step);
    if (!list?.length) return;
    this._stepWaiters.delete(step);
    for (const { resolve } of list) resolve(step);
  }

  _rejectAllStepWaiters(error) {
    for (const list of this._stepWaiters.values()) {
      for (const { reject } of list) reject(error);
    }
    this._stepWaiters.clear();
  }

  async loadVolume(inputData) {
    this._workerHasDownsample = false;
    this._workerPristine = true;
    this.stepExecutionProviders = {};
    this.executionProvider = 'wasm';
    this.graph.setNodeRunning('load', { params: {} });
    return super.loadVolume(inputData);
  }

  downsample(factor) {
    const needsFreshInput = !this._workerPristine || this._workerHasDownsample;
    this.invalidateFromStep('downsample', { includeSelf: true });
    this.currentStepParams.downsample = { factor };
    this.graph.setNodeRunning('downsample', { params: this.currentStepParams.downsample });
    const inputData = needsFreshInput ? this.inputVolumeBuffer?.slice(0) : null;
    this._workerHasDownsample = true;
    this._workerPristine = false;
    return this.executeCommand(inputData ? 'downsample-from-input' : 'downsample',
      inputData ? { inputData, factor } : { factor },
      { step: 'downsample', checkpoint: false });
  }

  skipDownsample() {
    const needsFreshInput = !this._workerPristine || this._workerHasDownsample;
    this.invalidateFromStep('downsample', { includeSelf: true });
    this.currentStepParams.downsample = { skipped: true };
    this.graph.markNodeSkipped('downsample', this.currentStepParams.downsample);
    this._workerHasDownsample = false;
    this._workerPristine = true;
    const inputData = needsFreshInput ? this.inputVolumeBuffer?.slice(0) : null;
    return this.executeCommand('skip-downsample', inputData ? { inputData } : {}, {
      step: 'downsample', checkpoint: false, skipped: true,
    });
  }

  runN4() { return this.runGraphStep('n4', 'run-n4', {}, { skipped: false }); }
  skipN4() { return this.skipGraphStep('n4', 'skip-n4'); }

  runBET(fractionalIntensity, method = 'bet', modelBaseUrl) {
    return this.runGraphStep('bet', 'run-bet', { fractionalIntensity, method, modelBaseUrl });
  }

  skipBET() { return this.skipGraphStep('bet', 'skip-bet'); }
  applyBrainMask() { return this.executeCommand('apply-brain-mask', {}, { checkpoint: false }); }
  dilateBrainMask(iterations = 1) { return this.executeCommand('dilate-brain-mask', { iterations }, { checkpoint: false }); }
  erodeBrainMask(iterations = 1) { return this.executeCommand('erode-brain-mask', { iterations }, { checkpoint: false }); }
  runDenoise(method) { return this.runGraphStep('denoise', 'run-denoise', { method }); }
  skipDenoise() { return this.skipGraphStep('denoise', 'skip-denoise'); }
  runInference(settings) { return this.runGraphStep('inference', 'run-inference', settings); }

  runGraphStep(step, request, data, params = data) {
    this.invalidateFromStep(step, { includeSelf: true });
    this.currentStepParams[step] = clone(params);
    this._workerPristine = false;
    this.graph.setNodeRunning(step, { params: this.currentStepParams[step] });
    return this.executeCommand(request, data, { step });
  }

  skipGraphStep(step, request) {
    this.invalidateFromStep(step, { includeSelf: true });
    this.currentStepParams[step] = { skipped: true };
    this.graph.markNodeSkipped(step, this.currentStepParams[step]);
    return this.executeCommand(request, {}, { step, checkpoint: false, skipped: true });
  }

  async resetWorkerState() {
    this._rejectAllStepWaiters(new DOMException('Reset', 'AbortError'));
    this._workerHasDownsample = false;
    this._workerPristine = true;
    this.executionProvider = 'wasm';
    this.stepExecutionProviders = {};
    await super.resetWorkerState();
    this.graph.reset();
    this.currentStepParams = {};
    this.sourceSpatial = null;
    this.sourceFile = null;
    this.brainMaskOverlayFile = null;
  }

  cancel() {
    this._rejectAllStepWaiters(new DOMException('Cancelled', 'AbortError'));
    super.cancel();
  }

  handleError(message, options) {
    const error = Object.assign(new Error(message || 'Worker failed'), { reportedByWorker: true });
    for (const [step, status] of Object.entries(this.stepStatus)) {
      if (status === 'running') {
        this.stepStatus[step] = 'failed';
      }
    }
    this._rejectAllStepWaiters(error);
    super.handleError(message, options);
  }

  invalidateFromStep(step, { includeSelf = false } = {}) {
    const invalidated = this.graph.invalidateFrom(step, { includeSelf });
    for (const stage of invalidated.stages) delete this.results[stage];
    if (invalidated.stages.includes('brainmask')) this.brainMaskOverlayFile = null;
    this.stageOrder = this.stageOrder.filter(stage => !invalidated.stages.includes(stage));
    for (const node of invalidated.nodes) {
      if (this.stepStatus[node] !== undefined && node !== 'load') this.stepStatus[node] = 'pending';
    }
    return invalidated;
  }

  outputFileName(suffix) {
    const raw = this.sourceFile?.name;
    let stem = raw
      ? raw.replace(/\.(?:nii\.gz|nii|mgz|mgh|nrrd|nhdr|mhd|mha)$/i, '').replace(/[^\p{L}\p{N}._-]+/gu, '_')
      : '';
    let start = 0;
    let end = stem.length;
    while (start < end && stem[start] === '_') start++;
    while (end > start && stem[end - 1] === '_') end--;
    stem = stem.slice(start, end);
    return stem ? `${stem}_${suffix}` : suffix;
  }

  handleStageData(data) {
    if (!this.stageOrder.includes(data.stage)) this.stageOrder.push(data.stage);
    const file = new File([data.niftiData], this.outputFileName(`${data.stage}.nii`), { type: 'application/octet-stream' });
    const spatial = this.tagStageFile(file, data.stage, data.niftiData);
    this.results[data.stage] = { file, description: data.description, kind: 'nifti', spatial, raw: data, editable: data.stage === 'segmentation' };
    const nodeId = this.graph.getNodeForStage(data.stage);
    this.graph.recordArtifact(nodeId, { stage: data.stage, role: data.stage, file, description: data.description, spatial });
    if (data.stage === 'segmentation') {
      this.stepStatus.inference = 'complete';
      this.graph.markNodeComplete('inference', { mode: 'run', params: this.currentStepParams.inference || {} });
    }
    Promise.resolve(this.onStageData(data, this.results[data.stage])).catch(error => {
      this.updateOutput(`Error displaying ${data.stage}: ${error.message}`);
    });
  }

  handleStepComplete(step) {
    if (this.graph.nodes?.has(step)) {
      this.graph.markNodeComplete(step, {
        mode: this.stepStatus[step] === 'skipped' ? 'skip' : 'run',
        params: this.currentStepParams[step] || {},
      });
    }
    super.handleStepComplete(step);
    Promise.resolve().then(() => this._resolveStepWaiters(step));
  }

  handleMessage(message) {
    if (message.type === 'brain-mask-overlay') {
      this.handleBrainMaskOverlay(message);
      return;
    }
    if (message.type === 'execution-provider') {
      const provider = message.provider || 'wasm';
      const activeStep = Object.entries(this.stepStatus).find(([, status]) => status === 'running')?.[0] || 'inference';
      this.stepExecutionProviders[activeStep] = provider;
      if (activeStep === 'inference') {
        this.executionProvider = provider;
      }
      return;
    }
    super.handleMessage(message);
  }

  handleBrainMaskOverlay(data) {
    const file = new File([data.niftiData], this.outputFileName('brain-mask.nii'), { type: 'application/octet-stream' });
    this.brainMaskOverlayFile = file;
    const spatial = this.tagStageFile(file, 'brainmask', data.niftiData);
    if (!this.stageOrder.includes('brainmask')) this.stageOrder.push('brainmask');
    this.results.brainmask = { file, description: 'Brain mask', kind: 'nifti', spatial, raw: data, editable: true };
    this.graph.recordArtifact('bet', { stage: 'brainmask', role: 'brainmask', file, description: 'Brain mask overlay', spatial });
    this.onBrainMaskOverlay?.(file);
  }

  setSourceFile(file, inputData) {
    this.sourceFile = file || null;
    const spatial = readNiftiSpatialMetadata(inputData);
    this.sourceSpatial = spatial;
    tagSpatialFile(file, {
      space: spatial ? VOLUME_SPACES.SOURCE_NATIVE : undefined,
      role: 'source', sourceStage: 'input', dims: spatial?.dims, affine: spatial?.affine,
    });
    this.graph.loadSource({
      file,
      digest: this.bufferDigest(inputData),
      spatial: { space: spatial ? VOLUME_SPACES.SOURCE_NATIVE : undefined, dims: spatial?.dims, affine: spatial?.affine },
    });
  }

  // The editor draws on the result's own grid, but NiiVue rewrites a qform-only header with an sform, which readNiftiSpatialMetadata would read as another grid.
  replaceWithEdit(stage, file, original) {
    const result = this.results[stage];
    tagSpatialFile(file, getSpatialMetadata(result.file));
    this.results[stage] = { ...result, file, original: result.original ?? original, edited: true };
    return this.results[stage];
  }

  tagStageFile(file, stage, niftiData) {
    const spatial = readNiftiSpatialMetadata(niftiData);
    const gridId = spatialGridId(spatial || {});
    const sameAsSource = sameSpatial(spatial, this.sourceSpatial);
    const metadata = {
      space: stage === 'input' || sameAsSource ? VOLUME_SPACES.SOURCE_NATIVE : analysisVolumeSpace(gridId),
      role: stage, sourceStage: stage, dims: spatial?.dims, affine: spatial?.affine,
    };
    tagSpatialFile(file, metadata);
    return metadata;
  }

  bufferDigest(buffer) {
    if (!(buffer instanceof ArrayBuffer)) return `source:${Date.now()}`;
    const bytes = new Uint8Array(buffer);
    let hash = 0;
    const stride = Math.max(1, Math.floor(bytes.length / 4096));
    for (let index = 0; index < bytes.length; index += stride) hash = ((hash << 5) - hash + bytes[index]) | 0;
    hash = ((hash << 5) - hash + bytes.length) | 0;
    return Math.abs(hash).toString(36);
  }
}

function sameSpatial(left, right) {
  if (!left?.dims || !right?.dims) return false;
  if (left.dims.length !== right.dims.length || left.dims.some((value, index) => Number(value) !== Number(right.dims[index]))) return false;
  if (!left.affine || !right.affine) return true;
  for (let row = 0; row < 4; row++) {
    for (let column = 0; column < 4; column++) {
      if (Math.abs(Number(left.affine[row]?.[column]) - Number(right.affine[row]?.[column])) > 1e-3) return false;
    }
  }
  return true;
}

function clone(value) {
  if (value == null || typeof value !== 'object') return value;
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (ArrayBuffer.isView(value)) return new value.constructor(value);
  if (Array.isArray(value)) return value.map(clone);
  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, clone(nested)]));
}
