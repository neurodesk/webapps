// The "MRI on histology" panel: the full-resolution slide, as mounted, with the registered MRI
// over it, panned and zoomed like a slide viewer. Kept apart from main.js, which owns the inputs,
// the 3D panel and the controls, as Zarro keeps nvslide_view.ts apart from viewer.ts.
//
// - NVSlide (@niivue/niivue) is the tile model: the viewport, the level for the
//   zoom, the cancellable load queue, the LRU tile cache and the coarse fallback shown while
//   finer tiles load.
// - MohTileSource serves NVSlide's tiles as four 16-bit sample planes (histology R, G, B and the
//   MRI) from a few workers (src/mri-on-histo-worker.js), routed by tile row so each worker's
//   band cache serves its neighbours. NVSlide's AbortSignal cancels a tile in its worker.
// - The panel draws the cached tiles itself in WebGL2 (one quad per tile): histology RGBA8 and
//   the MRI as a half-float (value × coverage, coverage) texture, composited in the fragment
//   shader as blend, checkerboard (tiles in slide pixels), MRI or histology, with the MRI window
//   applied on the GPU. A mode, opacity, tile size or window change redraws; nothing is fetched.
// - A 2D canvas on top draws the crosshair and a metric scale bar.
import { NVSlide } from "@niivue/niivue";
import { TILE_SIZE, mriValue } from "./mri-on-histo.js";

export const MODES = Object.freeze({ blend: 0, checkerboard: 1, mri: 2, histology: 3 });
const TEXTURE_BUDGET = 256 * 1024 * 1024;
const CACHE_BYTES = 384 * 1024 * 1024;
const CLICK_SLOP = 4;

function abortError() {
  const error = new Error("The tile is no longer wanted.");
  error.name = "AbortError";
  return error;
}

/** Levels of TILE_SIZE tiles, each half the last, over a display padded to the coarsest. */
export function slideManifest({ width, height, pixelUm = null, name = "MRI on histology", range }) {
  let count = 1;
  while (Math.max(width, height) / 2 ** (count - 1) > TILE_SIZE) count++;
  const unit = 2 ** (count - 1);
  const paddedWidth = Math.ceil(width / unit) * unit;
  const paddedHeight = Math.ceil(height / unit) * unit;
  const levels = [];
  for (let index = 0; index < count; index++) {
    const downsample = 2 ** index;
    const w = paddedWidth / downsample;
    const h = paddedHeight / downsample;
    const columns = Math.ceil(w / TILE_SIZE);
    const rows = Math.ceil(h / TILE_SIZE);
    const tiles = [];
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < columns; x++) tiles.push({ x, y, width: Math.min(TILE_SIZE, w - x * TILE_SIZE), height: Math.min(TILE_SIZE, h - y * TILE_SIZE) });
    }
    levels.push({ index, width: w, height: h, downsample, tileWidth: TILE_SIZE, tileHeight: TILE_SIZE, columns, rows, codec: "raw-gray", bitsStored: 16, tiles });
  }
  const window = { calMin: 0, calMax: 255 };
  return {
    id: `mri-on-histology-${Math.random().toString(36).slice(2)}`,
    name,
    format: "histo2mri-mri-on-histology",
    width: paddedWidth,
    height: paddedHeight,
    tileSize: TILE_SIZE,
    dtype: "uint16",
    channels: "rgb+mri",
    displayYAxis: "down",
    levels,
    pixelSpacingMM: pixelUm ? [pixelUm / 1000, pixelUm / 1000] : undefined,
    channelInfo: [
      { name: "Histology red", colormap: "red", window, active: true },
      { name: "Histology green", colormap: "green", window, active: true },
      { name: "Histology blue", colormap: "blue", window, active: true },
      { name: "MRI", colormap: "gray", window: { calMin: 1, calMax: 65535 }, active: true, storedToValue: { scale: (range[1] - range[0]) / 65534, offset: range[0] - (range[1] - range[0]) / 65534 } },
    ],
  };
}

/**
 * Tile workers: each holds the slide reader and the sheet's inverse mapping. A tile goes to the
 * worker of its row; abort cancels it there.
 */
