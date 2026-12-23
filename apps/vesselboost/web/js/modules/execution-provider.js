const SOFTWARE_ADAPTER_RE =
  /swiftshader|llvmpipe|lavapipe|softpipe|software|basic render|microsoft basic|\bwarp\b|\bcpu\b/i;

export function isSoftwareWebGpuAdapter(adapter) {
  if (!adapter) return false;
  const info = adapter.info || {};
  if (adapter.isFallbackAdapter || info.isFallbackAdapter) return true;
  return [info.vendor, info.architecture, info.device, info.description].some(
    (field) => typeof field === 'string' && SOFTWARE_ADAPTER_RE.test(field)
  );
}

export async function probeHardwareWebGpu(gpu = globalThis.navigator?.gpu) {
  if (!gpu || typeof gpu.requestAdapter !== 'function') {
    return { available: false, reason: 'WebGPU API unavailable' };
  }
  try {
    const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) {
      return { available: false, reason: 'no WebGPU adapter available' };
    }
    if (isSoftwareWebGpuAdapter(adapter)) {
      return { available: false, reason: 'only a software WebGPU adapter is available' };
    }
    return { available: true, adapter };
  } catch (error) {
    return {
      available: false,
      reason: error?.message || 'WebGPU adapter probe failed',
    };
  }
}

export function selectExecutionProviders(configuredProviders = ['webgpu', 'wasm'], webgpuAvailable = false) {
  const providers = Array.isArray(configuredProviders) && configuredProviders.length
    ? configuredProviders
    : ['wasm'];
  if (!webgpuAvailable) {
    const cpuProviders = providers.filter((provider) => provider !== 'webgpu');
    return cpuProviders.length ? cpuProviders : ['wasm'];
  }
  return providers.includes('wasm') ? [...providers] : [...providers, 'wasm'];
}

export function createAdaptiveOrt(ort, {
  webgpuAvailable = false,
  onProviderSelected = null,
  onFallback = null,
} = {}) {
  return {
    Tensor: ort.Tensor,
    InferenceSession: {
      async create(bytes, options = {}) {
        const requested = selectExecutionProviders(options.executionProviders, webgpuAvailable);
        const tryWebGpu = webgpuAvailable && requested.includes('webgpu');
        const wasmOptions = { ...options, executionProviders: ['wasm'] };

        let activeProvider = tryWebGpu ? 'webgpu' : 'wasm';
        let innerSession;
        if (tryWebGpu) {
          try {
            innerSession = await ort.InferenceSession.create(bytes, {
              ...options,
              executionProviders: requested,
            });
          } catch (error) {
            onFallback?.(error, 'create');
            activeProvider = 'wasm';
            innerSession = await ort.InferenceSession.create(bytes, wasmOptions);
          }
        } else {
          innerSession = await ort.InferenceSession.create(bytes, wasmOptions);
        }

        onProviderSelected?.(activeProvider);
        let modelBytes = bytes;
        return {
          get inputNames() { return innerSession.inputNames; },
          get outputNames() { return innerSession.outputNames; },
          async run(inputs) {
            try {
              return await innerSession.run(inputs);
            } catch (error) {
              if (activeProvider !== 'webgpu' || !modelBytes) throw error;
              onFallback?.(error, 'run');
              await innerSession.release?.().catch(() => {});
              activeProvider = 'wasm';
              innerSession = await ort.InferenceSession.create(modelBytes, wasmOptions);
              onProviderSelected?.('wasm');
              return innerSession.run(inputs);
            }
          },
          async release() {
            modelBytes = null;
            return innerSession.release?.();
          },
        };
      },
    },
  };
}
