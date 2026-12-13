import { test } from 'node:test';
import assert from 'node:assert/strict';
import synthseg from '../../synthseg/src/gpu-model.json' with { type: 'json' };
import synthsr from '../../synthsr/src/gpu-model.json' with { type: 'json' };
import { planGpuGraph, decodeFloat16, convTranspose3dShader, convTranspose3dDispatch, packConvTransposeWeights } from '../src/gpu-unet/index.js';
import { assertGpuBufferSupported, elementShader, instanceNormShaders } from '../src/gpu-unet/session.js';
import { conv3dShader } from '../src/gpu-unet/conv3d.js';
import { slabPlan } from '../src/streamed-onnx/session.js';

const CLASSES = 33;

for (const dims of [[128,128,128],[192,224,160]]) {
  test(`SynthSeg plan reuses buffers without clobbering a live tensor: ${dims}`,()=>{
    const plan=planGpuGraph(dims,synthseg,{outputChannels:CLASSES,label:'SynthSeg'});
    const live=new Map([[synthseg.input,0]]),remaining=new Map(),used=new Set([0]);
    for(const node of plan.nodes)for(const input of node.inputs)if(!synthseg.tensors[input] && input)remaining.set(input,(remaining.get(input)||0)+1);
    for(const node of plan.nodes) {
      assert.ok(![...live.values()].includes(node.slot),`${node.name} overwrites a live tensor`);
      // Every slot stays allocated for the session, so a tensor that fits no free slot grows one.
      if(!used.has(node.slot))assert.ok([...used].every(slot=>[...live.values()].includes(slot)),`${node.name} adds a slot while one is free`);
      used.add(node.slot);
      for(let i=0;i<node.inputs.length;i++)if(live.has(node.inputs[i]))assert.equal(node.inputSlots[i],live.get(node.inputs[i]));
      assert.ok(plan.slots[node.slot].bytes>=node.shape.dims.reduce((a,b)=>a*b,4*node.shape.channels));
      live.set(node.output,node.slot);
      for(const input of node.inputs)if(remaining.has(input)) {
        remaining.set(input,remaining.get(input)-1);if(!remaining.get(input))live.delete(input);
      }
    }
    assert.deepEqual(plan.outputShape,{dims,channels:CLASSES});
    assert.equal(plan.nodes.filter(n=>n.op==='Concat').length,4);
    assert.equal(plan.nodes.filter(n=>n.op==='Softmax').length,1);
    for(const node of plan.nodes.filter(n=>n.op==='Conv'))assert.equal(node.shape.channels%4,0,`${node.name} is not padded to a multiple of four`);
    assert.equal(plan.nodes.find(n=>n.name==='unet_likelihood').shape.channels,36);
    assert.equal(live.size,1);
    assert.equal([...live.values()][0],plan.outputSlot);
  });
}

test('the full-volume SynthSeg plan uses six activation slots below 4 GiB',()=>{
  const plan=planGpuGraph([192,224,160],synthseg,{outputChannels:CLASSES,label:'SynthSeg'});
  const total=plan.slots.reduce((sum,slot)=>sum+slot.bytes,0);
  assert.equal(plan.slots.length,6);
  assert.ok(total<=4*2**30,`${(total/2**30).toFixed(2)} GiB of activation buffers`);
  assert.equal(Math.max(...plan.slots.map(slot=>slot.bytes)),192*224*160*72*4);
});

test('SynthSR still plans to a single output channel with the same node counts',()=>{
  const plan=planGpuGraph([32,32,32],synthsr,{label:'SynthSR'});
  assert.deepEqual(plan.outputShape,{dims:[32,32,32],channels:1});
  assert.equal(plan.nodes.filter(n=>n.op==='Conv').length,23);
  assert.equal(plan.nodes.filter(n=>n.elu).length,18);
  assert.equal(plan.nodes.filter(n=>n.op==='BatchNormalization').length,9);
});

test('the padded classifier head compiles as a blocked convolution',()=>{
  const code=conv3dShader({dims:[32,32,32],inputChannels:24,outputChannels:36,kernel:1});
  assert.match(code,/@workgroup_size/);
  assert.doesNotMatch(code,/@binding\(4\)/);
});

