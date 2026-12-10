// Built-in SamSrf / Crameri / SurfAnnotate colour schemes, custom file parsing (SamSrf CSV,
// text/LUT tables, NiiVue JSON, SamSrf_defaults.json), and versioned localStorage persistence.
// Pure (no DOM) so every rule is unit-tested under Node.
import { UPSTREAM_COLOUR_TABLES_B64 } from "./colour-tables.js";

export const COLOUR_STORAGE_KEY = "neurodesk.samsrf.colours.v1";
export const MAX_SCHEME_FILE_BYTES = 2 * 1024 * 1024;

function decodeBase64(text) {
  if (typeof Buffer === "function") return new Uint8Array(Buffer.from(text, "base64"));
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function encodeBase64(bytes) {
  if (typeof Buffer === "function") return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function rgbBytesToRgba256(rgbBytes) {
  if (rgbBytes.byteLength !== 256 * 3) throw new Error("Expected 256x3 RGB bytes.");
  const rgba = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i += 1) {
    rgba[i * 4] = rgbBytes[i * 3];
    rgba[i * 4 + 1] = rgbBytes[i * 3 + 1];
    rgba[i * 4 + 2] = rgbBytes[i * 3 + 2];
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

function rgbaBytesToRgba256(rgbaBytes) {
  if (rgbaBytes.byteLength !== 256 * 4) throw new Error("Expected 256x4 RGBA bytes.");
  return new Uint8ClampedArray(rgbaBytes);
}

function rgba256ToRgbaBytes(rgba) {
  return new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
}

/** Sample a NiiVue-style control-point colormap `{ I, R, G, B, A? }` linearly onto 256 RGBA entries. */
export function controlPointsToRgba256(cmap) {
  const { R, G, B } = cmap;
  const n = R.length;
  const A = cmap.A ?? new Array(n).fill(255);
  const I = cmap.I ?? Array.from({ length: n }, (_, k) => Math.round((k / (n - 1)) * 255));
  const rgba = new Uint8ClampedArray(256 * 4);
  let k = 0;
  for (let i = 0; i < 256; i += 1) {
    while (k < n - 2 && I[k + 1] < i) k += 1;
    const lo = I[k];
    const hi = I[k + 1];
    const f = hi === lo ? 0 : Math.max(0, Math.min(1, (i - lo) / (hi - lo)));
    rgba[i * 4] = Math.round(R[k] + f * (R[k + 1] - R[k]));
    rgba[i * 4 + 1] = Math.round(G[k] + f * (G[k + 1] - G[k]));
    rgba[i * 4 + 2] = Math.round(B[k] + f * (B[k + 1] - B[k]));
    rgba[i * 4 + 3] = Math.round(A[k] + f * (A[k + 1] - A[k]));
  }
  return rgba;
}

/** Linearly resample an array of `[r, g, b]` or `[r, g, b, a]` byte rows (0..255) to 256 RGBA entries. */
export function resampleRowsToRgba256(rows) {
  const n = rows.length;
  const rgba = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i += 1) {
    const pos = n === 1 ? 0 : (i / 255) * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(n - 1, Math.ceil(pos));
    const f = pos - lo;
    const a = rows[lo];
    const b = rows[hi];
    rgba[i * 4] = Math.max(0, Math.min(255, Math.round(a[0] + f * (b[0] - a[0]))));
    rgba[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(a[1] + f * (b[1] - a[1]))));
    rgba[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(a[2] + f * (b[2] - a[2]))));
    const alphaA = a.length > 3 ? a[3] : 255;
    const alphaB = b.length > 3 ? b[3] : 255;
    rgba[i * 4 + 3] = Math.max(0, Math.min(255, Math.round(alphaA + f * (alphaB - alphaA))));
  }
  return rgba;
}

