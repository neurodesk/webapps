/**
 * Mesh–mesh collision (does any triangle of A intersect any triangle of B?),
 * the question SimCortex asks through trimesh's FCL CollisionManager.
 * Candidate pairs come from an AABB tree over each mesh; each pair is decided
 * by FCL's triangle test (Intersect::intersect_Triangle): a separating-axis
 * test over the two normals, the nine edge–edge cross products and the six
 * in-plane edge normals, touching counting as intersection, in float64.
 */
import type { Mesh } from "./mc";

interface Tree {
  /** Node boxes: minx, miny, minz, maxx, maxy, maxz. */
  box: Float64Array;
  /** Children (internal) or −(first triangle slot + 1) (leaf). */
  left: Int32Array;
  right: Int32Array;
  /** Leaf ranges into `order`. */
  count: Int32Array;
  order: Int32Array;
  tri: Float64Array; // per triangle: 9 coordinates
}

const LEAF = 4;

export function buildTree(mesh: Mesh): Tree {
  const nT = mesh.faces.length / 3;
  const v = mesh.verts, f = mesh.faces;
  const tri = new Float64Array(nT * 9);
  const cen = new Float64Array(nT * 3);
  const tb = new Float64Array(nT * 6);
  for (let t = 0; t < nT; t++) {
    for (let c = 0; c < 3; c++) {
      const p = 3 * f[3 * t + c];
      tri[9 * t + 3 * c] = v[p];
      tri[9 * t + 3 * c + 1] = v[p + 1];
      tri[9 * t + 3 * c + 2] = v[p + 2];
    }
    for (let a = 0; a < 3; a++) {
      const x0 = tri[9 * t + a], x1 = tri[9 * t + 3 + a], x2 = tri[9 * t + 6 + a];
      tb[6 * t + a] = Math.min(x0, x1, x2);
      tb[6 * t + 3 + a] = Math.max(x0, x1, x2);
      cen[3 * t + a] = (x0 + x1 + x2) / 3;
    }
  }
  const order = new Int32Array(nT).map((_, i) => i);
  const maxNodes = 2 * nT + 1; // worst case with unbalanced splits
  const box = new Float64Array(maxNodes * 6);
  const left = new Int32Array(maxNodes);
  const right = new Int32Array(maxNodes);
  const count = new Int32Array(maxNodes);
  let nodes = 0;
  const build = (lo: number, hi: number): number => {
    const id = nodes++;
    let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
    const cmin = [Infinity, Infinity, Infinity], cmax = [-Infinity, -Infinity, -Infinity];
    for (let k = lo; k < hi; k++) {
      const t = order[k];
      mnx = Math.min(mnx, tb[6 * t]);
      mny = Math.min(mny, tb[6 * t + 1]);
      mnz = Math.min(mnz, tb[6 * t + 2]);
      mxx = Math.max(mxx, tb[6 * t + 3]);
      mxy = Math.max(mxy, tb[6 * t + 4]);
      mxz = Math.max(mxz, tb[6 * t + 5]);
      for (let a = 0; a < 3; a++) {
        cmin[a] = Math.min(cmin[a], cen[3 * t + a]);
        cmax[a] = Math.max(cmax[a], cen[3 * t + a]);
      }
    }
    box.set([mnx, mny, mnz, mxx, mxy, mxz], 6 * id);
    if (hi - lo <= LEAF) {
      left[id] = -(lo + 1);
      count[id] = hi - lo;
      return id;
    }
    let axis = 0;
    for (let a = 1; a < 3; a++) if (cmax[a] - cmin[a] > cmax[axis] - cmin[axis]) axis = a;
    const mid = (cmin[axis] + cmax[axis]) / 2;
    let i = lo, j = hi - 1;
    while (i <= j) {
      if (cen[3 * order[i] + axis] < mid) i++;
      else {
        const t = order[i];
        order[i] = order[j];
        order[j] = t;
        j--;
      }
    }
    let m = i;
    if (m === lo || m === hi) m = (lo + hi) >> 1; // all centres equal along the axis
    left[id] = build(lo, m);
    right[id] = build(m, hi);
    return id;
  };
  if (nT > 0) build(0, nT);
  return { box, left, right, count, order, tri };
}

function overlap(a: Float64Array, i: number, b: Float64Array, j: number): boolean {
  return !(a[6 * i] > b[6 * j + 3] || b[6 * j] > a[6 * i + 3] || a[6 * i + 1] > b[6 * j + 4] || b[6 * j + 1] > a[6 * i + 4] || a[6 * i + 2] > b[6 * j + 5] || b[6 * j + 2] > a[6 * i + 5]);
}

// Scratch vectors for the triangle test.
const P = new Float64Array(9);
const Q = new Float64Array(9);

