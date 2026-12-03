/**
 * Mesh operations used by SimCortex InitSurf and export, with the reference
 * semantics:
 *   - laplacianSmooth: simcortex initsurf `laplacian_smooth` (edge weights =
 *     number of faces using the edge, float32 accumulation in column order);
 *   - applyAffine: nibabel `apply_affine` (float64);
 *   - repairOrientation: trimesh `fix_winding` + `fix_inversion` (single body).
 */
import type { Mesh } from "./mc";

const f32 = Math.fround;

/** One uniform Laplacian step with λ (the reference uses λ = 1). Vertices treated as float32. */
export function laplacianSmooth(mesh: Mesh, lambda = 1.0): Mesh {
  if (!(lambda >= 0 && lambda <= 1)) throw new Error(`lambd must be in [0, 1], got ${lambda}`);
  const V = mesh.verts.length / 3;
  const F = mesh.faces;
  // CSR of the coalesced (row, col) → count matrix, columns ascending per row.
  const deg = new Int32Array(V);
  for (let k = 0; k < F.length; k += 3)
    for (const [a, b] of [[0, 1], [1, 2], [2, 0]] as const) {
      deg[F[k + a]]++;
      deg[F[k + b]]++;
    }
  const start = new Int32Array(V + 1);
  for (let i = 0; i < V; i++) start[i + 1] = start[i] + deg[i];
  const cols = new Int32Array(start[V]);
  const fill = start.slice(0, V);
  for (let k = 0; k < F.length; k += 3)
    for (const [a, b] of [[0, 1], [1, 2], [2, 0]] as const) {
      const u = F[k + a], v = F[k + b];
      cols[fill[u]++] = v;
      cols[fill[v]++] = u;
    }
  const out = new Float64Array(mesh.verts.length);
  const src = mesh.verts;
  for (let i = 0; i < V; i++) {
    const seg = cols.subarray(start[i], start[i + 1]).sort();
    let ax = 0, ay = 0, az = 0, d = 0;
    for (let s = 0; s < seg.length; ) {
      const j = seg[s];
      let c = 0;
      while (s < seg.length && seg[s] === j) {
        c++;
        s++;
      }
      d = f32(d + c);
      ax = f32(ax + f32(c * f32(src[3 * j])));
      ay = f32(ay + f32(c * f32(src[3 * j + 1])));
      az = f32(az + f32(c * f32(src[3 * j + 2])));
    }
    d = Math.max(d, 1);
    const bx = f32(ax / d), by = f32(ay / d), bz = f32(az / d);
    const k = f32(1 - lambda);
    out[3 * i] = f32(f32(k * f32(src[3 * i])) + f32(lambda * bx));
    out[3 * i + 1] = f32(f32(k * f32(src[3 * i + 1])) + f32(lambda * by));
    out[3 * i + 2] = f32(f32(k * f32(src[3 * i + 2])) + f32(lambda * bz));
  }
  return { verts: out, faces: mesh.faces };
}

/** Row-major 4×4 affine applied to N×3 points (nibabel apply_affine, float64). */
export function applyAffine(verts: Float64Array, A: ArrayLike<number>): Float64Array {
  const out = new Float64Array(verts.length);
  for (let i = 0; i < verts.length; i += 3) {
    const x = verts[i], y = verts[i + 1], z = verts[i + 2];
    for (let r = 0; r < 3; r++) out[i + r] = x * A[4 * r] + y * A[4 * r + 1] + z * A[4 * r + 2] + A[4 * r + 3];
  }
  return out;
}

/** trimesh signed volume (divergence theorem over the triangles). */
export function signedVolume(mesh: Mesh): number {
  const v = mesh.verts, f = mesh.faces;
  let s = 0;
  for (let k = 0; k < f.length; k += 3) {
    const a = 3 * f[k], b = 3 * f[k + 1], c = 3 * f[k + 2];
    const e1y = v[b + 1] - v[a + 1], e1z = v[b + 2] - v[a + 2];
    const e2y = v[c + 1] - v[a + 1], e2z = v[c + 2] - v[a + 2];
    const cx = e1y * e2z - e1z * e2y;
    s += cx * (v[a] + v[b] + v[c]);
  }
  return s / 6;
}

