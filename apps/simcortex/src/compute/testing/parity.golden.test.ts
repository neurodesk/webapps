// @vitest-environment node
/**
 * CPU back end vs PyTorch golden tensors (synthetic). Skipped when
 * artifacts/golden is absent. SIMCORTEX_REPORT=1 prints the measured errors.
 */
import { describe, expect, it } from "vitest";
import { CpuBackend } from "../engine/cpu";
import { parityCases } from "./cases";
import { haveGolden, loadCase } from "../../../test/golden";

const report = typeof process !== "undefined" && !!process.env?.SIMCORTEX_REPORT;

describe.skipIf(!haveGolden)("cpu back end vs PyTorch", () => {
  for (const c of parityCases()) {
    it(`${c.suite}/${c.name}`, async () => {
      const checks = await c.run(new CpuBackend(), loadCase);
      for (const ch of checks) {
        if (report) console.info(`[parity] cpu ${c.name} ${ch.label}: max|Δ| ${ch.max.toExponential(2)} (limit ${ch.limit.toExponential(2)})`);
        expect(ch.max, `${c.name}: ${ch.label}`).toBeLessThanOrEqual(ch.limit);
      }
    }, 120_000);
  }
});
