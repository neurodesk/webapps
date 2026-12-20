// Runs packages/sdc's Synb0-DisCo module (src/synb0, Node runtime) on one audit session and one
// b0 direction, with the same inputs as synb0_fast.py: the session's b0 as a one-volume series
// (bval 0) and prep/t1_raw. Writes the field, the synthetic b0 and the intermediates for the
// comparison with the validated Python driver (variant final2).
//   node node_run.mjs <session> <pa|ap> <out dir> [--root R] [--threads N]
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';

const WEBAPPS = new URL('../../../../', import.meta.url).pathname.replace(/\/$/, '');
const V = process.env.SYNB0_WORK;
if (!V) throw new Error('Set SYNB0_WORK.');
const { correctSynb0 } = await import(`${WEBAPPS}/packages/sdc/src/synb0/pipeline.js`);
const { nodeRuntime, readAssets } = await import(`${WEBAPPS}/packages/sdc/src/synb0/node.js`);

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { root: { type: 'string', default: `${process.env.SDC_AUDIT}/runs` }, threads: { type: 'string', default: '8' } },
});
const [session, direction, out] = positionals;
const src = join(values.root, session, `synb0_${direction}`, 'INPUTS');
const t1Path = join(values.root, session, 'prep', 't1_raw.nii.gz');
// acqparams.txt (FSL): "0 ±1 0 readout"; on these plumb grids FSL's y is the file's j.
const [vx, vy, vz, readout] = (await readFile(join(src, 'acqparams.txt'), 'utf8')).trim().split('\n')[0].trim().split(/\s+/).map(Number);
const axis = vx ? 'i' : vy ? 'j' : 'k';
const sign = vx + vy + vz < 0 ? '-' : '';
const phaseEncodingDirection = `${axis}${sign}`;

// Assets from the local copies (models/ and atlases/), under their manifest names.
const assetDir = join(V, 'assets');
await mkdir(assetDir, { recursive: true });
const { symlink } = await import('node:fs/promises');
const links = {
  ...Object.fromEntries([1, 2, 3, 4, 5].map((k) => [`fold${k}.onnx`, join(V, 'models', `fold${k}.onnx`)])),
  ...Object.fromEntries(['mni_icbm152_t1_tal_nlin_asym_09c_mask.nii.gz', 'mni_icbm152_t1_tal_nlin_asym_09c_2_5.nii.gz', 'mni_icbm152_t1_tal_nlin_asym_09c_mask_2_5.nii.gz'].map((n) => [n, join(V, 'atlases', n)])),
};
for (const [name, target] of Object.entries(links)) await symlink(target, join(assetDir, name)).catch((e) => { if (e.code !== 'EEXIST') throw e; });

const runtime = await nodeRuntime({ threads: Number(values.threads) });
const times = {};
let stage = null;
let started = performance.now();
const t0 = started;
const result = await correctSynb0({
  dwi: new Uint8Array(await readFile(join(src, 'b0.nii.gz'))),
  bval: '0\n',
  bvec: '0\n0\n0\n',
  sidecar: { PhaseEncodingDirection: phaseEncodingDirection, TotalReadoutTime: readout },
  fileName: `${session}_dir-${direction}_dwi.nii.gz`,
  t1w: new Uint8Array(await readFile(t1Path)),
  assets: await readAssets({ directory: assetDir, offline: true }),
  runtime,
  onProgress: (event) => {
    if (event.line) return;
    if (event.stage !== stage) {
      const now = performance.now();
      if (stage) times[stage] = Number(((now - started) / 1000).toFixed(1));
      stage = event.stage;
      started = now;
    }
  },
});
times[stage] = Number(((performance.now() - started) / 1000).toFixed(1));
await mkdir(out, { recursive: true });
for (const [name, bytes] of Object.entries(result.files)) await writeFile(join(out, name), bytes);
const im = result.intermediate;
await writeFile(join(out, 'field_hz.nii.gz'), result.files[result.names.field]);
await writeFile(join(out, 'b0_u.nii.gz'), result.files[result.names.synthetic]);
await writeFile(join(out, 'T1_norm.nii.gz'), gzipSync(im.t1Norm));
await writeFile(join(out, 'T1_mask.nii.gz'), gzipSync(im.t1wMask));
await writeFile(join(out, 'b0_to_T1.mat'), im.b0ToT1);
await writeFile(join(out, 'T1_to_MNI.mat'), im.t1ToMni);
await writeFile(join(out, 'run.json'), `${JSON.stringify({ session, direction, phaseEncodingDirection, readout, seconds: Number(((performance.now() - t0) / 1000).toFixed(1)), times, qc: result.qc, provenance: result.provenance }, null, 1)}\n`);
console.log(JSON.stringify({ session, direction, times, qc: result.qc }));
