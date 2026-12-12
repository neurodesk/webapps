// Pure-JS software-shaded 3D dental mesh viewer & headless RGBA/PNG renderer:
// - Works identically in browser Canvas 2D and headless Node / Web Worker environments
// - Exact Z-buffered Lambertian + ambient triangle rasterizer with per-vertex color/heatmap shading
// - Order-independent translucent secondary mesh compositing via dedicated secondary depth buffer
// - Interactive arcball orbit, shift/right-drag pan, wheel zoom, presets, and BVH raycast picking
// - Separate zero-overhead RGBA interactive render path vs deterministic PNG snapshot export

import { encode as encodePng } from 'fast-png';
import { buildMeshBvh, raycastMesh } from './meshGeometry.js';

function clamp01(x) {
  return x < 0 ? 0 : (x > 1 ? 1 : x);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

/**
 * Map a scalar value in [minVal, maxVal] to an RGB triplet [r, g, b] in 0..255.
 * Palettes:
 * - 'diverging': blue (loss/negative) -> light neutral (0) -> red (gain/positive)
 * - 'clearance': magenta (penetration <0) -> red (contact 0) -> amber -> green -> cyan/blue (open)
 * - 'taper': red (undercut <0) -> green (ideal) -> amber -> blue (over-tapered)
 */
export function scalarToRgb(value, minVal = -1, maxVal = 1, palette = 'diverging') {
  if (!Number.isFinite(value)) return [160, 168, 178];
  const span = Math.max(1e-6, maxVal - minVal);
  const t = clamp01((value - minVal) / span);

  if (palette === 'clearance') {
    if (value < -0.02) return [192, 38, 211]; // penetration magenta
    const stops = [
      [0.0, [220, 38, 38]],   // tight contact (red)
      [0.15, [249, 115, 22]], // near contact (orange)
      [0.35, [234, 179, 8]],  // close clearance (amber)
      [0.65, [34, 197, 94]],  // moderate clearance (green)
      [1.0, [59, 130, 246]],  // wide clearance (blue)
    ];
    for (let i = 0; i < stops.length - 1; i++) {
      const [t0, c0] = stops[i];
      const [t1, c1] = stops[i + 1];
      if (t <= t1) {
        const u = (t - t0) / Math.max(1e-6, t1 - t0);
        return [
          Math.round(lerp(c0[0], c1[0], u)),
          Math.round(lerp(c0[1], c1[1], u)),
          Math.round(lerp(c0[2], c1[2], u)),
        ];
      }
    }
    return [59, 130, 246];
  }

  if (palette === 'taper') {
    if (value < -0.5) return [220, 38, 38];   // undercut (red)
    if (value <= 12) return [34, 197, 94];    // ideal single-wall taper (green)
    if (value <= 20) return [234, 179, 8];    // moderately over-tapered (amber)
    return [59, 130, 246];                    // occlusal / flat / wide taper (blue)
  }

  // Diverging blue -> neutral -> red
  if (t < 0.5) {
    const u = t * 2;
    return [
      Math.round(lerp(37, 228, u)),
      Math.round(lerp(99, 232, u)),
      Math.round(lerp(235, 238, u)),
    ];
  }
  const u = (t - 0.5) * 2;
  return [
    Math.round(lerp(228, 220, u)),
    Math.round(lerp(232, 38, u)),
    Math.round(lerp(238, 38, u)),
  ];
}

/**
 * Convert a Float32Array of per-vertex scalars into a Uint8Array RGB vertexColors array.
 */
export function scalarsToVertexColors(scalars, minVal, maxVal, palette = 'diverging') {
  const out = new Uint8Array(scalars.length * 3);
  for (let i = 0; i < scalars.length; i++) {
    const [r, g, b] = scalarToRgb(scalars[i], minVal, maxVal, palette);
    out[i * 3] = r;
    out[i * 3 + 1] = g;
    out[i * 3 + 2] = b;
  }
  return out;
}

/**
 * Build an orthonormal orthographic camera basis from azimuth/elevation angles around `center`.
 * Coordinate convention (RAS): +X = Patient Right, +Y = Anterior, +Z = Superior.
 */
export function buildOrbitCamera({
  center = [0, 0, 0],
  radius = 35,
  azimuthDeg = 0,
  elevationDeg = 65,
  zoom = 1,
  panX = 0,
  panY = 0,
  width = 640,
  height = 480,
}) {
  const az = (azimuthDeg * Math.PI) / 180;
  const el = (Math.max(-89, Math.min(89, elevationDeg)) * Math.PI) / 180;
  // Camera forward vector pointing from scene center toward viewer
  const viewDir = [
    Math.cos(el) * Math.sin(az),
    -Math.cos(el) * Math.cos(az),
    Math.sin(el),
  ];
  const worldUp = [0, 0, 1];
  let right = [
    worldUp[1] * viewDir[2] - worldUp[2] * viewDir[1],
    worldUp[2] * viewDir[0] - worldUp[0] * viewDir[2],
    worldUp[0] * viewDir[1] - worldUp[1] * viewDir[0],
  ];
  const rLen = Math.hypot(right[0], right[1], right[2]);
  if (rLen < 1e-6) {
    right = [1, 0, 0];
  } else {
    right = [right[0] / rLen, right[1] / rLen, right[2] / rLen];
  }
  const up = [
    viewDir[1] * right[2] - viewDir[2] * right[1],
    viewDir[2] * right[0] - viewDir[0] * right[2],
    viewDir[0] * right[1] - viewDir[1] * right[0],
  ];

  const halfMinDim = 0.44 * Math.min(width, height);
  const scale = (halfMinDim * Math.max(0.2, zoom)) / Math.max(1, radius);
  const cx = width * 0.5 + panX;
  const cy = height * 0.5 + panY;

  const project = (p) => {
    const dx = p[0] - center[0];
    const dy = p[1] - center[1];
    const dz = p[2] - center[2];
    const xCam = dx * right[0] + dy * right[1] + dz * right[2];
    const yCam = dx * up[0] + dy * up[1] + dz * up[2];
    const zCam = dx * viewDir[0] + dy * viewDir[1] + dz * viewDir[2];
    return [cx + xCam * scale, cy - yCam * scale, zCam];
  };

  const screenToRay = (sx, sy) => {
    const xCam = (sx - cx) / scale;
    const yCam = (cy - sy) / scale;
    const farDist = radius * 6;
    const origin = [
      center[0] + right[0] * xCam + up[0] * yCam + viewDir[0] * farDist,
      center[1] + right[1] * xCam + up[1] * yCam + viewDir[1] * farDist,
      center[2] + right[2] * xCam + up[2] * yCam + viewDir[2] * farDist,
    ];
    const dir = [-viewDir[0], -viewDir[1], -viewDir[2]];
    return { origin, dir };
  };

  return { center, radius, right, up, viewDir, scale, cx, cy, project, screenToRay };
}

function rasterizeMeshOpaque(rgba, zBuf, width, height, camera, mesh, options = {}) {
  const {
    vertexColors = mesh.vertexColors || null,
    baseColor = [226, 221, 212],
    hitMask = null,
  } = options;
  const { vertices, indices, vertexNormals, faceNormals, triangleCount } = mesh;
  const { right, up, viewDir, scale, cx, cy, center } = camera;

  const lx = viewDir[0] * 0.8 + up[0] * 0.45 - right[0] * 0.35;
  const ly = viewDir[1] * 0.8 + up[1] * 0.45 - right[1] * 0.35;
  const lz = viewDir[2] * 0.8 + up[2] * 0.45 - right[2] * 0.35;
  const lLen = Math.hypot(lx, ly, lz) || 1;
  const light = [lx / lLen, ly / lLen, lz / lLen];

  const vCount = mesh.vertexCount;
  const projX = new Float32Array(vCount);
  const projY = new Float32Array(vCount);
  const projZ = new Float32Array(vCount);
  const shade = new Float32Array(vCount);

  for (let i = 0; i < vCount; i++) {
    const dx = vertices[i * 3] - center[0];
    const dy = vertices[i * 3 + 1] - center[1];
    const dz = vertices[i * 3 + 2] - center[2];
    projX[i] = cx + (dx * right[0] + dy * right[1] + dz * right[2]) * scale;
    projY[i] = cy - (dx * up[0] + dy * up[1] + dz * up[2]) * scale;
    projZ[i] = dx * viewDir[0] + dy * viewDir[1] + dz * viewDir[2];

    const nx = vertexNormals[i * 3];
    const ny = vertexNormals[i * 3 + 1];
    const nz = vertexNormals[i * 3 + 2];
    const ndl = Math.abs(nx * light[0] + ny * light[1] + nz * light[2]);
    shade[i] = 0.28 + 0.72 * ndl;
  }

  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];

    const x0 = projX[i0]; const y0 = projY[i0]; const z0 = projZ[i0];
    const x1 = projX[i1]; const y1 = projY[i1]; const z1 = projZ[i1];
    const x2 = projX[i2]; const y2 = projY[i2]; const z2 = projZ[i2];

    const area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
    if (Math.abs(area) < 0.05) continue;

    const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(x0, x1, x2)));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(y0, y1, y2)));
    if (minX > maxX || minY > maxY) continue;

    const invArea = 1 / area;
    const fShade = 0.28 + 0.72 * Math.abs(
      faceNormals[t * 3] * light[0] +
      faceNormals[t * 3 + 1] * light[1] +
      faceNormals[t * 3 + 2] * light[2],
    );

    const r0 = vertexColors ? vertexColors[i0 * 3] : baseColor[0];
    const g0 = vertexColors ? vertexColors[i0 * 3 + 1] : baseColor[1];
    const b0 = vertexColors ? vertexColors[i0 * 3 + 2] : baseColor[2];
    const r1 = vertexColors ? vertexColors[i1 * 3] : baseColor[0];
    const g1 = vertexColors ? vertexColors[i1 * 3 + 1] : baseColor[1];
    const b1 = vertexColors ? vertexColors[i1 * 3 + 2] : baseColor[2];
    const r2 = vertexColors ? vertexColors[i2 * 3] : baseColor[0];
    const g2 = vertexColors ? vertexColors[i2 * 3 + 1] : baseColor[1];
    const b2 = vertexColors ? vertexColors[i2 * 3 + 2] : baseColor[2];
    const s0 = 0.7 * shade[i0] + 0.3 * fShade;
    const s1 = 0.7 * shade[i1] + 0.3 * fShade;
    const s2 = 0.7 * shade[i2] + 0.3 * fShade;

    for (let py = minY; py <= maxY; py++) {
      const sy = py + 0.5;
      for (let px = minX; px <= maxX; px++) {
        const sx = px + 0.5;
        const w0 = ((x1 - sx) * (y2 - sy) - (y1 - sy) * (x2 - sx)) * invArea;
        if (w0 < -1e-4) continue;
        const w1 = ((x2 - sx) * (y0 - sy) - (y2 - sy) * (x0 - sx)) * invArea;
        if (w1 < -1e-4) continue;
        const w2 = 1 - w0 - w1;
        if (w2 < -1e-4) continue;

        const z = w0 * z0 + w1 * z1 + w2 * z2;
        const pIdx = py * width + px;
        if (z <= zBuf[pIdx]) continue;

        zBuf[pIdx] = z;
        if (hitMask) hitMask[pIdx] = 1;
        const sh = w0 * s0 + w1 * s1 + w2 * s2;
        const o = pIdx * 4;
        rgba[o] = Math.min(255, Math.round((w0 * r0 + w1 * r1 + w2 * r2) * sh));
        rgba[o + 1] = Math.min(255, Math.round((w0 * g0 + w1 * g1 + w2 * g2) * sh));
        rgba[o + 2] = Math.min(255, Math.round((w0 * b0 + w1 * b1 + w2 * b2) * sh));
        rgba[o + 3] = 255;
      }
    }
  }
}

