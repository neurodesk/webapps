/**
 * WGSL generators for the WebGPU back end. Kernels read and write f32
 * channels-last buffers. Every uniform block is a flat list of 4-byte scalars
 * written by `Params` in webgpu.ts, in the order declared here.
 */

export const WG = 64;

/** Shared prelude: 2-D dispatch → linear workgroup index. */
const LINEAR = /* wgsl */ `
fn linearGroup(wid: vec3<u32>, nwg: vec3<u32>) -> u32 { return wid.x + wid.y * nwg.x; }
`;

/** Trilinear source index (PyTorch area_pixel_compute_source_index, non-cubic). */
const AXIS = /* wgsl */ `
struct Ax { i0: u32, i1: u32, l: f32 }
fn axis(o: u32, nIn: u32, scale: f32, acf: u32) -> Ax {
  var s: f32;
  if (acf == 1u) { s = max(scale * (f32(o) + 0.5) - 0.5, 0.0); } else { s = scale * f32(o); }
  let a = min(u32(floor(s)), nIn - 1u);
  var r: Ax;
  r.i0 = a;
  r.i1 = select(a, a + 1u, a < nIn - 1u);
  r.l = s - f32(a);
  return r;
}
`;

export const EVAL_PARAMS = [
  "nVox", "H", "W", "C", "dstC", "cOff", "z0", "dstShift",
  "iD", "iH", "iW", "lo", "acf", "sz", "sy", "sx",
  "slope0", "slope1", "slope2", "off0", "off1", "off2", "pad0", "pad1",
] as const;
const EVAL_FLOATS = new Set(["sz", "sy", "sx", "slope0", "slope1", "slope2"]);
const EVAL_SIGNED = new Set(["dstShift"]);

function struct(name: string, fields: readonly string[], floats: Set<string>, signed = new Set<string>()): string {
  return `struct ${name} {\n${fields.map((f) => `  ${f}: ${floats.has(f) ? "f32" : signed.has(f) ? "i32" : "u32"},`).join("\n")}\n}\n`;
}

/**
 * Evaluate a lazy value (chain of `len` members: act(b·scale+shift) + next)
 * for output planes [z0, z0 + nVox/(H·W)) and write it into `dst` at
 * plane (z + dstShift), channel offset cOff of dstC channels.
 * With `up`, members are low-resolution views (dims iD×iH×iW, first view
 * plane = global plane `lo`) and the value is trilinearly resampled.
 */
export function evalShader(len: number, up: boolean): string {
  const members = Array.from({ length: len }, (_, i) => i);
  const binds = members
    .map((i) => `@group(0) @binding(${2 + 2 * i}) var<storage, read> b${i}: array<f32>;\n@group(0) @binding(${3 + 2 * i}) var<storage, read> a${i}: array<f32>;`)
    .join("\n");
  // v(i) evaluates the chain at view voxel `q` (plane-relative to lo), channel c.
  const member = (i: number) => `act(b${i}[(q + p.off${i} * plane) * p.C + c] * a${i}[c] + a${i}[p.C + c], p.slope${i})`;
  const chain = members.map(member).join(" + ");
  const body = up
    ? `
  let HW = p.H * p.W;
  let z = p.z0 + v / HW;
  let yx = v % HW;
  let y = yx / p.W;
  let x = yx % p.W;
  let az = axis(z, p.iD, p.sz, p.acf);
  let ay = axis(y, p.iH, p.sy, p.acf);
  let ax = axis(x, p.iW, p.sx, p.acf);
  let plane = p.iH * p.iW;
  let z0 = (az.i0 - p.lo) * plane;
  let z1 = (az.i1 - p.lo) * plane;
  let y0 = ay.i0 * p.iW;
  let y1 = ay.i1 * p.iW;
  let dst0 = (u32(i32(z) + p.dstShift) * HW + yx) * p.dstC + p.cOff;
  for (var c = 0u; c < p.C; c++) {
    let v000 = val(z0 + y0 + ax.i0, c);
    let v001 = val(z0 + y0 + ax.i1, c);
    let v010 = val(z0 + y1 + ax.i0, c);
    let v011 = val(z0 + y1 + ax.i1, c);
    let v100 = val(z1 + y0 + ax.i0, c);
    let v101 = val(z1 + y0 + ax.i1, c);
    let v110 = val(z1 + y1 + ax.i0, c);
    let v111 = val(z1 + y1 + ax.i1, c);
    let tz = az.l;
    let ty = ay.l;
    let tx = ax.l;
    let r = (1.0 - tz) * ((1.0 - ty) * ((1.0 - tx) * v000 + tx * v001) + ty * ((1.0 - tx) * v010 + tx * v011))
          + tz * ((1.0 - ty) * ((1.0 - tx) * v100 + tx * v101) + ty * ((1.0 - tx) * v110 + tx * v111));
    dst[dst0 + c] = r;
  }`
    : `
  let HW = p.H * p.W;
  let z = p.z0 + v / HW;
  let yx = v % HW;
  let q = (z - p.lo) * HW + yx;
  let dst0 = (u32(i32(z) + p.dstShift) * HW + yx) * p.dstC + p.cOff;
  for (var c = 0u; c < p.C; c++) { dst[dst0 + c] = val(q, c); }`;
  const planeDecl = up ? "let plane = p.iH * p.iW;" : "let plane = p.H * p.W;";
  return `${LINEAR}${AXIS}
${struct("P", EVAL_PARAMS, EVAL_FLOATS, EVAL_SIGNED)}
@group(0) @binding(0) var<storage, read_write> dst: array<f32>;
@group(0) @binding(1) var<uniform> p: P;
${binds}
fn act(x: f32, slope: f32) -> f32 { return select(x, x * slope, x < 0.0); }
fn val(q: u32, c: u32) -> f32 { ${planeDecl} return ${chain}; }
@compute @workgroup_size(${WG})
fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let v = linearGroup(wid, nwg) * ${WG}u + li;
  if (v >= p.nVox) { return; }${body}
}
`;
}

