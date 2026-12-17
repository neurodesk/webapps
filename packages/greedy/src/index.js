const bytes = (value) => value instanceof Uint8Array ? value : new Uint8Array(value);

export async function loadGreedy(moduleUrl, threads = Math.min(8, navigator.hardwareConcurrency || 1)) {
  if (!self.crossOriginIsolated || typeof SharedArrayBuffer === "undefined") {
    throw new Error("Greedy needs cross-origin isolation for threaded WebAssembly.");
  }
  if (!Number.isInteger(threads) || threads < 1) throw new Error("Greedy thread count must be a positive integer.");
  const api = await import(/* @vite-ignore */ moduleUrl);
  await api.default();
  await api.initThreadPool(threads);
  return api;
}

// The apps start the affine from aligned image centres (Greedy's `-ia-image-centers`),
// as they always have; the command line defaults to Greedy's identity start.
export function registerGreedy({ api, fixed, moving, mode = "affine", iterations = "100x50x10", onProgress = () => {} }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  if (!new Set(["affine", "deformable"]).has(mode)) throw new Error("Registration mode must be affine or deformable.");
  onProgress("Running affine NMI registration");
  const fixedBytes = bytes(fixed);
  const movingBytes = bytes(moving);
  const matrix = api.register_affine_wasm(fixedBytes, movingBytes, "NMI", iterations, true);
  if (mode === "affine") {
    onProgress("Reslicing the moving image");
    return { image: api.reslice_affine(fixedBytes, movingBytes, matrix), matrix, warp: null };
  }
  onProgress("Affine complete; running deformable NMI registration");
  const warp = api.register_nmi_svf_wasm(fixedBytes, movingBytes, matrix, iterations);
  onProgress("Reslicing the moving image");
  return { image: api.reslice_warp_affine(fixedBytes, movingBytes, warp, matrix), matrix, warp };
}

// `initial`, the text of a Greedy `-ia` matrix, replaces the image-centre start.
// `metric` accepts `"NMI"` (default), `"SSD"`, or `"NCC RxRxR"` (e.g. `"NCC 4x4x4"`).
export function registerAffineGreedy({ api, fixed, moving, mask = null, metric = "NMI", iterations = "100x50x10", initial = null }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  if (initial !== null || mask !== null || metric !== "NMI") {
    return api.register_affine_masked_wasm(
      bytes(fixed),
      bytes(moving),
      mask === null ? null : bytes(mask),
      metric,
      iterations,
      initial === null,
      initial,
    );
  }
  return api.register_affine_wasm(bytes(fixed), bytes(moving), "NMI", iterations, true);
}

// A rigid (6 DOF) registration from the identity, so from the scanner alignment, or from
// `initial`, the text of a Greedy `-ia` matrix.
export function registerRigidGreedy({ api, fixed, moving, mask = null, metric = "NMI", iterations = "100x50x10", initial = null }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  return api.register_rigid_masked_wasm(
    bytes(fixed),
    bytes(moving),
    mask === null ? null : bytes(mask),
    metric,
    iterations,
    false,
    initial,
  );
}

// `greedy -sv -m METRIC [-gm MASK] -it MATRIX`: the stationary-velocity warp (raw .nii, physical
// LPS displacement on the fixed grid) that acts before `matrix`, Greedy's RAS text mapping fixed
// points to moving points. `mask`, raw .nii bytes on the fixed grid, limits where the metric counts.
export function registerSvfGreedy({ api, fixed, moving, matrix, mask = null, metric = "NCC 2x2x2", iterations = "100x50x0" }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  return api.register_svf_masked_wasm(bytes(fixed), bytes(moving), mask === null ? null : bytes(mask), matrix, metric, iterations);
}