test('fused Concat+Conv3D reads split channels from bindings 0 and 4 and rejects invalid splits',()=>{
  const code=conv3dShader({dims:[32,32,32],inputChannels:72,outputChannels:24,kernel:3,elu:true,concatInputChannels:24});
  assert.match(code,/@group\(0\) @binding\(4\) var<storage,read> concatInput: array<f32>;/);
  assert.match(code,/if \(channel < 24u\) \{ return input\[voxel\*24u\+channel\]; \}/);
  assert.match(code,/return concatInput\[voxel\*48u\+channel-24u\];/);
  for (const invalid of [-1, 72, 73, 1.5]) {
    assert.throws(
      () => conv3dShader({dims:[32,32,32],inputChannels:72,outputChannels:24,concatInputChannels:invalid}),
      /Invalid fused Concat channel split/,
    );
  }
});

test('caller ceilings are optional and adapter buffer limits always apply', () => {
  const limits = { maxStorageBufferBindingSize: 4 * 2 ** 30, maxBufferSize: 4 * 2 ** 30 };
  assert.throws(
    () => assertGpuBufferSupported(2.25 * 2 ** 30, limits, { label: 'SynthSeg' }),
    /needs a 2,304 MiB GPU buffer, above the validated 2,047 MiB limit for SynthSeg.*native SynthSeg/s,
  );
  assert.doesNotThrow(() => assertGpuBufferSupported(2.8 * 2 ** 30, limits, {
    label: 'SynthSR',
    maxValidatedBufferSize: Number.POSITIVE_INFINITY,
  }));
  assert.throws(
    () => assertGpuBufferSupported(2.5 * 2 ** 30, limits, {
      label: 'Limited U-Net',
      maxValidatedBufferSize: 2.25 * 2 ** 30,
    }),
    /above the validated 2,304 MiB limit for Limited U-Net/,
  );
  assert.throws(
    () => assertGpuBufferSupported(2.8 * 2 ** 30, { maxStorageBufferBindingSize: 2.5 * 2 ** 30, maxBufferSize: 4 * 2 ** 30 }, {
      label: 'SynthSR',
      maxValidatedBufferSize: Number.POSITIVE_INFINITY,
      bufferLimitHelp: 'Choose tiled mode.',
    }),
    /needs a 2,868 MiB GPU buffer but this device allows 2,560 MiB.*Choose tiled mode/s,
  );
});

// SwiftShader allows 1 GiB; a volume just above it must not read as "1.0 GiB but allows 1.0 GiB".
test('the buffer-limit message keeps the need and the limit apart', () => {
  const limits = { maxStorageBufferBindingSize: 2 ** 30, maxBufferSize: 2 ** 30 };
  assert.throws(
    () => assertGpuBufferSupported(2 ** 30 + 2 ** 20, limits, { label: 'SynthSR', maxValidatedBufferSize: Number.POSITIVE_INFINITY }),
    /needs a 1,025 MiB GPU buffer but this device allows 1,024 MiB/,
  );
  assert.throws(
    () => assertGpuBufferSupported(2 ** 30 + 1, limits, { label: 'SynthSR', maxValidatedBufferSize: Number.POSITIVE_INFINITY }),
    /needs a 1,025 MiB GPU buffer but this device allows 1,024 MiB/,
  );
});

