// FP32 implicit matrix multiplication: a workgroup stages a reduction chunk of
// activations and weights in workgroup memory, and every thread accumulates a
// register block of spatial positions by output channels. Each staged value then
// feeds several FMAs instead of one, which is what limits this kernel.
// Activations are NDHWC; weights are [kernel spatial, input channel, output channel].
// Unlike image tiling, this changes only the execution schedule, not context.
const POSITIONS = 2;   // spatial positions accumulated per thread
const CHUNK = 16;      // reduction elements staged per barrier
const ROWS = 64;       // thread rows per workgroup; POSITIONS*ROWS positions per tile
const INVOCATIONS = 256; // WebGPU's baseline maxComputeInvocationsPerWorkgroup
const STORAGE = 16384;   // WebGPU's baseline maxComputeWorkgroupStorageSize

// Largest channel tile that divides the layer's channels, so no lane computes a
// discarded channel. Callers pad the channel count to a multiple of four first.
// Tiles that would exceed WebGPU's baseline workgroup limits are rejected rather
// than emitted, so an unsupported channel count cannot reach pipeline creation.
function channelBlock(outputChannels) {
  for (const channels of [8, 4]) {
    for (let tile = Math.min(32, outputChannels); tile >= channels; tile -= channels) {
      if (outputChannels % tile || tile % channels) continue;
      if ((tile / channels) * ROWS > INVOCATIONS) continue;
      if (4 * CHUNK * (POSITIONS * ROWS + tile) > STORAGE) continue;
      return { channels, tile };
    }
  }
  throw new Error('Blocked Conv3D requires output channels divisible by four.');
}

