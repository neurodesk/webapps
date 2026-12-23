import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadLcmodel } from "@neurodesk/lcmodel";
import {
  buildFidaRawPreview,
  buildRawFilePreview,
  fetchFidaRawPreview,
  fetchFidaRawPreviewOrRecycle,
  isWasmTrap,
  previewProcessOptions,
  rawPreviewCaption,
  renderRawPreviewSvg,
} from "../src/raw-preview.js";

function makeSyntheticRaw({ n = 512, deltat = 0.0005, hzpppm = 123.25, phaseRad = 0, peaks = [[2.01, 1.0, 5], [3.03, 0.7, 5]] } = {}) {
  const lines = [
    " $SEQPAR",
    ` hzpppm = ${hzpppm}`,
    ` dwellTime = ${deltat}`,
    " echot = 35",
    " seq = 'PRESS'",
    " $END",
    " $NMID",
    " id = 'synthetic'",
    " fmtdat = '(2E15.6)'",
    " volume = 1.0",
    " tramp = 1.0",
    " $END",
  ];
  for (let k = 0; k < n; k += 1) {
    const t = k * deltat;
    let re = 0;
    let im = 0;
    for (const [ppm, amp, lwHz] of peaks) {
      // FID-A signal at `ppm` oscillates at exp(-i * 2*pi * (4.65 - ppm)*hzpppm * t);
      // LCModel .RAW stores the conjugate (re, -im).
      const omega = -2 * Math.PI * (4.65 - ppm) * hzpppm;
      const decay = amp * Math.exp(-Math.PI * lwHz * t);
      const ang = omega * t + phaseRad;
      re += decay * Math.cos(ang);
      im += decay * Math.sin(ang);
    }
    lines.push(` ${re.toExponential(6)} ${(-im).toExponential(6)}`);
  }
  return `${lines.join("\n")}\n`;
}

function makeSyntheticSdatSpar({ n = 512, rows = 2, swHz = 2000, txHz = 127731000 } = {}) {
  const spar = [
    `samples : ${n}`,
    `rows : ${rows}`,
    `synthesizer_frequency : ${txHz}`,
    `sample_frequency : ${swHz}`,
    "echo_time : 35",
    "repetition_time : 2000",
    "scan_id : PRESS",
  ].join("\n") + "\n";

  // Philips SDAT uses VAX F-float little-endian complex pairs; encode a clean
  // decaying FID by writing IEEE754 float32 shifted by +2 exponent bits (VAX F).
  const toVaxF = (val) => {
    const out = new Uint8Array(4);
    if (!Number.isFinite(val) || val === 0) return out;
    const tmp = new ArrayBuffer(4);
    const dv = new DataView(tmp);
    dv.setFloat32(0, val * 4, false); // big-endian IEEE754 with exponent + 2
    const b = new Uint8Array(tmp);
    // VAX F stores 16-bit words little-endian within each word, big-endian word order swapped
    out[0] = b[1];
    out[1] = b[0];
    out[2] = b[3];
    out[3] = b[2];
    return out;
  };

  const sdat = new Uint8Array(n * rows * 8);
  const dt = 1 / swHz;
  const hzpppm = txHz / 1e6;
  let off = 0;
  for (let r = 0; r < rows; r += 1) {
    for (let k = 0; k < n; k += 1) {
      const t = k * dt;
      // 2.01 ppm (NAA) and 3.03 ppm (Cr) singlets
      const wNaa = -2 * Math.PI * (4.65 - 2.01) * hzpppm;
      const wCr = -2 * Math.PI * (4.65 - 3.03) * hzpppm;
      const env = Math.exp(-Math.PI * 6 * t);
      const re = env * (1.2 * Math.cos(wNaa * t) + 0.8 * Math.cos(wCr * t));
      const im = env * (1.2 * Math.sin(wNaa * t) + 0.8 * Math.sin(wCr * t));
      sdat.set(toVaxF(re), off);
      sdat.set(toVaxF(im), off + 4);
      off += 8;
    }
  }
  return { sdat, spar: new TextEncoder().encode(spar) };
}

function peakPpmInWindow(ppm, values, lo, hi) {
  let bestIdx = -1;
  let bestVal = -Infinity;
  for (let i = 0; i < ppm.length; i += 1) {
    if (ppm[i] < lo || ppm[i] > hi) continue;
    if (values[i] > bestVal) {
      bestVal = values[i];
      bestIdx = i;
    }
  }
  return { ppm: bestIdx >= 0 ? ppm[bestIdx] : null, value: bestVal };
}