/** Undirected-edge key helpers over 32-bit vertex ids. */
function edgeKey(a: number, b: number): number {
  return a < b ? a * 4294967296 + b : b * 4294967296 + a;
}

/**
 * trimesh is_winding_consistent: every edge shared by exactly two faces is
 * used in opposite directions.
 */
export function isWindingConsistent(faces: Int32Array): boolean {
  const seen = new Map<number, number>(); // key → first directed edge (a·2^32+b) or -1 if >2
  const count = new Map<number, number>();
  const bad = new Set<number>();
  for (let k = 0; k < faces.length; k += 3)
    for (let e = 0; e < 3; e++) {
      const a = faces[k + e], b = faces[k + ((e + 1) % 3)];
      const key = edgeKey(a, b);
      const c = (count.get(key) ?? 0) + 1;
      count.set(key, c);
      if (c === 1) seen.set(key, a);
      else if (c === 2 && seen.get(key) === a) bad.add(key);
    }
  for (const key of bad) if (count.get(key) === 2) return false;
  return true;
}

/**
 * trimesh fix_winding (BFS over faces sharing a manifold edge, aligning each
 * face to its parent) followed by fix_inversion(multibody=False): invert all
 * faces if the signed volume is negative. Returns the number of faces the
 * winding pass flipped (0 for consistent meshes, the usual case).
 */
export function repairOrientation(mesh: Mesh): { mesh: Mesh; flipped: number; inverted: boolean } {
  let faces = mesh.faces;
  let flipped = 0;
  if (!isWindingConsistent(faces)) {
    faces = faces.slice();
    const F = faces.length / 3;
    const edgeFaces = new Map<number, number[]>();
    for (let f = 0; f < F; f++)
      for (let e = 0; e < 3; e++) {
        const key = edgeKey(faces[3 * f + e], faces[3 * f + ((e + 1) % 3)]);
        const l = edgeFaces.get(key);
        if (l) l.push(f);
        else edgeFaces.set(key, [f]);
      }
    const adj: number[][] = Array.from({ length: F }, () => []);
    for (const l of edgeFaces.values()) if (l.length === 2) adj[l[0]].push(l[1]), adj[l[1]].push(l[0]);
    const visited = new Uint8Array(F);
    for (let s = 0; s < F; s++) {
      if (visited[s] || adj[s].length === 0) continue;
      visited[s] = 1;
      const queue = [s];
      for (let q = 0; q < queue.length; q++) {
        const u = queue[q];
        for (const w of adj[u]) {
          if (visited[w]) continue;
          visited[w] = 1;
          queue.push(w);
          // shared edge: the same directed edge in both faces means inconsistent winding
          let same = false;
          for (let e = 0; e < 3 && !same; e++) {
            const a = faces[3 * u + e], b = faces[3 * u + ((e + 1) % 3)];
            for (let g = 0; g < 3; g++) if (faces[3 * w + g] === a && faces[3 * w + ((g + 1) % 3)] === b) same = true;
          }
          if (same) {
            const t = faces[3 * w];
            faces[3 * w] = faces[3 * w + 2];
            faces[3 * w + 2] = t;
            flipped++;
          }
        }
      }
    }
  }
  let out: Mesh = { verts: mesh.verts, faces };
  const inverted = signedVolume(out) < 0;
  if (inverted) {
    const g = new Int32Array(faces.length);
    for (let k = 0; k < faces.length; k += 3) {
      g[k] = faces[k + 2];
      g[k + 1] = faces[k + 1];
      g[k + 2] = faces[k];
    }
    out = { verts: mesh.verts, faces: g };
  }
  return { mesh: out, flipped, inverted };
}
