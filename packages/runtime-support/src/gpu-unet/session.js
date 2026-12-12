import {
  conv3dShader, conv3dDispatch, packConvWeights,
  convTranspose3dShader, convTranspose3dDispatch, packConvTransposeWeights,
} from './conv3d.js';

const product = (dims) => dims.reduce((a,b)=>a*b,1);
const same = (a,b) => a.join() === b.join();
const pad4 = (channels) => Math.ceil(channels/4)*4;

export function decodeFloat16(raw, offset, byteLength) {
  const view = new DataView(raw.buffer, raw.byteOffset + offset, byteLength);
  const count = byteLength / 2;
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const h = view.getUint16(i * 2, true);
    const s = (h & 0x8000) >> 15;
    const e = (h & 0x7c00) >> 10;
    const f = h & 0x03ff;
    if (e === 0) out[i] = (s ? -1 : 1) * 2 ** -14 * (f / 1024);
    else if (e === 31) out[i] = f ? NaN : (s ? -Infinity : Infinity);
    else out[i] = (s ? -1 : 1) * 2 ** (e - 15) * (1 + f / 1024);
  }
  return out;
}

// Shared 3D U-Net executor: SynthSR (1 output channel), SynthSeg (Concat skips
// plus a padded 33-class Softmax head), and LST-AI (2-channel input, strided
// 4x4x4 Conv/ConvTranspose, InstanceNormalization + LeakyRelu, Sigmoid head).
// It deliberately accepts only a checksum-pinned graph. Keeping all intermediates
// NDHWC avoids per-layer layout conversions.
export function planGpuGraph(dims, graph, { inputChannels = 1, outputChannels = 1, label = 'U-Net' } = {}) {
  if (dims.length !== 3 || dims.some(d=>!Number.isSafeInteger(d) || d<32 || d%32)) {
    throw new Error(`${label} GPU dimensions must be positive multiples of 32.`);
  }
  const uses = new Map([[graph.output,1]]);
  for (const node of graph.nodes) for (const input of node.inputs) uses.set(input,(uses.get(input)||0)+1);
  const tensors = new Map([[graph.input,{dims:[...dims],channels:inputChannels}]]), nodes=[];
  const aliases = new Map();
  const resolve = (name) => aliases.get(name) || name;
  for (let i=0;i<graph.nodes.length;i++) {
    const source=graph.nodes[i], node={...source,inputs:source.inputs.map(resolve),elu:false,leakyAlpha:null};
    const input=tensors.get(node.inputs[0]);
    if (!input) throw new Error(`Missing GPU graph input: ${node.inputs[0]}`);
    if (node.op==='Identity') { aliases.set(node.output,resolve(node.inputs[0]));continue; }
    let shape={dims:[...input.dims],channels:input.channels};
    if (node.op==='Conv') {
      const weight=graph.tensors[node.inputs[1]], [co,ci,...kernel]=weight.dims;
      const stride = node.attrs.strides?.[0] ?? 1;
      const validStride1 = [1,3].includes(kernel[0]) && same(node.attrs.strides,[1,1,1]) && same(node.attrs.pads,Array(6).fill(Math.floor(kernel[0]/2)));
      const validDown = kernel[0]===4 && same(node.attrs.strides,[2,2,2]) && same(node.attrs.pads,[1,1,1,1,1,1]) && co!==1 && input.dims.every(d=>d%2===0);
      if (ci!==input.channels || !same(kernel,[kernel[0],kernel[0],kernel[0]]) ||
          (!validStride1 && !validDown) ||
          (co===1 && kernel[0]!==1) ||
          (node.attrs.group??1)!==1 || !same(node.attrs.dilations??[1,1,1],[1,1,1]) ||
          (node.attrs.auto_pad??'NOTSET')!=='NOTSET') {
        throw new Error(`Unsupported ${label} convolution: ${node.name}`);
      }
      // Blocked kernels address four output channels per vec4; pad and zero-fill.
      shape.channels=co===1?1:pad4(co);node.kernel=kernel[0];node.stride=stride;node.pad=node.attrs.pads[0];
      if (stride===2) shape.dims=shape.dims.map(d=>d/2);
    } else if (node.op==='ConvTranspose') {
      const weight=graph.tensors[node.inputs[1]], [ci,co,...kernel]=weight.dims;
      if (ci!==input.channels || !same(kernel,[4,4,4]) ||
          !same(node.attrs.strides,[2,2,2]) || !same(node.attrs.pads,[1,1,1,1,1,1]) ||
          (node.attrs.group??1)!==1 || !same(node.attrs.dilations??[1,1,1],[1,1,1]) ||
          (node.attrs.auto_pad??'NOTSET')!=='NOTSET') {
        throw new Error(`Unsupported ${label} transposed convolution: ${node.name}`);
      }
      shape.dims=shape.dims.map(d=>d*2);shape.channels=pad4(co);node.kernel=4;node.stride=2;node.pad=1;
    } else if (node.op==='MaxPool') {
      if (!same(node.attrs.kernel_shape,[2,2,2]) || !same(node.attrs.strides,[2,2,2]) ||
          node.attrs.auto_pad!=='SAME_UPPER' || (node.attrs.ceil_mode??0)!==0 ||
          !same(node.attrs.dilations??[1,1,1],[1,1,1])) throw new Error('Unsupported GPU pooling.');
      shape.dims=shape.dims.map(d=>d/2);
    } else if (node.op==='Resize') {
      if (node.attrs.mode!=='nearest' || node.attrs.coordinate_transformation_mode!=='asymmetric' || node.attrs.nearest_mode!=='floor') throw new Error('Unsupported GPU resize.');
      shape.dims=shape.dims.map(d=>d*2);
    } else if (node.op==='Add') {
      const other=tensors.get(node.inputs[1]);
      if (!other || other.channels!==shape.channels || !same(other.dims,shape.dims)) throw new Error('GPU Add shape mismatch.');
    } else if (node.op==='Concat') {
      const other=tensors.get(node.inputs[1]);
      if ((node.attrs.axis??1)!==1 || !other || !same(other.dims,shape.dims)) throw new Error('Unsupported GPU concatenation.');
      shape.channels=input.channels+other.channels;node.otherChannels=other.channels;
    } else if (node.op==='Softmax') {
      if (node.attrs.axis!==1 || input.channels<outputChannels) throw new Error('Unsupported GPU softmax.');
      shape.channels=outputChannels;
    } else if (node.op==='Elu') {
      if(node.attrs.alpha!==1)throw new Error('Unsupported GPU ELU.');
    } else if (node.op==='LeakyRelu') {
      if(!Number.isFinite(node.attrs.alpha??0.01))throw new Error('Unsupported GPU LeakyReLU.');
    } else if (node.op==='Sigmoid') {
      // Elementwise sigmoid over all elements.
    } else if (node.op==='BatchNormalization') {
      if((node.attrs.training_mode??0)!==0 || node.inputs.length!==5 ||
          node.inputs.slice(1).some(name=>!same(graph.tensors[name].dims,[input.channels]))) throw new Error('Unsupported GPU batch normalization.');
    } else if (node.op==='InstanceNormalization') {
      if(node.inputs.length!==3 ||
          node.inputs.slice(1).some(name=>!same(graph.tensors[name].dims,[input.channels]))) throw new Error('Unsupported GPU instance normalization.');
    } else {
      throw new Error(`Unsupported GPU operator: ${node.op}`);
    }
    if(shape.dims.some(d=>!Number.isSafeInteger(d)||d<1))throw new Error('Unsupported GPU spatial shape.');
    const next=graph.nodes[i+1];
    if (['Conv','Add'].includes(node.op) && next?.op==='Elu' && next.inputs[0]===node.output && uses.get(node.output)===1 && next.attrs.alpha===1) {
      node.output=next.output;node.elu=true;i++;
    } else if (node.op==='InstanceNormalization' && next?.op==='LeakyRelu' && next.inputs[0]===node.output && uses.get(node.output)===1) {
      node.output=next.output;node.leakyAlpha=next.attrs.alpha??0.01;i++;
    }
    node.inputShape=input;node.shape=shape;
    tensors.set(node.output,shape);nodes.push(node);
  }
  const output=resolve(graph.output);
  if(!tensors.has(output) || tensors.get(output).channels!==outputChannels || !same(tensors.get(output).dims,dims))throw new Error(`GPU output does not match the ${label} contract.`);
  // Assign reusable buffers by graph lifetime. Never alias an operation's input
  // and output. Skip activations survive until their decoder consumer finishes.
  // `free` contains only tensors whose last consumer already finished. Choose the
  // output before decrementing this node's input counts; the exported output keeps
  // one extra use. Growing changes capacity, never ownership. Allocate all final
  // capacities before executing, so earlier occupants also fit the enlarged slot.
  // A tensor takes the smallest free slot that holds it; when none does, the largest
  // free slot grows instead of a new one being added. Every slot stays resident for
  // the whole session, so this bounds the footprint: the full-volume SynthSeg plan
  // drops from 5.16 GiB to 3.89 GiB, which a 7 GB Apple runner must share with the page.
  const remaining=new Map([[output,1]]);
  for(const node of nodes) for(const name of node.inputs) if(tensors.has(name)) remaining.set(name,(remaining.get(name)||0)+1);
  const slots=[{bytes:product(dims)*inputChannels*4}], assigned=new Map([[graph.input,0]]), free=new Set();
  for(const node of nodes) {
    const bytes=product(node.shape.dims)*node.shape.channels*4;
    const idle=[...free].sort((a,b)=>slots[b].bytes-slots[a].bytes);
    const slot=idle.filter(i=>slots[i].bytes>=bytes).at(-1) ?? idle[0] ?? slots.length;
    if(slot===slots.length)slots.push({bytes});else{free.delete(slot);slots[slot].bytes=Math.max(slots[slot].bytes,bytes);}
    assigned.set(node.output,slot);node.slot=slot;
    node.inputSlots=node.inputs.map(name=>assigned.get(name));
    for(const name of node.inputs) if(remaining.has(name)) {
      const left=remaining.get(name)-1;remaining.set(name,left);
      // Input buffer is reused as an intermediate but uploaded anew each run.
      if(!left)free.add(assigned.get(name));
    }
  }
  return {nodes,slots,inputSlot:0,outputSlot:assigned.get(output),outputName:output,outputShape:tensors.get(output)};
}