test("buildRawFilePreview computes phased ppm spectrum from LCModel .RAW data and rejects incomplete inputs", () => {
  const nativeRaw = readFileSync(new URL("../../../exes/lcmodel/tests/data/test_lcm/data.raw", import.meta.url), "utf8");
  const preview = buildRawFilePreview(nativeRaw, {
    hzpppm: 127.786142,
    deltat: 0.0005,
    label: "data.raw",
  });
  assert.ok(preview);
  assert.equal(preview.kind, "raw");
  assert.equal(preview.series.length, 1);
  assert.equal(preview.series[0].kind, "data");
  assert.equal(preview.ppm.length, 1024);
  const peak = peakPpmInWindow(preview.ppm, preview.series[0].values, 1.8, 3.4);
  assert.ok(peak.value > 0);
  assert.ok(peak.ppm >= 1.9 && peak.ppm <= 3.3, `expected metabolite singlet in 1.9..3.3 ppm, got ${peak.ppm}`);

  // Phase-rotated synthetic FID (135 deg) still produces upright positive peaks at 2.01 and 3.03 ppm
  const rotated = makeSyntheticRaw({ phaseRad: (3 * Math.PI) / 4 });
  const rotPreview = buildRawFilePreview(rotated, { hzpppm: 123.25, deltat: 0.0005, label: "rot.raw" });
  const naa = peakPpmInWindow(rotPreview.ppm, rotPreview.series[0].values, 1.85, 2.15);
  const cr = peakPpmInWindow(rotPreview.ppm, rotPreview.series[0].values, 2.88, 3.18);
  assert.ok(Math.abs(naa.ppm - 2.01) < 0.06, `expected NAA near 2.01 ppm, got ${naa.ppm}`);
  assert.ok(Math.abs(cr.ppm - 3.03) < 0.06, `expected Cr near 3.03 ppm, got ${cr.ppm}`);
  assert.ok(naa.value > cr.value && cr.value > 0);

  // Missing acquisition parameters or malformed text returns null cleanly
  assert.equal(buildRawFilePreview(nativeRaw, { hzpppm: null, deltat: 0.0005 }), null);
  assert.equal(buildRawFilePreview(nativeRaw, { hzpppm: 127.78, deltat: 0 }), null);
  assert.equal(buildRawFilePreview("not a raw file", { hzpppm: 127.78, deltat: 0.0005 }), null);
});

test("fetchFidaRawPreview extracts a raw spectrum from WASM without mutating subsequent processing outputs", async () => {
  const wasmBytes = readFileSync(new URL("../../../packages/lcmodel/src/lcmodel.wasm", import.meta.url));
  const lcm = await loadLcmodel(wasmBytes);
  const { sdat, spar } = makeSyntheticSdatSpar();

  // Baseline processing output WITHOUT running preview first
  lcm.reset();
  lcm.addFile("sub-01.sdat", sdat);
  lcm.addFile("sub-01.spar", spar);
  const loadedA = lcm.load();
  assert.equal(loadedA.datasets.length, 1);
  const baselineProc = lcm.process(0, { removeBadAverages: true, driftCorrection: true, phaseAndReference: true });

  // Now run preview first, then run the exact same full processing pass
  lcm.reset();
  lcm.addFile("sub-01.sdat", sdat);
  lcm.addFile("sub-01.spar", spar);
  const loadedB = lcm.load();
  const inputObj = {
    kind: "fida",
    index: 0,
    datasets: loadedB.datasets.map((d) => ({ ...d, label: d.name })),
  };
  const session = {
    async run(job) {
      assert.equal(job.type, "process");
      return lcm.process(job.dataset, job.options);
    },
  };
  const preview = await fetchFidaRawPreview(session, inputObj, 0);
  assert.ok(preview);
  assert.equal(preview.kind, "fida");
  assert.equal(preview.series[0].kind, "data");
  assert.ok(preview.ppm.length > 100);

  // Subsequent full preprocessing output must remain byte-for-byte identical
  const afterPreviewProc = lcm.process(0, { removeBadAverages: true, driftCorrection: true, phaseAndReference: true });
  assert.equal(afterPreviewProc.lcmodel.raw, baselineProc.lcmodel.raw);
  assert.deepEqual(afterPreviewProc.spectrum, baselineProc.spectrum);
});

