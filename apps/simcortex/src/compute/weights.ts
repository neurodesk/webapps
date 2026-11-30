/**
 * Weight packs (tools/export-weights): manifest.json + weights.bin, fetched
 * lazily. The deployment independently pins the manifest, weight bytes
 * and the source checkpoint identity.
 */
import type { NamedTensor, WeightSource } from "./nets/layers";
import { fetchVerified, type FileAsset } from "./assets";

export interface WeightManifest {
  format: "simcortex-weights";
  version: 1;
  network: "seg" | "deform";
  config: Record<string, unknown>;
  dtype: "f32" | "f16";
  source: { file: string; sha256: string };
  licence: string;
  weights: { file: string; bytes: number; sha256: string };
  parameters: number;
  tensors: { name: string; shape: number[]; offset: number; bytes: number }[];
}

export interface WeightPack extends WeightSource {
  manifest: WeightManifest;
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** IEEE half → float. */
export function halfToFloat(h: Uint16Array): Float32Array {
  const out = new Float32Array(h.length);
  for (let i = 0; i < h.length; i++) {
    const x = h[i]!;
    const s = x & 0x8000 ? -1 : 1;
    const e = (x >> 10) & 0x1f;
    const m = x & 0x3ff;
    out[i] = e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15);
  }
  return out;
}

export function validateManifest(m: unknown, network: "seg" | "deform"): WeightManifest {
  const x = m as WeightManifest;
  if (!x || x.format !== "simcortex-weights" || x.version !== 1) throw new Error("not a SimCortex weight pack (format/version)");
  if (x.network !== network) throw new Error(`weight pack is for "${x.network}", expected "${network}"`);
  if (x.dtype !== "f32" && x.dtype !== "f16") throw new Error("unsupported weight dtype");
  if (!Array.isArray(x.tensors) || !x.weights || typeof x.weights.sha256 !== "string") throw new Error("malformed weight manifest");
  if (!/^[a-f0-9]{64}$/.test(x.weights.sha256) || x.weights.file !== "weights.bin" ||
      !Number.isSafeInteger(x.weights.bytes) || x.weights.bytes <= 0) throw new Error("invalid weight binary metadata");
  const names = new Set<string>();
  const elementBytes = x.dtype === "f16" ? 2 : 4;
  for (const tensor of x.tensors) {
    if (!tensor || typeof tensor.name !== "string" || !tensor.name || names.has(tensor.name) ||
        !Array.isArray(tensor.shape) || !tensor.shape.every(n => Number.isSafeInteger(n) && n > 0) ||
        !Number.isSafeInteger(tensor.offset) || tensor.offset < 0 || tensor.offset % elementBytes !== 0 ||
        tensor.bytes !== tensor.shape.reduce((size, n) => size * n, elementBytes) ||
        tensor.offset + tensor.bytes > x.weights.bytes) throw new Error("invalid weight tensor metadata");
    names.add(tensor.name);
  }
  return x;
}

/** Build a weight source from a manifest and the verified binary. */
export function packFromBinary(manifest: WeightManifest, bin: ArrayBuffer): WeightPack {
  const by = new Map(manifest.tensors.map((t) => [t.name, t]));
  const cache = new Map<string, NamedTensor>();
  const elem = manifest.dtype === "f16" ? 2 : 4;
  return {
    manifest,
    has: (k) => by.has(k),
    get(k) {
      const hit = cache.get(k);
      if (hit) return hit;
      const t = by.get(k);
      if (!t) throw new Error(`weight pack has no tensor ${k}`);
      const n = t.shape.reduce((a, b) => a * b, 1);
      if (n * elem !== t.bytes || t.offset + t.bytes > bin.byteLength || t.offset % elem !== 0) throw new Error(`tensor ${k} is out of bounds`);
      const data = manifest.dtype === "f16" ? halfToFloat(new Uint16Array(bin, t.offset, n)) : new Float32Array(bin.slice(t.offset, t.offset + t.bytes));
      const nt = { data, shape: t.shape };
      cache.set(k, nt);
      return nt;
    },
  };
}

export interface WeightAsset {
  /** Folder URL holding manifest.json and weights.bin (trailing slash optional). */
  url?: string;
  /** Pinned SHA-256 of weights.bin. */
  sha256: string;
  /** Independently pinned manifest and exact binary URL from the deployment trust root. */
  manifest?: FileAsset;
  binaryUrl?: string;
  /** SHA-256 of the corresponding released PyTorch checkpoint. */
  checkpointSha256?: string;
}

/** Fetch, verify (pinned SHA-256) and open a weight pack; the binary is cached in Cache Storage. */
export async function loadWeightPack(asset: WeightAsset, network: "seg" | "deform", onProgress?: (loaded: number, total: number) => void, signal?: AbortSignal): Promise<WeightPack> {
  if (!asset.manifest || !asset.binaryUrl || !asset.checkpointSha256) throw new Error("Weight pack requires pinned manifest, binary and checkpoint identity");
  const manifestBytes = await fetchVerified(asset.manifest, undefined, signal);
  const manifest = validateManifest(JSON.parse(new TextDecoder().decode(manifestBytes)), network);
  if (manifest.source?.sha256 !== asset.checkpointSha256) throw new Error("weight manifest does not match the released checkpoint identity");
  if (manifest.weights.sha256 !== asset.sha256) throw new Error("weight manifest does not match the pinned hash");
  const bin = await fetchVerified({ url: asset.binaryUrl, sha256: asset.sha256, bytes: manifest.weights.bytes }, (l, t) => onProgress?.(l, t ?? manifest.weights.bytes), signal);
  if (bin.byteLength !== manifest.weights.bytes) throw new Error("weights have an unexpected size");
  return packFromBinary(manifest, bin);
}