function drawCircleRgba(rgba, width, height, cx, cy, radius, color) {
  const r2 = radius * radius;
  const minX = Math.max(0, Math.floor(cx - radius));
  const maxX = Math.min(width - 1, Math.ceil(cx + radius));
  const minY = Math.max(0, Math.floor(cy - radius));
  const maxY = Math.min(height - 1, Math.ceil(cy + radius));
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= r2) {
        const o = (y * width + x) * 4;
        rgba[o] = color[0];
        rgba[o + 1] = color[1];
        rgba[o + 2] = color[2];
        rgba[o + 3] = 255;
      }
    }
  }
}

function drawLineRgba(rgba, width, height, x0, y0, x1, y1, color) {
  const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = Math.round(x0 + (x1 - x0) * t);
    const y = Math.round(y0 + (y1 - y0) * t);
    if (x >= 0 && x < width && y >= 0 && y < height) {
      const o = (y * width + x) * 4;
      rgba[o] = color[0];
      rgba[o + 1] = color[1];
      rgba[o + 2] = color[2];
      rgba[o + 3] = 255;
    }
  }
}

/**
 * Render one or two 3D dental meshes plus landmarks/lines to an RGBA buffer (no PNG compression).
 * Uses a dedicated secondary depth buffer so translucent overlays are order-independent.
 */
