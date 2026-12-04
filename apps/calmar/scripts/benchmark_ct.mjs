#!/usr/bin/env node
// Opt-in benchmark: CALMaR's lesion preparation on AISD acute-stroke CT.
//
// Runs the command-line tool (`calmar prepare`: fast SynthStrip, PCA
// prealignment, the app's lesion model with 8-axis test-time augmentation and
// its component cleanup; the same shared code as the browser) on each scan
// written by scripts/convert_aisd.py and scores the candidate against AISD's
// labels. Nothing here changes the app: it measures what the existing models
// do with CT, as the baseline any CT model has to beat.
//
// Variants:
//   raw     the Hounsfield volume as a user would load it today
//   window  the volume clipped to the 0..100 HU soft-tissue window first
//           (packages/calmar/src/ct.js windowHounsfield)
//   ct      with --model FILE.onnx: the CT route (`calmar prepare --modality ct`)
//           with a CT lesion model, such as the one scripts/train_ct_lesion_model.py
//           exports. --label NAME files the results under another name, so several
//           models can sit in one results.json next to the two baselines.
//
// Scoring, per scan, against two references:
//   acute   AISD labels 2, 3, 5 (clear acute, blurred acute, infarct)
//   all     labels 1, 2, 3, 5 (also remote, i.e. old, infarcts): the set the
//           dataset itself counts as lesion
// Voxels labelled 4 (acute infarct invisible on CT; the penumbra in CPAISD) or
// 6 (outside the slices CPAISD outlines) are left out of both the reference and
// the prediction: a model is neither rewarded nor punished there.
//
// --aisd takes any folder in the layout of convert_aisd.py: DIR/nifti of AISD
// or of CPAISD (convert_cpaisd.py, where the lesion is the perfusion core).
//
//   node scripts/benchmark_ct.mjs --aisd ~/data/aisd/nifti --models ~/data/aisd/calmar-models --out ~/data/aisd/benchmark
//   ... --variants window --split test --limit 4      (resumes; run again to continue)
//   ... --model ~/data/aisd/ct-model/ct-lesion.onnx   (scores that CT model; add --label to name it)
//   ... --rescore                                     (score the saved candidates again, without running the tool)
//   ... --summary                                     (print the table from results.json only)
//
// AISD is non-commercial: write --out outside this repository.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../..');
const { values: args } = parseArgs({
  options: {
    aisd: { type: 'string' }, models: { type: 'string' }, out: { type: 'string' },
    split: { type: 'string', default: 'test' }, variants: { type: 'string' },
    model: { type: 'string' }, label: { type: 'string', default: 'ct' },
    scans: { type: 'string' }, limit: { type: 'string', default: '0' }, threads: { type: 'string', default: '4' },
    summary: { type: 'boolean', default: false }, rescore: { type: 'boolean', default: false },
  },
});
const home = (path) => resolve(path.replace(/^~(?=$|\/)/, process.env.HOME || '~'));
if (!args.out || (!args.summary && (!args.aisd || (!args.models && !args.rescore)))) {
  console.error('Usage: benchmark_ct.mjs --aisd DIR/nifti --models DIR --out DIR [--split test|train|all] [--variants raw,window] [--model FILE.onnx [--label NAME]] [--scans a,b] [--limit N] [--threads N] [--rescore] [--summary]');
  process.exit(2);
}
const out = home(args.out);
if (out === repo || out.startsWith(repo + '/')) {
  console.error('Choose --out outside the repository: AISD-derived files must not be committed.');
  process.exit(2);
}
if (['raw', 'window'].includes(args.label)) { console.error('--label cannot be raw or window.'); process.exit(2); }
// With --model the CT model is what is run, unless --variants asks for the baselines as well.
const VARIANTS = (args.variants ?? (args.model ? args.label : 'raw,window')).split(',').filter(Boolean).map((variant) => (variant === 'ct' ? args.label : variant));
for (const variant of VARIANTS) {
  if (!['raw', 'window', args.label].includes(variant)) { console.error(`Unknown variant ${variant}`); process.exit(2); }
  if (variant === args.label && !args.model && !args.rescore && !args.summary) { console.error(`Variant ${variant} needs --model FILE.onnx.`); process.exit(2); }
}
const REFERENCES = { acute: [2, 3, 5], all: [1, 2, 3, 5] };
const IGNORE_LABELS = [4, 6];

