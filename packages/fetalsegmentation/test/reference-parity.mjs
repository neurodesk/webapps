/**
 * Automated real-data container parity test against the official Neurodesk
 * `fetalsegmentation_20241116_20260722` SVRTK BOUNTI container.
 *
 * Uses the pinned CC0 dHCP 30-week 3T T2w fetal brain MRI volume, pinned FP16-weight /
 * FP32-compute ONNX models via ONNX Runtime Web (WASM), and the pinned reference
 * container BOUNTI 19-label and BET 1-label outputs (cached under $TMPDIR).
 *
 * Run via:
 *   pnpm --filter @neurodesk/fetalsegmentation test:reference
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as ort from 'onnxruntime-web';
import {
  BOUNTI_LABELS,
  parseNifti3D,
  resolveSegmentationPlan,
  segmentFetalBrain,
} from '../src/index.js';

const CONV_TRANSPOSE_OP_TAG = Buffer.concat([Buffer.from([0x22, 0x0d]), Buffer.from('ConvTranspose')]);

const REV = '6f87eaf664807f468de826e93fd300a05826fb7d';
const BASE = `https://huggingface.co/datasets/neurodeskorg/webapps/resolve/${REV}/fetalsegmentation`;

const ASSETS = {
  input: {
    url: `${BASE}/examples/dhcp-fetal-t2w-30w.nii.gz`,
    sha256: '68545a5b60a4c66f506083d583138f85f1f0cca46c39524352baf27395fd9b12',
    name: 'dhcp-fetal-t2w-30w.nii.gz',
  },
  refBounti: {
    url: `${BASE}/validation/dhcp-fetal-t2w-30w-ref-bounti-19.nii.gz`,
    sha256: '4d0683193f9cd9cb9e0ed896593d9e5120d0beee1465c54921d8d9afe70bf2ed',
    name: 'dhcp-fetal-t2w-30w-ref-bounti-19.nii.gz',
  },
  refBet: {
    url: `${BASE}/validation/dhcp-fetal-t2w-30w-ref-bet-1.nii.gz`,
    sha256: '708c2c6b7a371482a1403a6880f4e9974fa64ac8031e61aa5898b97104aeed68',
    name: 'dhcp-fetal-t2w-30w-ref-bet-1.nii.gz',
  },
};

async function fetchCached({ url, sha256, name }) {
  const dir = join(process.env.TMPDIR || tmpdir(), 'fetalsegmentation-parity-cache');
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, name);
  try {
    const existing = await readFile(filePath);
    if (createHash('sha256').update(existing).digest('hex') === sha256) return existing;
  } catch {
    // Download below
  }
  const resp = await fetch(url);
  assert.equal(resp.ok, true, `Failed to fetch ${url}: HTTP ${resp.status}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  assert.equal(createHash('sha256').update(buf).digest('hex'), sha256, `SHA-256 mismatch for ${name}`);
  await writeFile(filePath, buf);
  return buf;
}

function computeParityMetrics(pred, ref) {
  assert.equal(pred.length, ref.length);
  const perLabel = [];
  let fgInter = 0;
  let fgPred = 0;
  let fgRef = 0;

  for (let i = 0; i < pred.length; i++) {
    const p = pred[i];
    const r = Math.round(ref[i]);
    if (p > 0) fgPred += 1;
    if (r > 0) fgRef += 1;
    if (p > 0 && p === r) fgInter += 1;
  }

  for (const entry of BOUNTI_LABELS) {
    const k = entry.id;
    let pCount = 0;
    let rCount = 0;
    let inter = 0;
    for (let i = 0; i < pred.length; i++) {
      const p = pred[i] === k;
      const r = Math.round(ref[i]) === k;
      if (p) pCount += 1;
      if (r) rCount += 1;
      if (p && r) inter += 1;
    }
    const dice = pCount + rCount > 0 ? (2 * inter) / (pCount + rCount) : 1;
    const volDiffPct = rCount > 0 ? ((pCount - rCount) / rCount) * 100 : 0;
    perLabel.push({ id: k, name: entry.name, dice, volDiffPct, pCount, rCount });
  }

  const macroDice = perLabel.reduce((s, r) => s + r.dice, 0) / perLabel.length;
  const minEntry = perLabel.reduce((a, b) => (a.dice <= b.dice ? a : b));
  const microDice = fgPred + fgRef > 0 ? (2 * fgInter) / (fgPred + fgRef) : 1;
  const meanAbsVolDiffPct = perLabel.reduce((s, r) => s + Math.abs(r.volDiffPct), 0) / perLabel.length;
  return { perLabel, macroDice, minEntry, microDice, meanAbsVolDiffPct };
}

test('pure-JS + ONNX Runtime Web matches SVRTK BOUNTI container across all 19 labels and BET on real 30w dHCP fetal MRI', async () => {
  const plan = resolveSegmentationPlan({ protocol: 'bounti', mode: 'standard' });
  const [inputBytes, refBountiBytes, refBetBytes] = await Promise.all([
    fetchCached(ASSETS.input),
    fetchCached(ASSETS.refBounti),
    fetchCached(ASSETS.refBet),
  ]);

  const inputVol = parseNifti3D(inputBytes);
  const refBountiVol = parseNifti3D(refBountiBytes);
  const refBetVol = parseNifti3D(refBetBytes);

  const modelBytesMap = new Map();
  for (const model of plan.allModels) {
    const bytes = await fetchCached({ url: model.url, sha256: model.sha256, name: model.filename });
    assert.equal(bytes.includes(CONV_TRANSPOSE_OP_TAG), false, `${model.filename} must not contain ConvTranspose ops`);
    modelBytesMap.set(model.id, bytes);
  }

  const result = await segmentFetalBrain({
    volume: inputVol,
    plan,
    gaWeeks: 30,
    runModel: async (model, fn) => {
      const sess = await ort.InferenceSession.create(modelBytesMap.get(model.id), {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
      try {
        return await fn(async (patchData, [pd, ph, pw]) => {
          const input = new ort.Tensor('float32', patchData, [1, 1, pd, ph, pw]);
          let outputs;
          try {
            outputs = await sess.run({ input });
            return new Float32Array(outputs.logits.data);
          } finally {
            input.dispose();
            for (const o of Object.values(outputs || {})) o.dispose();
          }
        });
      } finally {
        await sess.release();
      }
    },
  });

  // 1. BET binary brain mask parity
  let betInter = 0, betP = 0, betR = 0;
  for (let i = 0; i < result.betMask.length; i++) {
    const p = result.betMask[i] > 0;
    const r = refBetVol.data[i] > 0.5;
    if (p) betP++;
    if (r) betR++;
    if (p && r) betInter++;
  }
  const betDice = (2 * betInter) / (betP + betR);

  // 2. BOUNTI 19-label parity
  const metrics = computeParityMetrics(result.labels, refBountiVol.data);

  console.log(`\nReal-data SVRTK container parity on dhcp-fetal-t2w-30w.nii.gz:`);
  console.log(`  BET Dice:        ${betDice.toFixed(4)}`);
  console.log(`  BOUNTI Macro:    ${metrics.macroDice.toFixed(4)}`);
  console.log(`  BOUNTI Micro:    ${metrics.microDice.toFixed(4)}`);
  console.log(`  BOUNTI Min:      ${metrics.minEntry.dice.toFixed(4)} (L${metrics.minEntry.id} ${metrics.minEntry.name})`);
  console.log(`  Mean |VolDiff%|: ${metrics.meanAbsVolDiffPct.toFixed(2)}%`);
  for (const row of metrics.perLabel) {
    console.log(`    L${String(row.id).padStart(2, ' ')} ${row.name.padEnd(25)} Dice=${row.dice.toFixed(4)}  VolDiff=${row.volDiffPct >= 0 ? '+' : ''}${row.volDiffPct.toFixed(2)}%`);
  }

  assert.ok(betDice >= 0.995, `Expected BET Dice >= 0.995, got ${betDice.toFixed(4)}`);
  assert.ok(metrics.macroDice >= 0.96, `Expected BOUNTI macro Dice >= 0.96, got ${metrics.macroDice.toFixed(4)}`);
  assert.ok(metrics.microDice >= 0.958, `Expected BOUNTI micro Dice >= 0.958, got ${metrics.microDice.toFixed(4)}`);
  assert.ok(metrics.minEntry.dice >= 0.92, `Expected min per-label Dice >= 0.92, got ${metrics.minEntry.dice.toFixed(4)} on ${metrics.minEntry.name}`);
  assert.ok(metrics.meanAbsVolDiffPct <= 4.0, `Expected mean |volume diff| <= 4.0%, got ${metrics.meanAbsVolDiffPct.toFixed(2)}%`);
  assert.equal(result.volumetry.detectedCount, 19);
  assert.ok(result.volumetry.structures.find((s) => s.id === 18).normative !== null);
  assert.ok(result.volumetry.structures.find((s) => s.id === 19).normative !== null);
});

test('BOUNTI Early AttentionUNet ONNX model verifies checksum, contains no ConvTranspose ops, and outputs finite 20-class logits', async () => {
  const earlyPlan = resolveSegmentationPlan({ protocol: 'bounti-early', mode: 'standard', skipBet: true });
  const earlyModel = earlyPlan.bountiModels[0];
  const bytes = await fetchCached({ url: earlyModel.url, sha256: earlyModel.sha256, name: earlyModel.filename });
  assert.equal(bytes.includes(CONV_TRANSPOSE_OP_TAG), false, 'WebGPU-native model must not contain ConvTranspose ops');

  const sess = await ort.InferenceSession.create(bytes, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  try {
    const patch = new Float32Array(16 * 16 * 16).fill(0.5);
    const input = new ort.Tensor('float32', patch, [1, 1, 16, 16, 16]);
    let outputs;
    try {
      outputs = await sess.run({ input });
      assert.deepEqual(outputs.logits.dims, [1, 20, 16, 16, 16]);
      const data = outputs.logits.data;
      let finiteCount = 0;
      for (let i = 0; i < data.length; i++) {
        if (Number.isFinite(data[i])) finiteCount += 1;
      }
      assert.equal(finiteCount, data.length);
    } finally {
      input.dispose();
      for (const o of Object.values(outputs || {})) o.dispose();
    }
  } finally {
    await sess.release();
  }
});