function project6(ax: number, ay: number, az: number): boolean {
  const p1 = ax * P[0] + ay * P[1] + az * P[2];
  const p2 = ax * P[3] + ay * P[4] + az * P[5];
  const p3 = ax * P[6] + ay * P[7] + az * P[8];
  const q1 = ax * Q[0] + ay * Q[1] + az * Q[2];
  const q2 = ax * Q[3] + ay * Q[4] + az * Q[5];
  const q3 = ax * Q[6] + ay * Q[7] + az * Q[8];
  const mx1 = Math.max(p1, p2, p3), mn1 = Math.min(p1, p2, p3);
  const mx2 = Math.max(q1, q2, q3), mn2 = Math.min(q1, q2, q3);
  return !(mn1 > mx2 || mn2 > mx1);
}

/** FCL Intersect::intersect_Triangle (boolean form). */
export function trianglesIntersect(a: ArrayLike<number>, ai: number, b: ArrayLike<number>, bi: number): boolean {
  // coordinates relative to P1, as FCL does
  const ox = a[ai], oy = a[ai + 1], oz = a[ai + 2];
  for (let k = 0; k < 9; k += 3) {
    P[k] = a[ai + k] - ox;
    P[k + 1] = a[ai + k + 1] - oy;
    P[k + 2] = a[ai + k + 2] - oz;
    Q[k] = b[bi + k] - ox;
    Q[k + 1] = b[bi + k + 1] - oy;
    Q[k + 2] = b[bi + k + 2] - oz;
  }
  const e = [P[3] - P[0], P[4] - P[1], P[5] - P[2], P[6] - P[3], P[7] - P[4], P[8] - P[5], P[0] - P[6], P[1] - P[7], P[2] - P[8]];
  const f = [Q[3] - Q[0], Q[4] - Q[1], Q[5] - Q[2], Q[6] - Q[3], Q[7] - Q[4], Q[8] - Q[5], Q[0] - Q[6], Q[1] - Q[7], Q[2] - Q[8]];
  const cross = (u: number[], i: number, w: number[], j: number): [number, number, number] => [
    u[i + 1] * w[j + 2] - u[i + 2] * w[j + 1],
    u[i + 2] * w[j] - u[i] * w[j + 2],
    u[i] * w[j + 1] - u[i + 1] * w[j],
  ];
  const n1 = cross(e, 0, e, 3);
  if (!project6(n1[0], n1[1], n1[2])) return false;
  const m1 = cross(f, 0, f, 3);
  if (!project6(m1[0], m1[1], m1[2])) return false;
  for (let i = 0; i < 9; i += 3)
    for (let j = 0; j < 9; j += 3) {
      const c = cross(e, i, f, j);
      if (!project6(c[0], c[1], c[2])) return false;
    }
  const nn = [n1[0], n1[1], n1[2]];
  for (let i = 0; i < 9; i += 3) {
    const g = cross(e, i, nn, 0);
    if (!project6(g[0], g[1], g[2])) return false;
  }
  const mm = [m1[0], m1[1], m1[2]];
  for (let j = 0; j < 9; j += 3) {
    const h = cross(f, j, mm, 0);
    if (!project6(h[0], h[1], h[2])) return false;
  }
  return true;
}

/** True when any triangle of A touches or crosses any triangle of B. */
export function meshesCollide(a: Mesh | Tree, b: Mesh | Tree): boolean {
  const A = "box" in a ? a : buildTree(a);
  const B = "box" in b ? b : buildTree(b);
  if (A.order.length === 0 || B.order.length === 0) return false;
  const stack: number[] = [0, 0];
  while (stack.length) {
    const j = stack.pop()!;
    const i = stack.pop()!;
    if (!overlap(A.box, i, B.box, j)) continue;
    const la = A.left[i] < 0, lb = B.left[j] < 0;
    if (la && lb) {
      const sa = -A.left[i] - 1, sb = -B.left[j] - 1;
      for (let x = sa; x < sa + A.count[i]; x++)
        for (let y = sb; y < sb + B.count[j]; y++) if (trianglesIntersect(A.tri, 9 * A.order[x], B.tri, 9 * B.order[y])) return true;
      continue;
    }
    // descend the larger (or only internal) node
    const volA = (A.box[6 * i + 3] - A.box[6 * i]) * (A.box[6 * i + 4] - A.box[6 * i + 1]) * (A.box[6 * i + 5] - A.box[6 * i + 2]);
    const volB = (B.box[6 * j + 3] - B.box[6 * j]) * (B.box[6 * j + 4] - B.box[6 * j + 1]) * (B.box[6 * j + 5] - B.box[6 * j + 2]);
    if (lb || (!la && volA >= volB)) stack.push(A.left[i], j, A.right[i], j);
    else stack.push(i, B.left[j], i, B.right[j]);
  }
  return false;
}

export type CollisionTree = Tree;
