// @vitest-environment node
import { describe, expect, it } from "vitest";
import { matchesPin, parseAssetConfig } from "./assets";

const H = "a".repeat(64);
const cfg = (url: string) => ({ version: 1, template: { url, sha256: H }, seg: { url: "assets/weights/seg/", sha256: H }, deform: { url: "/w/deform/", sha256: H } });

describe("asset configuration", () => {
  it("resolves URLs against the configuration file, not the worker script (regression)", () => {
    const c = parseAssetConfig(cfg("assets/mni152/t.nii.gz"), "https://example.org/app/simcortex-assets.json");
    expect(c.template?.url).toBe("https://example.org/app/assets/mni152/t.nii.gz");
    expect(c.seg?.url).toBe("https://example.org/app/assets/weights/seg/");
    expect(c.deform?.url).toBe("https://example.org/w/deform/");
  });
  it("accepts same-origin assets only", () => {
    for (const bad of ["https://evil.example/t.nii.gz", "//evil.example/t.nii.gz", "data:,x"]) expect(parseAssetConfig(cfg(bad), "https://example.org/simcortex-assets.json").template).toBeNull();
  });
  it("a .gz asset may also pin its uncompressed content (hosts that send Content-Encoding: gzip)", () => {
    const U = "b".repeat(64);
    const c = parseAssetConfig({ template: { url: "t.nii.gz", sha256: H, sha256_uncompressed: U } }, "https://example.org/simcortex-assets.json");
    expect(c.template?.sha256Uncompressed).toBe(U);
    expect(matchesPin(H, c.template!)).toBe(true);
    expect(matchesPin(U, c.template!)).toBe(true);
    expect(matchesPin("c".repeat(64), c.template!)).toBe(false);
    expect(parseAssetConfig({ template: { url: "t.nii.gz", sha256: H, sha256_uncompressed: "nope" } }, "https://example.org/x.json").template?.sha256Uncompressed).toBeUndefined();
  });
  it("rejects entries without a SHA-256 pin", () => {
    expect(parseAssetConfig({ template: { url: "t.nii.gz", sha256: "x" } }, "https://example.org/simcortex-assets.json").template).toBeNull();
  });
});
