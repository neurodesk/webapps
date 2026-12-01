// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchVerified, fullPipelineAvailable } from "./assets";
import { loadWeightPack, sha256Hex, validateManifest } from "./weights";

const templateUrl = "https://example.invalid/template.nii.gz";
const manifestUrl = "https://example.invalid/manifest.json";
const binaryUrl = "https://example.invalid/weights.bin";
const checkpointSha256 = "a".repeat(64);
const binary = new Float32Array([1.25]).buffer;

async function fixture() {
  const hash = await sha256Hex(binary);
  const manifest = {
    format: "simcortex-weights", version: 1, network: "seg", dtype: "f32",
    source: { file: "checkpoint.pt", sha256: checkpointSha256 },
    weights: { file: "weights.bin", bytes: 4, sha256: hash },
    tensors: [{ name: "kernel", shape: [1], offset: 0, bytes: 4 }],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(manifest));
  return {
    manifest, bytes,
    asset: { binaryUrl, checkpointSha256, sha256: hash, manifest: { url: manifestUrl, sha256: await sha256Hex(bytes) } },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("trusted scientific assets", () => {
  it("verifies the manifest and binary independently", async () => {
    const { asset, bytes } = await fixture();
    const fetch = vi.fn(async (url: string) => new Response(url === manifestUrl ? bytes : binary));
    vi.stubGlobal("fetch", fetch);
    const pack = await loadWeightPack(asset, "seg");
    expect(Array.from(pack.get("kernel").data)).toEqual([1.25]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([manifestUrl, binaryUrl]);
  });

  it("rejects a replaced manifest before requesting its weights", async () => {
    const { asset } = await fixture();
    const fetch = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    await expect(loadWeightPack(asset, "seg")).rejects.toThrow("SHA-256");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects a verified manifest from a different scientific checkpoint", async () => {
    const { asset, bytes } = await fixture();
    const fetch = vi.fn(async () => new Response(bytes));
    vi.stubGlobal("fetch", fetch);
    await expect(loadWeightPack({ ...asset, checkpointSha256: "b".repeat(64) }, "seg")).rejects.toThrow("released checkpoint");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects corrupt weights and malformed tensor metadata", async () => {
    const { asset, bytes, manifest } = await fixture();
    vi.stubGlobal("fetch", async (url: string) => new Response(url === manifestUrl ? bytes : "oops"));
    await expect(loadWeightPack(asset, "seg")).rejects.toThrow("SHA-256");
    manifest.tensors[0].offset = -4;
    expect(() => validateManifest(manifest, "seg")).toThrow("tensor metadata");
    expect(() => validateManifest(manifest, "deform")).toThrow('expected "deform"');
  });

  it("requires deformation resources and accepts a separately pinned decoded template", async () => {
    const { asset } = await fixture();
    const template = { url: templateUrl, sha256: "a".repeat(64), sha256Uncompressed: await sha256Hex(binary) };
    expect(fullPipelineAvailable({ version: 1, template, seg: asset, deform: null })).toBe(false);
    expect(fullPipelineAvailable({ version: 1, template, seg: asset, deform: asset })).toBe(true);
    vi.stubGlobal("fetch", async () => new Response(binary));
    expect(await fetchVerified(template)).toEqual(binary);
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    await expect(fetchVerified(template)).rejects.toThrow("404");
  });
});
