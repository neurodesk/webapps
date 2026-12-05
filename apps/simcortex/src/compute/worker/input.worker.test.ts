// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { readVolume } from "../io/volume";
import { writeNifti } from "../io/write";

afterEach(() => vi.unstubAllGlobals());

async function inspect(bytes: Uint8Array, name: string) {
  const worker = { onmessage: async (_event: { data: File }) => {}, postMessage: vi.fn() };
  vi.resetModules();
  vi.stubGlobal("self", worker);
  await import("./input.worker");
  await worker.onmessage({ data: new File([Uint8Array.from(bytes)], name) });
  expect(worker.postMessage).toHaveBeenCalledOnce();
  return worker.postMessage.mock.calls[0]![0];
}

function nifti2(origin: number): Uint8Array {
  const bytes = new Uint8Array(544 + 24);
  const header = new DataView(bytes.buffer);
  header.setInt32(0, 540, true);
  bytes.set([110, 43, 50, 0, 13, 10, 26, 10], 4);
  header.setInt16(12, 2, true);
  header.setInt16(14, 8, true);
  [3, 2, 3, 4, 1, 1, 1, 1].forEach((d, i) => header.setBigInt64(16 + 8 * i, BigInt(d), true));
  for (let i = 0; i < 8; i++) header.setFloat64(104 + 8 * i, 1, true);
  header.setBigInt64(168, 544n, true);
  header.setFloat64(176, 1, true);
  header.setInt32(348, 1, true);
  [1, 0, 0, origin, 0, 1, 0, 0, 0, 0, 1, 0].forEach((v, i) => header.setFloat64(400 + 8 * i, v, true));
  header.setInt32(500, 2, true);
  return bytes;
}

it("accepts a decoded NIfTI-2 source when its preview geometry exceeds NIfTI-1 precision", async () => {
  const bytes = nifti2(1e40);
  const original = bytes.slice();
  const result = await inspect(bytes, "wide-origin.nii");
  expect(result).toEqual({ dims: [2, 3, 4], format: "nifti2", previewError: expect.any(String) });
  expect(bytes).toEqual(original);
});

it("rejects a non-finite scientific affine and malformed input before preview work", async () => {
  for (const bytes of [nifti2(NaN), new Uint8Array(600)]) {
    const result = await inspect(bytes, "invalid.nii");
    expect(result).toEqual({ error: expect.any(String) });
  }
});

it("normalizes the preview for an oblique non-cubic NIfTI-1 without mutating the source bytes", async () => {
  const angle = Math.PI / 6;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const affine = Float64Array.of(c, 0, s, 20, 0, 1, 0, -30, -s, 0, c, 40, 0, 0, 0, 1);
  const bytes = writeNifti(Float32Array.from({ length: 24 }, (_, i) => i), [2, 3, 4], affine);
  const original = bytes.slice();
  const result = await inspect(bytes, "oblique.nii");
  expect(result).toMatchObject({ format: "nifti1", dims: [2, 3, 4], resampled: true });
  const preview = await readVolume(result.preview);
  expect(preview.dims).toEqual(result.previewDims);
  expect(preview.affine[2]).toBe(0);
  expect(preview.affine[8]).toBe(0);
  expect(bytes).toEqual(original);
});