test("fetchFidaRawPreview retries without autophase on failure, degrades to null on error, and honors AbortSignal", async () => {
  const inputObj = {
    kind: "fida",
    index: 0,
    datasets: [{ name: "scan.dat", label: "scan", header: {} }],
  };
  const calls = [];
  const runOptions = [];
  const retryingSession = {
    async run(job, _transfer, opts) {
      calls.push(job.options);
      runOptions.push(opts);
      if (job.options.phaseAndReference) throw new Error("No peak in 2.9-3.1 ppm");
      return { spectrum: { ppm: [4.2, 3.0, 2.0, 0.5], real: [0.1, 0.8, 1.2, 0.05] } };
    },
  };
  const recovered = await fetchFidaRawPreview(retryingSession, inputObj, 0);
  assert.ok(recovered);
  assert.equal(calls.length, 2);
  assert.equal(typeof runOptions[0]?.onProgress, "function");
  assert.equal(typeof runOptions[1]?.onProgress, "function");
  assert.equal(calls[0].phaseAndReference, true);
  assert.equal(calls[1].phaseAndReference, false);
  assert.equal(calls[0].removeBadAverages, false);
  assert.equal(calls[0].driftCorrection, false);

  const failingSession = {
    async run() {
      throw new Error("corrupt fid");
    },
  };
  assert.equal(await fetchFidaRawPreview(failingSession, inputObj, 0), null);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => fetchFidaRawPreview(retryingSession, inputObj, 0, ac.signal),
    { name: "AbortError" },
  );
});