// Exported for the WGSL sanity tests; the session builds every shader itself.
export function elementShader(node) {
  const {op,shape,inputShape}=node, [d,h,w]=shape.dims, c=shape.channels, voxels=d*h*w;
  const size=op==='Softmax'?voxels:voxels*c;
  const bindings=['input','other','params','result'].map((name,i)=>`@group(0) @binding(${i}) var<storage,${i===3?'read_write':'read'}> ${name}: array<f32>;`).join('\n');
  let body;
  if(op==='Elu')body='let x=input[i];result[i]=select(exp(x)-1.0,x,x>=0.0);';
  if(op==='LeakyRelu')body=`let x=input[i];result[i]=select(x*${node.attrs.alpha??0.01},x,x>=0.0);`;
  if(op==='Sigmoid')body='result[i]=1.0/(1.0+exp(-input[i]));';
  if(op==='Add')body=`let x=input[i]+other[i];result[i]=${node.elu?'select(exp(x)-1.0,x,x>=0.0)':'x'};`;
  if(op==='BatchNormalization')body=`let channel=i%${c}u;
    result[i]=(input[i]-params[${2*c}u+channel])/sqrt(params[${3*c}u+channel]+${node.attrs.epsilon})*params[channel]+params[${c}u+channel];`;
  if(op==='Resize') {
    const [,ih,iw]=inputShape.dims;
    body=`let channel=i%${c}u;let p=i/${c}u;
      let z=p%${w}u/2u;let y=p/${w}u%${h}u/2u;let x=p/${w*h}u/2u;
      result[i]=input[((x*${ih}u+y)*${iw}u+z)*${c}u+channel];`;
  }
  if(op==='MaxPool') {
    const [,ih,iw]=inputShape.dims;
    body=`let channel=i%${c}u;let p=i/${c}u;
      let z=(p%${w}u)*2u;let y=(p/${w}u%${h}u)*2u;let x=(p/${w*h}u)*2u;
      var value=-3.402823466e38;
      for(var dx=0u;dx<2u;dx++){for(var dy=0u;dy<2u;dy++){for(var dz=0u;dz<2u;dz++){
        value=max(value,input[(((x+dx)*${ih}u+y+dy)*${iw}u+z+dz)*${c}u+channel]);
      }}}result[i]=value;`;
  }
  if(op==='Concat')body=`let channel=i%${c}u;let p=i/${c}u;
    if(channel<${inputShape.channels}u){result[i]=input[p*${inputShape.channels}u+channel];}
    else{result[i]=other[p*${node.otherChannels}u+channel-${inputShape.channels}u];}`;
  // One thread per voxel over the padded classifier channels; only the first `c` count.
  // Stored channel-major so readback is already NCDHW.
  if(op==='Softmax')body=`var m=input[i*${inputShape.channels}u];
    for(var k=1u;k<${c}u;k++){m=max(m,input[i*${inputShape.channels}u+k]);}
    var s=0.0;
    for(var k=0u;k<${c}u;k++){let e=exp(input[i*${inputShape.channels}u+k]-m);result[k*${voxels}u+i]=e;s+=e;}
    for(var k=0u;k<${c}u;k++){result[k*${voxels}u+i]/=s;}`;
  if(op==='Conv') {
    if(node.kernel!==1 || c!==1)throw new Error('Unsupported scalar GPU convolution.');
    body=`var value=0.0;for(var k=0u;k<${inputShape.channels}u;k++){value+=input[i*${inputShape.channels}u+k]*other[k];}result[i]=value+params[0];`;
  }
  if(!body)throw new Error(`Missing GPU shader for ${op}.`);
  const x=Math.min(65535,Math.ceil(size/256));
  return {code:`${bindings}\n@compute @workgroup_size(256) fn main(@builtin(workgroup_id) group:vec3<u32>,@builtin(local_invocation_index) tid:u32){
    let i=(group.x+group.y*${x}u)*256u+tid;if(i>=${size}u){return;} ${body}}`,dispatch:[x,Math.ceil(Math.ceil(size/256)/x),1]};
}

