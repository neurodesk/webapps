// Parity of the WebAssembly engine (Steps 1A-1D and the v5 export) with histo2mri v0.2.0
// container fixtures.
//
// HISTO2MRI_PARITY_FIXTURES_DIR points at a parity set laid out as
//   fixtures/<section>/cpu12/{manifest.json, stage1_preprocess.*, stage2_matching.*, stage3_geometry.*,
//                             stage4_refine.*, stage5_export/*_transform_grid.npz}
//   cleanslide/sub-*/micr/*_desc-clean_BF.{tif,json}, *_desc-tissue_mask.tif
//   bids_view/sub-*/micr/*.json (SectionOrientation, SectionRotation, SectionFlip)
//   bids_view/sub-*/anat/*_T1w.nii.gz, bids_view/derivatives/brainmask/sub-*/anat/*_desc-brain_mask.nii.gz
// The fixtures are produced outside this repository and never committed. Without the variable
// (or without a built module, see `pnpm build:wasm`) every test here is skipped.
//
// Raw slides: with HISTO2MRI_PARITY_RAW_DIR (a BIDS microscopy set of raw slides, sub-*/micr/
// <base>_BF.tif + .json with PixelSize, SectionOrientation/Rotation/Flip and BackgroundThreshold)
// the engine cleans each section's raw slide itself (cleanslide at 20 µm) instead of reading the
// cleaned TIFFs, and is gated against fixtures of cleanslide + histo2mri run on the 20 µm
// box-averaged slide; the Stage 5 gates then compare the grid in that slide's frame, and the
// exported (raw-frame) grid is written to the report directory.
//
// Optional: HISTO2MRI_PARITY_WORKERS (default "1,4"), HISTO2MRI_PARITY_SECTIONS (comma list),
// HISTO2MRI_PARITY_REPORT_DIR (write one JSON report and the exported .npz per run there),
// HISTO2MRI_PARITY_STAGE4_FIXTURE (fixture-fed Stage 4 gates: 0 none, 1 iteration 0, 2 schedule,
// 3 both; default 3, run only for the first worker count), HISTO2MRI_PARITY_FD (finite-difference
// components per control grid, default 8; at least 1 when iteration-0 checks run, because the
// finite-difference comparison is the hard gradient gate), HISTO2MRI_PARITY_EXPECT_FAIL (comma
// list of gate-name prefixes reported but not asserted; a debugging aid, empty for an acceptance
// run).
//
// Iteration-0 refinement gates (Stage 4 steps 1 and 2): each loss term passes at abs <= 1e-6 or
// rel <= 1e-4; the analytic gradient must match float64 central differences (rel <= 1e-3 on
// components with |g| >= 1e-3 max|g|), and the engine's Adam step 0 must match the exact step-0
// formula p0 - lr g / (|g| + eps) from its own gradient. The comparisons with the cpu12 gradient
// and the cpu12 Adam step are diagnostics (reported, never failing): across a voxel-plane crossing
// both gradients are correct for their own sheet and still differ.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RegistrationEngine } from '../src/index.js';
import { fileByteSource, peakRssMiB } from '../src/node.js';

const FIX = process.env.HISTO2MRI_PARITY_FIXTURES_DIR;
const RAW = process.env.HISTO2MRI_PARITY_RAW_DIR;
const WASM = fileURLToPath(new URL('../wasm/histo2mri.wasm', import.meta.url));
const skip = !FIX ? 'HISTO2MRI_PARITY_FIXTURES_DIR is not set' : !existsSync(WASM) ? 'module not built (pnpm build:wasm)' : false;

function arg(cmd, flag) {
  const i = cmd.indexOf(flag);
  return i >= 0 ? cmd[i + 1] : undefined;
}

function sections() {
  const dir = join(FIX, 'fixtures');
  const want = process.env.HISTO2MRI_PARITY_SECTIONS?.split(',').filter(Boolean);
  return readdirSync(dir)
    .filter((s) => existsSync(join(dir, s, 'cpu12', 'manifest.json')))
    .filter((s) => !want || want.includes(s))
    .sort();
}