export function conv3dShader({ dims, inputDims = dims, inputChannels, outputChannels, kernel = 3, stride = 1, pad = Math.floor(kernel / 2), bias = true, elu = false, concatInputChannels = 0 }) {
  if (concatInputChannels && (!Number.isSafeInteger(concatInputChannels) || concatInputChannels < 1 || concatInputChannels >= inputChannels)) {
    throw new Error('Invalid fused Concat channel split.');
  }
  const secondChannels = concatInputChannels ? inputChannels - concatInputChannels : 0;
  const [d,h,w] = dims, [id,ih,iw] = inputDims, spatial = d*h*w, reduction = kernel**3*inputChannels;
  const {channels, tile} = channelBlock(outputChannels);
  const columns = tile/channels, positions = POSITIONS*ROWS, lanes = channels/4, outputVectors = outputChannels/4;
  const groupsX = Math.min(65535, Math.ceil(spatial/positions));
  const accumulators = [], products = [], stores = [];
  for (let p=0;p<POSITIONS;p++) for (let j=0;j<lanes;j++) accumulators.push(`var sum${p}_${j} = vec4<f32>(0.0);`);
  for (let j=0;j<lanes;j++) products.push(`let weight${j} = b[k * ${tile/4}u + local.x * ${lanes}u + ${j}u];`);
  for (let p=0;p<POSITIONS;p++) {
    products.push(`let activation${p} = a[k * ${positions}u + local.y + ${p*ROWS}u];`);
    for (let j=0;j<lanes;j++) products.push(`sum${p}_${j} += activation${p} * weight${j};`);
  }
  for (let p=0;p<POSITIONS;p++) {
    const writes = [];
    for (let j=0;j<lanes;j++) writes.push(`{ var value = sum${p}_${j}${bias?` + biases[channel / 4u + ${j}u]`:''};
      ${elu?'value = select(exp(value) - vec4<f32>(1.0), value, value >= vec4<f32>(0.0));':''}
      result[position${p} * ${outputVectors}u + channel / 4u + ${j}u] = value; }`);
    stores.push(`let position${p} = base + local.y + ${p*ROWS}u;
  if (position${p} < ${spatial}u) { ${writes.join('\n    ')} }`);
  }
  const concatBinding = concatInputChannels ? '\n@group(0) @binding(4) var<storage,read> concatInput: array<f32>;' : '';
  const gatherRead = concatInputChannels
    ? `let channel = k % ${inputChannels}u;
  let voxel = (u32(x)*${ih}u+u32(y))*${iw}u+u32(z);
  if (channel < ${concatInputChannels}u) { return input[voxel*${concatInputChannels}u+channel]; }
  return concatInput[voxel*${secondChannels}u+channel-${concatInputChannels}u];`
    : `return input[((u32(x)*${ih}u+u32(y))*${iw}u+u32(z))*${inputChannels}u+k%${inputChannels}u];`;
  const strideMul = stride === 1 ? '' : ` * ${stride}`;
  return `
@group(0) @binding(0) var<storage,read> input: array<f32>;
@group(0) @binding(1) var<storage,read> weights: array<vec4<f32>>;
@group(0) @binding(2) var<storage,read> biases: array<vec4<f32>>;
@group(0) @binding(3) var<storage,read_write> result: array<vec4<f32>>;${concatBinding}
var<workgroup> a: array<f32,${CHUNK*positions}>;
var<workgroup> b: array<vec4<f32>,${CHUNK*tile/4}>;
fn gather(position: u32, k: u32) -> f32 {
  if (position >= ${spatial}u || k >= ${reduction}u) { return 0.0; }
  let tap = k / ${inputChannels}u;
  let z = i32(position % ${w}u)${strideMul} + i32(tap % ${kernel}u) - ${pad};
  let y = i32(position / ${w}u % ${h}u)${strideMul} + i32(tap / ${kernel}u % ${kernel}u) - ${pad};
  let x = i32(position / ${w*h}u)${strideMul} + i32(tap / ${kernel*kernel}u) - ${pad};
  if (x < 0 || y < 0 || z < 0 || x >= ${id} || y >= ${ih} || z >= ${iw}) { return 0.0; }
  ${gatherRead}
}
@compute @workgroup_size(${columns},${ROWS},1)
fn main(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_id) local: vec3<u32>) {
  let base = (group.x + group.y*${groupsX}u)*${positions}u;
  let channel = group.z*${tile}u + local.x*${channels}u;
  let tid = local.y*${columns}u+local.x;
  ${accumulators.join('\n  ')}
  for (var start=0u; start<${reduction}u; start+=${CHUNK}u) {
    // Activations are staged as [reduction][position] so neighbouring lanes read
    // neighbouring words, and each thread's positions stay coalesced on store.
    for (var i=tid; i<${CHUNK*positions}u; i+=${columns*ROWS}u) { a[i]=gather(base+i%${positions}u,start+i/${positions}u); }
    for (var i=tid; i<${CHUNK*tile/4}u; i+=${columns*ROWS}u) {
      let k=start+i/${tile/4}u;
      let c=group.z*${tile}u+(i%${tile/4}u)*4u;
      var value=vec4<f32>(0.0);
      if (k<${reduction}u) { value=weights[k*${outputVectors}u+c/4u]; }
      b[i]=value;
    }
    workgroupBarrier();
    for (var k=0u;k<${CHUNK}u;k++) {
      ${products.join('\n      ')}
    }
    workgroupBarrier();
  }
  ${stores.join('\n  ')}
}`;
}