function formatInterpolation(interpolation) {
  if (typeof interpolation === "string") {
    const trimmed = interpolation.trim();
    const parts = trimmed.split(/\s+/);
    const kind = parts[0]?.toLowerCase();
    if (kind === "linear" && parts.length === 1) return "LINEAR";
    if ((kind === "nearest" || kind === "nn") && parts.length === 1) return "NN";
    if (kind === "bspline" && parts.length <= 2) {
      const order = parts.length === 2 ? Number(parts[1]) : 3;
      if (Number.isInteger(order) && order >= 0 && order <= 5) return `BSPLINE ${order}`;
    }
    if (kind === "gaussian" && (parts.length === 2 || parts.length === 3)) {
      const sigma = Number(parts[1]);
      const alpha = parts.length === 3 ? Number(parts[2]) : 1.0;
      if (Number.isFinite(sigma) && sigma > 0 && Number.isFinite(alpha) && alpha > 0) {
        return `GAUSSIAN ${sigma} ${alpha}`;
      }
    }
    throw new Error("Invalid resampling settings.");
  }
  if (interpolation && typeof interpolation === "object") {
    const type = String(interpolation.type ?? "").toLowerCase();
    if (type === "linear") return "LINEAR";
    if (type === "nearest" || type === "nn") return "NN";
    if (type === "bspline") {
      const order = interpolation.order ?? 3;
      if (!Number.isInteger(order) || order < 0 || order > 5) throw new Error("Invalid resampling settings.");
      return `BSPLINE ${order}`;
    }
    if (type === "gaussian") {
      const sigma = interpolation.sigma;
      const alpha = interpolation.alpha ?? 1.0;
      if (!Number.isFinite(sigma) || sigma <= 0 || !Number.isFinite(alpha) || alpha <= 0) {
        throw new Error("Invalid resampling settings.");
      }
      return `GAUSSIAN ${sigma} ${alpha}`;
    }
  }
  throw new Error("Invalid resampling settings.");
}

export function registerMultichannelAffineGreedy({
  api,
  channels,
  dof = 12,
  fixedMask = null,
  movingMask = null,
  metric = "NCC 4x4x4",
  iterations = "100x50x10",
  imageCenters = false,
  initial = null,
}) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  if (!Array.isArray(channels) || channels.length === 0) throw new Error("At least one registration channel is required.");
  const session = new api.RegistrationChannels();
  try {
    for (const channel of channels) {
      session.add_channel(channel.weight ?? 1.0, bytes(channel.fixed), bytes(channel.moving));
    }
    if (fixedMask !== null) session.set_fixed_mask(bytes(fixedMask));
    if (movingMask !== null) session.set_moving_mask(bytes(movingMask));
    return session.register_affine(dof, metric, iterations, imageCenters, initial);
  } finally {
    session.free();
  }
}

function registerMultichannelDeformableGreedy(method, {
  api,
  channels,
  fixedMask = null,
  movingMask = null,
  matrix = null,
  metric = "NCC 4x4x4",
  iterations = "100x50x10",
  warpPrecision = 0.1,
  restrictDeformation = null,
}) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  if (!Array.isArray(channels) || channels.length === 0) throw new Error("At least one registration channel is required.");
  if (restrictDeformation !== null) {
    const weights = (Array.isArray(restrictDeformation) || ArrayBuffer.isView(restrictDeformation)) ? [...restrictDeformation] : null;
    if (!weights || weights.length !== 3 || weights.some((w) => !Number.isFinite(w) || w < 0 || !Number.isFinite(Math.fround(w))) || weights.every((w) => Math.fround(w) === 0)) {
      throw new Error("restrictDeformation takes three finite, non-negative weights that are not all zero.");
    }
  }
  const session = new api.RegistrationChannels();
  try {
    for (const channel of channels) {
      session.add_channel(channel.weight ?? 1.0, bytes(channel.fixed), bytes(channel.moving));
    }
    if (fixedMask !== null) session.set_fixed_mask(bytes(fixedMask));
    if (movingMask !== null) session.set_moving_mask(bytes(movingMask));
    // ANTs' --restrict-deformation: weights on the fixed grid's i, j, k axes.
    if (restrictDeformation !== null) session.set_restrict_deformation(Float64Array.from(restrictDeformation));
    const result = session[method](metric, iterations, matrix, warpPrecision);
    try {
      return { warp: result.forward, inverseWarp: result.inverse };
    } finally {
      result.free();
    }
  } finally {
    session.free();
  }
}

export function registerMultichannelSvfGreedy(options) {
  return registerMultichannelDeformableGreedy("register_svf", options);
}