/** Overlap scores of a binary prediction against the voxels whose label is in `labels`, leaving out `ignore`. */
export function score(prediction, labelVolume, labels, voxelMl, ignore = IGNORE_LABELS) {
  let tp = 0, fp = 0, fn = 0;
  for (let i = 0; i < labelVolume.length; i++) {
    const label = labelVolume[i];
    if (ignore.includes(label)) continue;
    const truth = labels.includes(label);
    const predicted = prediction[i] > 0;
    if (truth && predicted) tp++;
    else if (predicted) fp++;
    else if (truth) fn++;
  }
  const round = (value, digits = 4) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);
  return {
    referenceMl: round((tp + fn) * voxelMl, 2), predictedMl: round((tp + fp) * voxelMl, 2), falsePositiveMl: round(fp * voxelMl, 2),
    dice: tp + fp + fn === 0 ? null : round((2 * tp) / (2 * tp + fp + fn)),
    precision: tp + fp === 0 ? null : round(tp / (tp + fp)), recall: tp + fn === 0 ? null : round(tp / (tp + fn)),
    detected: tp + fn === 0 ? null : tp > 0,
  };
}

const quantile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);
export function summarise(results) {
  const rows = [];
  for (const [variant, scans] of Object.entries(results.runs || {})) {
    const failed = Object.values(scans).filter((record) => record.failed).length;
    if (failed) rows.push({ variant, failed });
    for (const reference of Object.keys(REFERENCES)) {
      const records = Object.values(scans).filter((record) => record[reference]?.referenceMl > 0);
      for (const [stratum, keep] of [['all sizes', () => true], ['under 5 ml', (ml) => ml < 5], ['5 to 20 ml', (ml) => ml >= 5 && ml < 20], ['20 ml and over', (ml) => ml >= 20]]) {
        const group = records.filter((record) => keep(record[reference].referenceMl));
        if (!group.length) continue;
        const dice = group.map((record) => record[reference].dice ?? 0).sort((a, b) => a - b);
        const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
        rows.push({
          variant, reference, stratum, scans: group.length,
          diceMedian: quantile(dice, 0.5), diceP25: quantile(dice, 0.25), diceP75: quantile(dice, 0.75), diceMean: Number(mean(dice).toFixed(4)),
          detected: group.filter((record) => record[reference].detected).length,
          precisionMean: Number(mean(group.map((record) => record[reference].precision ?? 0)).toFixed(4)),
          recallMean: Number(mean(group.map((record) => record[reference].recall ?? 0)).toFixed(4)),
          predictedMlMedian: quantile(group.map((record) => record[reference].predictedMl).sort((a, b) => a - b), 0.5),
          referenceMlMedian: quantile(group.map((record) => record[reference].referenceMl).sort((a, b) => a - b), 0.5),
          emptyPredictions: group.filter((record) => record[reference].predictedMl === 0).length,
        });
      }
    }
  }
  return rows;
}

function printSummary(results) {
  const rows = summarise(results);
  console.log('\nvariant  reference  lesion size      scans  Dice median (p25-p75)   mean   detected  precision  recall  predicted/reference ml (median)  empty');
  for (const row of rows) {
    if (row.failed) { console.log(`${row.variant.padEnd(8)} ${row.failed} scan${row.failed === 1 ? '' : 's'} failed and will be tried again on the next run`); continue; }
    console.log(`${row.variant.padEnd(8)} ${row.reference.padEnd(10)} ${row.stratum.padEnd(15)} ${String(row.scans).padStart(5)}  `
      + `${row.diceMedian.toFixed(3)} (${row.diceP25.toFixed(3)}-${row.diceP75.toFixed(3)})   ${row.diceMean.toFixed(3)}  `
      + `${String(row.detected).padStart(3)}/${String(row.scans).padEnd(4)} ${row.precisionMean.toFixed(3).padStart(9)} ${row.recallMean.toFixed(3).padStart(7)}  `
      + `${String(row.predictedMlMedian).padStart(8)} / ${String(row.referenceMlMedian).padEnd(8)}                 ${row.emptyPredictions}`);
  }
}

const resultsPath = join(out, 'results.json');
const results = existsSync(resultsPath) ? JSON.parse(await readFile(resultsPath, 'utf8')) : { runs: {} };
if (args.summary) {
  printSummary(results);
  process.exit(0);
}

