#!/usr/bin/env node
// Opt-in: turn the AISD volumes into training cases for a CT lesion model.
//
// Each scan goes through the steps `calmar prepare --modality ct` runs before
// the lesion model (Hounsfield check, 0..100 HU window, fast SynthStrip, skull
// trimmed from the brain mask by its units, PCA prealignment to the app's
// 160 x 160 x 192 grid at 1 mm), and its labels are moved onto the same grid.
// A model trained on these cases sees what the browser will hand it.
//
// Per scan, in OUT/<id>/:
//   ct.nii.gz      float32, 0..100 HU, whole head (the trainer masks it to the brain)
//   brain.nii.gz   uint8 brain mask
//   labels.nii.gz  uint8 AISD labels 0..5, nearest neighbour
//   case.json      what was done, and label volumes before and after as a check
// and OUT/index.json for all of them.
//
//   node scripts/prepare_ct_training.mjs --aisd ~/data/aisd/nifti --models ~/data/aisd/calmar-models --out ~/data/aisd/training
//   ... --split all            (default is train: the 52 test scans are scored through benchmark_ct.mjs instead)
//   ... --jobs 2 --threads 4   (scans at once, and threads each; one scan can take close to 4 GB)
//   ... --limit 5              (stops after 5 new scans; run again to continue)
//   ... --protect DIR          (DIR/<id>_candidate.nii.gz, e.g. the ct folder of a benchmark_ct.mjs run:
//                               what that model marked outside the labels is left out of training, not
//                               taught as normal; for a dataset that does not outline every lesion)
//
// --aisd takes DIR/nifti of AISD or of CPAISD (convert_cpaisd.py).
//
// AISD is non-commercial: write --out outside this repository.
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../..');
const { values: args } = parseArgs({
  options: {
    aisd: { type: 'string' }, models: { type: 'string' }, out: { type: 'string' },
    split: { type: 'string', default: 'train' }, scans: { type: 'string' }, limit: { type: 'string', default: '0' },
    threads: { type: 'string', default: '4' }, jobs: { type: 'string', default: '1' },
    one: { type: 'string' }, protect: { type: 'string' },
  },
});
const home = (path) => resolve(path.replace(/^~(?=$|\/)/, process.env.HOME || '~'));
if (!args.aisd || !args.models || !args.out) {
  console.error('Usage: prepare_ct_training.mjs --aisd DIR/nifti --models DIR --out DIR [--split train|test|all] [--scans a,b] [--limit N] [--threads N] [--jobs N]');
  process.exit(2);
}
const aisd = home(args.aisd);
const out = home(args.out);
const canonical = async (targetPath) => {
  const abs = resolve(targetPath);
  const tail = [];
  let current = abs;
  while (true) {
    try {
      const real = await realpath(current);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return abs;
      tail.push(basename(current));
      current = parent;
    }
  }
};
const overlaps = (first, second) => {
  const rel = relative(first, second);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
};
const [realRepo, realAisd, realOut] = await Promise.all([canonical(repo), canonical(aisd), canonical(out)]);
if (overlaps(realRepo, realOut)) {
  console.error('Choose --out outside the repository: AISD-derived files must not be committed.');
  process.exit(2);
}
if (overlaps(realAisd, realOut) || overlaps(realOut, realAisd)) {
  console.error('Choose --out separate from --aisd: the output directory must not overlap the input dataset.');
  process.exit(2);
}

// One scan per process: memory is returned between scans, and a scan that is
// killed for memory is reported instead of ending the run.
if (args.one) {
  if (args.one === '.' || args.one === '..' || /[/\\]/.test(args.one)) {
    console.error(`Invalid scan id "${args.one}": expected a single directory name.`);
    process.exit(2);
  }
  const { prepareCtTrainingCase } = await import(join(repo, 'packages/calmar/src/node.js'));
  const target = join(out, args.one);
  if (existsSync(target) && !existsSync(join(target, 'case.json'))) {
    console.error(`${target} already exists and is not a prepared training case (missing case.json); refusing to overwrite it.`);
    process.exit(2);
  }
  await mkdir(out, { recursive: true });
  // Clean up leftover staging dirs only from dead/SIGKILLed processes for this scan, never a live concurrent run.
  const stalePrefix = `.${args.one}.partial-`;
  for (const entry of await readdir(out)) {
    if (!entry.startsWith(stalePrefix)) continue;
    const pidMatch = entry.slice(stalePrefix.length).match(/^(\d+)-/);
    if (!pidMatch) continue;
    const ownerPid = Number(pidMatch[1]);
    let alive = true;
    try {
      process.kill(ownerPid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') alive = false;
    }
    if (!alive) await rm(join(out, entry), { recursive: true, force: true });
  }
  // Stage inside a unique PID-tagged directory so an unrelated or concurrent directory is never deleted.
  const partial = await mkdtemp(join(out, `${stalePrefix}${process.pid}-`));
  try {
    const record = await prepareCtTrainingCase({
      input: join(aisd, args.one, 'ct.nii.gz'), labels: join(aisd, args.one, 'labels.nii.gz'), output: partial,
      protect: args.protect ? join(home(args.protect), `${args.one}_candidate.nii.gz`) : undefined,
      cacheDir: home(args.models), offline: true, threads: Number(args.threads),
    });
    await rm(target, { recursive: true, force: true });
    await rename(partial, target);
    console.log(JSON.stringify({ brainMl: record.brainMl, labelMl: record.labelMl }));
  } catch (error) {
    await rm(partial, { recursive: true, force: true });
    throw error;
  }
  process.exit(0);
}

const index = JSON.parse(await readFile(join(aisd, 'index.json'), 'utf8'));
let scans = Object.values(index.scans).filter((record) => args.split === 'all' || record.split === args.split).map((record) => record.id).sort();
if (args.scans) scans = scans.filter((id) => args.scans.split(',').includes(id));
if (!scans.length) { console.error('No scan matches.'); process.exit(2); }
await mkdir(out, { recursive: true });

const runOne = (id) => new Promise((done) => {
  const started = Date.now();
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--aisd', aisd, '--models', home(args.models), '--out', out, '--threads', args.threads, '--one', id, ...(args.protect ? ['--protect', home(args.protect)] : [])],
    { env: { ...process.env, NEURODESK_OFFLINE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-800); });
  child.on('error', (error) => done({ id, failed: error.message }));
  child.on('close', (code, signal) => {
    const seconds = Math.round((Date.now() - started) / 1000);
    if (code === 0) return done({ id, seconds, ...JSON.parse(stdout.trim().split('\n').pop()) });
    done({ id, seconds, failed: signal === 'SIGKILL' ? 'killed (out of memory?)'
      : stderr.trim().split('\n').filter((line) => !line.includes('cpuid_info')).pop() || `exit ${code}` });
  });
});