test("buildFidaRawPreview, renderRawPreviewSvg, and rawPreviewCaption distinguish unfitted SVS, group, and MEGA-PRESS previews", () => {
  const megaInput = {
    kind: "fida",
    datasets: [{ name: "mega.sdat", label: "mega", header: { editing: { detected: true } }, editOverride: true }],
  };
  assert.deepEqual(previewProcessOptions(megaInput, 0), {
    removeBadAverages: false,
    driftCorrection: false,
    phaseAndReference: true,
    edited: true,
  });

  const megaPreview = buildFidaRawPreview(
    {
      spectrum: { ppm: [4.2, 3.0, 2.0, 0.6], real: [0.0, 0.4, -1.0, 0.1] },
      editOff: { ppm: [4.2, 3.0, 2.0, 0.6], real: [0.1, 0.8, 1.5, 0.0] },
    },
    { label: "sub-01_mega", edited: true },
  );
  assert.ok(megaPreview);
  assert.equal(megaPreview.edited, true);
  assert.equal(megaPreview.series.length, 2);
  assert.equal(megaPreview.series[0].kind, "data");
  assert.equal(megaPreview.series[1].kind, "reference");
  assert.ok(megaPreview.series[1].offset > 0);

  const svg = renderRawPreviewSvg(megaPreview);
  assert.match(svg, /<svg[^>]*class="lcm-plot"/);
  assert.match(svg, /Raw spectrum preview \(unfitted\) — sub-01_mega/);
  assert.match(svg, /class="lcm-data"/);
  assert.doesNotMatch(svg, /class="lcm-fit"/);
  assert.match(svg, />NAA</);
  assert.match(svg, /Chemical shift \(ppm\)/);

  assert.match(rawPreviewCaption(megaPreview, { datasetCount: 1 }), /Raw MEGA-PRESS preview \(unfitted.*preprocess and fit/i);
  assert.match(
    rawPreviewCaption({ edited: false, label: "sub-01" }, { datasetCount: 2 }),
    /Raw spectrum preview \(unfitted\) — sub-01.*fit all 2 datasets/i,
  );
});

test("rawPreviewCaption derives trace descriptions from rendered traces for single-trace vs multi-trace edited previews", () => {
  const syntheticRaw = makeSyntheticRaw();
  const editedRawPreview = buildRawFilePreview(syntheticRaw, {
    hzpppm: 123.25,
    deltat: 0.0005,
    edited: true,
    label: "mega_diff.raw",
  });
  assert.ok(editedRawPreview);
  assert.equal(editedRawPreview.edited, true);
  assert.equal(editedRawPreview.series.length, 1);

  const editedRawCaption = rawPreviewCaption(editedRawPreview, { datasetCount: 0 });
  assert.match(editedRawCaption, /^Raw spectrum preview \(unfitted\) — mega_diff\.raw\./);
  assert.doesNotMatch(editedRawCaption, /edit-OFF|difference/i);

  // Single-trace edited FID-A preview (no editOff trace available) must not claim edit-OFF/difference either.
  const singleTraceEditedFida = buildFidaRawPreview(
    { spectrum: { ppm: [4.2, 3.0, 2.0, 0.6], real: [0.0, 0.4, 1.0, 0.1] } },
    { label: "mega_single", edited: true },
  );
  assert.equal(singleTraceEditedFida.series.length, 1);
  const singleFidaCaption = rawPreviewCaption(singleTraceEditedFida, { datasetCount: 1 });
  assert.match(singleFidaCaption, /^Raw spectrum preview \(unfitted\) — mega_single\./);
  assert.doesNotMatch(singleFidaCaption, /edit-OFF|difference/i);

  // Multi-trace edited preview (both edit-OFF and difference traces present) describes both traces.
  const multiTraceEdited = buildFidaRawPreview(
    {
      spectrum: { ppm: [4.2, 3.0, 2.0, 0.6], real: [0.0, 0.4, -1.0, 0.1] },
      editOff: { ppm: [4.2, 3.0, 2.0, 0.6], real: [0.1, 0.8, 1.5, 0.0] },
    },
    { label: "mega_dual", edited: true },
  );
  assert.equal(multiTraceEdited.series.length, 2);
  const multiCaption = rawPreviewCaption(multiTraceEdited, { datasetCount: 1 });
  assert.match(multiCaption, /Raw MEGA-PRESS preview \(unfitted: edit-OFF top, difference bottom\) — mega_dual\./);
});

test("preview propagates WebAssembly traps and recycles the compromised worker before subsequent fitting", async () => {
  const inputObj = {
    kind: "fida",
    index: 0,
    stale: false,
    datasets: [{ name: "scan.dat", label: "scan", header: {} }],
  };

  // 1. First-attempt trap propagates immediately without retrying on the compromised worker.
  let firstAttemptCalls = 0;
  const firstTrapError = Object.assign(new Error("memory access out of bounds"), { trap: true });
  const firstTrapSession = {
    terminated: false,
    async run() {
      firstAttemptCalls += 1;
      throw firstTrapError;
    },
    terminate() {
      this.terminated = true;
    },
  };
  assert.equal(isWasmTrap(firstTrapError), true);
  assert.equal(isWasmTrap(new WebAssembly.RuntimeError("unreachable")), true);
  await assert.rejects(
    () => fetchFidaRawPreview(firstTrapSession, inputObj, 0),
    (err) => err === firstTrapError,
  );
  assert.equal(firstAttemptCalls, 1, "must not retry on a worker that already trapped");

  // 2. Second-attempt trap (after non-trap autophase failure) also propagates as a trap.
  let retryAttemptCalls = 0;
  const retryTrapError = new WebAssembly.RuntimeError("unreachable");
  const retryTrapSession = {
    terminated: false,
    async run(job) {
      retryAttemptCalls += 1;
      if (job.options.phaseAndReference) throw new Error("No reference peak");
      throw retryTrapError;
    },
    terminate() {
      this.terminated = true;
    },
  };
  await assert.rejects(
    () => fetchFidaRawPreview(retryTrapSession, inputObj, 0),
    (err) => err === retryTrapError,
  );
  assert.equal(retryAttemptCalls, 2);

  // 3. fetchFidaRawPreviewOrRecycle terminates the compromised worker and marks input stale so fitting uses a fresh worker.
  let activeWorker = firstTrapSession;
  const preview = await fetchFidaRawPreviewOrRecycle(firstTrapSession, inputObj, 0, {
    onTrap: (_err, session) => {
      session.terminate();
      if (activeWorker === session) activeWorker = null;
      inputObj.stale = true;
    },
  });
  assert.equal(preview, null);
  assert.equal(firstTrapSession.terminated, true);
  assert.equal(activeWorker, null);
  assert.equal(inputObj.stale, true);

  // Verify main.js routes both staged and on-demand previews through fetchFidaRawPreviewOrRecycle with worker recycling.
  const mainSource = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  const recycleMatches = mainSource.match(/fetchFidaRawPreviewOrRecycle\(/g) ?? [];
  assert.equal(recycleMatches.length, 2, "both staged and on-demand FID-A previews must recycle trapped workers");
  assert.match(mainSource, /candidate\?\.session\.terminate\(\);\s*candidate = null;\s*next\.stale = true;/);
  assert.match(mainSource, /if \(worker === session\) recycleWorker\(\);\s*else session\.terminate\(\);/);
});