// Each scan runs in its own process: brain extraction on a full-field CT peaks near 4 GB, so a scan that
// runs out of memory is recorded as failed instead of ending the whole benchmark.
function calmarPrepare(input, output, extra = []) {
  return new Promise((resolvePrepare, reject) => {
    const child = spawn(process.execPath, [join(repo, 'packages/calmar/bin/calmar.js'), 'prepare', input, output,
      '--cache-dir', home(args.models), '--threads', String(Number(args.threads)), ...extra],
    { env: { ...process.env, NEURODESK_OFFLINE: '1' }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-600); });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolvePrepare();
      else reject(new Error(signal === 'SIGKILL' ? 'calmar prepare was killed (out of memory?)'
        : `calmar prepare failed (${signal || `exit ${code}`}): ${stderr.trim().split('\n').filter((line) => !line.includes('cpuid_info')).pop() || ''}`));
    });
  });
}
const { decodeVolume } = await import(join(repo, 'packages/calmar/src/nifti.js'));
const { writeNifti1 } = await import(join(repo, 'packages/calmar/src/nifti-writer.js'));
const { hounsfieldEvidence, windowHounsfield, CT_MODEL_WINDOW } = await import(join(repo, 'packages/calmar/src/ct.js'));
const manifest = JSON.parse(await readFile(join(repo, 'packages/calmar/model.manifest.json'), 'utf8'));
const packageJson = JSON.parse(await readFile(join(repo, 'packages/calmar/package.json'), 'utf8'));