export function createTilePool({ count, init, onStats }) {
  const workers = [];
  const pending = new Map();
  let next = 0;
  let disposed = false;
  const ready = [];
  for (let k = 0; k < count; k++) {
    const worker = new Worker(new URL("./mri-on-histo-worker.js", import.meta.url), { type: "module" });
    workers.push(worker);
    ready.push(new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.type === "ready") {
          resolve(data);
          return;
        }
        const request = pending.get(data.id);
        if (data.type === "error" && !request) {
          reject(new Error(data.message));
          return;
        }
        if (!request) return;
        pending.delete(data.id);
        request.cleanup();
        if (data.type === "tile") {
          onStats?.({ ms: data.ms, read: data.read });
          request.resolve(data.samples);
        } else if (data.type === "aborted") request.reject(abortError());
        else request.reject(new Error(data.message));
      };
      worker.onerror = (event) => {
        event.preventDefault();
        const error = new Error(event.message || "A tile worker stopped.");
        reject(error);
        for (const [id, request] of pending) {
          if (request.worker !== worker) continue;
          pending.delete(id);
          request.cleanup();
          request.reject(error);
        }
      };
    }));
    worker.postMessage(init.message, init.transfer?.(k) ?? []);
  }
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const worker of workers) worker.terminate();
    for (const request of pending.values()) {
      request.cleanup();
      request.reject(abortError());
    }
    pending.clear();
  };
  const allReady = Promise.all(ready);
  allReady.catch(() => dispose());
  return {
    ready: allReady,
    get pending() {
      return pending.size;
    },
    async tile({ x, y, width, height, step, route }, signal) {
      await allReady;
      if (disposed) throw abortError();
      if (signal?.aborted) throw abortError();
      const worker = workers[Math.abs(route) % workers.length];
      const id = ++next;
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          if (!pending.has(id)) return;
          pending.delete(id);
          worker.postMessage({ type: "cancel", id });
          reject(abortError());
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        pending.set(id, { worker, resolve, reject, cleanup: () => signal?.removeEventListener("abort", onAbort) });
        worker.postMessage({ type: "tile", id, x, y, width, height, step });
      });
    },
    dispose,
  };
}

/** NVSlide's tile source: samples from the pool. */
class MohTileSource {
  constructor(manifest, pool) {
    this.manifest = manifest;
    this.pool = pool;
    this.host = null;
  }

  bind(host) {
    this.host = host;
  }

  fetchTileBytes() {
    return Promise.reject(new Error("MRI-on-histology tiles are served as samples."));
  }

  async fetchTileSamples(level, tile, channels, signal) {
    const width = tile.width;
    const height = tile.height;
    if (!channels.length) return { samples: new Uint16Array(0), width, height, bitsStored: 16, planes: 0 };
    const samples = await this.pool.tile({
      x: tile.x * TILE_SIZE,
      y: tile.y * TILE_SIZE,
      width,
      height,
      step: level.downsample,
      route: tile.y + level.index,
    }, signal);
    const n = width * height;
    if (channels.length === 4 && channels.every((c, i) => c === i)) return { samples, width, height, bitsStored: 16, planes: 4 };
    const out = new Uint16Array(channels.length * n);
    channels.forEach((c, k) => out.set(samples.subarray(c * n, (c + 1) * n), k * n));
    return { samples: out, width, height, bitsStored: 16, planes: channels.length };
  }

  dispose() {
    this.pool.dispose();
    this.host = null;
  }
}

