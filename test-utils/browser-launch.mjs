import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

/** True when the current module is being executed directly as a CLI entrypoint. */
export function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

export const SWIFTSHADER_WEBGL_ARGS = Object.freeze([
  '--enable-webgl',
  '--use-gl=angle',
  '--use-angle=swiftshader',
]);

const LINUX_SWIFTSHADER_WEBGPU_ARGS = Object.freeze([
  '--enable-unsafe-webgpu',
  '--use-angle=swiftshader',
  '--use-vulkan=swiftshader',
  '--disable-vulkan-surface',
]);

/**
 * Chromium CLI flags for headless SwiftShader WebGPU on Linux, merged with any
 * extra `--enable-features` entries (for example `['WebMCPTesting']`).
 */
export function webgpuArgs({ features = [], platform = process.platform } = {}) {
  const enabledFeatures = [...(platform === 'linux' ? ['Vulkan'] : []), ...features];
  return [
    ...(platform === 'linux' ? LINUX_SWIFTSHADER_WEBGPU_ARGS : []),
    ...(enabledFeatures.length ? [`--enable-features=${enabledFeatures.join(',')}`] : []),
  ];
}

/**
 * Assemble Playwright Chromium launch options with optional SwiftShader WebGL
 * or WebGPU flags, custom args, and `PW_EXECUTABLE_PATH` forwarding.
 */
export function chromiumLaunchOptions({
  webgl = false,
  webgpu = false,
  features = [],
  args = [],
  headless = true,
  ...rest
} = {}) {
  const mergedArgs = [...new Set([
    ...(webgl ? SWIFTSHADER_WEBGL_ARGS : []),
    ...(webgpu ? webgpuArgs({ features }) : features.length ? [`--enable-features=${features.join(',')}`] : []),
    ...args,
  ])];
  return {
    headless,
    ...(process.env.PW_EXECUTABLE_PATH ? { executablePath: process.env.PW_EXECUTABLE_PATH } : {}),
    ...rest,
    ...(mergedArgs.length ? { args: mergedArgs } : {}),
  };
}

/** Launch headless Chromium using shared defaults and `PW_EXECUTABLE_PATH`. */
export function launchChromium(options = {}) {
  return chromium.launch(chromiumLaunchOptions(options));
}