/** Reverse a 256-entry RGBA LUT (matching SamSrf's leading `-` prefix, e.g. `-romao`). */
export function reverseLut(rgba) {
  const out = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i += 1) {
    const src = (255 - i) * 4;
    const dst = i * 4;
    out[dst] = rgba[src];
    out[dst + 1] = rgba[src + 1];
    out[dst + 2] = rgba[src + 2];
    out[dst + 3] = rgba[src + 3];
  }
  return out;
}

/** Max per-channel RGB difference between entries 0 and 255 (small for cyclic schemes). */
export function cyclicSeamDelta(rgba) {
  return Math.max(
    Math.abs(rgba[0] - rgba[255 * 4]),
    Math.abs(rgba[1] - rgba[255 * 4 + 1]),
    Math.abs(rgba[2] - rgba[255 * 4 + 2]),
  );
}

/** Convert an exact 256-entry RGBA LUT to a NiiVue `ColorMap` object (zero interpolation drift). */
export function toNiiVueColormap(rgba) {
  const I = new Array(256);
  const R = new Array(256);
  const G = new Array(256);
  const B = new Array(256);
  const A = new Array(256);
  for (let i = 0; i < 256; i += 1) {
    I[i] = i;
    R[i] = rgba[i * 4];
    G[i] = rgba[i * 4 + 1];
    B[i] = rgba[i * 4 + 2];
    A[i] = rgba[i * 4 + 3];
  }
  return { I, R, G, B, A };
}

// SurfAnnotate & classic fallback control-point tables (exact matches to apps/surfannotate/src/niivue/colormaps.js).
const EXTRA_CONTROL_POINTS = {
  ybgr: { I: [0, 64, 128, 191, 255], R: [255, 0, 0, 255, 255], G: [255, 0, 255, 0, 255], B: [0, 255, 0, 0, 0] },
  rygbp: { I: [0, 8, 55, 102, 149, 196, 243, 255], R: [255, 255, 255, 0, 0, 0, 255, 255], G: [0, 0, 255, 255, 255, 0, 0, 0], B: [41, 0, 0, 0, 255, 255, 255, 191] },
  rybc: { I: [0, 64, 128, 191, 255], R: [255, 255, 0, 0, 255], G: [0, 255, 0, 255, 0], B: [0, 0, 255, 255, 0] },
  rainbow: { I: [0, 43, 85, 128, 170, 213, 255], R: [255, 255, 0, 0, 0, 255, 255], G: [0, 255, 255, 255, 0, 0, 0], B: [0, 0, 0, 255, 255, 255, 0] },
  "rygbp-ecc": {
    I: [0, 16, 32, 48, 64, 80, 96, 112, 128, 143, 159, 175, 191, 207, 223, 239, 255],
    R: [255, 255, 255, 255, 254, 222, 190, 158, 126, 96, 64, 32, 0, 32, 64, 96, 128],
    G: [0, 50, 98, 142, 181, 213, 236, 250, 255, 250, 236, 213, 181, 142, 98, 50, 0],
    B: [0, 25, 50, 74, 98, 121, 142, 162, 181, 197, 212, 225, 235, 244, 250, 254, 255],
  },
  "rybc-ecc": { I: [0, 85, 170, 255], R: [255, 255, 0, 0], G: [0, 255, 0, 255], B: [0, 0, 255, 255] },
  plasma: { I: [0, 42, 85, 128, 170, 213, 255], R: [13, 84, 139, 185, 219, 244, 240], G: [8, 2, 10, 50, 92, 136, 249], B: [135, 163, 165, 137, 104, 73, 33] },
  viridis: { I: [0, 42, 85, 128, 170, 213, 255], R: [68, 65, 42, 33, 68, 144, 253], G: [1, 68, 120, 145, 191, 215, 231], B: [84, 135, 142, 140, 112, 67, 37] },
  warm: { I: [0, 128, 255], R: [180, 255, 255], G: [0, 128, 255], B: [0, 0, 128] },
};

