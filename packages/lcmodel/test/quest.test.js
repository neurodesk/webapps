import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadLcmodel } from "../src/wasm.js";
import { fitDynamicSpectralGlm } from "../src/fmrs.js";
import { fitCurvesCsv, fitDataset, parseCustomBasis, rawInput, reportHtml, reportVersions, resultTexts, fitSummary, settingsFrom } from "../src/pipeline.js";

const dataDir = new URL("../../../exes/lcmodel/tests/data/test_lcm/", import.meta.url);
const readFixture = (name) => readFile(new URL(name, dataDir), "utf8");

test("WASM fitTimeDomain runs QUEST on LCModel's test case and returns valid curves and rows", async () => {
  const lcm = await loadLcmodel(await readFile(new URL("../src/lcmodel.wasm", import.meta.url)));
  const raw = await readFixture("data.raw");
  const basis = await readFixture("3t.basis");
  const res = lcm.fitTimeDomain({
    raw,
    h2o: null,
    basis,
    hzpppm: 127.786142,
    deltat: 0.0005,
    ppmStart: 4.0,
    ppmEnd: 0.2,
    ecc: false,
    removeWater: false,
    background: "subtract",
    truncationMs: 25,
    maxShiftPpm: 0.05,
    maxDampHz: 5,
  });
  assert.equal(res.error ?? null, null, res.error);
  assert.ok(res.coord.ppm.length > 50, "frequency axis populated");
  assert.equal(res.coord.data.length, res.coord.ppm.length);
  assert.equal(res.coord.fit.length, res.coord.ppm.length);
  assert.equal(res.coord.background.length, res.coord.ppm.length);
  assert.ok(res.rows.length > 5, "metabolite table populated");
  assert.ok(res.coord.metabolites.length > 5, "per-metabolite curves populated");
  const naa = res.rows.find((r) => r.name === "NAA+NAAG") ?? res.rows.find((r) => r.name === "NAA");
  const cr = res.rows.find((r) => r.name === "Cr+PCr") ?? res.rows.find((r) => r.name === "Cr");
  assert.ok(naa && naa.concentration > 1e-7, `NAA fitted (got ${naa?.concentration})`);
  assert.ok(cr && cr.concentration > 1e-7, `Cr fitted (got ${cr?.concentration})`);
  // Quantitative check: NAA+NAAG / Cr+PCr ratio on LCModel's test case is ~1.1-1.6
  assert.ok(naa.ratio > 0.8 && naa.ratio < 2.0, `NAA/Cr ratio in expected range (got ${naa.ratio})`);
  assert.ok(res.coord.metabolites.every((m) => Number.isFinite(m.concentration) && m.concentration > 0), "each curve carries positive concentration for fMRS");
  assert.ok(Number.isFinite(res.coord.summary.fwhmPpm) && res.coord.summary.fwhmPpm > 0);
  assert.ok(Number.isFinite(res.coord.summary.snr) && res.coord.summary.snr > 0);
});

test("fitDynamicSpectralGlm aligns QUEST grand-mean curves without double-shifting ppm", () => {
  const ppm = Array.from({ length: 64 }, (_, i) => 4.0 - i * 0.05);
  const peak = (center) => ppm.map((p) => Math.exp(-(((p - center) / 0.12) ** 2)));
  const naa = peak(2.01);
  const cr = peak(3.03);
  const meanRe = ppm.map((_, i) => 10 * naa[i] + 8 * cr[i]);
  const meanIm = new Array(ppm.length).fill(0);
  const T = 12;
  const timesS = Array.from({ length: T }, (_, t) => t * 2);
  const spectraRe = timesS.map((_, t) => {
    const stim = t >= 6 ? 1.15 : 1.0;
    return ppm.map((_, i) => 10 * stim * naa[i] + 8 * cr[i]);
  });
  const spectraIm = Array.from({ length: T }, () => new Array(ppm.length).fill(0));
  const grandCoord = {
    ppm,
    data: meanRe,
    fit: meanRe,
    background: new Array(ppm.length).fill(0),
    summary: { shiftPpm: 0.12, phase1DegPerPpm: 0 },
    metabolites: [
      { name: "NAA", concentration: 10, curve: naa.map((v) => 10 * v) },
      { name: "Cr", concentration: 8, curve: cr.map((v) => 8 * v) },
    ],
  };
  const glm = fitDynamicSpectralGlm({
    dynamic: { ppm, timesS, spectraRe, spectraIm, meanRe, meanIm },
    grandCoord,
    events: [{ onset: 12, duration: 12, condition: "Stim" }],
    trS: 2,
    method: "quest",
  });
  assert.ok(glm && glm.aligned, "QUEST grand-mean aligns cleanly despite non-zero shiftPpm");
  const naaStat = glm.metabolites.find((m) => m.name === "NAA")?.contrasts?.[0];
  assert.ok(naaStat && Math.abs(naaStat.percentChange - 15) < 1.5, `expected +15% NAA modulation, got ${naaStat?.percentChange}`);
});

