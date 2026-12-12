import { createGpuSession, planGpuGraph } from '@neurodesk/runtime-support/gpu-unet';
import { createStreamedSession } from '@neurodesk/runtime-support/streamed-onnx';

export const GPU_IMPLEMENTATION = 'lst-ai-blocked-fp32-v1';
export const WASM_IMPLEMENTATION = 'lst-ai-streamed-fp32-v1';

export async function runModelInBrowser({
  bytes,
  graph,
  inputData,
  dims,
  backend = 'auto',
  ort,
  onProgress = () => {},
  onLog = () => {},
}) {
  const tryGpu = backend === 'auto' || backend === 'webgpu';
  if (tryGpu && typeof navigator !== 'undefined' && navigator.gpu) {
    let session = null;
    try {
      session = await createGpuSession(bytes, dims, {
        graph,
        inputChannels: 2,
        outputChannels: 1,
        label: 'LST-AI',
        bufferLimitHelp: 'Continuing on CPU.',
      });
      const feeds = {
        [graph.input]: {
          type: 'float32',
          dims: [1, 2, ...dims],
          getData: async () => inputData,
        },
      };
      const outputs = await session.run(feeds);
      const output = outputs[graph.output];
      const copied = new Float32Array(await output.getData());
      output.dispose?.();
      return { data: copied, backend: 'webgpu' };
    } catch (error) {
      if (backend === 'webgpu') throw error;
      onLog(`WebGPU unavailable or failed (${error.message}); continuing on CPU`);
    } finally {
      await session?.release();
    }
  }

  // Streamed CPU/WASM fallback (keeps peak WASM heap well inside 4 GB at 192^3)
  const plan = planGpuGraph(dims, graph, { inputChannels: 2, outputChannels: 1, label: 'LST-AI' });
  const session = await createStreamedSession(bytes, dims, ort, {
    model: graph,
    nodes: plan.nodes,
    implementation: WASM_IMPLEMENTATION,
    inputChannels: 2,
    outputChannels: 1,
    onProgress: (step, total) => onProgress(step / total),
  });
  try {
    const feeds = {
      [graph.input]: {
        type: 'float32',
        dims: [1, 2, ...dims],
        getData: async () => inputData,
      },
    };
    const outputs = await session.run(feeds);
    const output = outputs[graph.output];
    const copied = new Float32Array(await output.getData());
    output.dispose?.();
    return { data: copied, backend: 'wasm' };
  } finally {
    await session.release();
  }
}