/** Built-in schemes, tagged with cyclic vs non-cyclic and recommended map kinds. */
export const BUILTIN_SCHEMES = Object.freeze([
  // Cyclic (polar angle)
  { id: "romao", label: "SamSrf RomaO (CVD-friendly)", group: "samsrf", cvdSafe: true, cyclic: true, kinds: ["polar"], rgba: rgbBytesToRgba256(decodeBase64(UPSTREAM_COLOUR_TABLES_B64.romao)) },
  { id: "viko", label: "SamSrf VikO (CVD-friendly)", group: "samsrf", cvdSafe: true, cyclic: true, kinds: ["polar"], rgba: rgbBytesToRgba256(decodeBase64(UPSTREAM_COLOUR_TABLES_B64.viko)) },
  { id: "fscol", label: "SamSrf FreeSurfer wheel", group: "samsrf", cvdSafe: false, cyclic: true, kinds: ["polar"], rgba: rgbBytesToRgba256(decodeBase64(UPSTREAM_COLOUR_TABLES_B64.fscol)) },
  { id: "bensoncol", label: "SamSrf Benson wheel", group: "samsrf", cvdSafe: false, cyclic: true, kinds: ["polar"], rgba: rgbBytesToRgba256(decodeBase64(UPSTREAM_COLOUR_TABLES_B64.bensoncol)) },
  { id: "schiracol", label: "SamSrf Schira wheel", group: "samsrf", cvdSafe: false, cyclic: true, kinds: ["polar"], rgba: rgbBytesToRgba256(decodeBase64(UPSTREAM_COLOUR_TABLES_B64.schiracol)) },
  { id: "ybgr", label: "YBGR polar", group: "surfannotate", cvdSafe: false, cyclic: true, kinds: ["polar"], rgba: controlPointsToRgba256(EXTRA_CONTROL_POINTS.ybgr) },
  { id: "rygbp", label: "RYGBP polar", group: "surfannotate", cvdSafe: false, cyclic: true, kinds: ["polar"], rgba: controlPointsToRgba256(EXTRA_CONTROL_POINTS.rygbp) },
  { id: "rybc", label: "RYBC polar", group: "surfannotate", cvdSafe: false, cyclic: true, kinds: ["polar"], rgba: controlPointsToRgba256(EXTRA_CONTROL_POINTS.rybc) },
  { id: "rainbow", label: "HSV rainbow", group: "classic", cvdSafe: false, cyclic: true, kinds: ["polar"], rgba: controlPointsToRgba256(EXTRA_CONTROL_POINTS.rainbow) },
  // Sequential / diverging (eccentricity, size, R², other)
  { id: "fire", label: "SamSrf Fire", group: "samsrf", cvdSafe: false, cyclic: false, kinds: ["eccentricity", "r2", "size", "other"], rgba: rgbBytesToRgba256(decodeBase64(UPSTREAM_COLOUR_TABLES_B64.fire)) },
  { id: "hawaii", label: "SamSrf Hawaii (CVD-friendly)", group: "samsrf", cvdSafe: true, cyclic: false, kinds: ["size", "eccentricity", "r2", "other"], rgba: rgbBytesToRgba256(decodeBase64(UPSTREAM_COLOUR_TABLES_B64.hawaii)) },
  { id: "batlow", label: "SamSrf Batlow (CVD-friendly)", group: "samsrf", cvdSafe: true, cyclic: false, kinds: ["eccentricity", "size", "r2", "other"], rgba: rgbBytesToRgba256(decodeBase64(UPSTREAM_COLOUR_TABLES_B64.batlow)) },
  { id: "berlin", label: "SamSrf Berlin (CVD-friendly)", group: "samsrf", cvdSafe: true, cyclic: false, kinds: ["other", "r2", "eccentricity", "size"], rgba: rgbBytesToRgba256(decodeBase64(UPSTREAM_COLOUR_TABLES_B64.berlin)) },
  { id: "vanimo", label: "SamSrf Vanimo (CVD-friendly)", group: "samsrf", cvdSafe: true, cyclic: false, kinds: ["other", "r2", "eccentricity", "size"], rgba: rgbBytesToRgba256(decodeBase64(UPSTREAM_COLOUR_TABLES_B64.vanimo)) },
  { id: "fireice", label: "SamSrf Fire-Ice", group: "samsrf", cvdSafe: false, cyclic: false, kinds: ["eccentricity", "other", "r2", "size"], rgba: rgbBytesToRgba256(decodeBase64(UPSTREAM_COLOUR_TABLES_B64.fireice)) },
  { id: "hotcold", label: "SamSrf Hot-Cold", group: "samsrf", cvdSafe: false, cyclic: false, kinds: ["other", "r2", "eccentricity", "size"], rgba: rgbBytesToRgba256(decodeBase64(UPSTREAM_COLOUR_TABLES_B64.hotcold)) },
  { id: "redgreenblue", label: "SamSrf Red-Green-Blue", group: "samsrf", cvdSafe: false, cyclic: false, kinds: ["other", "eccentricity", "r2", "size"], rgba: rgbBytesToRgba256(decodeBase64(UPSTREAM_COLOUR_TABLES_B64.redgreenblue)) },
  { id: "rygbp-ecc", label: "RYGBP eccentricity", group: "surfannotate", cvdSafe: false, cyclic: false, kinds: ["eccentricity", "size", "other"], rgba: controlPointsToRgba256(EXTRA_CONTROL_POINTS["rygbp-ecc"]) },
  { id: "rybc-ecc", label: "RYBC eccentricity", group: "surfannotate", cvdSafe: false, cyclic: false, kinds: ["eccentricity", "size", "other"], rgba: controlPointsToRgba256(EXTRA_CONTROL_POINTS["rybc-ecc"]) },
  { id: "plasma", label: "Plasma (CVD-friendly)", group: "classic", cvdSafe: true, cyclic: false, kinds: ["eccentricity", "size", "r2", "other"], rgba: controlPointsToRgba256(EXTRA_CONTROL_POINTS.plasma) },
  { id: "viridis", label: "Viridis (CVD-friendly)", group: "classic", cvdSafe: true, cyclic: false, kinds: ["size", "eccentricity", "r2", "other"], rgba: controlPointsToRgba256(EXTRA_CONTROL_POINTS.viridis) },
  { id: "warm", label: "Warm", group: "classic", cvdSafe: false, cyclic: false, kinds: ["r2", "eccentricity", "size", "other"], rgba: controlPointsToRgba256(EXTRA_CONTROL_POINTS.warm) },
]);