const aisd = home(args.aisd);
const index = JSON.parse(await readFile(join(aisd, 'index.json'), 'utf8'));
let scans = Object.values(index.scans).filter((record) => args.split === 'all' || record.split === args.split).map((record) => record.id).sort();
if (args.scans) scans = scans.filter((id) => args.scans.split(',').includes(id));
const dataset = index.dataset || 'AISD';
if (results.dataset && results.dataset !== dataset) {
  console.error(`${resultsPath} holds ${results.dataset} results; choose another --out for ${dataset}.`);
  process.exit(2);
}
if (results.meta?.split && results.meta.split !== args.split) {
  console.error(`${resultsPath} holds "${results.meta.split}" split results; choose another --out for --split ${args.split}.`);
  process.exit(2);
}
const SPATIAL_UNIT_MM = { 1: 1000, 2: 1, 3: 0.001 };
const spatialUnitScale = (volume) => SPATIAL_UNIT_MM[(volume.header?.xyztUnits ?? 0) & 7] || 1;
const voxelVolumeMl = (volume) => {
  const scale = spatialUnitScale(volume);
  return (volume.spacing[0] * scale) * (volume.spacing[1] * scale) * (volume.spacing[2] * scale) / 1000;
};
const sameGrid = (candidate, labels, sourceCt = null) => {
  if (!candidate.dims.every((value, axis) => value === labels.dims[axis])) return false;
  const unitA = (candidate.header?.xyztUnits ?? 0) & 7;
  const unitB = (labels.header?.xyztUnits ?? 0) & 7;
  // When the candidate header omits xyzt_units (0, as writeNifti1 writes while preserving the source CT's affine),
  // interpret its units from the source CT — never from the labels, which may be in a different unit.
  const sourceUnits = (sourceCt?.header?.xyztUnits ?? 0) & 7;
  const scaleA = SPATIAL_UNIT_MM[unitA || sourceUnits] || 1;
  const scaleB = SPATIAL_UNIT_MM[unitB] || 1;
  return candidate.affine.slice(0, 3).every((row, axis) =>
    row.every((value, column) => Math.abs(value * scaleA - labels.affine[axis][column] * scaleB) <= 1e-3)
  );
};
results.dataset = dataset;
const model = manifest.modelAssets.find((asset) => asset.id === 'lnm-stroke-lesion');
results.meta = {
  calmarVersion: packageJson.version, lesionModel: { id: model.id, sourceVersion: model.sourceVersion, checksum: model.checksum },
  references: REFERENCES, ignoredLabels: IGNORE_LABELS, window: CT_MODEL_WINDOW, split: args.split,
  note: 'raw and window run the lesion model trained on T1 MRI, without any training on CT. Other variants are CT models, listed under models.',
};
// A CT model's results are tied to that exact file: another model needs another label.
if (args.model && VARIANTS.includes(args.label) && !args.rescore) {
  const { loadCtLesionModel } = await import(join(repo, 'packages/calmar/src/node.js'));
  const loaded = await loadCtLesionModel(home(args.model));
  const identity = { checksum: `sha256:${loaded.sha256}`, settings: loaded.entry };
  const known = results.models?.[args.label];
  if (known && JSON.stringify({ checksum: known.checksum, settings: known.settings }) !== JSON.stringify(identity) && Object.keys(results.runs[args.label] || {}).length) {
    console.error(`${resultsPath} already holds results under "${args.label}" from another model or other settings. Pass --label NAME to keep both.`);
    process.exit(2);
  }
  results.models = { ...results.models, [args.label]: { file: home(args.model), ...identity, training: loaded.sidecar.training } };
}
await mkdir(out, { recursive: true });
const scratch = await mkdtemp(join(tmpdir(), 'calmar-ct-'));
const limit = Number(args.limit);
let done = 0;
let stopped = false;
try {
  for (const variant of VARIANTS) {
    results.runs[variant] ??= {};
    for (const id of scans) {
      if (args.rescore) {
        const saved = join(out, variant, `${id}_candidate.nii.gz`);
        if (!existsSync(saved)) continue;
        const candidate = decodeVolume(await readFile(saved));
        const labels = decodeVolume(await readFile(join(aisd, id, 'labels.nii.gz')));
        const sourceCtPath = join(aisd, id, 'ct.nii.gz');
        const sourceCt = existsSync(sourceCtPath) ? decodeVolume(await readFile(sourceCtPath)) : null;
        if (!sameGrid(candidate, labels, sourceCt)) throw new Error(`${id}: the saved candidate is not on the label grid`);
        const voxelMl = voxelVolumeMl(labels);
        const record = { split: args.split, seconds: results.runs[variant][id]?.seconds ?? null };
        for (const [name, set] of Object.entries(REFERENCES)) record[name] = score(candidate.data, labels.data, set, voxelMl);
        results.runs[variant][id] = record;
        done++;
        continue;
      }
      if (results.runs[variant][id] && !results.runs[variant][id].failed) continue;   // a failed scan is tried again
      if (limit && done >= limit) { stopped = true; break; }
      const started = Date.now();
      let input = join(aisd, id, 'ct.nii.gz');
      // The windowed copy is the only file of the scan this run may delete; the dataset's scan is never removed.
      const windowed = variant === 'window' ? join(scratch, `${id}.nii`) : null;
      const work = join(scratch, `${variant}-${id}`);
      let record;
      try {
        let voxelMl;
        let sourceCtHeader = null;
        {
          const ct = decodeVolume(await readFile(input));
          sourceCtHeader = ct.header;
          const evidence = hounsfieldEvidence(ct.data);
          if (evidence.kind !== 'hounsfield') throw new Error(`the CT is not in Hounsfield units (${evidence.kind})`);
          voxelMl = voxelVolumeMl(ct);
          if (windowed) {
            input = windowed;
            await writeFile(windowed, Buffer.from(writeNifti1(windowHounsfield(ct.data), { dims: ct.dims, spacing: ct.spacing, affine: ct.affine.flat(), description: 'CT, 0 to 100 HU' })));
          }
        }
        globalThis.gc?.();
        await calmarPrepare(input, work, variant === args.label ? ['--modality', 'ct', '--model', home(args.model)] : []);
        const candidate = decodeVolume(await readFile(join(work, 'candidate-lesion.nii')));
        const labels = decodeVolume(await readFile(join(aisd, id, 'labels.nii.gz')));
        if (!sameGrid(candidate, labels, { header: sourceCtHeader })) throw new Error('the candidate is not on the label grid');
        record = { split: args.split, seconds: Math.round((Date.now() - started) / 1000) };
        for (const [name, set] of Object.entries(REFERENCES)) record[name] = score(candidate.data, labels.data, set, voxelMl);
        await mkdir(join(out, variant), { recursive: true });
        await writeFile(join(out, variant, `${id}_candidate.nii.gz`), gzipSync(await readFile(join(work, 'candidate-lesion.nii'))));
      } catch (error) {
        record = { failed: error.message, seconds: Math.round((Date.now() - started) / 1000) };
      }
      await rm(work, { recursive: true, force: true });
      if (windowed) await rm(windowed, { force: true });
      results.runs[variant][id] = record;
      await writeFile(resultsPath, JSON.stringify(results, null, 1) + '\n');
      done++;
      console.log(`${variant} ${id}: ${record.failed ? 'FAILED ' + record.failed : `Dice acute ${record.acute.dice} all ${record.all.dice}, predicted ${record.all.predictedMl} ml for ${record.all.referenceMl} ml`} (${record.seconds} s)`);
    }
    if (stopped) break;
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
if (args.rescore) await writeFile(resultsPath, JSON.stringify(results, null, 1) + '\n');
const left = args.rescore ? 0 : VARIANTS.reduce((sum, variant) => sum + scans.filter((id) => !results.runs[variant]?.[id] || results.runs[variant][id].failed).length, 0);
printSummary(results);
console.log(`\n${resultsPath}: ${left} run${left === 1 ? '' : 's'} still to do for this selection.`);
process.exit(left ? 3 : 0);