// Three-pass Chan parallel Welford InstanceNormalization (matches float64/PyTorch
// to ~6+ digits even at 192^3 where naive float32 ReduceSum loses ~1% variance).
export function instanceNormShaders(node) {
  const [d, h, w] = node.shape.dims, c = node.shape.channels, voxels = d * h * w;
  const groups = Math.min(256, Math.ceil(voxels / 256));
  const eps = node.attrs.epsilon ?? 1e-5;
  const leaky = node.leakyAlpha !== null && node.leakyAlpha !== undefined ? `y = select(y * ${node.leakyAlpha}, y, y >= 0.0);` : '';
  const bindings = ['input', 'other', 'params', 'result'].map((name, i) => `@group(0) @binding(${i}) var<storage,${i === 3 ? 'read_write' : 'read'}> ${name}: array<f32>;`).join('\n');
  const chanReduce = `
  for (var s = 128u; s > 0u; s >>= 1u) {
    workgroupBarrier();
    if (tid < s) {
      let nb = sn[tid + s];
      if (nb > 0.0) {
        let na = sn[tid];
        let tot = na + nb;
        let delta = sm[tid + s] - sm[tid];
        sm[tid] = sm[tid] + delta * (nb / tot);
        s2[tid] = s2[tid] + s2[tid + s] + delta * delta * (na * nb / tot);
        sn[tid] = tot;
      }
    }
  }`;
  const reduceCode = `${bindings}
var<workgroup> sn: array<f32, 256>;
var<workgroup> sm: array<f32, 256>;
var<workgroup> s2: array<f32, 256>;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
  let ch = group.y;
  var n = 0.0; var mean = 0.0; var m2 = 0.0;
  let stride = ${groups * 256}u;
  var p = group.x * 256u + tid;
  while (p < ${voxels}u) {
    let x = input[p * ${c}u + ch];
    n += 1.0;
    let delta = x - mean;
    mean += delta / n;
    m2 += delta * (x - mean);
    p += stride;
  }
  sn[tid] = n; sm[tid] = mean; s2[tid] = m2;${chanReduce}
  if (tid == 0u) {
    let outIdx = (ch * ${groups}u + group.x) * 3u;
    result[outIdx] = sn[0];
    result[outIdx + 1u] = sm[0];
    result[outIdx + 2u] = s2[0];
  }
}`;
  const finalizeCode = `${bindings}
var<workgroup> sn: array<f32, 256>;
var<workgroup> sm: array<f32, 256>;
var<workgroup> s2: array<f32, 256>;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
  let ch = group.x;
  if (tid < ${groups}u) {
    let idx = (ch * ${groups}u + tid) * 3u;
    sn[tid] = input[idx]; sm[tid] = input[idx + 1u]; s2[tid] = input[idx + 2u];
  } else {
    sn[tid] = 0.0; sm[tid] = 0.0; s2[tid] = 0.0;
  }${chanReduce}
  if (tid == 0u) {
    let variance = s2[0] / max(sn[0], 1.0);
    let scale = params[ch] / sqrt(variance + ${eps});
    let shift = params[${c}u + ch] - sm[0] * scale;
    result[ch * 2u] = scale;
    result[ch * 2u + 1u] = shift;
  }
}`;
  const size = voxels * c;
  const x = Math.min(65535, Math.ceil(size / 256));
  const applyCode = `${bindings}
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
  let i = (group.x + group.y * ${x}u) * 256u + tid;
  if (i >= ${size}u) { return; }
  let ch = i % ${c}u;
  var y = input[i] * params[ch * 2u] + params[ch * 2u + 1u];
  ${leaky}
  result[i] = y;
}`;
  return {
    groups,
    partialBytes: groups * c * 3 * 4,
    affineBytes: c * 2 * 4,
    reduce: { code: reduceCode, dispatch: [groups, c, 1] },
    finalize: { code: finalizeCode, dispatch: [c, 1, 1] },
    apply: { code: applyCode, dispatch: [x, Math.ceil(Math.ceil(size / 256) / x), 1] },
  };
}