function inputsOf(section) {
  const fx = join(FIX, 'fixtures', section, 'cpu12');
  const cmd = JSON.parse(readFileSync(join(fx, 'manifest.json'), 'utf8')).command;
  const sub = `sub-${arg(cmd, '--participant-label')}`;
  const base = `${sub}_sample-${arg(cmd, '--sample-label')}_stain-${arg(cmd, '--stain-label')}`;
  const micr = join(FIX, 'cleanslide', sub, 'micr');
  const clean = JSON.parse(readFileSync(join(micr, `${base}_desc-clean_BF.json`), 'utf8'));
  const rawMicr = join(FIX, 'bids_view', sub, 'micr');
  const sidecar = readdirSync(rawMicr)
    .filter((f) => f.startsWith(base) && f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(rawMicr, f), 'utf8')))
    .find((j) => 'SectionOrientation' in j);
  assert.ok(sidecar, `no sidecar with SectionOrientation for ${base}`);
  const m = clean.Measurements ?? {};
  const s5 = join(fx, 'stage5_export');
  let raw = null;
  if (RAW) {
    const dir = join(RAW, sub, 'micr');
    const side = JSON.parse(readFileSync(join(dir, `${base}_BF.json`), 'utf8'));
    raw = {
      tif: join(dir, `${base}_BF.tif`),
      pixelSizeUm: side.PixelSize,
      mounting: { orientation: side.SectionOrientation, rotationDeg: side.SectionRotation, flip: side.SectionFlip ?? '' },
      backgroundThreshold: side.BackgroundThreshold ?? clean.Parameters?.background_threshold,
    };
  }
  return {
    raw,
    fx,
    stage5: join(s5, readdirSync(s5).find((f) => f.endsWith('_transform_grid.npz'))),
    exportMeta: {
      subjectId: sub,
      sample: `sample-${arg(cmd, '--sample-label')}`,
      stain: arg(cmd, '--stain-label'),
      sectionId: base,
      cropOriginXy: m.crop_origin_xy ? m.crop_origin_xy.map((v) => Math.trunc(v)) : null,
      sourceShapeHw: m.source_shape_hw ? m.source_shape_hw.map((v) => Math.trunc(v)) : null,
    },
    histology: join(micr, `${base}_desc-clean_BF.tif`),
    histologyMask: join(micr, `${base}_desc-tissue_mask.tif`),
    mri: join(FIX, 'bids_view', sub, 'anat', `${sub}_T1w.nii.gz`),
    mriMask: join(FIX, 'bids_view', 'derivatives', 'brainmask', sub, 'anat', `${sub}_desc-brain_mask.nii.gz`),
    pixelSizeUm: clean.PixelSize,
    mounting: { orientation: sidecar.SectionOrientation, rotationDeg: sidecar.SectionRotation, flip: sidecar.SectionFlip ?? '' },
    ransacSampleSize: Number(arg(cmd, '--ransac-sample-size') ?? 5),
  };
}

/** Run Steps 1A-1D and the export, and check every gate; returns the run summary. */
export async function runSection(engine, section, workers, { stage4Fixture = 0, fdPerGrid = 8 } = {}) {
  const inp = inputsOf(section);
  const sources = inp.raw
    ? { rb: await fileByteSource(inp.raw.tif) }
    : { hb: await fileByteSource(inp.histology), mb: await fileByteSource(inp.histologyMask) };
  try {
    const slide = inp.raw
      ? {
        rawSlide: await engine.openTiff(sources.rb),
        cleanslide: { backgroundThreshold: inp.raw.backgroundThreshold },
        pixelSizeUm: inp.raw.pixelSizeUm,
        mounting: inp.raw.mounting,
      }
      : {
        histology: await engine.openTiff(sources.hb),
        histologyMask: await engine.openTiff(sources.mb),
        pixelSizeUm: inp.pixelSizeUm,
        mounting: inp.mounting,
      };
    const run = engine.prepare({
      ...slide,
      mri: new Uint8Array(readFileSync(inp.mri)),
      mriMask: new Uint8Array(readFileSync(inp.mriMask)),
      ransacSampleSize: inp.ransacSampleSize,
      exportMeta: inp.exportMeta,
      workers,
    });
    const out = await run.start().result;
    const gates = [];
    const fx = (name) => readFileSync(join(inp.fx, name));
    for (const [stage, name] of [[1, 'stage1_preprocess'], [2, 'stage2_matching'], [3, 'stage3_geometry']]) {
      const rep = out.check(stage, fx(`${name}.npz`), fx(`${name}.json`));
      gates.push(...rep.gates);
    }
    const stage5 = readFileSync(inp.stage5);
    const checkSeconds = {};
    for (const mode of [1, 2]) {
      if (!(stage4Fixture & mode)) continue;
      const t = performance.now();
      const rep = out.checkStage4Fixture({
        stage3Npz: fx('stage3_geometry.npz'), stage4Npz: fx('stage4_refine.npz'), stage4Json: fx('stage4_refine.json'),
        stage5Npz: stage5, mode, fdPerGrid,
      });
      checkSeconds[mode === 1 ? 'stage4 fixture-fed it-0 checks' : 'stage4 fixture-fed schedule'] = (performance.now() - t) / 1000;
      gates.push(...rep.gates.map((g) => ({ ...g, fixture_fed: true })));
    }
    gates.push(...out.checkStage4(fx('stage4_refine.npz'), fx('stage4_refine.json'), stage5).gates);
    gates.push(...out.checkStage5(stage5, inp.raw ? out.transformGridWorkingFrame() : out.transformGrid).gates);
    return { out, gates, checkSeconds };
  } finally {
    for (const b of Object.values(sources)) await b.close();
  }
}