export function renderMeshRgba({
  mesh,
  secondaryMesh = null,
  vertexColors = null,
  secondaryVertexColors = null,
  secondaryAlpha = 0.35,
  landmarks = [],
  lines = [],
  width = 640,
  height = 480,
  azimuthDeg = 0,
  elevationDeg = 60,
  zoom = 1,
  panX = 0,
  panY = 0,
  background = [18, 22, 28],
} = {}) {
  const pixelCount = width * height;
  const rgba = new Uint8ClampedArray(pixelCount * 4);
  for (let i = 0; i < pixelCount; i++) {
    rgba[i * 4] = background[0];
    rgba[i * 4 + 1] = background[1];
    rgba[i * 4 + 2] = background[2];
    rgba[i * 4 + 3] = 255;
  }

  if (!mesh) {
    return { rgba, width, height, camera: null };
  }

  let minX = mesh.bounds.min[0];
  let minY = mesh.bounds.min[1];
  let minZ = mesh.bounds.min[2];
  let maxX = mesh.bounds.max[0];
  let maxY = mesh.bounds.max[1];
  let maxZ = mesh.bounds.max[2];
  if (secondaryMesh) {
    minX = Math.min(minX, secondaryMesh.bounds.min[0]);
    minY = Math.min(minY, secondaryMesh.bounds.min[1]);
    minZ = Math.min(minZ, secondaryMesh.bounds.min[2]);
    maxX = Math.max(maxX, secondaryMesh.bounds.max[0]);
    maxY = Math.max(maxY, secondaryMesh.bounds.max[1]);
    maxZ = Math.max(maxZ, secondaryMesh.bounds.max[2]);
  }
  const center = [0.5 * (minX + maxX), 0.5 * (minY + maxY), 0.5 * (minZ + maxZ)];
  const radius = Math.max(5, 0.5 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ));

  const camera = buildOrbitCamera({
    center,
    radius,
    azimuthDeg,
    elevationDeg,
    zoom,
    panX,
    panY,
    width,
    height,
  });

  const zBuf = new Float32Array(pixelCount).fill(-Infinity);
  rasterizeMeshOpaque(rgba, zBuf, width, height, camera, mesh, {
    vertexColors: vertexColors || mesh.vertexColors || null,
    baseColor: [230, 224, 214],
  });

  if (secondaryMesh) {
    const alpha = clamp01(secondaryAlpha);
    if (alpha >= 0.99) {
      rasterizeMeshOpaque(rgba, zBuf, width, height, camera, secondaryMesh, {
        vertexColors: secondaryVertexColors || secondaryMesh.vertexColors || null,
        baseColor: [130, 175, 220],
      });
    } else if (alpha > 0.01) {
      // Order-independent single-layer translucency: resolve nearest secondary fragment first, then composite.
      const secRgba = new Uint8ClampedArray(pixelCount * 4);
      const secZ = new Float32Array(pixelCount).fill(-Infinity);
      const secMask = new Uint8Array(pixelCount);
      rasterizeMeshOpaque(secRgba, secZ, width, height, camera, secondaryMesh, {
        vertexColors: secondaryVertexColors || secondaryMesh.vertexColors || null,
        baseColor: [130, 175, 220],
        hitMask: secMask,
      });
      const invAlpha = 1 - alpha;
      for (let p = 0; p < pixelCount; p++) {
        if (!secMask[p] || secZ[p] <= zBuf[p]) continue;
        const o = p * 4;
        rgba[o] = Math.round(rgba[o] * invAlpha + secRgba[o] * alpha);
        rgba[o + 1] = Math.round(rgba[o + 1] * invAlpha + secRgba[o + 1] * alpha);
        rgba[o + 2] = Math.round(rgba[o + 2] * invAlpha + secRgba[o + 2] * alpha);
      }
    }
  }

  for (const seg of lines) {
    const a = camera.project(seg.a);
    const b = camera.project(seg.b);
    drawLineRgba(rgba, width, height, a[0], a[1], b[0], b[1], seg.rgb || [245, 158, 11]);
  }
  for (const lm of landmarks) {
    if (!lm?.point) continue;
    const p = camera.project(lm.point);
    drawCircleRgba(rgba, width, height, p[0], p[1], lm.active ? 5 : 4, [15, 23, 42]);
    drawCircleRgba(rgba, width, height, p[0], p[1], lm.active ? 3.5 : 2.5, lm.rgb || [34, 197, 94]);
  }

  return { rgba, width, height, camera };
}

