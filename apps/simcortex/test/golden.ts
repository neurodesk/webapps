/**
 * Node loader for the synthetic golden tensors written by
 * tools/golden/make_golden.py into artifacts/golden (git-ignored).
 * Tests that need them are skipped when the folder is absent (e.g. in CI).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCase, type GoldenCase } from "../src/compute/testing/goldenCase";

const here = dirname(fileURLToPath(import.meta.url));
export const GOLDEN_DIR = process.env.SIMCORTEX_GOLDEN_DIR ?? resolve(here, "../../../artifacts/golden");
export const haveGolden = existsSync(join(GOLDEN_DIR, "unet_small", "meta.json"));

export async function loadCase(name: string): Promise<GoldenCase> {
  const dir = join(GOLDEN_DIR, name);
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
  return buildCase(meta, async (file) => {
    const b = readFileSync(join(dir, file));
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  });
}