const BUILTIN_BY_ID = new Map(BUILTIN_SCHEMES.map((scheme) => [scheme.id, scheme]));

/** SamSrf X `SamSrf_defaults.json` defaults: `-romao` for polar, `fire` for ecc/r2/other, `hawaii` for size. */
export function defaultColourState() {
  return {
    mirrorPolar: true,
    byKind: {
      polar: { id: "romao", reverse: true },
      eccentricity: { id: "fire", reverse: false },
      size: { id: "hawaii", reverse: false },
      r2: { id: "fire", reverse: false },
      other: { id: "fire", reverse: false },
    },
    scaleBounds: Object.create(null),
    custom: Object.create(null),
  };
}

const RESERVED_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function normalizeScaleEndpoint(value, label) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number or null.`);
  }
  return value;
}

/** Validates `{ min, max }` or `[min, max]` scale bounds, returning `{ min, max }` or `null` when both are auto. */
export function normalizeScaleEntry(entry, label = "Scale bounds") {
  if (entry === null || entry === undefined) return null;
  let rawMin;
  let rawMax;
  if (Array.isArray(entry)) {
    if (entry.length !== 2) throw new Error(`${label} must be a [min, max] pair.`);
    [rawMin, rawMax] = entry;
  } else if (typeof entry === "object") {
    for (const key of Object.keys(entry)) {
      if (key !== "min" && key !== "max") {
        throw new Error(`${label}: unknown property "${key}" (expected min and/or max).`);
      }
    }
    rawMin = entry.min;
    rawMax = entry.max;
  } else {
    throw new Error(`${label} must be a [min, max] pair or { min, max } object.`);
  }
  const min = normalizeScaleEndpoint(rawMin, `${label} lower bound`);
  const max = normalizeScaleEndpoint(rawMax, `${label} upper bound`);
  if (min === null && max === null) return null;
  if (min !== null && max !== null && (!(min < max) || !Number.isFinite(max - min))) {
    throw new Error(`${label}: lower bound must be less than upper bound.`);
  }
  return { min, max };
}

/** Returns a new colour state with updated scale bounds for `key` (deleting when both bounds are auto). */
export function setScaleBounds(state, key, bounds) {
  const cleanKey = String(key ?? "").trim();
  if (!cleanKey || RESERVED_KEYS.has(cleanKey)) {
    throw new Error(`Invalid colour scale key: ${key}`);
  }
  const normalized = normalizeScaleEntry(bounds, `Scale bounds for ${cleanKey}`);
  const nextBounds = Object.assign(Object.create(null), state?.scaleBounds ?? {});
  if (normalized) nextBounds[cleanKey] = normalized;
  else delete nextBounds[cleanKey];
  return { ...state, scaleBounds: nextBounds };
}

/** Look up a scheme (built-in or user-loaded custom) by id, case-insensitively. */
export function resolveScheme(state, id) {
  const key = String(id ?? "").trim().toLowerCase();
  if (!key) return null;
  if (BUILTIN_BY_ID.has(key)) return BUILTIN_BY_ID.get(key);
  if (state?.custom && Object.hasOwn(state.custom, key)) return state.custom[key];
  return null;
}

/** Schemes offered in the picker for a given map kind (polar lists cyclic + all loaded customs). */
export function schemesForKind(state, kind) {
  const builtins = BUILTIN_SCHEMES.filter((scheme) => (kind === "polar" ? scheme.cyclic : !scheme.cyclic && scheme.kinds.includes(kind)));
  const customs = Object.values(state?.custom ?? {});
  return [...builtins, ...customs];
}

/** Effective 256-entry RGBA LUT and NiiVue registration key for a map kind under `state`. */
export function activeSchemeForKind(state, kind) {
  const fallback = defaultColourState().byKind[kind] ?? defaultColourState().byKind.other;
  const choice = state?.byKind?.[kind] ?? fallback;
  const scheme = resolveScheme(state, choice.id) ?? resolveScheme(state, fallback.id);
  const reverse = Boolean(choice.reverse);
  const rgba = reverse ? reverseLut(scheme.rgba) : scheme.rgba;
  const nvKey = `samsrf-${scheme.id}${reverse ? "-rev" : ""}`;
  return {
    id: scheme.id,
    label: scheme.label,
    group: scheme.group ?? "custom",
    cvdSafe: Boolean(scheme.cvdSafe),
    reverse,
    cyclic: Boolean(scheme.cyclic),
    seamDelta: cyclicSeamDelta(rgba),
    rgba,
    nvKey,
    cmap: toNiiVueColormap(rgba),
  };
}

function slugName(fileName) {
  const base = String(fileName ?? "custom").split(/[\\/]/).pop().replace(/\.(csv|txt|tsv|lut|cmap|json|clut)$/i, "");
  const clean = base.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return clean || "custom";
}

function isNiivueJson(obj) {
  return obj && typeof obj === "object" && !Array.isArray(obj)
    && Array.isArray(obj.R) && Array.isArray(obj.G) && Array.isArray(obj.B);
}

function isDefaultsJson(obj) {
  return obj && typeof obj === "object" && !Array.isArray(obj)
    && ("def_cmap_angle" in obj || "def_cmap_eccen" in obj || "def_cmap_sigma" in obj || "def_cmap_other" in obj);
}

/** Whether a parsed JSON object is a colour scheme or SamSrf defaults file (rather than a pRF model JSON). */
export function isColourJsonObject(obj) {
  return isNiivueJson(obj) || isDefaultsJson(obj);
}

function parseNiivueJson(name, obj) {
  const { R, G, B, A, I } = obj;
  const n = R.length;
  if (A !== undefined && !Array.isArray(A)) {
    throw new Error(`${name}: NiiVue colormap A must be an array of length ${n}.`);
  }
  if (I !== undefined && !Array.isArray(I)) {
    throw new Error(`${name}: NiiVue colormap I must be an array of length ${n}.`);
  }
  if (n < 2 || G.length !== n || B.length !== n || (A && A.length !== n) || (I && I.length !== n)) {
    throw new Error(`${name}: NiiVue colormap JSON requires R, G, B (and optional A, I) arrays of equal length >= 2.`);
  }
  const allChannels = [...R, ...G, ...B, ...(A ?? [])];
  if (!allChannels.every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 255)) {
    throw new Error(`${name}: NiiVue colormap channels must be finite numbers in [0, 255].`);
  }
  if (I) {
    if (!I.every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 255)) {
      throw new Error(`${name}: NiiVue colormap I positions must be finite numbers in [0, 255].`);
    }
    for (let k = 1; k < I.length; k += 1) {
      if (!(I[k] > I[k - 1])) throw new Error(`${name}: NiiVue colormap I positions must be strictly increasing.`);
    }
  }
  const rgba = controlPointsToRgba256({ R, G, B, A, I });
  const id = `custom-${slugName(name)}`;
  return {
    kind: "scheme",
    scheme: { id, label: `${slugName(name)} (custom)`, cyclic: cyclicSeamDelta(rgba) <= 24, rgba },
    seamDelta: cyclicSeamDelta(rgba),
  };
}

function normalizeCustomId(rawId) {
  const clean = slugName(rawId);
  return clean.startsWith("custom-") ? clean : `custom-${clean}`;
}

function parseDefaultsSpec(spec) {
  const raw = String(spec ?? "").trim();
  if (!raw) return null;
  const reverse = raw.startsWith("-");
  const id = (reverse ? raw.slice(1) : raw).trim().toLowerCase();
  return id ? { id, reverse } : null;
}

function parseDefaultsJson(name, obj) {
  const custom = Object.create(null);
  if (obj.custom_schemes && typeof obj.custom_schemes === "object" && !Array.isArray(obj.custom_schemes)) {
    for (const [rawId, entry] of Object.entries(obj.custom_schemes)) {
      let rgba = null;
      if (typeof entry?.rgbaBase64 === "string") {
        const bytes = decodeBase64(entry.rgbaBase64);
        if (bytes.byteLength === 256 * 4) rgba = rgbaBytesToRgba256(bytes);
      } else if (typeof entry?.rgbBase64 === "string") {
        const bytes = decodeBase64(entry.rgbBase64);
        if (bytes.byteLength === 256 * 3) rgba = rgbBytesToRgba256(bytes);
      }
      if (rgba) {
        const id = normalizeCustomId(rawId);
        custom[id] = {
          id,
          label: typeof entry.label === "string" && entry.label ? entry.label : `${slugName(rawId)} (custom)`,
          cyclic: cyclicSeamDelta(rgba) <= 24,
          rgba,
        };
      }
    }
  }
  const assignments = {};
  const mapKeys = [
    ["polar", obj.def_cmap_angle],
    ["eccentricity", obj.def_cmap_eccen],
    ["size", obj.def_cmap_sigma],
    ["r2", obj.def_cmap_r2 ?? obj.def_cmap_other],
    ["other", obj.def_cmap_other],
  ];
  for (const [kind, value] of mapKeys) {
    const parsed = parseDefaultsSpec(value);
    if (parsed) assignments[kind] = parsed;
  }
  if (!Object.keys(assignments).length) {
    throw new Error(`${name}: no def_cmap_* colour scheme keys found.`);
  }
  let scaleBounds = null;
  if ("colour_scale" in obj) {
    if (!obj.colour_scale || typeof obj.colour_scale !== "object" || Array.isArray(obj.colour_scale)) {
      throw new Error(`${name}: colour_scale must be an object mapping map keys to [min, max].`);
    }
    scaleBounds = Object.create(null);
    for (const [rawKey, entry] of Object.entries(obj.colour_scale)) {
      const cleanKey = String(rawKey ?? "").trim();
      if (!cleanKey || RESERVED_KEYS.has(cleanKey)) {
        throw new Error(`${name}: invalid colour_scale key "${rawKey}".`);
      }
      const normalized = normalizeScaleEntry(entry, `${name} colour_scale["${cleanKey}"]`);
      if (normalized) scaleBounds[cleanKey] = normalized;
    }
  }
  return {
    kind: "defaults",
    assignments,
    custom,
    scaleBounds,
    mirrorPolar: typeof obj.mirror_polar === "boolean" ? obj.mirror_polar : null,
  };
}

function hasBinaryControlByte(sample) {
  for (let i = 0; i < sample.length; i += 1) {
    const code = sample.charCodeAt(i);
    if ((code >= 0 && code <= 8) || (code >= 14 && code <= 31)) return true;
  }
  return false;
}

function parseTabularColourFile(name, text) {
  if (hasBinaryControlByte(text.slice(0, 512))) {
    throw new Error(`${name}: binary files are not supported; supply a text RGB table (.csv, .txt, .lut) or NiiVue .json.`);
  }
  const lines = text.split(/\r?\n/);
  const rawRows = [];
  let sawHeader = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("%") || trimmed.startsWith("//")) continue;
    const parts = trimmed.split(/[\s,;]+/).filter(Boolean);
    const nums = parts.map(Number);
    if (nums.some((n) => !Number.isFinite(n))) {
      // Allow one leading text header row (e.g. "R,G,B") before numeric rows.
      if (!rawRows.length && !sawHeader) {
        sawHeader = true;
        continue;
      }
      throw new Error(`${name}: colour table rows must contain 3 or 4 numeric RGB(A) values.`);
    }
    if (nums.length !== 3 && nums.length !== 4) {
      throw new Error(`${name}: expected 3 or 4 numeric columns (R G B [A]), got ${nums.length}.`);
    }
    if (rawRows.length && nums.length !== rawRows[0].length) {
      throw new Error(`${name}: inconsistent column count in colour table.`);
    }
    rawRows.push(nums);
  }
  if (rawRows.length < 2) {
    throw new Error(`${name}: colour table must contain at least 2 RGB rows.`);
  }
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (const row of rawRows) {
    for (const v of row) {
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
  }
  if (minVal < 0 || maxVal > 255) {
    throw new Error(`${name}: colour values must be in [0, 1] or [0, 255] (got [${minVal}, ${maxVal}]).`);
  }
  const isUnitScale = maxVal <= 1;
  const byteRows = rawRows.map((row) => row.map((v) => (isUnitScale ? v * 255 : v)));
  const rgba = resampleRowsToRgba256(byteRows);
  const id = `custom-${slugName(name)}`;
  return {
    kind: "scheme",
    scheme: { id, label: `${slugName(name)} (custom)`, cyclic: cyclicSeamDelta(rgba) <= 24, rgba },
    seamDelta: cyclicSeamDelta(rgba),
  };
}

/**
 * Parses a custom colour scheme or SamSrf defaults file.
 * Supports: SamSrf `.csv` / `.txt` / `.tsv` / `.lut` / `.cmap` RGB(A) tables, NiiVue `.json` / `.clut`,
 * and `SamSrf_defaults.json` colour settings files.
 */
export function parseColourSchemeFile(name, text) {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error(`${name}: colour file is empty.`);
  }
  if (text.length > MAX_SCHEME_FILE_BYTES) {
    throw new Error(`${name}: colour file is too large (max 2 MB).`);
  }
  const trimmed = text.trim();
  if (/\.json$|\.clut$/i.test(name) || trimmed.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`${name}: invalid JSON (${error.message}).`, { cause: error });
    }
    if (isNiivueJson(parsed)) return parseNiivueJson(name, parsed);
    if (isDefaultsJson(parsed)) return parseDefaultsJson(name, parsed);
    throw new Error(`${name}: JSON must be a NiiVue colormap ({ R, G, B }) or SamSrf defaults ({ def_cmap_* }).`);
  }
  return parseTabularColourFile(name, text);
}

/** Apply a parsed `SamSrf_defaults.json` payload to `state`, validating every named scheme exists. */
export function applyColourDefaults(state, parsed) {
  const nextCustom = Object.assign(Object.create(null), state.custom, parsed.custom);
  const probeState = { ...state, custom: nextCustom };
  const nextByKind = { ...state.byKind };
  const unknown = [];
  for (const [kind, spec] of Object.entries(parsed.assignments)) {
    const resolved = resolveScheme(probeState, spec.id)
      ?? resolveScheme(probeState, normalizeCustomId(spec.id));
    if (!resolved) {
      unknown.push(spec.id);
    } else {
      nextByKind[kind] = { id: resolved.id, reverse: spec.reverse };
    }
  }
  if (unknown.length) {
    throw new Error(`Unknown colour scheme${unknown.length === 1 ? "" : "s"} in defaults file: ${unknown.join(", ")}.`);
  }
  const nextScaleBounds = parsed.scaleBounds !== null && parsed.scaleBounds !== undefined
    ? Object.assign(Object.create(null), parsed.scaleBounds)
    : Object.assign(Object.create(null), state.scaleBounds ?? {});
  return {
    mirrorPolar: parsed.mirrorPolar ?? state.mirrorPolar,
    byKind: nextByKind,
    scaleBounds: nextScaleBounds,
    custom: nextCustom,
  };
}

/** Serialize current colour settings in SamSrf_defaults.json-compatible format (+ custom tables and scale bounds). */
export function serializeColourSettings(state) {
  const fmt = ({ id, reverse }) => `${reverse ? "-" : ""}${id}`;
  const customSchemes = {};
  for (const [id, scheme] of Object.entries(state.custom ?? {})) {
    customSchemes[id] = { label: scheme.label, rgbaBase64: encodeBase64(rgba256ToRgbaBytes(scheme.rgba)) };
  }
  const colourScale = {};
  for (const [key, entry] of Object.entries(state.scaleBounds ?? {})) {
    if (!key || RESERVED_KEYS.has(key)) continue;
    const normalized = normalizeScaleEntry(entry);
    if (normalized) colourScale[key] = [normalized.min, normalized.max];
  }
  const payload = {
    def_cmap_angle: fmt(state.byKind.polar),
    def_cmap_eccen: fmt(state.byKind.eccentricity),
    def_cmap_sigma: fmt(state.byKind.size),
    def_cmap_r2: fmt(state.byKind.r2),
    def_cmap_other: fmt(state.byKind.other),
    mirror_polar: Boolean(state.mirrorPolar),
    colour_scale: colourScale,
    ...(Object.keys(customSchemes).length ? { custom_schemes: customSchemes } : {}),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/** Load persisted colour state from Storage, falling back cleanly to SamSrf defaults. */
export function loadPersistedColourState(storage = globalThis.localStorage) {
  const fallback = defaultColourState();
  try {
    const raw = storage?.getItem?.(COLOUR_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = parseColourSchemeFile("saved-colours.json", raw);
    if (parsed.kind !== "defaults") return fallback;
    return applyColourDefaults(fallback, parsed);
  } catch {
    return fallback;
  }
}

/** Save colour state to Storage inside try/catch (never throws on private/full storage). */
export function savePersistedColourState(state, storage = globalThis.localStorage) {
  try {
    storage?.setItem?.(COLOUR_STORAGE_KEY, serializeColourSettings(state));
  } catch {
    // Ignore storage quota / private browsing errors.
  }
}
