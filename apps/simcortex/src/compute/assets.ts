/**
 * Asset verification for the browser pipeline. The legacy deploy-time parser
 * keeps its same-origin relative URL restriction. Neurodesk's compiled
 * deployment mapping supplies exact approved URLs and independent pins.
 * Public resources are verified again on every Cache Storage hit.
 */
export interface FileAsset {
  url: string;
  sha256: string;
  /**
   * SHA-256 of the decompressed content of a .gz file. Many hosts (and Vite) serve
   * .gz files with Content-Encoding: gzip, so the browser hands over the decompressed
   * bytes; those are accepted when they match this pin.
   */
  sha256Uncompressed?: string;
  bytes?: number;
  licence?: string;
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

export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface AssetConfig {
  version: 1;
  template: FileAsset | null;
  seg: WeightAsset | null;
  deform: WeightAsset | null;
  /** Free-text attribution shown on the About/Method pages. */
  attribution?: string;
}

const HEX64 = /^[0-9a-f]{64}$/;

function asAsset(x: unknown, configUrl: string | null): FileAsset | null {
  const a = x as FileAsset | null | undefined;
  if (!a || typeof a.url !== "string" || !HEX64.test(a.sha256 ?? "")) return null;
  // same-origin relative paths only (the CSP allows 'self' anyway)
  if (/^[a-z]+:/i.test(a.url) || a.url.startsWith("//")) return null;
  // Resolve against the configuration file on the page: the files are fetched inside the
  // pipeline worker, where a relative URL would resolve against the worker script instead.
  let url = a.url;
  if (configUrl) {
    const u = new URL(a.url, configUrl);
    if (u.origin !== new URL(configUrl).origin) return null;
    url = u.href;
  }
  const raw = x as { sha256_uncompressed?: unknown };
  const sha256Uncompressed = typeof raw.sha256_uncompressed === "string" && HEX64.test(raw.sha256_uncompressed) ? raw.sha256_uncompressed : undefined;
  return { url, sha256: a.sha256, sha256Uncompressed, bytes: typeof a.bytes === "number" ? a.bytes : undefined, licence: typeof a.licence === "string" ? a.licence : undefined };
}

/** Parse simcortex-assets.json; with `configUrl`, asset URLs become absolute (same origin only). */
export function parseAssetConfig(raw: unknown, configUrl: string | null = null): AssetConfig {
  const r = (raw ?? {}) as Record<string, unknown>;
  const seg = asAsset(r.seg, configUrl);
  const deform = asAsset(r.deform, configUrl);
  return {
    version: 1,
    template: asAsset(r.template, configUrl),
    seg: seg ? { url: seg.url, sha256: seg.sha256 } : null,
    deform: deform ? { url: deform.url, sha256: deform.sha256 } : null,
    attribution: typeof r.attribution === "string" ? r.attribution : undefined,
  };
}

export function fullPipelineAvailable(c: AssetConfig): boolean {
  const complete = (pack: WeightAsset | null) => Boolean(pack?.manifest && pack.binaryUrl && pack.checkpointSha256);
  return Boolean(c.template && complete(c.seg) && complete(c.deform));
}

const CACHE = "neurodesk-simcortex-assets-v1";

/** The bytes match the file as stored, or (for a .gz served decompressed) its content. */
export function matchesPin(digest: string, a: FileAsset): boolean {
  return digest === a.sha256 || (!!a.sha256Uncompressed && digest === a.sha256Uncompressed);
}

/** Fetch a file asset (Cache Storage first), verify its hash, report progress. */
export async function fetchVerified(a: FileAsset, onProgress?: (loaded: number, total: number | null) => void, signal?: AbortSignal): Promise<ArrayBuffer> {
  const cache = typeof caches !== "undefined" ? await caches.open(CACHE).catch(() => null) : null;
  const key = new URL(a.url, globalThis.location?.href);
  key.searchParams.set("neurodesk-simcortex-sha256", a.sha256);
  signal?.throwIfAborted();
  const hit = await cache?.match(key.href).catch(() => null);
  if (hit) {
    const buf = await hit.arrayBuffer();
    const digest = await sha256Hex(buf);
    signal?.throwIfAborted();
    if (matchesPin(digest, a)) return buf;
    await cache?.delete(key.href);
  }
  const res = await fetch(a.url, { signal, credentials: "omit" });
  if (!res.ok || !res.body) throw new Error(`asset unavailable (${res.status}): ${a.url}`);
  // With Content-Encoding the length header counts compressed bytes, not what we read.
  const total = a.bytes ?? (res.headers.get("Content-Encoding") ? null : Number(res.headers.get("Content-Length")) || null);
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress?.(loaded, total);
  }
  const buf = new Uint8Array(loaded);
  let o = 0;
  for (const c of chunks) {
    buf.set(c, o);
    o += c.length;
  }
  const digest = await sha256Hex(buf);
  if (!matchesPin(digest, a)) {
    const decoded = /\.gz$/i.test(new URL(a.url, "http://x/").pathname) && !(buf[0] === 0x1f && buf[1] === 0x8b);
    throw new Error(
      decoded && !a.sha256Uncompressed
        ? `asset failed its SHA-256 check: ${a.url} (the server decompressed the .gz file; add "sha256_uncompressed" to models/simcortex.manifest.json)`
        : `asset failed its SHA-256 check: ${a.url}`,
    );
  }
  await cache?.put(key.href, new Response(buf)).catch(() => undefined);
  return buf.buffer;
}
