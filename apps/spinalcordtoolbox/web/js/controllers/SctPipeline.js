import { PipelineExecutor } from '@neurodesk/webapp-components/inference';
import { StepPipelineState } from '@neurodesk/webapp-components/pipeline';
import { VERSION } from '../app/config.js';

const VOLUME_EXT_RE = /\.(?:nii\.gz|nii|mgz|mgh|nrrd|nhdr|mhd|mha)$/i;

function trimUnderscores(value) {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '_') start++;
  while (end > start && value[end - 1] === '_') end--;
  return value.slice(start, end);
}

export function stageFileName(stage, taskId, sourceName) {
  const base = `${taskId || 'spinalcord'}_${stage}.nii`;
  const stem = sourceName
    ? trimUnderscores(String(sourceName).replace(VOLUME_EXT_RE, '').replace(/[^\p{L}\p{N}._-]+/gu, '_'))
    : '';
  return stem ? `${stem}_${base}` : base;
}

export class SctPipeline extends PipelineExecutor {
  constructor(options = {}) {
    const getSourceName = typeof options.getSourceName === 'function' ? options.getSourceName : () => null;
    super({
      ...options,
      workerUrl: `js/inference-worker.js?v=${VERSION}`,
      workerType: 'module',
      version: VERSION,
      steps: ['load', 'inference'],
      currentTaskId: 'spinalcord',
      readyMessage: 'ONNX Runtime ready',
      hiddenArtifacts: { segmentationState: { segLabelsRAS: null, segMinComponentSize: 10 } },
      resultFileName: (stage, data) => stageFileName(stage, data.taskId, getSourceName()),
    });
    this.graph = new StepPipelineState({
      nodeOrder: ['load', 'inference'],
      stageToNode: { input: 'load', segmentation: 'inference' },
      nodeToStages: { load: ['input'], inference: ['segmentation'] },
      dependencies: { load: [], inference: ['load'] },
    });
  }

  getPipelineGraph() { return this.graph; }

  handleStepComplete(step) {
    if (this.graph.nodes.has(step)) this.graph.markNodeComplete(step);
    super.handleStepComplete(step);
  }

  runInference(settings) {
    this.lastRunSettings = structuredClone(settings);
    return this.executeCommand('run-inference', settings, {
      step: 'inference',
      taskId: settings?.taskId || 'spinalcord',
    });
  }
}