// Labels 4 and 6 mark voxels left out of training (not visible, penumbra, protected, not assessed); they
// can cover the air around the head, so only the lesion labels are compared before and after.
const lesionMl = (byLabel) => Object.entries(byLabel).filter(([label]) => !['4', '6'].includes(label)).reduce((sum, [, ml]) => sum + ml, 0);
const todo = scans.filter((id) => !existsSync(join(out, id, 'case.json')));
const limit = Number(args.limit);
const queue = limit ? todo.slice(0, limit) : todo.slice();
console.log(`${scans.length} scans selected, ${scans.length - todo.length} already prepared, ${queue.length} to do now.`);
const failures = {};
let finished = 0;
const began = Date.now();
const worker = async () => {
  while (queue.length) {
    const id = queue.shift();
    const result = await runOne(id);
    finished++;
    if (result.failed) failures[id] = result.failed;
    const lesion = result.labelMl ? ['native', 'aligned'].map((grid) => lesionMl(result.labelMl[grid]).toFixed(1)).join(' -> ') : '';
    const perScan = (Date.now() - began) / 1000 / finished;
    console.log(`${id}: ${result.failed ? 'FAILED ' + result.failed : `brain ${result.brainMl} ml, labels ${lesion} ml`} (${result.seconds} s; about ${Math.ceil(perScan * queue.length / 60)} min left)`);
  }
};
await Promise.all(Array.from({ length: Math.max(1, Number(args.jobs)) }, worker));

// The index is rebuilt from what is on disk, so it is right after any number of partial runs.
const cases = {};
const flagged = [];
for (const record of Object.values(index.scans).sort((a, b) => a.id.localeCompare(b.id))) {
  const path = join(out, record.id, 'case.json');
  if (!existsSync(path)) continue;
  const prepared = JSON.parse(await readFile(path, 'utf8'));
  const total = (grid) => lesionMl(prepared.labelMl[grid]);
  cases[record.id] = {
    id: record.id, split: record.split, spacingMm: record.spacingMm, gantryTiltDeg: record.gantryTiltDeg,
    brainMl: prepared.brainMl, labelMl: prepared.labelMl.aligned, nativeLabelMl: prepared.labelMl.native,
    ...(prepared.protectedMl !== undefined ? { protectedMl: prepared.protectedMl } : {}),
  };
  // An adult brain is 900 to 1700 ml; a label volume that changes by more than a quarter (and 1 ml) was cut off or moved.
  const reasons = [];
  if (prepared.brainMl < 800 || prepared.brainMl > 1900) reasons.push(`brain mask ${prepared.brainMl} ml`);
  if (Math.abs(total('aligned') - total('native')) > Math.max(1, 0.25 * total('native'))) reasons.push(`labels ${total('native').toFixed(1)} ml became ${total('aligned').toFixed(1)} ml`);
  if (reasons.length) flagged.push({ id: record.id, reasons });
}
await writeFile(join(out, 'index.json'), JSON.stringify({
  dataset: index.dataset || 'AISD', grid: { dims: [160, 160, 192], spacingMm: [1, 1, 1] }, windowHu: [0, 100],
  labels: index.labels || { 1: 'remote', 2: 'clearAcute', 3: 'blurredAcute', 4: 'invisibleAcute', 5: 'infarct' },
  ...(index.citation ? { licence: index.licence, citation: index.citation } : {}),
  cases, flagged,
}, null, 1) + '\n');
const left = scans.filter((id) => !cases[id]).length;
console.log(`\n${join(out, 'index.json')}: ${Object.keys(cases).length} cases prepared, ${left} of this selection still to do, ${Object.keys(failures).length} failed in this run.`);
for (const { id, reasons } of flagged) console.log(`  look at ${id}: ${reasons.join('; ')}`);
process.exit(Object.keys(failures).length ? 1 : left ? 3 : 0);