// Channel-major posteriors make the readback NCDHW, so no host transpose is needed.
test('Softmax stores posteriors channel-major',()=>{
  const dims=[32,32,32],voxels=32**3;
  const plan=planGpuGraph(dims,synthseg,{outputChannels:CLASSES,label:'SynthSeg'});
  const softmax=plan.nodes.find(n=>n.op==='Softmax');
  assert.equal(softmax.inputShape.channels,36);
  assert.ok(plan.slots[softmax.slot].bytes>=voxels*CLASSES*4);
  const {code}=elementShader(softmax);
  assert.match(code,new RegExp(`result\\[k\\*${voxels}u\\+i\\]=e;`));
  assert.doesNotMatch(code,/result\[i\*/);
});

test('growing free slots preserves skips, duplicate inputs, aliases and a retained graph output', () => {
  for (let seed = 1; seed <= 128; seed++) {
    let state = seed;
    const random = n => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
    const graph = { input: 'image', output: 'head', tensors: {}, nodes: [] };
    const names = ['image'], channels = new Map([['image', 1]]);
    const add = (op, inputs, attrs, count) => {
      const output = `tensor${graph.nodes.length}`;
      graph.nodes.push({ name: output, output, op, inputs, attrs });
      names.push(output);
      channels.set(output, count);
      return output;
    };
    let previous = 'image';
    for (let i = 0; i < 48; i++) {
      const count = channels.get(previous), choice = random(5);
      if (choice === 0) {
        previous = add('Identity', [previous], {}, count);
      } else if (choice === 1 && count < 64) {
        // A second read of the same tensor must not free it after the first input.
        const other = random(2) ? previous : names[random(names.length)];
        previous = add('Concat', [previous, other], { axis: 1 }, count + channels.get(other));
      } else if (choice === 2) {
        previous = add('Add', [previous, previous], {}, count);
      } else {
        const outputChannels = 4 * (1 + random(8)), weight = `weight${i}`;
        graph.tensors[weight] = { dims: [outputChannels, count, 1, 1, 1] };
        previous = add('Conv', [previous, weight], { strides: [1, 1, 1], pads: [0, 0, 0, 0, 0, 0] }, outputChannels);
      }
    }
    graph.nodes.push({ name: 'head', output: 'head', op: 'Elu', inputs: [previous], attrs: { alpha: 1 } });
    // An exported tensor stays live even when later nodes also consume it.
    graph.nodes.push({ name: 'tail', output: 'tail', op: 'Elu', inputs: ['head'], attrs: { alpha: 1 } });
    const plan = planGpuGraph([32, 32, 32], graph, { outputChannels: channels.get(previous) });
    const lastUse = new Map([['head', Infinity]]);
    plan.nodes.forEach((node, index) => {
      for (const input of node.inputs) if (input !== 'head') lastUse.set(input, index);
    });
    const live = new Map([['image', 0]]);
    for (const [index, node] of plan.nodes.entries()) {
      assert.ok(![...live.values()].includes(node.slot), `seed ${seed}: ${node.name} overwrites a live tensor`);
      for (const [i, input] of node.inputs.entries()) {
        if (live.has(input)) assert.equal(node.inputSlots[i], live.get(input));
      }
      live.set(node.output, node.slot);
      for (const name of live.keys()) if ((lastUse.get(name) ?? -1) <= index) live.delete(name);
      assert.ok(plan.slots[node.slot].bytes >= node.shape.dims.reduce((a, b) => a * b, node.shape.channels * 4));
    }
    assert.equal(live.get('head'), plan.outputSlot);
  }
});

test('decodeFloat16 decodes normal, zero, negative, and subnormal half-precision values', () => {
  const buf = new ArrayBuffer(10);
  const view = new DataView(buf);
  view.setUint16(0, 0x0000, true); // +0
  view.setUint16(2, 0x3c00, true); // 1.0
  view.setUint16(4, 0xc000, true); // -2.0
  view.setUint16(6, 0x3555, true); // ~0.33325195
  view.setUint16(8, 0x0001, true); // smallest positive subnormal 2^-24
  const out = decodeFloat16(new Uint8Array(buf), 0, 10);
  assert.equal(out[0], 0);
  assert.equal(out[1], 1);
  assert.equal(out[2], -2);
  assert.ok(Math.abs(out[3] - 0.333251953125) < 1e-6);
  assert.equal(out[4], 2 ** -24);
});

test('polyphase ConvTranspose3D packing matches direct ConvTranspose3D(k=4, s=2, p=1)', () => {
  const id = 4, ih = 4, iw = 4, ci = 2, co = 4;
  const od = 8, oh = 8, ow = 8;
  const input = Float32Array.from({ length: id * ih * iw * ci }, (_, i) => Math.sin(i * 0.37));
  const weight = Float32Array.from({ length: ci * co * 64 }, (_, i) => Math.cos(i * 0.19));
  // Reference direct ConvTranspose3D(k=4, s=2, p=1) in NDHWC
  const expected = new Float32Array(od * oh * ow * co);
  for (let ix = 0; ix < id; ix++) for (let iy = 0; iy < ih; iy++) for (let iz = 0; iz < iw; iz++) {
    for (let kx = 0; kx < 4; kx++) for (let ky = 0; ky < 4; ky++) for (let kz = 0; kz < 4; kz++) {
      const ox = ix * 2 + kx - 1, oy = iy * 2 + ky - 1, oz = iz * 2 + kz - 1;
      if (ox < 0 || oy < 0 || oz < 0 || ox >= od || oy >= oh || oz >= ow) continue;
      const kIdx = (kx * 4 + ky) * 4 + kz;
      for (let i = 0; i < ci; i++) {
        const xv = input[((ix * ih + iy) * iw + iz) * ci + i];
        for (let o = 0; o < co; o++) {
          expected[((ox * oh + oy) * ow + oz) * co + o] += xv * weight[(i * co + o) * 64 + kIdx];
        }
      }
    }
  }
  // Polyphase evaluation using packed weights (exact arithmetic of convTranspose3dShader)
  const packed = packConvTransposeWeights(weight, [ci, co, 4, 4, 4], co);
  const got = new Float32Array(od * oh * ow * co);
  for (let phase = 0; phase < 8; phase++) {
    const px = (phase >> 2) & 1, py = (phase >> 1) & 1, pz = phase & 1;
    for (let qx = 0; qx < id; qx++) for (let qy = 0; qy < ih; qy++) for (let qz = 0; qz < iw; qz++) {
      const ox = qx * 2 + px, oy = qy * 2 + py, oz = qz * 2 + pz;
      for (let tap = 0; tap < 8; tap++) {
        const a = (tap >> 2) & 1, b = (tap >> 1) & 1, c = tap & 1;
        const ix = qx + px - a, iy = qy + py - b, iz = qz + pz - c;
        if (ix < 0 || iy < 0 || iz < 0 || ix >= id || iy >= ih || iz >= iw) continue;
        for (let i = 0; i < ci; i++) {
          const xv = input[((ix * ih + iy) * iw + iz) * ci + i];
          for (let o = 0; o < co; o++) {
            got[((ox * oh + oy) * ow + oz) * co + o] += xv * packed[((phase * 8 + tap) * ci + i) * co + o];
          }
        }
      }
    }
  }
  let maxDiff = 0;
  for (let i = 0; i < got.length; i++) maxDiff = Math.max(maxDiff, Math.abs(got[i] - expected[i]));
  assert.ok(maxDiff < 1e-5, `polyphase ConvTranspose3D maxDiff=${maxDiff}`);
  const code = convTranspose3dShader({ inputDims: [16, 16, 16], inputChannels: 8, outputChannels: 4 });
  assert.match(code, /phaseOffset/);
  assert.deepEqual(convTranspose3dDispatch([16, 16, 16], 4), [32, 1, 8]);
});

test('planGpuGraph plans 2-channel LST-AI ops (DownConv, UpConv, fused InstanceNorm+LeakyRelu, Sigmoid)', () => {
  const mini = {
    input: 'input',
    output: 'out_seg',
    tensors: {
      w1: { dims: [8, 2, 3, 3, 3] },
      g1: { dims: [8] }, b1: { dims: [8] },
      wd: { dims: [16, 8, 4, 4, 4] },
      gd: { dims: [16] }, bd: { dims: [16] },
      wu: { dims: [16, 8, 4, 4, 4] },
      gu: { dims: [8] }, bu: { dims: [8] },
      wc: { dims: [8, 16, 3, 3, 3] },
      wo: { dims: [1, 8, 1, 1, 1] }, bo: { dims: [1] },
    },
    nodes: [
      { name: 'c1', op: 'Conv', inputs: ['input', 'w1'], output: 't1', attrs: { kernel_shape: [3, 3, 3], strides: [1, 1, 1], pads: [1, 1, 1, 1, 1, 1] } },
      { name: 'in1', op: 'InstanceNormalization', inputs: ['t1', 'g1', 'b1'], output: 't2', attrs: { epsilon: 1e-3 } },
      { name: 'lr1', op: 'LeakyRelu', inputs: ['t2'], output: 'skip', attrs: { alpha: 0.3 } },
      { name: 'down', op: 'Conv', inputs: ['skip', 'wd'], output: 't3', attrs: { kernel_shape: [4, 4, 4], strides: [2, 2, 2], pads: [1, 1, 1, 1, 1, 1] } },
      { name: 'ind', op: 'InstanceNormalization', inputs: ['t3', 'gd', 'bd'], output: 't4', attrs: { epsilon: 1e-3 } },
      { name: 'lrd', op: 'LeakyRelu', inputs: ['t4'], output: 't5', attrs: { alpha: 0.3 } },
      { name: 'up', op: 'ConvTranspose', inputs: ['t5', 'wu'], output: 't6', attrs: { kernel_shape: [4, 4, 4], strides: [2, 2, 2], pads: [1, 1, 1, 1, 1, 1] } },
      { name: 'inu', op: 'InstanceNormalization', inputs: ['t6', 'gu', 'bu'], output: 't7', attrs: { epsilon: 1e-3 } },
      { name: 'lru', op: 'LeakyRelu', inputs: ['t7'], output: 't8', attrs: { alpha: 0.3 } },
      { name: 'cat', op: 'Concat', inputs: ['skip', 't8'], output: 't9', attrs: { axis: 1 } },
      { name: 'c2', op: 'Conv', inputs: ['t9', 'wc'], output: 't10', attrs: { kernel_shape: [3, 3, 3], strides: [1, 1, 1], pads: [1, 1, 1, 1, 1, 1] } },
      { name: 'head', op: 'Conv', inputs: ['t10', 'wo', 'bo'], output: 't11', attrs: { kernel_shape: [1, 1, 1], strides: [1, 1, 1], pads: [0, 0, 0, 0, 0, 0] } },
      { name: 'sig', op: 'Sigmoid', inputs: ['t11'], output: 'out_seg', attrs: {} },
    ],
  };
  const plan = planGpuGraph([32, 32, 32], mini, { inputChannels: 2, outputChannels: 1, label: 'LST-AI' });
  assert.deepEqual(plan.outputShape, { dims: [32, 32, 32], channels: 1 });
  const inNodes = plan.nodes.filter(n => n.op === 'InstanceNormalization');
  assert.equal(inNodes.length, 3);
  assert.ok(inNodes.every(n => n.leakyAlpha === 0.3));
  const spec = instanceNormShaders(inNodes[0]);
  assert.match(spec.apply.code, /\* 0\.3/);
  const downNode = plan.nodes.find(n => n.name === 'down');
  assert.deepEqual(downNode.shape, { dims: [16, 16, 16], channels: 16 });
  assert.match(conv3dShader({ dims: downNode.shape.dims, inputDims: downNode.inputShape.dims, inputChannels: 8, outputChannels: 16, kernel: 4, stride: 2, pad: 1, bias: false }), /\* 2/);
  const sig = plan.nodes.find(n => n.op === 'Sigmoid');
  assert.match(elementShader(sig).code, /1\.0\/\(1\.0\+exp\(-input\[i\]\)\)/);
  // Check slabPlan covers full depth cleanly for DownConv and UpConv
  const downSlabs = slabPlan(downNode, 16 * 16 * 16 * 8);
  assert.equal(downSlabs[0].start, 0);
  assert.equal(downSlabs.at(-1).end, 16);
  const upNode = plan.nodes.find(n => n.name === 'up');
  const upSlabs = slabPlan(upNode, 32 * 32 * 8 * 8);
  assert.equal(upSlabs[0].start, 0);
  assert.equal(upSlabs.at(-1).end, 32);
  assert.ok(upSlabs.every(s => s.start % 2 === 0 && s.end % 2 === 0));
});
