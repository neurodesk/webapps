import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { strToU8, zipSync } from "fflate";
import { expandArchives } from "../src/archives.js";
import {
  classifyText,
  detectWaterDominatedSpectrum,
  diagnoseIgnoredFile,
  inferInfixWaterOptions,
  noReadableSpectroscopyError,
  parseControl,
  parseRaw,
  sortInputs,
  textHead,
} from "../src/inputs.js";

const native = new URL("../../../exes/lcmodel/tests/data/test_lcm/", import.meta.url);

test("recognises LCModel's text files", async () => {
  const raw = await readFile(new URL("data.raw", native), "utf8");
  const basis = await readFile(new URL("3t.basis", native), "utf8");
  const control = await readFile(new URL("control.file", native), "utf8");
  assert.equal(classifyText(raw.slice(0, 4096)), "raw");
  assert.equal(classifyText(basis.slice(0, 4096)), "basis");
  assert.equal(classifyText(control.slice(0, 4096)), "control");
  assert.equal(classifyText("\u0000\u0001binary"), null);
  assert.deepEqual(parseControl(control), { hzpppm: 127.786142, deltat: 5e-4, nunfil: 1024, teMs: null });
  const r = parseRaw(raw);
  assert.equal(r.points, 1024);
  assert.equal(r.hzpppm, null);
});

test("reads FID-A's $SEQPAR header", () => {
  const text = " $SEQPAR\n echot= 35.00\n seq= 'PRESS'\n hzpppm= 127.765000\n NumberOfPoints= 2\n dwellTime= 0.000200\n $END\n $NMID\n id='ANONYMOUS ', fmtdat='(2E15.6)'\n volume=8.0\n tramp=1.0\n $END\n  1.000000e+00  2.000000e+00\n  3.000000e+00 -4.000000e+00\n";
  assert.deepEqual(parseRaw(text), { points: 2, hzpppm: 127.765, teMs: 35, deltat: 2e-4, sequence: "PRESS" });
});

test("sorts dropped files and pairs water by name", () => {
  const nmid = " $NMID\n $END\n 1 2\n";
  const sorted = sortInputs([
    { name: "met.raw", head: nmid },
    { name: "met_w.raw", head: nmid },
    { name: "met.h2o", head: nmid },
    { name: "b.basis", head: " $BASIS1\n" },
    { name: "c.control", head: " $LCMODL\n" },
    { name: "meas.dat", head: "" },
  ]);
  assert.deepEqual(sorted.raw.map((f) => f.name), ["met.raw"]);
  assert.deepEqual(sorted.water.map((f) => f.name), ["met_w.raw", "met.h2o"]);
  assert.equal(sorted.basis.length, 1);
  assert.equal(sorted.control.length, 1);
  assert.equal(sorted.other.length, 1);
  assert.equal(textHead(new Uint8Array([0, 0, 0, 0, 0, 1, 2])), "");
  assert.equal(textHead(new TextEncoder().encode(" $NMID")), " $NMID");
});

test("expands multi-directory zip archives, skips macOS metadata, and rejects unsafe paths", () => {
  const archive = zipSync({
    "press/acqp": strToU8("##$BF1=300.3\n"),
    "press/method": strToU8("##$Method=PRESS\n"),
    "press_w/acqp": strToU8("##$BF1=300.3\n"),
    "__MACOSX/press/._acqp": strToU8("ignored"),
    "press/.DS_Store": strToU8("ignored"),
  }, { level: 0 });
  const expanded = expandArchives([
    { name: "bruker-press-7t.zip", bytes: archive, head: "" },
    { name: "extra.raw", bytes: strToU8(" $NMID\n $END\n"), head: " $NMID\n $END\n" },
  ]);
  assert.deepEqual(expanded.map((f) => f.name), [
    "bruker-press-7t/press/acqp",
    "bruker-press-7t/press/method",
    "bruker-press-7t/press_w/acqp",
    "extra.raw",
  ]);
  assert.equal(expanded[0].head, "##$BF1=300.3\n");

  // Two distinct subject zips with identical internal `press/` folders stay separate.
  const twoSubjects = expandArchives([
    { name: "sub01.zip", bytes: archive, head: "" },
    { name: "sub02.zip", bytes: archive, head: "" },
  ]);
  assert.ok(twoSubjects.some((f) => f.name === "sub01/press/acqp"));
  assert.ok(twoSubjects.some((f) => f.name === "sub02/press/acqp"));
  assert.equal(new Set(twoSubjects.map((f) => f.name)).size, twoSubjects.length);

  // Batch size cap applies cumulatively across multiple archives.
  const half = zipSync({ "a.bin": new Uint8Array(600) }, { level: 0 });
  assert.throws(
    () => expandArchives([
      { name: "one.zip", bytes: half, head: "" },
      { name: "two.zip", bytes: half, head: "" },
    ], { maxBytes: 1000 }),
    /size limit/i,
  );

  const traversal = zipSync({ "../escape.txt": strToU8("bad") }, { level: 0 });
  assert.throws(() => expandArchives([{ name: "bad.zip", bytes: traversal, head: "" }]), /unsafe path/i);

  const abs = zipSync({ "/etc/passwd": strToU8("bad") }, { level: 0 });
  assert.throws(() => expandArchives([{ name: "abs.zip", bytes: abs, head: "" }]), /absolute path/i);

  const capped = zipSync({ "a.bin": new Uint8Array(2048) }, { level: 0 });
  assert.throws(() => expandArchives([{ name: "big.zip", bytes: capped, head: "" }], { maxBytes: 1024 }), /size limit/i);
});