const workerCounts = (process.env.HISTO2MRI_PARITY_WORKERS ?? '1,4').split(',').map(Number);
const stage4Fixture = Number(process.env.HISTO2MRI_PARITY_STAGE4_FIXTURE ?? 3);
const fdPerGrid = Number(process.env.HISTO2MRI_PARITY_FD ?? 8);
const expectFail = (process.env.HISTO2MRI_PARITY_EXPECT_FAIL ?? '').split(',').filter(Boolean);

test('Steps 1A-1D and the export match the histo2mri v0.2.0 container fixtures', { skip }, async (t) => {
  const discovered = sections();
  assert.ok(discovered.length > 0, `no parity sections found under ${join(FIX, 'fixtures')}`);
  const requested = process.env.HISTO2MRI_PARITY_SECTIONS?.split(',').filter(Boolean) ?? [];
  for (const name of requested) {
    assert.ok(discovered.includes(name), `requested parity section "${name}" was not found under ${join(FIX, 'fixtures')}`);
  }
  const engine = await RegistrationEngine.create();
  for (const section of discovered) {
    const summaries = [];
    for (const [i, workers] of workerCounts.entries()) {
      await t.test(`${section}, ${workers} worker(s)`, async () => {
        const { out, gates, checkSeconds } = await runSection(engine, section, workers, {
          stage4Fixture: i === 0 ? stage4Fixture : 0,
          fdPerGrid,
        });
        const failed = gates.filter((g) => !g.pass && !expectFail.some((p) => g.name.startsWith(p)));
        if (i === 0 && stage4Fixture & 1) {
          // The hard iteration-0 gates must be present, not merely absent from the failures.
          for (const kind of ['it-0 terms', 'vs float64 central differences', 'exact formula']) {
            assert.ok(
              gates.some((g) => g.fixture_fed && g.name.includes(kind) && g.limit !== 'info'),
              `no hard Stage 4 iteration-0 gate "${kind}" was reported`,
            );
          }
        }
        const dir = process.env.HISTO2MRI_PARITY_REPORT_DIR;
        if (dir) {
          mkdirSync(dir, { recursive: true });
          writeFileSync(
            join(dir, `${section}_w${workers}.json`),
            JSON.stringify({
              section, workers, gates, timings: out.timings, check_seconds: checkSeconds, memory: out.memory,
              cleanslide: out.cleanslide, stage2: out.stage2, stage3: out.stage3, stage4: out.stage4, peak_rss_mib: await peakRssMiB(),
            }, null, 1),
          );
          writeFileSync(join(dir, `${section}_w${workers}_transform_grid.npz`), out.transformGrid);
        }
        assert.deepEqual(failed.map((g) => `stage ${g.stage} | ${g.name} | ${g.measured} | ${g.limit}`), []);
        summaries.push({ workers, stage2: out.stage2, stage3: out.stage3, qc: out.qc(), stage4: out.stage4, npz: Buffer.from(out.transformGrid).toString('base64') });
        out.dispose();
      });
    }
    if (summaries.length > 1) {
      await t.test(`${section}: identical results (and .npz bytes) for ${workerCounts.join(' and ')} workers`, () => {
        const strip = (s) => JSON.stringify({ ...s, workers: undefined, stage2: { ...s.stage2 } });
        for (const s of summaries.slice(1)) assert.equal(strip(s), strip(summaries[0]));
      });
    }
  }
});