export const CONV_PARAMS = [
  "H", "W", "cin", "cout", "OH", "OW", "nVox", "D",
  "wz0", "oz0", "outShift", "hasPlus", "alpha", "pad0", "pad1", "pad2",
] as const;
const CONV_FLOATS = new Set(["alpha"]);
const CONV_SIGNED = new Set(["wz0", "outShift"]);

/**
 * Direct 3-D convolution over a window (planes from global wz0, zero padding
 * outside [0, D) and outside H×W). One thread = one output voxel × `cob`
 * output channels (a multiple of 4; weights are [tap][cin][coutPad] vec4s).
 * out = alpha·(acc + bias) + plus.
 */
export function convShader(k: number, stride: number, cob: number): string {
  const nb = cob / 4;
  const pad = k === 3 ? 1 : 0;
  return `${LINEAR}
${struct("P", CONV_PARAMS, CONV_FLOATS, CONV_SIGNED)}
@group(0) @binding(0) var<storage, read_write> outb: array<f32>;
@group(0) @binding(1) var<uniform> p: P;
@group(0) @binding(2) var<storage, read> win: array<f32>;
@group(0) @binding(3) var<storage, read> wt: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> bias: array<f32>;
@group(0) @binding(5) var<storage, read> plus: array<f32>;
@compute @workgroup_size(${WG})
fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let v = (wid.x + wid.y * nwg.x) * ${WG}u + li;
  if (v >= p.nVox) { return; }
  let cb = wid.z;
  let ohw = p.OH * p.OW;
  let lz = v / ohw;
  let r = v % ohw;
  let oy = r / p.OW;
  let ox = r % p.OW;
  let oz = p.oz0 + lz;
  let coutPad4 = (p.cout + 3u) / 4u;
  var acc: array<vec4<f32>, ${nb}>;
  for (var kz = 0u; kz < ${k}u; kz++) {
    let izg = i32(oz * ${stride}u + kz) - ${pad};
    if (izg < 0 || izg >= i32(p.D)) { continue; }
    let iz = u32(izg - p.wz0);
    for (var ky = 0u; ky < ${k}u; ky++) {
      let iy = i32(oy * ${stride}u + ky) - ${pad};
      if (iy < 0 || iy >= i32(p.H)) { continue; }
      for (var kx = 0u; kx < ${k}u; kx++) {
        let ix = i32(ox * ${stride}u + kx) - ${pad};
        if (ix < 0 || ix >= i32(p.W)) { continue; }
        let base = ((iz * p.H + u32(iy)) * p.W + u32(ix)) * p.cin;
        var wr = ((kz * ${k}u + ky) * ${k}u + kx) * p.cin * coutPad4 + cb * ${nb}u;
        for (var ci = 0u; ci < p.cin; ci++) {
          let x = win[base + ci];
${Array.from({ length: nb }, (_, j) => `          acc[${j}] = fma(vec4<f32>(x), wt[wr + ${j}u], acc[${j}]);`).join("\n")}
          wr += coutPad4;
        }
      }
    }
  }
  let o = (u32(i32(lz) + p.outShift) * ohw + r) * p.cout;
  let pl = (lz * ohw + r) * p.cout;
  for (var j = 0u; j < ${nb}u; j++) {
    for (var e = 0u; e < 4u; e++) {
      let co = cb * ${cob}u + j * 4u + e;
      if (co < p.cout) {
        var val = p.alpha * (acc[j][e] + bias[co]);
        if (p.hasPlus == 1u) { val += plus[pl + co]; }
        outb[o + co] = val;
      }
    }
  }
}
`;
}