const VERTEX = `#version 300 es
in vec2 a_unit;
uniform vec4 u_rect;
uniform vec2 u_canvas;
uniform vec4 u_base;
uniform vec4 u_uv;
out vec2 v_uv;
out vec2 v_base;
void main() {
  vec2 p = u_rect.xy + a_unit * u_rect.zw;
  v_uv = u_uv.xy + a_unit * u_uv.zw;
  v_base = u_base.xy + a_unit * u_base.zw;
  gl_Position = vec4(p.x / u_canvas.x * 2.0 - 1.0, 1.0 - p.y / u_canvas.y * 2.0, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
in vec2 v_base;
uniform sampler2D u_histology;
uniform sampler2D u_mri;
uniform int u_mode;
uniform float u_opacity;
uniform float u_checker;
uniform vec2 u_window;
out vec4 colour;
void main() {
  vec3 h = texture(u_histology, v_uv).rgb;
  vec2 m = texture(u_mri, v_uv).rg;
  float cover = clamp(m.g, 0.0, 1.0);
  float value = m.g > 1e-4 ? m.r / m.g : 0.0;
  float g = clamp((value - u_window.x) / max(u_window.y - u_window.x, 1e-6), 0.0, 1.0);
  vec3 mri = vec3(g);
  vec3 c;
  if (u_mode == 3) {
    c = h;
  } else if (u_mode == 2) {
    c = mri * cover;
  } else if (u_mode == 1) {
    float parity = mod(floor(v_base.x / u_checker) + floor(v_base.y / u_checker), 2.0);
    c = parity > 0.5 ? h : mri * cover;
  } else {
    c = mix(h, mri, u_opacity * cover);
  }
  colour = vec4(c, 1.0);
}`;

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) || "Shader did not compile.");
  return shader;
}

/** The WebGL2 compositor: tile textures by NVSlide key, LRU-bounded, and one program. */
function createCompositor(gl) {
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || "The program did not link.");
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(program, "a_unit");
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const uniform = Object.fromEntries(["u_rect", "u_canvas", "u_base", "u_uv", "u_histology", "u_mri", "u_mode", "u_opacity", "u_checker", "u_window"].map((name) => [name, gl.getUniformLocation(program, name)]));
  const textures = new Map();
  let bytes = 0;

  function texture(width, height, internal, format, type, data) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, width, height, 0, format, type, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  function upload(key, cached) {
    const { samples, width, height } = cached.samples;
    const n = width * height;
    const rgba = new Uint8Array(4 * n);
    const mri = new Float32Array(2 * n);
    for (let i = 0; i < n; i++) {
      rgba[4 * i] = samples[i];
      rgba[4 * i + 1] = samples[n + i];
      rgba[4 * i + 2] = samples[2 * n + i];
      rgba[4 * i + 3] = 255;
      const stored = samples[3 * n + i];
      if (stored) {
        mri[2 * i] = (stored - 1) / 65534;
        mri[2 * i + 1] = 1;
      }
    }
    const entry = {
      histology: texture(width, height, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, rgba),
      mri: texture(width, height, gl.RG16F, gl.RG, gl.FLOAT, mri),
      width,
      height,
      bytes: 8 * n,
      samples: cached.samples,
    };
    textures.set(key, entry);
    bytes += entry.bytes;
    for (const [k, e] of textures) {
      if (bytes <= TEXTURE_BUDGET || textures.size <= 1) break;
      if (k === key) continue;
      drop(k, e);
    }
    return entry;
  }

  function drop(key, entry) {
    gl.deleteTexture(entry.histology);
    gl.deleteTexture(entry.mri);
    textures.delete(key);
    bytes -= entry.bytes;
  }

  return {
    get bytes() {
      return bytes;
    },
    get count() {
      return textures.size;
    },
    /** The textures of a cached NVSlide tile, uploaded once per decoded tile. */
    entry(key, cached) {
      let entry = textures.get(key);
      if (entry && entry.samples !== cached.samples) {
        drop(key, entry);
        entry = null;
      }
      if (entry) {
        textures.delete(key);
        textures.set(key, entry);
        return entry;
      }
      return upload(key, cached);
    },
    begin(width, height, settings) {
      gl.viewport(0, 0, width, height);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(program);
      gl.bindVertexArray(vao);
      gl.uniform2f(uniform.u_canvas, width, height);
      gl.uniform1i(uniform.u_histology, 0);
      gl.uniform1i(uniform.u_mri, 1);
      gl.uniform1i(uniform.u_mode, settings.mode);
      gl.uniform1f(uniform.u_opacity, settings.opacity);
      gl.uniform1f(uniform.u_checker, settings.checker);
      gl.uniform2f(uniform.u_window, settings.window[0], settings.window[1]);
    },
    draw(entry, rect, base, uv = [0, 0, 1, 1]) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, entry.histology);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, entry.mri);
      gl.uniform4f(uniform.u_rect, ...rect);
      gl.uniform4f(uniform.u_base, ...base);
      gl.uniform4f(uniform.u_uv, ...uv);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    dispose() {
      for (const [key, entry] of textures) drop(key, entry);
      gl.deleteBuffer(buffer);
      gl.deleteVertexArray(vao);
      gl.deleteProgram(program);
    },
  };
}

