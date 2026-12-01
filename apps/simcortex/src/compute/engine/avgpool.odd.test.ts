// @vitest-environment node
import { expect, it } from "vitest";
import { CpuBackend } from "./cpu";

it("CPU avgPool2 on odd sizes follows PyTorch (floor; the last odd plane/row/column is dropped)", async () => {
  const [C, D, H, W] = [3, 9, 10, 7];
  const x = Float32Array.from({ length: C * D * H * W }, (_, i) => Math.sin(i * 1.7) * 3);
  const be = new CpuBackend();
  const t = await be.upload(x, { c: C, d: D, h: H, w: W });
  const shift = Float32Array.of(0.1, 0, -0.1);
  const got = await be.download(await be.avgPool2({ t, shift }));
  const [OD, OH, OW] = [D >> 1, H >> 1, W >> 1];
  const want = new Float32Array(C * OD * OH * OW);
  for (let c = 0; c < C; c++)
    for (let z = 0; z < OD; z++)
      for (let y = 0; y < OH; y++)
        for (let q = 0; q < OW; q++) {
          let s = 0;
          for (let dz = 0; dz < 2; dz++) for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) s += x[((c * D + 2 * z + dz) * H + 2 * y + dy) * W + 2 * q + dx]! + shift[c]!;
          want[((c * OD + z) * OH + y) * OW + q] = s / 8;
        }
  let err = 0;
  for (let i = 0; i < want.length; i++) err = Math.max(err, Math.abs(got[i]! - want[i]!));
  expect(err).toBeLessThan(1e-5);
});