export const STATS_PARAMS = ["nVox", "C", "voxOff", "blk"] as const;
/** Per (block, channel): mean and M2 of a channels-last region (two passes, workgroup reduction of `wg` threads, a power of two). */
export const statsShader = (wg: number) => `
${struct("P", STATS_PARAMS, new Set())}
@group(0) @binding(0) var<storage, read> data: array<f32>;
@group(0) @binding(1) var<storage, read_write> part: array<f32>;
@group(0) @binding(2) var<uniform> p: P;
var<workgroup> sh: array<f32, ${wg}>;
fn reduce(li: u32) {
  for (var s = ${wg / 2}u; s > 0u; s >>= 1u) {
    if (li < s) { sh[li] += sh[li + s]; }
    workgroupBarrier();
  }
}
@compute @workgroup_size(${wg})
fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let b = wid.x + wid.y * nwg.x;
  let c = wid.z;
  let start = b * p.blk;
  let end = min(start + p.blk, p.nVox);
  var s = 0.0;
  for (var v = start + li; v < end; v += ${wg}u) { s += data[(p.voxOff + v) * p.C + c]; }
  sh[li] = s;
  workgroupBarrier();
  reduce(li);
  let mean = sh[0] / f32(end - start);
  workgroupBarrier();
  var q = 0.0;
  for (var v = start + li; v < end; v += ${wg}u) {
    let d = data[(p.voxOff + v) * p.C + c] - mean;
    q += d * d;
  }
  sh[li] = q;
  workgroupBarrier();
  reduce(li);
  if (li == 0u) {
    part[(b * p.C + c) * 2u] = mean;
    part[(b * p.C + c) * 2u + 1u] = sh[0];
  }
}
`;

export const FIELD_PARAMS = ["D", "H", "W", "n", "axis", "r", "k", "pad"] as const;
const FIELD_HEAD = `${LINEAR}
${struct("P", FIELD_PARAMS, new Set(["k"]))}
@group(0) @binding(0) var<storage, read_write> outb: array<f32>;
@group(0) @binding(1) var<uniform> p: P;
@group(0) @binding(2) var<storage, read> src: array<f32>;
`;

/** One separable replicate-padded filter pass of a 3-channel field (taps in `tp`). */
export const FILTER_SHADER = `${FIELD_HEAD}
@group(0) @binding(3) var<storage, read> tp: array<f32>;
@compute @workgroup_size(${WG})
fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let v = linearGroup(wid, nwg) * ${WG}u + li;
  if (v >= p.n) { return; }
  let x = v % p.W;
  let y = (v / p.W) % p.H;
  let z = v / (p.W * p.H);
  var pos: u32;
  var len: u32;
  var stride: u32;
  if (p.axis == 0u) {
    pos = z;
    len = p.D;
    stride = p.H * p.W;
  } else if (p.axis == 1u) {
    pos = y;
    len = p.H;
    stride = p.W;
  } else {
    pos = x;
    len = p.W;
    stride = 1u;
  }
  let base = v - pos * stride;
  var acc = vec3<f32>(0.0);
  for (var i = 0u; i <= 2u * p.r; i++) {
    let q = u32(clamp(i32(pos) + i32(i) - i32(p.r), 0, i32(len) - 1));
    let j = (base + q * stride) * 3u;
    acc += tp[i] * vec3<f32>(src[j], src[j + 1u], src[j + 2u]);
  }
  outb[v * 3u] = acc.x;
  outb[v * 3u + 1u] = acc.y;
  outb[v * 3u + 2u] = acc.z;
}
`;

/** Trilinear, border-clamped sample of the 3-channel field bound as `src`. */
const SAMPLE = `
fn sample3(D: u32, H: u32, W: u32, pd: f32, ph: f32, pw: f32) -> vec3<f32> {
  let d = clamp(pd, 0.0, f32(D - 1u));
  let h = clamp(ph, 0.0, f32(H - 1u));
  let w = clamp(pw, 0.0, f32(W - 1u));
  let z0 = u32(floor(d));
  let y0 = u32(floor(h));
  let x0 = u32(floor(w));
  let z1 = min(z0 + 1u, D - 1u);
  let y1 = min(y0 + 1u, H - 1u);
  let x1 = min(x0 + 1u, W - 1u);
  let tz = d - f32(z0);
  let ty = h - f32(y0);
  let tx = w - f32(x0);
  var r = vec3<f32>(0.0);
  for (var k = 0u; k < 8u; k++) {
    let zz = select(z0, z1, (k & 4u) != 0u);
    let yy = select(y0, y1, (k & 2u) != 0u);
    let xx = select(x0, x1, (k & 1u) != 0u);
    let wz = select(1.0 - tz, tz, (k & 4u) != 0u);
    let wy = select(1.0 - ty, ty, (k & 2u) != 0u);
    let wx = select(1.0 - tx, tx, (k & 1u) != 0u);
    let i = ((zz * H + yy) * W + xx) * 3u;
    r += (wz * wy * wx) * vec3<f32>(src[i], src[i + 1u], src[i + 2u]);
  }
  return r;
}
`;