export function assertGpuBufferSupported(largest, limits, {
  label = 'U-Net',
  maxValidatedBufferSize = 2 ** 31 - 1,
  bufferLimitHelp = `Use native ${label} or another device for full-volume processing.`,
} = {}) {
  if (largest > maxValidatedBufferSize) {
    throw new Error(`This volume needs a ${mib(largest, Math.ceil)} GPU buffer, above the validated ${mib(maxValidatedBufferSize, Math.floor)} limit for ${label}. ${bufferLimitHelp}`);
  }
  const allowed = gpuBufferLimit(limits);
  if (largest > allowed) {
    throw new Error(`This volume needs a ${mib(largest, Math.ceil)} GPU buffer but this device allows ${mib(allowed, Math.floor)}. ${bufferLimitHelp}`);
  }
}

// The need rounds up and the limit down, so the two never print the same number when they differ.
const mib = (bytes, round) => `${round(bytes / 2 ** 20).toLocaleString('en-US')} MiB`;

/** The largest buffer an adapter or device with `limits` can bind. */
export function gpuBufferLimit(limits) {
  return Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize);
}

async function drainGpuErrorScopes(device) {
  const scopes = [];
  for (let i = 0; i < 2; i++) {
    try {
      scopes.push({ error: await device.popErrorScope() });
    } catch (error) {
      scopes.push({ rejection: error });
    }
  }
  return scopes;
}

