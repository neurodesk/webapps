/** Largest face-connected component of a mesh (the optional post-processed white surfaces). */
export function largestComponent(verts: Float32Array, faces: Int32Array): { verts: Float32Array; faces: Int32Array; removedVertices: number; removedFaces: number } {
  const nv = verts.length / 3;
  const parent = new Int32Array(nv).map((_, i) => i);
  const find = (a: number): number => {
    while (parent[a] !== a) a = parent[a] = parent[parent[a]];
    return a;
  };
  for (let f = 0; f < faces.length; f += 3) {
    const a = find(faces[f]), b = find(faces[f + 1]), c = find(faces[f + 2]);
    parent[b] = a;
    parent[find(c)] = a;
  }
  const count = new Map<number, number>();
  for (let f = 0; f < faces.length; f += 3) {
    const r = find(faces[f]);
    count.set(r, (count.get(r) ?? 0) + 1);
  }
  let best = -1, bestN = -1;
  for (const [r, n] of count) if (n > bestN) (best = r), (bestN = n);
  const map = new Int32Array(nv).fill(-1);
  const keptV: number[] = [];
  const keptF: number[] = [];
  for (let f = 0; f < faces.length; f += 3) {
    if (find(faces[f]) !== best) continue;
    for (let c = 0; c < 3; c++) {
      const v = faces[f + c];
      if (map[v] < 0) {
        map[v] = keptV.length / 3;
        keptV.push(verts[3 * v], verts[3 * v + 1], verts[3 * v + 2]);
      }
      keptF.push(map[v]);
    }
  }
  return { verts: Float32Array.from(keptV), faces: Int32Array.from(keptF), removedVertices: nv - keptV.length / 3, removedFaces: faces.length / 3 - keptF.length / 3 };
}
