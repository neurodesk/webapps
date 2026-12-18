import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  prepareSmoothingSpline,
  fitSmoothingSpline,
  evalSmoothingSpline,
  evalMultiPoolLorentzian,
  fitMultiPoolLorentzian,
} from "../src/index.js";

const fixturePath = fileURLToPath(new URL("./fixtures/cest-oracle-reference.json", import.meta.url));
const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));

describe("frozen dual-container oracle regression (offline)", () => {
  it("matches pinned Python csaps==1.3.3 across uniform, non-uniform, and minimal grids", () => {
    for (const c of fixture.gate1Spline.cases) {
      for (const [pKey, expected] of Object.entries(c.expectedByP)) {
        const prep = prepareSmoothingSpline(c.x, Number(pKey));
        const ws = fitSmoothingSpline(prep, c.y);
        for (let i = 0; i < c.xq.length; i++) {
          const got = evalSmoothingSpline(prep.x, ws, c.xq[i]);
          assert.ok(
            Math.abs(got - expected[i]) < 1e-13,
            `${c.name} p=${pKey} idx=${i}: diff=${Math.abs(got - expected[i])}`
          );
        }
      }
    }
  });

  it("matches pinned Python scipy.optimize.least_squares(trf) on 3-pool and 4-pool Lorentzian cases", () => {
    for (const [name, c] of Object.entries(fixture.gate4Lorentzian)) {
      const opts = { model: c.model, b0SearchRangePpm: 1.0 };
      if (c.fixedB0 != null) opts.fixedB0 = c.fixedB0;
      else opts.initialB0 = c.initB0 ?? 0;
      const fit = fitMultiPoolLorentzian(c.w, c.z, opts);
      assert.ok(fit.converged, `${name} did not converge`);
      for (let j = 0; j < c.oracleParams.length; j++) {
        assert.ok(
          Math.abs(fit.params[j] - c.oracleParams[j]) < 1e-4,
          `${name} param[${j}]: got=${fit.params[j]} ref=${c.oracleParams[j]}`
        );
      }
      assert.ok(Math.abs(fit.rmse - c.oracleRmse) < 1e-6, `${name} rmse mismatch`);
      assert.ok(
        Math.abs(fit.mtrRexAmidePct - c.oracleMtrRexAmidePct) < 1e-4,
        `${name} MTRrex,amide mismatch`
      );
    }
  });

  it("matches pinned GNU Octave 8.4 + CEST_EVAL lorentzfit4pool and fitmodelfunc_ANA", () => {
    const g5 = fixture.gate5OctaveCestEval;
    const fwd = evalMultiPoolLorentzian(g5.w, g5.pTrue, "4pool");
    for (let i = 0; i < g5.zFwd.length; i++) {
      assert.ok(Math.abs(fwd[i] - g5.zFwd[i]) < 1e-13);
    }
    const zLab = evalMultiPoolLorentzian([g5.pTrue[3] + 3.5], g5.pTrue, "4pool")[0];
    const rexTrue = 100 * (1 / zLab - 1 / (zLab + g5.pTrue[4]));
    assert.ok(Math.abs(rexTrue - g5.mtrRexAmideTruePct) < 1e-12);

    const fit = fitMultiPoolLorentzian(g5.w, g5.zFwd, {
      model: "4pool",
      initialB0: 0.05,
      b0SearchRangePpm: 1.0,
    });
    for (let j = 0; j < g5.octaveFitParams.length; j++) {
      assert.ok(Math.abs(fit.params[j] - g5.octaveFitParams[j]) < 1e-5);
    }
    assert.ok(Math.abs(fit.mtrRexAmidePct - g5.octaveFitMtrRexAmidePct) < 1e-5);
  });
});