export function registerMultichannelCompositiveGreedy(options) {
  return registerMultichannelDeformableGreedy("register_compositive", options);
}

export function registerSvfWithInverseGreedy({
  api,
  fixed,
  moving,
  matrix = null,
  mask = null,
  movingMask = null,
  metric = "NCC 2x2x2",
  iterations = "100x50x0",
  warpPrecision = 0.1,
}) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  const result = api.register_svf_with_inverse_wasm(
    bytes(fixed),
    bytes(moving),
    mask === null ? null : bytes(mask),
    movingMask === null ? null : bytes(movingMask),
    matrix,
    metric,
    iterations,
    warpPrecision,
  );
  try {
    return { warp: result.forward, inverseWarp: result.inverse };
  } finally {
    result.free();
  }
}

export function invertWarpGreedy({ api, warp, warpPrecision = 0.1 }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  return api.invert_warp_wasm(bytes(warp), warpPrecision);
}

export function resliceGreedy({ api, fixed, moving, registration, precedingMatrix = null, interpolation = "linear", fill = 0 }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  if (!registration?.matrix || !registration?.warp) throw new Error("Greedy deformable transforms are required.");
  if (!Number.isFinite(fill)) throw new Error("Invalid resampling settings.");
  const mode = formatInterpolation(interpolation);
  if (mode === "LINEAR" || mode === "NN") {
    return api.reslice_warp_affine_options(
      bytes(fixed),
      bytes(moving),
      bytes(registration.warp),
      registration.matrix,
      precedingMatrix,
      mode === "NN",
      fill,
    );
  }
  return api.reslice_warp_affine_interpolated(
    bytes(fixed),
    bytes(moving),
    bytes(registration.warp),
    registration.matrix,
    precedingMatrix,
    mode,
    fill,
  );
}

export function resliceAffineGreedy({ api, fixed, moving, matrix, interpolation = "linear", fill = 0 }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  if (!matrix) throw new Error("A Greedy affine transform is required.");
  if (!Number.isFinite(fill)) throw new Error("Invalid resampling settings.");
  const mode = formatInterpolation(interpolation);
  if (mode === "LINEAR" || mode === "NN") {
    return api.reslice_affine_options(bytes(fixed), bytes(moving), matrix, mode === "NN", fill);
  }
  return api.reslice_affine_interpolated(bytes(fixed), bytes(moving), matrix, mode, fill);
}

// Reslice through an arbitrary chain of `{ affine, invert? }` and `{ warp, invert? }` steps in
// Greedy `-r` order, with any supported interpolation (`linear`, `nearest`, `bspline 4`, `gaussian 1 2`).
export function resliceChainGreedy({ api, fixed, moving, transforms, interpolation = "linear", fill = 0 }) {
  if (!api) throw new Error("Greedy WebAssembly is not initialized.");
  if (!Array.isArray(transforms) || transforms.length === 0) throw new Error("At least one transform is required.");
  if (!Number.isFinite(fill)) throw new Error("Invalid resampling settings.");
  const mode = formatInterpolation(interpolation);
  const chain = new api.ResliceChain();
  try {
    for (const step of transforms) {
      if (step?.affine !== undefined) chain.add_affine(step.affine, Boolean(step.invert));
      else if (step?.warp !== undefined) chain.add_warp(bytes(step.warp), Boolean(step.invert));
      else throw new Error("Each transform step must provide an affine matrix or a warp field.");
    }
    return chain.reslice(bytes(fixed), bytes(moving), mode, fill);
  } finally {
    chain.free();
  }
}

export function isGzip(value) {
  const input = bytes(value);
  return input.length >= 2 && input[0] === 0x1f && input[1] === 0x8b;
}

async function gzipStream(value, Stream) {
  const reader = new Blob([bytes(value)]).stream().pipeThrough(new Stream("gzip")).getReader();
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    chunks.push(chunk);
    length += chunk.byteLength;
  }
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export async function gunzip(value) {
  return isGzip(value) ? gzipStream(value, DecompressionStream) : bytes(value);
}

export function gzip(value) {
  return gzipStream(value, CompressionStream);
}