test("pairs infix and hyphen/dot water suffixes while leaving underscore suffixes to FID-A", () => {
  const infix = inferInfixWaterOptions([
    { name: "sub-02_ses-01_PRESS_raw-act_noID.SDAT" },
    { name: "sub-02_ses-01_PRESS_raw-act_noID.SPAR" },
    { name: "sub-02_ses-01_PRESS_raw-ref_noID.SDAT" },
    { name: "sub-02_ses-01_PRESS_raw-ref_noID.SPAR" },
  ]);
  assert.deepEqual(infix, {
    water: [{
      targetPath: "sub-02_ses-01_PRESS_raw-act_noID.SDAT",
      files: ["sub-02_ses-01_PRESS_raw-ref_noID.SDAT", "sub-02_ses-01_PRESS_raw-ref_noID.SPAR"],
    }],
  });

  // Hyphen and dot suffix pairs (Philips P-act/P-ref, P.act/P.ref, Osprey SVS.nii.gz + SVS-ref.nii.gz).
  assert.deepEqual(
    inferInfixWaterOptions([
      { name: "P-act.sdat" },
      { name: "P-act.spar" },
      { name: "P-ref.sdat" },
      { name: "P-ref.spar" },
    ]),
    { water: [{ targetPath: "P-act.sdat", files: ["P-ref.sdat", "P-ref.spar"] }] },
  );
  assert.deepEqual(
    inferInfixWaterOptions([
      { name: "P.act.sdat" },
      { name: "P.act.spar" },
      { name: "P.ref.sdat" },
      { name: "P.ref.spar" },
    ]),
    { water: [{ targetPath: "P.act.sdat", files: ["P.ref.sdat", "P.ref.spar"] }] },
  );
  assert.deepEqual(
    inferInfixWaterOptions([
      { name: "SVS.nii.gz" },
      { name: "SVS-ref.nii.gz" },
    ]),
    { water: [{ targetPath: "SVS.nii.gz", files: ["SVS-ref.nii.gz"] }] },
  );

  // Underscore suffix-only pairs stay untouched so FID-A's native water_base pairing owns them.
  const suffixOnly = inferInfixWaterOptions([
    { name: "sub-02_PRESS_35_act.sdat" },
    { name: "sub-02_PRESS_35_act.spar" },
    { name: "sub-02_PRESS_35_ref.sdat" },
    { name: "sub-02_PRESS_35_ref.spar" },
  ]);
  assert.equal(suffixOnly, null);

  // Neutral names without water tokens do not falsely pair.
  const neutral = inferInfixWaterOptions([
    { name: "metab.sdat" },
    { name: "metab.spar" },
    { name: "scan2.sdat" },
    { name: "scan2.spar" },
  ]);
  assert.equal(neutral, null);
});

function buildSyntheticRaw(peaks, { n = 512, deltat = 0.0005, hzpppm = 123.25, phaseRad = 0, shiftPpm = 0 } = {}) {
  const lines = [" $NMID", " id='synthetic'", " $END"];
  for (let k = 0; k < n; k += 1) {
    const t = k * deltat;
    let re = 0;
    let im = 0;
    for (const { ppm, amp, dampHz } of peaks) {
      const hz = (4.65 - (ppm + shiftPpm)) * hzpppm;
      const env = amp * Math.exp(-Math.PI * dampHz * t);
      const ang = 2 * Math.PI * hz * t + phaseRad;
      re += env * Math.cos(ang);
      im += env * Math.sin(ang);
    }
    lines.push(` ${re.toExponential(6)} ${im.toExponential(6)}`);
  }
  return { raw: `${lines.join("\n")}\n`, deltat, hzpppm };
}