// Polyphase blocked ConvTranspose3D for kernel=4, stride=2, pad=1:
// each output parity phase (px, py, pz) in {0,1}^3 touches only 2x2x2=8 input voxels,
// so dispatching 8 phase slices over the input grid preserves coalesced workgroup GEMM.
export function convTranspose3dShader({ inputDims, inputChannels, outputChannels, bias = false }) {
  const [id, ih, iw] = inputDims, [od, oh, ow] = [id * 2, ih * 2, iw * 2];
  const inSpatial = id * ih * iw, reduction = 8 * inputChannels;
  const { channels, tile } = channelBlock(outputChannels);
  const columns = tile / channels, positions = POSITIONS * ROWS, lanes = channels / 4, outputVectors = outputChannels / 4;
  const groupsX = Math.min(65535, Math.ceil(inSpatial / positions));
  const accumulators = [], products = [], stores = [];
  for (let p = 0; p < POSITIONS; p++) for (let j = 0; j < lanes; j++) accumulators.push(`var sum${p}_${j} = vec4<f32>(0.0);`);
  for (let j = 0; j < lanes; j++) products.push(`let weight${j} = b[k * ${tile / 4}u + local.x * ${lanes}u + ${j}u];`);
  for (let p = 0; p < POSITIONS; p++) {
    products.push(`let activation${p} = a[k * ${positions}u + local.y + ${p * ROWS}u];`);
    for (let j = 0; j < lanes; j++) products.push(`sum${p}_${j} += activation${p} * weight${j};`);
  }
  for (let p = 0; p < POSITIONS; p++) {
    const writes = [];
    for (let j = 0; j < lanes; j++) writes.push(`{ let value = sum${p}_${j}${bias ? ` + biases[channel / 4u + ${j}u]` : ''};
      result[outPos${p} * ${outputVectors}u + channel / 4u + ${j}u] = value; }`);
    stores.push(`let inPos${p} = base + local.y + ${p * ROWS}u;
  if (inPos${p} < ${inSpatial}u) {
    let qz = inPos${p} % ${iw}u; let qy = (inPos${p} / ${iw}u) % ${ih}u; let qx = inPos${p} / ${iw * ih}u;
    let outPos${p} = ((qx * 2u + px) * ${oh}u + (qy * 2u + py)) * ${ow}u + (qz * 2u + pz);
    ${writes.join('\n    ')}
  }`);
  }
  return `
@group(0) @binding(0) var<storage,read> input: array<f32>;
@group(0) @binding(1) var<storage,read> weights: array<vec4<f32>>;
@group(0) @binding(2) var<storage,read> biases: array<vec4<f32>>;
@group(0) @binding(3) var<storage,read_write> result: array<vec4<f32>>;
var<workgroup> a: array<f32,${CHUNK * positions}>;
var<workgroup> b: array<vec4<f32>,${CHUNK * tile / 4}>;
fn gather(position: u32, k: u32, px: i32, py: i32, pz: i32) -> f32 {
  if (position >= ${inSpatial}u || k >= ${reduction}u) { return 0.0; }
  let tap = k / ${inputChannels}u;
  let ta = i32((tap >> 2u) & 1u); let tb = i32((tap >> 1u) & 1u); let tc = i32(tap & 1u);
  let iz = i32(position % ${iw}u) + pz - tc;
  let iy = i32(position / ${iw}u % ${ih}u) + py - tb;
  let ix = i32(position / ${iw * ih}u) + px - ta;
  if (ix < 0 || iy < 0 || iz < 0 || ix >= ${id} || iy >= ${ih} || iz >= ${iw}) { return 0.0; }
  return input[((u32(ix) * ${ih}u + u32(iy)) * ${iw}u + u32(iz)) * ${inputChannels}u + k % ${inputChannels}u];
}
@compute @workgroup_size(${columns},${ROWS},1)
fn main(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_id) local: vec3<u32>) {
  let base = (group.x + group.y * ${groupsX}u) * ${positions}u;
  let phase = group.z % 8u;
  let cTile = group.z / 8u;
  let px = (phase >> 2u) & 1u; let py = (phase >> 1u) & 1u; let pz = phase & 1u;
  let ipx = i32(px); let ipy = i32(py); let ipz = i32(pz);
  let channel = cTile * ${tile}u + local.x * ${channels}u;
  let tid = local.y * ${columns}u + local.x;
  let phaseOffset = phase * ${reduction}u;
  ${accumulators.join('\n  ')}
  for (var start = 0u; start < ${reduction}u; start += ${CHUNK}u) {
    for (var i = tid; i < ${CHUNK * positions}u; i += ${columns * ROWS}u) { a[i] = gather(base + i % ${positions}u, start + i / ${positions}u, ipx, ipy, ipz); }
    for (var i = tid; i < ${CHUNK * tile / 4}u; i += ${columns * ROWS}u) {
      let k = start + i / ${tile / 4}u;
      let c = cTile * ${tile}u + (i % ${tile / 4}u) * 4u;
      var value = vec4<f32>(0.0);
      if (k < ${reduction}u) { value = weights[(phaseOffset + k) * ${outputVectors}u + c / 4u]; }
      b[i] = value;
    }
    workgroupBarrier();
    for (var k = 0u; k < ${CHUNK}u; k++) {
      ${products.join('\n      ')}
    }
    workgroupBarrier();
  }
  ${stores.join('\n  ')}
}`;
}