function niceLength(target) {
  const power = 10 ** Math.floor(Math.log10(target));
  for (const step of [1, 2, 5, 10]) if (step * power >= target) return step * power;
  return 10 * power;
}

export function formatLength(micrometres) {
  return micrometres >= 1000 ? `${Number((micrometres / 1000).toPrecision(3))} mm` : `${Number(micrometres.toPrecision(3))} µm`;
}

/**
 * Mount the panel on `canvas` (WebGL2) and `overlay` (2D). Nothing is shown until open().
 * @param {{ canvas: HTMLCanvasElement, overlay: HTMLCanvasElement, panel: HTMLElement,
 *   token: (name: string) => string, onPick?: (point: { u: number, v: number }) => void,
 *   onChange?: () => void, workers?: number }} options
 */
export function createMriOnHistoView({ canvas, overlay, panel, token, onPick, onChange, workers = 2 }) {
  let gl = null;
  let compositor = null;
  let slide = null;
  let source = null;
  let frame = 0;
  let session = 0;
  let manifest = null;
  let displaySize = null;
  let pixelUm = null;
  let range = [0, 1];
  let crosshair = null;
  const settings = { mode: MODES.checkerboard, opacity: 0.5, checker: 1024, window: [0, 1] };
  const timings = [];
  const reads = new Map();
  let lastFrameMs = 0;

  const screen = () => {
    const rect = canvas.getBoundingClientRect();
    return { widthCss: Math.max(1, rect.width), heightCss: Math.max(1, rect.height), devicePixelRatio: window.devicePixelRatio || 1 };
  };

  function ensureGl() {
    if (gl && !gl.isContextLost()) return true;
    gl = canvas.getContext("webgl2", { alpha: false, antialias: false, preserveDrawingBuffer: true });
    if (!gl) return false;
    compositor = createCompositor(gl);
    return true;
  }

  function requestDraw() {
    if (!frame && slide) frame = requestAnimationFrame(draw);
  }

  // The tile's rectangle in display (level-0) pixels, and on screen in device pixels.
  function placement(level, tile, view, dpr) {
    const ds = level.downsample;
    const bx = tile.x * TILE_SIZE * ds;
    const by = tile.y * TILE_SIZE * ds;
    const bw = tile.width * ds;
    const bh = tile.height * ds;
    const a = slide.slideToScreen(bx, by, view);
    const b = slide.slideToScreen(bx + bw, by + bh, view);
    return { rect: [a.xCss * dpr, a.yCss * dpr, (b.xCss - a.xCss) * dpr, (b.yCss - a.yCss) * dpr], base: [bx, by, bw, bh] };
  }

  function draw() {
    frame = 0;
    if (!slide || !compositor || panel.hidden) return;
    const started = performance.now();
    const view = screen();
    const dpr = view.devicePixelRatio;
    const width = Math.max(1, Math.round(view.widthCss * dpr));
    const height = Math.max(1, Math.round(view.heightCss * dpr));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const visible = slide.requestVisibleTiles(view);
    compositor.begin(width, height, settings);
    let drawn = 0;
    let missing = 0;
    for (const item of [...visible.fallback, ...visible.tiles]) {
      const cached = slide.cachedTile(item.key);
      if (!cached?.samples || (cached.samples.planes ?? 1) < 4) {
        missing++;
        continue;
      }
      const entry = compositor.entry(item.key, cached);
      const { rect, base } = placement(item.level, item.tile, view, dpr);
      compositor.draw(entry, rect, base);
      drawn++;
    }
    drawOverlay(view);
    lastFrameMs = performance.now() - started;
    panel.dataset.level = visible.level ? String(visible.level.index) : "";
    panel.dataset.pending = String(slide.pendingCount);
    panel.dataset.drawn = String(drawn);
    panel.dataset.missing = String(Math.max(0, missing - visible.fallback.length));
    panel.dataset.tiles = String(timings.length);
    panel.dataset.tileStats = JSON.stringify(tileStats());
    panel.dataset.textureBytes = String(compositor.bytes);
    panel.dataset.cacheBytes = String(slide.cacheBytes);
    panel.dataset.scale = slide.viewport.scale.toPrecision(6);
    panel.dataset.center = `${slide.viewport.centerX.toFixed(1)},${slide.viewport.centerY.toFixed(1)}`;
    panel.dataset.crosshair = crosshair ? `${crosshair.u.toFixed(1)},${crosshair.v.toFixed(1)}` : "";
    onChange?.();
  }

  // Worker times per tile (read, MRI pull-back, packing), the source each was read from, and
  // the panel's caches.
  function tileStats() {
    const sorted = [...timings].sort((a, b) => a - b);
    const at = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null);
    return {
      tiles: timings.length,
      meanMs: sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : null,
      medianMs: at(0.5),
      p95Ms: at(0.95),
      maxMs: sorted.at(-1) ?? null,
      reads: Object.fromEntries(reads),
      pending: slide?.pendingCount ?? 0,
      cacheBytes: slide?.cacheBytes ?? 0,
      textureBytes: compositor?.bytes ?? 0,
      lastFrameMs,
    };
  }

  function drawOverlay(view) {
    const dpr = view.devicePixelRatio;
    const w = Math.max(1, Math.round(view.widthCss * dpr));
    const h = Math.max(1, Math.round(view.heightCss * dpr));
    if (overlay.width !== w) overlay.width = w;
    if (overlay.height !== h) overlay.height = h;
    const context = overlay.getContext("2d");
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, view.widthCss, view.heightCss);
    if (crosshair) {
      const p = slide.slideToScreen(crosshair.u + 0.5, crosshair.v + 0.5, view);
      context.strokeStyle = token("--nd-color-primary") || token("--nd-color-text");
      context.lineWidth = 1.5;
      context.beginPath();
      for (const [x0, y0, x1, y1] of [[p.xCss - 14, p.yCss, p.xCss - 4, p.yCss], [p.xCss + 4, p.yCss, p.xCss + 14, p.yCss], [p.xCss, p.yCss - 14, p.xCss, p.yCss - 4], [p.xCss, p.yCss + 4, p.xCss, p.yCss + 14]]) {
        context.moveTo(x0, y0);
        context.lineTo(x1, y1);
      }
      context.stroke();
    }
    // Scale bar: a round length near a fifth of the panel, in µm or mm.
    const scale = slide.viewport.scale;
    const umPerCss = pixelUm ? pixelUm / scale : null;
    const pxPerCss = 1 / scale;
    const target = 0.2 * view.widthCss;
    const length = umPerCss ? niceLength(target * umPerCss) : niceLength(target * pxPerCss);
    const barCss = umPerCss ? length / umPerCss : length / pxPerCss;
    const label = umPerCss ? formatLength(length) : `${length} px`;
    const x = 12;
    const y = view.heightCss - 14;
    context.font = "600 11px Inter, system-ui, sans-serif";
    const textWidth = context.measureText(label).width;
    context.fillStyle = token("--nd-color-surface");
    context.globalAlpha = 0.85;
    context.fillRect(x - 6, y - 20, Math.max(barCss, textWidth) + 12, 28);
    context.globalAlpha = 1;
    context.fillStyle = token("--nd-color-text");
    context.fillRect(x, y, barCss, 3);
    context.textBaseline = "bottom";
    context.fillText(label, x, y - 3);
    panel.dataset.scaleBar = label;
  }

  // --- Interaction: drag pans, wheel zooms about the pointer, a click picks, double-click fits.
  let drag = null;
  function onPointerDown(event) {
    if (!slide || event.button !== 0) return;
    canvas.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, moved: false };
  }
  function onPointerMove(event) {
    if (!drag || event.pointerId !== drag.id || !slide) return;
    const dx = event.clientX - drag.lastX;
    const dy = event.clientY - drag.lastY;
    if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > CLICK_SLOP) {
      drag.moved = true;
      canvas.dataset.dragging = "";
    }
    if (drag.moved) {
      slide.panByScreenDelta(dx, dy, screen());
      requestDraw();
    }
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
  }
  function onPointerUp(event) {
    if (!drag || event.pointerId !== drag.id) return;
    const wasClick = !drag.moved;
    drag = null;
    delete canvas.dataset.dragging;
    if (wasClick && slide) {
      const rect = canvas.getBoundingClientRect();
      const p = slide.screenToSlide(event.clientX - rect.left, event.clientY - rect.top, screen());
      pick(p.x - 0.5, p.y - 0.5);
    }
  }
  function pick(u, v) {
    if (!displaySize || u < -0.5 || v < -0.5 || u > displaySize.width - 0.5 || v > displaySize.height - 0.5) return;
    crosshair = { u, v };
    requestDraw();
    onPick?.({ u, v });
  }
  function onWheel(event) {
    if (!slide) return;
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
    slide.zoomBy(Math.exp(-event.deltaY * unit * 0.002), event.clientX - rect.left, event.clientY - rect.top, screen());
    requestDraw();
  }
  function onKey(event) {
    if (!slide) return;
    const view = screen();
    const step = 0.1 * Math.min(view.widthCss, view.heightCss);
    const moves = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    if (moves[event.key]) slide.panByScreenDelta(...moves[event.key], view);
    else if (event.key === "+" || event.key === "=") slide.zoomBy(1.25, view.widthCss / 2, view.heightCss / 2, view);
    else if (event.key === "-") slide.zoomBy(0.8, view.widthCss / 2, view.heightCss / 2, view);
    else if (event.key === "0") resetView();
    else return;
    event.preventDefault();
    requestDraw();
  }
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("dblclick", () => resetView());
  canvas.addEventListener("keydown", onKey);
  const resizeObserver = new ResizeObserver(() => {
    if (slide) slide.clampViewport(screen());
    requestDraw();
  });
  resizeObserver.observe(canvas);

  function resetView() {
    if (!slide) return;
    slide.fitToScreen(screen());
    requestDraw();
  }

  function close() {
    session++;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    if (slide) {
      slide.removeEventListener("change", requestDraw);
      slide.setRendererBudget(view, null);
      slide.dispose();
    }
    slide = null;
    source = null;
    manifest = null;
    displaySize = null;
    crosshair = null;
    timings.length = 0;
    reads.clear();
    compositor?.dispose();
    compositor = null;
    if (gl && !gl.isContextLost()) {
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl = null;
    overlay.getContext("2d")?.clearRect(0, 0, overlay.width, overlay.height);
    for (const key of ["level", "pending", "drawn", "missing", "tiles", "tileStats", "textureBytes", "cacheBytes", "scale", "center", "crosshair", "scaleBar"]) delete panel.dataset[key];
  }

  const view = {
    /**
     * Show a slide: `init` is the worker's init message (file, preview, grid, slide, volume,
     * range) and `display` the display frame's size in pixels.
     */
    async open({ init, transfer, display, pixelUm: um, range: storedRange, window: mriWindow }) {
      close();
      const mine = ++session;
      if (!ensureGl()) throw new Error("The MRI on histology view needs WebGL 2.");
      displaySize = display;
      pixelUm = um ?? null;
      range = storedRange;
      manifest = slideManifest({ width: display.width, height: display.height, pixelUm, range });
      const pool = createTilePool({
        count: workers,
        init: { message: init, transfer },
        onStats: ({ ms, read }) => {
          timings.push(ms);
          reads.set(read, (reads.get(read) ?? 0) + 1);
        },
      });
      source = new MohTileSource(manifest, pool);
      slide = NVSlide.fromSource(source, {
        maxCacheBytes: CACHE_BYTES,
        maxConcurrentLoads: Math.max(2, workers * 2),
        maxScale: 16,
        targetScreenPixelsPerTilePixel: 0.75,
        backgroundColor: [0, 0, 0, 1],
        placeholderColor: [0, 0, 0, 1],
      });
      slide.setRendererBudget(view, { tileBytes: TEXTURE_BUDGET, rawPoolBytes: 64 * 1024 * 1024 });
      slide.addEventListener("change", requestDraw);
      view.setWindow(mriWindow);
      slide.fitToScreen(screen());
      requestDraw();
      try {
        await pool.ready;
      } catch (error) {
        if (mine === session) close();
        throw error;
      }
      return mine === session;
    },
    close,
    get active() {
      return Boolean(slide);
    },
    /** blend | checkerboard | mri | histology */
    setMode(mode) {
      settings.mode = MODES[mode] ?? MODES.checkerboard;
      requestDraw();
    },
    setOpacity(value) {
      settings.opacity = Math.min(1, Math.max(0, value));
      requestDraw();
    },
    /** Checkerboard tile edge in display (slide) pixels. */
    setCheckerSize(pixels) {
      settings.checker = Math.max(1, pixels);
      requestDraw();
    },
    /** The MRI window in MRI units: drawn on the GPU from the cached tiles, nothing refetched. */
    setWindow([lo, hi]) {
      const span = range[1] - range[0] || 1;
      settings.window = [(lo - range[0]) / span, (hi - range[0]) / span];
      requestDraw();
    },
    setPixelSize(um) {
      pixelUm = um ?? null;
      requestDraw();
    },
    /** Crosshair at display pixel (u, v); `reveal` centres the view on it when it is off-screen. */
    setCrosshair(point, { reveal = false } = {}) {
      crosshair = point ? { u: point.u, v: point.v } : null;
      if (slide && crosshair && reveal) {
        const view = screen();
        const p = slide.slideToScreen(crosshair.u + 0.5, crosshair.v + 0.5, view);
        if (p.xCss < 0 || p.yCss < 0 || p.xCss > view.widthCss || p.yCss > view.heightCss) {
          slide.setViewport({ ...slide.viewport, centerX: crosshair.u + 0.5, centerY: crosshair.v + 0.5 });
          slide.clampViewport(view);
        }
      }
      requestDraw();
    },
    get crosshair() {
      return crosshair ? { ...crosshair } : null;
    },
    resetView,
    /** Zoom so one display pixel covers `cssPerPixel` CSS pixels, about display point (u, v). */
    zoomTo({ u, v, cssPerPixel }) {
      if (!slide) return;
      const view = screen();
      slide.setViewport({ centerX: u + 0.5, centerY: v + 0.5, scale: cssPerPixel });
      slide.clampViewport(view);
      requestDraw();
    },
    pick,
    /** The MRI value stored in the finest cached tile under display pixel (u, v), or null. */
    valueAt(u, v) {
      if (!slide) return null;
      const samples = slide.sampleAt(u, v);
      const stored = samples[3]?.stored;
      return Number.isFinite(stored) && stored > 0 ? mriValue(stored, range) : null;
    },
    stats() {
      return { ...tileStats(), viewport: slide ? { ...slide.viewport } : null, level: panel.dataset.level ?? null, manifest: manifest ? { width: manifest.width, height: manifest.height, levels: manifest.levels.length } : null };
    },
    /** Resolves when no tile is loading (or after `timeout` ms). */
    async idle(timeout = 60000) {
      const end = performance.now() + timeout;
      while (slide && performance.now() < end) {
        if (slide.pendingCount === 0 && Number(panel.dataset.missing ?? 0) === 0) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return !slide || slide.pendingCount === 0;
    },
    redraw: requestDraw,
    dispose() {
      const context = gl;
      close();
      context?.getExtension("WEBGL_lose_context")?.loseContext();
      resizeObserver.disconnect();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("keydown", onKey);
    },
  };
  return view;
}