test("flags an unsuppressed water spectrum regardless of phase or small frequency shift while staying quiet on residual water", () => {
  const ppm = [];
  const suppressed = [];
  const strongResidual = [];
  const waterOnly = [];
  for (let i = 0; i < 256; i += 1) {
    const p = 6.0 - (i / 255) * 6.0;
    ppm.push(p);
    const waterLorentz = 1 / (1 + ((p - 4.65) / 0.04) ** 2);
    const naaLorentz = 1 / (1 + ((p - 2.01) / 0.03) ** 2);
    const crLorentz = 0.7 / (1 + ((p - 3.03) / 0.03) ** 2);
    suppressed.push(3 * waterLorentz + 10 * naaLorentz + 7 * crLorentz);
    strongResidual.push(950 * waterLorentz + 10 * naaLorentz + 7 * crLorentz);
    waterOnly.push(5000 * waterLorentz + 5 * naaLorentz + 3 * crLorentz);
  }
  assert.equal(detectWaterDominatedSpectrum({ ppm, real: suppressed }), null);
  assert.equal(detectWaterDominatedSpectrum({ ppm, real: strongResidual }), null);
  assert.match(detectWaterDominatedSpectrum({ ppm, real: waterOnly }), /unsuppressed water reference/i);

  // Unphased (phase = 1.9 rad) and frequency-shifted (-0.08 ppm) phantom FID with strong residual water stays quiet.
  const unphasedPhantom = buildSyntheticRaw(
    [
      { ppm: 4.65, amp: 140, dampHz: 6 },
      { ppm: 2.01, amp: 1.0, dampHz: 5 },
      { ppm: 3.03, amp: 0.7, dampHz: 5 },
    ],
    { phaseRad: 1.9, shiftPpm: -0.08 },
  );
  assert.equal(detectWaterDominatedSpectrum(unphasedPhantom), null);

  // Unphased, shifted unsuppressed water FID still triggers the warning.
  const unphasedWater = buildSyntheticRaw(
    [
      { ppm: 4.65, amp: 2500, dampHz: 6 },
      { ppm: 2.01, amp: 1.0, dampHz: 5 },
    ],
    { phaseRad: 2.3, shiftPpm: 0.12 },
  );
  assert.match(detectWaterDominatedSpectrum(unphasedWater), /unsuppressed water reference/i);
});

test("surfaces specific ignored-file reasons while preserving the general message on unreadable files", () => {
  assert.equal(
    noReadableSpectroscopyError({
      datasets: [],
      errors: [],
      unpairedWater: [],
      ignored: [{ file: "unreadable.dat", reason: "not a spectroscopy format FID-A reads" }],
    }),
    "No readable spectroscopy data found. unreadable.dat: not a spectroscopy format FID-A reads.",
  );

  assert.equal(
    noReadableSpectroscopyError({
      datasets: [],
      errors: [{ file: "bad.dat", error: "header truncated..." }],
      unpairedWater: [],
      ignored: [],
    }),
    "No readable spectroscopy data found. bad.dat: header truncated.",
  );

  assert.equal(
    noReadableSpectroscopyError({
      datasets: [],
      errors: [],
      unpairedWater: [],
      ignored: [{ file: "sub-02_PRESS_35_act.sdat", reason: "SDAT file without its SPAR header (same name, .SPAR)" }],
    }),
    "No readable spectroscopy data found. sub-02_PRESS_35_act.sdat: SDAT file without its SPAR header (same name, .SPAR).",
  );

  assert.equal(
    noReadableSpectroscopyError({
      datasets: [],
      errors: [],
      unpairedWater: ["water.sdat"],
      ignored: [],
    }),
    "Only a water reference was found. Load its spectrum first, then add the reference.",
  );

  // Synthetic truncated VD/VE TWIX file: 2 measurements, second measurement starts past EOF.
  const twixHead = new Uint8Array(512);
  const view = new DataView(twixHead.buffer);
  view.setUint32(0, 0, true);
  view.setUint32(4, 2, true);
  view.setBigUint64(16, 10240n, true);
  view.setBigUint64(24, 500000n, true);
  view.setBigUint64(16 + 152, 40000000n, true);
  view.setBigUint64(16 + 152 + 8, 20000000n, true);
  const truncatedMsg = noReadableSpectroscopyError(
    {
      datasets: [],
      errors: [],
      unpairedWater: [],
      ignored: [{ file: "cut.dat", reason: "not a spectroscopy format FID-A reads" }],
    },
    new Map([["cut.dat", { byteLength: 30_000_000, headBytes: twixHead }]]),
  );
  assert.match(truncatedMsg, /^cut\.dat:.*truncated/i);

  const emptyReason = diagnoseIgnoredFile("empty.dat", "not a spectroscopy format FID-A reads", {
    byteLength: 0,
    headBytes: new Uint8Array(0),
  });
  assert.match(emptyReason, /empty/i);
});