export function convTranspose3dDispatch(inputDims, outputChannels) {
  const groups = Math.ceil(inputDims.reduce((a, b) => a * b, 1) / (POSITIONS * ROWS));
  const x = Math.min(65535, groups);
  return [x, Math.ceil(groups / x), (outputChannels / channelBlock(outputChannels).tile) * 8];
}

// Pack ONNX ConvTranspose weight [inputChannels, outputChannels, 4, 4, 4] into [8 phases, 8 taps, inputChannels, padded].
export function packConvTransposeWeights(values, [inputChannels, outputChannels, kd, kh, kw], padded = outputChannels) {
  if (kd !== 4 || kh !== 4 || kw !== 4) throw new Error('ConvTranspose3D requires 4x4x4 kernels.');
  const packed = new Float32Array(8 * 8 * inputChannels * padded);
  for (let phase = 0; phase < 8; phase++) {
    const px = (phase >> 2) & 1, py = (phase >> 1) & 1, pz = phase & 1;
    for (let tap = 0; tap < 8; tap++) {
      const a = (tap >> 2) & 1, b = (tap >> 1) & 1, c = tap & 1;
      const kx = 1 - px + 2 * a, ky = 1 - py + 2 * b, kz = 1 - pz + 2 * c;
      const kIdx = (kx * 4 + ky) * 4 + kz;
      for (let i = 0; i < inputChannels; i++) {
        for (let o = 0; o < outputChannels; o++) {
          packed[((phase * 8 + tap) * inputChannels + i) * padded + o] = values[(i * outputChannels + o) * 64 + kIdx];
        }
      }
    }
  }
  return packed;
}

// Tile geometry, so callers and tests can check dispatch coverage and that the
// tunables above stay inside WebGPU's baseline workgroup limits.
export function conv3dTile(outputChannels) {
  const {channels,tile}=channelBlock(outputChannels), positions=POSITIONS*ROWS;
  return {positions,channels:tile,threads:(tile/channels)*ROWS,sharedBytes:4*CHUNK*positions+4*CHUNK*tile};
}

export function conv3dDispatch(dims, outputChannels) {
  const groups = Math.ceil(dims.reduce((a,b)=>a*b,1)/(POSITIONS*ROWS));
  const x = Math.min(65535, groups);
  return [x, Math.ceil(groups/x), outputChannels/channelBlock(outputChannels).tile];
}

// `padded` zero-fills the output-channel axis so a classifier head with a channel
// count that is not a multiple of four still addresses one vec4 row per four outputs.
export function packConvWeights(values, [outputChannels,inputChannels,...kernel], padded = outputChannels) {
  const taps=kernel.reduce((a,b)=>a*b,1), packed=new Float32Array(taps*inputChannels*padded);
  for(let o=0;o<outputChannels;o++) for(let i=0;i<inputChannels;i++) for(let k=0;k<taps;k++) {
    packed[(k*inputChannels+i)*padded+o]=values[(o*inputChannels+i)*taps+k];
  }
  return packed;
}