test("pipeline fitInput, resultTexts, reportHtml and fitSummary support QUEST cleanly", async () => {
  const lcm = await loadLcmodel(await readFile(new URL("../src/lcmodel.wasm", import.meta.url)));
  const raw = await readFixture("data.raw");
  const basisText = await readFixture("3t.basis");
  const custom = parseCustomBasis("3t.basis", basisText);
  const input = rawInput({ name: "data.raw", text: raw });
  const engine = {
    fit: (req) => lcm.run(req),
    fitTimeDomain: ({ basis, request }) => lcm.fitTimeDomain({ ...request, basis: basis.text }),
  };
  const settings = settingsFrom({
    fitMethod: "quest",
    questBackground: "subtract",
    questTruncationMs: 20,
    questRemoveWater: false,
    questMaxShiftPpm: 0.05,
    questMaxDampHz: 5,
  });
  const entry = await fitDataset(engine, {
    input,
    index: 0,
    choice: "custom",
    range: [4.0, 0.2],
    settings,
    bases: { library: [], custom, load: async () => basisText },
    acquisition: { hzpppm: 127.786142, deltat: 0.0005 },
  });
  assert.equal(entry.fit.method, "quest");
  const versions = reportVersions("MR-spectroscopy test");
  const files = resultTexts(entry, input, versions);
  assert.ok(files.concentrations, "concentrations CSV emitted");
  assert.ok(files.fitReport, "HTML report emitted");
  assert.ok(files.fitCurves, "QUEST curves CSV emitted");
  assert.ok(files.fitParameters, "QUEST parameters JSON emitted");
  assert.ok(files.raw, "RAW spectrum emitted");
  assert.equal(files.table, undefined, "no LCModel .table for QUEST");
  assert.equal(files.coord, undefined, "no LCModel .coord for QUEST");
  assert.equal(files.control, undefined, "no LCModel .control for QUEST");

  const csv = fitCurvesCsv(entry.fit.coord);
  assert.match(csv.split("\n")[0], /^ppm,data,fit,background,residual(?:,|$)/);
  assert.equal(csv.trim().split("\n").length - 1, entry.fit.coord.ppm.length);

  const html = reportHtml(entry, input, versions);
  assert.match(html, /QUEST/);
  assert.match(html, /Subtract-QUEST/);
  assert.match(html, /<svg/);

  const summary = fitSummary(entry, "3t.basis");
  assert.equal(summary.provenance.fitMethod, "quest");
  assert.equal(summary.provenance.quest.background, "subtract");
  assert.equal(summary.provenance.quest.truncationMs, 20);
});

test("QUEST rejects edited MEGA-PRESS difference spectra", async () => {
  const raw = await readFixture("data.raw");
  const basisText = await readFixture("3t.basis");
  const custom = parseCustomBasis("3t.basis", basisText);
  const input = rawInput({ name: "mega.raw", text: ` $SEQPAR\n seq='MEGA-PRESS'\n $END\n${raw}` });
  const engine = {
    fit: () => { throw new Error("should not call LCModel"); },
    fitTimeDomain: () => { throw new Error("should not call QUEST"); },
  };
  await assert.rejects(
    fitDataset(engine, {
      input,
      index: 0,
      choice: "custom",
      range: [4.2, 0.5],
      settings: settingsFrom({ fitMethod: "quest" }),
      bases: { library: [], custom, load: async () => basisText },
      acquisition: { hzpppm: 127.786142, deltat: 0.0005 },
    }),
    /MEGA-PRESS/i,
  );
});