/**
 * Render one or two 3D dental meshes plus landmarks/lines to an RGBA buffer and encoded PNG bytes.
 */
export function renderMeshSnapshot(options = {}) {
  const { rgba, width, height, camera } = renderMeshRgba(options);
  const pngBytes = encodePng({ data: rgba, width, height, channels: 4, depth: 8 });
  return { rgba, width, height, pngBytes, camera };
}

/**
 * Interactive browser 3D mesh viewer mounted on a `<canvas>`.
 * Supports rAF-throttled orbit, shift/right-drag pan, wheel zoom, presets, BVH raycast picking,
 * and crisp 2D landmark labels without PNG-encoding overhead on redraw.
 */
export function createMeshViewer(canvas, options = {}) {
  const {
    onPick = null,
    onHover = null,
    onViewChange = null,
  } = options;

  let mesh = null;
  let bvh = null;
  let secondaryMesh = null;
  let vertexColors = null;
  let secondaryVertexColors = null;
  let secondaryAlpha = 0.35;
  let landmarks = [];
  let lines = [];
  let azimuthDeg = 0;
  let elevationDeg = 60;
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let lastCamera = null;
  let dragging = null;
  let moved = false;
  let rafPending = false;
  let rafId = 0;

  const ctx = canvas.getContext('2d');

  function getCanvasSize() {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(320, Math.round(rect.width || canvas.width || 640));
    const h = Math.max(240, Math.round(rect.height || canvas.height || 480));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    return { width: w, height: h };
  }

  function renderNow() {
    rafPending = false;
    const { width, height } = getCanvasSize();
    const frame = renderMeshRgba({
      mesh,
      secondaryMesh,
      vertexColors,
      secondaryVertexColors,
      secondaryAlpha,
      landmarks,
      lines,
      width,
      height,
      azimuthDeg,
      elevationDeg,
      zoom,
      panX,
      panY,
    });
    lastCamera = frame.camera;
    const imgData = new ImageData(frame.rgba, width, height);
    ctx.putImageData(imgData, 0, 0);

    if (lastCamera && landmarks.length > 0) {
      ctx.font = '600 11px Inter, system-ui, sans-serif';
      for (const lm of landmarks) {
        if (!lm?.point || !lm.label) continue;
        const p = lastCamera.project(lm.point);
        ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
        const tw = ctx.measureText(lm.label).width;
        ctx.fillRect(p[0] + 6, p[1] - 12, tw + 6, 15);
        ctx.fillStyle = lm.active ? '#facc15' : '#f8fafc';
        ctx.fillText(lm.label, p[0] + 9, p[1] - 1);
      }
    }
  }

  function scheduleRender() {
    if (rafPending) return;
    rafPending = true;
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(renderNow);
    } else {
      renderNow();
    }
  }

  function setViewPreset(preset) {
    panX = 0;
    panY = 0;
    zoom = 1;
    if (preset === 'occlusal') {
      azimuthDeg = 0;
      elevationDeg = 85;
    } else if (preset === 'anterior') {
      azimuthDeg = 180;
      elevationDeg = 10;
    } else if (preset === 'right') {
      azimuthDeg = 90;
      elevationDeg = 12;
    } else if (preset === 'left') {
      azimuthDeg = -90;
      elevationDeg = 12;
    } else {
      azimuthDeg = 28;
      elevationDeg = 48;
    }
    renderNow();
    if (onViewChange) onViewChange({ azimuthDeg, elevationDeg, zoom });
  }

  function onContextMenu(e) {
    e.preventDefault();
  }

  function onPointerDown(e) {
    if (!mesh) return;
    canvas.setPointerCapture?.(e.pointerId);
    dragging = {
      x: e.clientX,
      y: e.clientY,
      az: azimuthDeg,
      el: elevationDeg,
      px: panX,
      py: panY,
      pan: e.button === 2 || e.shiftKey,
    };
    moved = false;
  }

  function onPointerMove(e) {
    if (!mesh || !lastCamera) return;
    if (dragging) {
      const dx = e.clientX - dragging.x;
      const dy = e.clientY - dragging.y;
      if (Math.hypot(dx, dy) > 3) moved = true;
      if (dragging.pan) {
        panX = dragging.px + dx;
        panY = dragging.py + dy;
      } else {
        azimuthDeg = dragging.az + dx * 0.5;
        elevationDeg = Math.max(-88, Math.min(88, dragging.el + dy * 0.5));
      }
      scheduleRender();
      return;
    }
    if (onHover && bvh) {
      const rect = canvas.getBoundingClientRect();
      const sx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width;
      const sy = ((e.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height;
      const ray = lastCamera.screenToRay(sx, sy);
      const hit = raycastMesh(bvh, ray.origin, ray.dir);
      onHover(hit);
    }
  }

  function onPointerUp(e) {
    if (!dragging) return;
    const wasMoved = moved;
    dragging = null;
    if (!wasMoved && onPick && bvh && lastCamera) {
      const rect = canvas.getBoundingClientRect();
      const sx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width;
      const sy = ((e.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height;
      const ray = lastCamera.screenToRay(sx, sy);
      const hit = raycastMesh(bvh, ray.origin, ray.dir);
      if (hit) onPick(hit);
    }
  }

  function onPointerCancel() {
    dragging = null;
    moved = false;
  }

  function onWheel(e) {
    if (!mesh) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    zoom = Math.max(0.3, Math.min(6, zoom * factor));
    scheduleRender();
  }

  function onKeyDown(e) {
    if (!mesh) return;
    if (e.key === 'ArrowLeft') { azimuthDeg -= 10; e.preventDefault(); renderNow(); }
    else if (e.key === 'ArrowRight') { azimuthDeg += 10; e.preventDefault(); renderNow(); }
    else if (e.key === 'ArrowUp') { elevationDeg = Math.min(88, elevationDeg + 10); e.preventDefault(); renderNow(); }
    else if (e.key === 'ArrowDown') { elevationDeg = Math.max(-88, elevationDeg - 10); e.preventDefault(); renderNow(); }
    else if (e.key === '0') { setViewPreset('iso'); }
  }

  canvas.addEventListener('contextmenu', onContextMenu);
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerCancel);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('keydown', onKeyDown);

  return {
    setPrimaryMesh(m, colors = null) {
      mesh = m;
      vertexColors = colors;
      bvh = m ? buildMeshBvh(m) : null;
      renderNow();
    },
    setSecondaryMesh(m, colors = null, alpha = 0.35) {
      secondaryMesh = m;
      secondaryVertexColors = colors;
      secondaryAlpha = alpha;
      renderNow();
    },
    setOverlays({ landmarks: lms = [], lines: segs = [] } = {}) {
      landmarks = lms;
      lines = segs;
      renderNow();
    },
    setViewPreset,
    render: renderNow,
    exportPngBytes({ width = 800, height = 600 } = {}) {
      const snap = renderMeshSnapshot({
        mesh,
        secondaryMesh,
        vertexColors,
        secondaryVertexColors,
        secondaryAlpha,
        landmarks,
        lines,
        width,
        height,
        azimuthDeg,
        elevationDeg,
        zoom,
        panX,
        panY,
      });
      return snap.pngBytes;
    },
    destroy() {
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      canvas.removeEventListener('contextmenu', onContextMenu);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerCancel);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('keydown', onKeyDown);
    },
  };
}