/** Scaling and squaring: `k` (scale) used once for the first step when axis==1 (init pass). */
export const COMPOSE_SHADER = `${FIELD_HEAD}${SAMPLE}
@compute @workgroup_size(${WG})
fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let v = linearGroup(wid, nwg) * ${WG}u + li;
  if (v >= p.n) { return; }
  let i = v * 3u;
  if (p.axis == 1u) {
    outb[i] = src[i] * p.k;
    outb[i + 1u] = src[i + 1u] * p.k;
    outb[i + 2u] = src[i + 2u] * p.k;
    return;
  }
  let x = v % p.W;
  let y = (v / p.W) % p.H;
  let z = v / (p.W * p.H);
  let f = vec3<f32>(src[i], src[i + 1u], src[i + 2u]);
  let s = sample3(p.D, p.H, p.W, f32(z) + f.x, f32(y) + f.y, f32(x) + f.z);
  outb[i] = f.x + s.x;
  outb[i + 1u] = f.y + s.y;
  outb[i + 2u] = f.z + s.z;
}
`;

/** Sample a 3-channel field at n IJK points (src = field, pts in binding 3). */
export const SAMPLE_SHADER = `${FIELD_HEAD}${SAMPLE}
@group(0) @binding(3) var<storage, read> pts: array<f32>;
@compute @workgroup_size(${WG})
fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let v = linearGroup(wid, nwg) * ${WG}u + li;
  if (v >= p.n) { return; }
  let s = sample3(p.D, p.H, p.W, pts[v * 3u], pts[v * 3u + 1u], pts[v * 3u + 2u]);
  outb[v * 3u] = s.x;
  outb[v * 3u + 1u] = s.y;
  outb[v * 3u + 2u] = s.z;
}
`;

export const ARGMAX_PARAMS = ["nVox", "C", "pad0", "pad1"] as const;
/** Channel argmax (first maximum), 4 labels per u32 word. */
export const ARGMAX_SHADER = `${LINEAR}
${struct("P", ARGMAX_PARAMS, new Set())}
@group(0) @binding(0) var<storage, read_write> outb: array<u32>;
@group(0) @binding(1) var<uniform> p: P;
@group(0) @binding(2) var<storage, read> src: array<f32>;
@compute @workgroup_size(${WG})
fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let t = linearGroup(wid, nwg) * ${WG}u + li;
  if (t * 4u >= p.nVox) { return; }
  var word = 0u;
  for (var e = 0u; e < 4u; e++) {
    let v = t * 4u + e;
    if (v >= p.nVox) { break; }
    var best = 0u;
    var bv = src[v * p.C];
    for (var c = 1u; c < p.C; c++) {
      let x = src[v * p.C + c];
      if (x > bv) {
        bv = x;
        best = c;
      }
    }
    word |= best << (8u * e);
  }
  outb[t] = word;
}
`;

export const POOL_PARAMS = ["OD", "OH", "OW", "C", "n", "IH", "IW", "pad2"] as const;
/** 2×2×2 average pooling of a window holding input planes [2·oz0, 2·oz1). */
export const POOL_SHADER = `${LINEAR}
${struct("P", POOL_PARAMS, new Set())}
@group(0) @binding(0) var<storage, read_write> outb: array<f32>;
@group(0) @binding(1) var<uniform> p: P;
@group(0) @binding(2) var<storage, read> src: array<f32>;
@compute @workgroup_size(${WG})
fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let v = linearGroup(wid, nwg) * ${WG}u + li;
  if (v >= p.n) { return; }
  let x = v % p.OW;
  let y = (v / p.OW) % p.OH;
  let z = v / (p.OW * p.OH);
  // input rows/columns (odd sizes drop the last one, like PyTorch)
  let H = p.IH;
  let W = p.IW;
  for (var c = 0u; c < p.C; c++) {
    var a = 0.0;
    for (var k = 0u; k < 8u; k++) {
      let zz = 2u * z + (k >> 2u);
      let yy = 2u * y + ((k >> 1u) & 1u);
      let xx = 2u * x + (k & 1u);
      a += src[((zz * H + yy) * W + xx) * p.C + c];
    }
    outb[v * p.C + c] = a / 8.0;
  }
}
`;