/**
 * Outputs borrow the mapped readback. Copy data to retain it beyond dispose(), the
 * next run(), or release(); each of these detaches previously returned views.
 */
export async function createGpuSession(bytes, dims, {
  graph,
  inputChannels = 1,
  outputChannels = 1,
  label = 'U-Net',
  gpu = globalThis.navigator?.gpu,
  profile = false,
  maxValidatedBufferSize = 2 ** 31 - 1,
  bufferLimitHelp,
} = {}) {
  let raw=bytes instanceof ArrayBuffer?new Uint8Array(bytes):new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  bytes = null;
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',raw)),v=>v.toString(16).padStart(2,'0')).join('');
  if(raw.byteLength!==graph.bytes || hash!==graph.sha256)throw new Error(`GPU executor requires the validated ${label} model.`);
  const plan=planGpuGraph(dims,graph,{inputChannels,outputChannels,label}), adapter=await gpu?.requestAdapter({powerPreference:'high-performance'});
  if(!adapter)throw new Error('WebGPU is unavailable in this browser.');
  const planUsesEarly = new Map([[plan.outputName, 1]]);
  for (const node of plan.nodes) for (const name of node.inputs) if (name) planUsesEarly.set(name, (planUsesEarly.get(name) || 0) + 1);
  const earlyFused = new Set();
  for (let i = 0; i < plan.nodes.length; i++) {
    const node = plan.nodes[i];
    if (node.op !== 'Concat' || planUsesEarly.get(node.output) !== 1) continue;
    const consumer = plan.nodes.slice(i + 1).find((next) => next.inputs.includes(node.output));
    if (consumer?.op === 'Conv' && consumer.inputs[0] === node.output && consumer.shape.channels !== 1) earlyFused.add(node.output);
  }
  const largest = Math.max(
    product(dims) * inputChannels * 4,
    ...plan.nodes.filter((node) => !earlyFused.has(node.output)).map((node) => product(node.shape.dims) * node.shape.channels * 4),
  );
  assertGpuBufferSupported(largest, adapter.limits, { label, maxValidatedBufferSize, bufferLimitHelp });
  const timestamps=profile && adapter.features.has('timestamp-query');
  const device=await adapter.requestDevice({requiredFeatures:timestamps?['timestamp-query']:[],requiredLimits:{
    maxBufferSize:adapter.limits.maxBufferSize,maxStorageBufferBindingSize:adapter.limits.maxStorageBufferBindingSize,
  }});
  let failure, released=false, running=false, mappedOutput=null, read=null;
  const gpuErrorText=(err,isOom=err?.constructor?.name==='GPUOutOfMemoryError')=>isOom
    ?`GPU out of memory${err?.message?`: ${err.message}`:''}`:(err?.message||'GPU error');
  device.lost.then(info=>{if(!released && info?.reason!=='destroyed')failure=new Error(`${label} GPU device lost${info?.message?`: ${info.message}`:''}`);});
  device.addEventListener('uncapturederror',event=>{failure=new Error(`${label} ${gpuErrorText(event.error)}`);});
  const createBuffer=(size,usage,label)=>device.createBuffer({size:Math.max(16,size),usage,label});
  const upload=(values,label)=>{
    const buffer=createBuffer(values.byteLength,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST,label);
    device.queue.writeBuffer(buffer,0,values);return buffer;
  };
  const unmapRead = () => {
    const current = read;
    read = null;
    if (mappedOutput) {
      mappedOutput = null;
      current?.unmap();
    }
    current?.destroy();
  };
  let setupScopesOpen = false;
  try {
    device.pushErrorScope('out-of-memory');device.pushErrorScope('validation');
    setupScopesOpen = true;
    const values=(name)=>{const t=graph.tensors[name];return t.dtype==='float16'?decodeFloat16(raw,t.offset,t.bytes):new Float32Array(raw.slice(t.offset,t.offset+t.bytes).buffer);};
    const dummy=upload(new Float32Array(4),'unused'), constants=new Map();
    const constant=(name,padded=0,transpose=false)=>{
      const key = `${name}:${padded}:${transpose ? 1 : 0}`;
      if(!constants.has(key))constants.set(key,upload(
        transpose ? packConvTransposeWeights(values(name),graph.tensors[name].dims,padded)
          : (padded ? packConvWeights(values(name),graph.tensors[name].dims,padded) : values(name)),
        name,
      ));
      return constants.get(key);
    };
    const resize=(data,length)=>{if(data.length===length)return data;const out=new Float32Array(length);out.set(data);return out;};
    const planUses = new Map([[plan.outputName, 1]]);
    for (const node of plan.nodes) {
      for (const name of node.inputs) {
        if (name) planUses.set(name, (planUses.get(name) || 0) + 1);
      }
    }
    // Fuse a single-consumer Concat into its following blocked Conv3D so the merged
    // activation is never materialized while preserving channel and FMA order.
    const fusedConcats = new Map();
    for (let i = 0; i < plan.nodes.length; i++) {
      const node = plan.nodes[i];
      if (node.op !== 'Concat' || planUses.get(node.output) !== 1) continue;
      const consumer = plan.nodes.slice(i + 1).find((next) => next.inputs.includes(node.output));
      if (consumer?.op === 'Conv' && consumer.inputs[0] === node.output && consumer.shape.channels !== 1) {
        fusedConcats.set(node.output, node);
      }
    }
    const compilePipeline = async (name, code, bindings) => {
      const layout = device.createBindGroupLayout({entries:bindings.map(binding=>({binding,visibility:GPUShaderStage.COMPUTE,buffer:{type:binding===3?'storage':'read-only-storage'}}))});
      const module = device.createShaderModule({label:name,code});
      const pipeline = await device.createComputePipelineAsync({label:name,layout:device.createPipelineLayout({bindGroupLayouts:[layout]}),compute:{module,entryPoint:'main'}});
      return { layout, pipeline };
    };
    const steps=[];
    let maxPartialBytes = 0, maxAffineBytes = 0;
    for(const node of plan.nodes) {
      if (fusedConcats.has(node.output)) continue;
      if (node.op === 'InstanceNormalization') {
        const spec = instanceNormShaders(node);
        maxPartialBytes = Math.max(maxPartialBytes, spec.partialBytes);
        maxAffineBytes = Math.max(maxAffineBytes, spec.affineBytes);
        const data = new Float32Array(node.shape.channels * 2);
        data.set(values(node.inputs[1]), 0);
        data.set(values(node.inputs[2]), node.shape.channels);
        const normParams = upload(data, node.name);
        const [reduce, finalize, apply] = await Promise.all([
          compilePipeline(`${node.name}_reduce`, spec.reduce.code, [0, 1, 2, 3]),
          compilePipeline(`${node.name}_finalize`, spec.finalize.code, [0, 1, 2, 3]),
          compilePipeline(`${node.name}_apply`, spec.apply.code, [0, 1, 2, 3]),
        ]);
        steps.push({
          name: node.name,
          op: node.op,
          output: node.output,
          bytes: product(node.shape.dims) * node.shape.channels * 4,
          input: node.inputs[0],
          otherInput: null,
          concatInput: null,
          other: dummy,
          params: normParams,
          instanceNorm: {
            reduce: { ...reduce, dispatch: spec.reduce.dispatch },
            finalize: { ...finalize, dispatch: spec.finalize.dispatch },
            apply: { ...apply, dispatch: spec.apply.dispatch },
          },
        });
        continue;
      }
      let shader,other=dummy,params=dummy;
      const fusedConcat = node.op === 'Conv' ? (fusedConcats.get(node.inputs[0]) ?? null) : null;
      if(node.op==='Conv') {
        other=constant(node.inputs[1],node.shape.channels===1?0:node.shape.channels);
        if(node.inputs[2])params=upload(resize(values(node.inputs[2]),node.shape.channels),node.inputs[2]);
        shader=node.shape.channels===1?elementShader(node):{
          code:conv3dShader({dims:node.shape.dims,inputDims:node.inputShape.dims,inputChannels:node.inputShape.channels,outputChannels:node.shape.channels,kernel:node.kernel,stride:node.stride,pad:node.pad,bias:!!node.inputs[2],elu:node.elu,concatInputChannels:fusedConcat?fusedConcat.inputShape.channels:0}),
          dispatch:conv3dDispatch(node.shape.dims,node.shape.channels),
        };
      } else if(node.op==='ConvTranspose') {
        other=constant(node.inputs[1],node.shape.channels,true);
        if(node.inputs[2])params=upload(resize(values(node.inputs[2]),node.shape.channels),node.inputs[2]);
        shader={
          code:convTranspose3dShader({inputDims:node.inputShape.dims,inputChannels:node.inputShape.channels,outputChannels:node.shape.channels,bias:!!node.inputs[2]}),
          dispatch:convTranspose3dDispatch(node.inputShape.dims,node.shape.channels),
        };
      } else {
        // ONNX Resize takes optional roi/scales inputs; the scales tensor is the named constant.
        if(node.op==='Resize' && !same([...values(node.inputs.find(name=>graph.tensors[name]))],[1,1,2,2,2]))throw new Error('Unsupported GPU resize scales.');
        shader=elementShader(node);
        if(node.op==='BatchNormalization') {
          const data=new Float32Array(node.shape.channels*4);
          for(let i=0;i<4;i++)data.set(values(node.inputs[i+1]),i*node.shape.channels);
          params=upload(data,node.name);
        }
      }
      // Explicit binding layout keeps unused placeholders legal after shader optimization.
      const bindings = fusedConcat ? [0,1,2,3,4] : [0,1,2,3];
      const { layout, pipeline } = await compilePipeline(node.name, shader.code, bindings);
      steps.push({
        name:node.name,
        op:node.op,
        output:node.output,
        bytes:product(node.shape.dims)*node.shape.channels*4,
        input:fusedConcat?fusedConcat.inputs[0]:node.inputs[0],
        otherInput:['Add','Concat'].includes(node.op)?node.inputs[1]:null,
        concatInput:fusedConcat?fusedConcat.inputs[1]:null,
        other,
        params,
        layout,
        pipeline,
        dispatch:shader.dispatch,
      });
    }
    const scratchPartials = maxPartialBytes ? createBuffer(maxPartialBytes, GPUBufferUsage.STORAGE, `${label} instancenorm partials`) : null;
    const scratchAffine = maxAffineBytes ? createBuffer(maxAffineBytes, GPUBufferUsage.STORAGE, `${label} instancenorm affine`) : null;
    raw = null;
    const activationNames = new Set([graph.input, ...steps.map((step) => step.output)]);
    const consumerCounts = new Map([[plan.outputName, 1]]);
    for (const step of steps) {
      for (const name of [step.input, step.otherInput, step.concatInput]) {
        if (name && activationNames.has(name)) {
          consumerCounts.set(name, (consumerCounts.get(name) || 0) + 1);
        }
      }
    }
    const outputBytes=product(dims)*outputChannels*4;
    const query=timestamps?device.createQuerySet({type:'timestamp',count:steps.length*2}):null;
    const querySize=steps.length*16;
    const resolve=timestamps?createBuffer(querySize,GPUBufferUsage.QUERY_RESOLVE|GPUBufferUsage.COPY_SRC,'timings'):null;
    const queryRead=timestamps?createBuffer(querySize,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ,'timings readback'):null;
    setupScopesOpen = false;
    const [validation, oom] = await drainGpuErrorScopes(device);
    if (oom.error) throw new Error(`${label} ${gpuErrorText(oom.error, true)}`);
    if (validation.error) throw new Error(`${label} ${gpuErrorText(validation.error)}`);
    if (failure) throw failure;
    const rejected = [validation, oom].find(scope => Object.hasOwn(scope, 'rejection'));
    if (rejected) throw rejected.rejection;
    const session={inputNames:[graph.input],outputNames:[graph.output],implementation:`${label.toLowerCase()}-blocked-fp32-v1`,profile:[],
      async run(feeds) {
        if(released || running || failure)throw failure||new Error(`${label} GPU session is released or busy.`);
        const tensor=feeds[graph.input];
        if(!tensor || tensor.type!=='float32' || !same(tensor.dims,[1,inputChannels,...dims]))throw new Error('GPU input does not match the session shape.');
        running=true;
        // The previous output is handed out over the mapped readback; a caller that
        // never disposed it loses its view here rather than failing the next run.
        unmapRead();
        device.pushErrorScope('out-of-memory');device.pushErrorScope('validation');
        let result;
        let operationError;
        let failed = false;
        let inputRead = false;
        const live = new Map();
        const destroyLive = () => {
          for (const buffer of live.values()) buffer.destroy();
          live.clear();
        };
        try {
          const data=await tensor.getData();
          const voxels = product(dims);
          if(data.length!==voxels*inputChannels)throw new Error('GPU input size mismatch.');
          inputRead = true;
          let uploadData = data;
          if (inputChannels > 1) {
            uploadData = new Float32Array(voxels * inputChannels);
            for (let c = 0; c < inputChannels; c++) {
              const base = c * voxels;
              for (let v = 0; v < voxels; v++) uploadData[v * inputChannels + c] = data[base + v];
            }
          }
          const remaining = new Map(consumerCounts);
          const activationUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
          const inputBuffer = createBuffer(voxels * inputChannels * 4, activationUsage, `${label} activation ${graph.input}`);
          live.set(graph.input, inputBuffer);
          device.queue.writeBuffer(inputBuffer,0,uploadData);
          const submitPass = async (passName, layout, pipeline, dispatch, bindBuffers, passQuery) => {
            const bind = device.createBindGroup({
              layout,
              entries: bindBuffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
            });
            const encoder=device.createCommandEncoder();
            const pass=encoder.beginComputePass({label:passName,...passQuery});
            pass.setPipeline(pipeline);pass.setBindGroup(0,bind);pass.dispatchWorkgroups(...dispatch);pass.end();
            device.queue.submit([encoder.finish()]);
            await device.queue.onSubmittedWorkDone();
            if(failure)throw failure;
          };
          // A full-volume U-Net can occupy a Metal command buffer for tens of seconds.
          // Complete each layer separately, preserving all shaders, bindings and graph order.
          // Allocate each activation at its exact size and destroy it once its last consumer
          // finishes, so inactive full-resolution buffers do not stay resident across passes.
          for(let i=0;i<steps.length;i++) {
            const step=steps[i];
            const outputBuffer = createBuffer(step.bytes, activationUsage, `${label} activation ${step.name}`);
            live.set(step.output, outputBuffer);
            const passQuery = query ? { timestampWrites: { querySet: query, beginningOfPassWriteIndex: i * 2, endOfPassWriteIndex: i * 2 + 1 } } : {};
            if (step.instanceNorm) {
              const { reduce, finalize, apply } = step.instanceNorm;
              await submitPass(`${step.name}_reduce`, reduce.layout, reduce.pipeline, reduce.dispatch, [live.get(step.input), dummy, dummy, scratchPartials], {});
              await submitPass(`${step.name}_finalize`, finalize.layout, finalize.pipeline, finalize.dispatch, [scratchPartials, dummy, step.params, scratchAffine], {});
              await submitPass(step.name, apply.layout, apply.pipeline, apply.dispatch, [live.get(step.input), dummy, scratchAffine, outputBuffer], passQuery);
            } else {
              const bindBuffers = [
                live.get(step.input),
                step.otherInput ? live.get(step.otherInput) : step.other,
                step.params,
                outputBuffer,
                ...(step.concatInput ? [live.get(step.concatInput)] : []),
              ];
              await submitPass(step.name, step.layout, step.pipeline, step.dispatch, bindBuffers, passQuery);
            }
            for (const name of [step.input, step.otherInput, step.concatInput]) {
              if (!name || !remaining.has(name)) continue;
              const left = remaining.get(name) - 1;
              remaining.set(name, left);
              if (!left) {
                live.get(name)?.destroy();
                live.delete(name);
              }
            }
            if (!remaining.get(step.output)) {
              outputBuffer.destroy();
              live.delete(step.output);
            }
          }
          read = createBuffer(outputBytes, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ, `${label} output readback`);
          const encoder=device.createCommandEncoder();
          encoder.copyBufferToBuffer(live.get(plan.outputName),0,read,0,outputBytes);
          if(query){encoder.resolveQuerySet(query,0,steps.length*2,resolve,0);encoder.copyBufferToBuffer(resolve,0,queryRead,0,querySize);}
          device.queue.submit([encoder.finish()]);
          await read.mapAsync(GPUMapMode.READ);
          destroyLive();
          const mapping={};
          mappedOutput=mapping;
          // The output is a view over the mapped readback, not a copy: a full-volume
          // posterior is 0.9 GB, and the caller copies what it keeps before disposing.
          const output=new Float32Array(read.getMappedRange(0,outputBytes));
          if(query) {
            await queryRead.mapAsync(GPUMapMode.READ);
            try{const times=new BigUint64Array(queryRead.getMappedRange());session.profile=steps.map((s,i)=>({name:s.name,op:s.op,milliseconds:Number(times[i*2+1]-times[i*2])/1e6}));}finally{queryRead.unmap();}
          }
          if(failure)throw failure;
          result = {[graph.output]:{
            dims:[1,outputChannels,...dims],
            type:'float32',
            async getData() {
              if(mappedOutput!==mapping || released || failure)throw failure||new Error(`${label} GPU output is no longer available.`);
              return output;
            },
            dispose(){if(mappedOutput===mapping)unmapRead();},
          }};
        } catch (error) {
          failed = true;
          operationError = error;
          destroyLive();
          unmapRead();
        }
        // Drain both scopes even if a driver throws synchronously while popping one.
        const scopes = await drainGpuErrorScopes(device);
        running = false;
        if (failed && inputRead && scopes[1]?.error) {
          throw new Error(`${label} GPU inference failed: ${gpuErrorText(scopes[1].error, true)}`);
        }
        if (failed) throw failure || operationError;
        const scopedIndex = scopes[1]?.error ? 1 : scopes.findIndex(scope => scope.error);
        if (scopedIndex >= 0) {
          unmapRead();
          throw new Error(`${label} GPU inference failed: ${gpuErrorText(scopes[scopedIndex].error, scopedIndex === 1)}`);
        }
        const rejected = scopes.find(scope => Object.hasOwn(scope, 'rejection'));
        if (rejected) {
          unmapRead();
          throw rejected.rejection;
        }
        return result;
      },
      async release(){if(!released){released=true;unmapRead();device.destroy();}},
    };
    return session;
  } catch (error) {
    const oom = setupScopesOpen ? (await drainGpuErrorScopes(device))[1].error : null;
    released = true;
    device.destroy();
    if (oom) throw new Error(`${label} ${gpuErrorText(oom, true)}`);
    throw error;
  }
}
