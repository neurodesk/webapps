/**
 * Writers for pipeline outputs: NIfTI-1 (sform = qform = the given RAS affine,
 * code 1, as SimCortex's save_nifti) and binary little-endian PLY meshes.
 * Input volumes are C-ordered (i, j, k); NIfTI stores i fastest.
 */
import type { Mat4 } from "./volume";

function affineToQuaternion(A: Mat4): { b: number; c: number; d: number; qfac: number; pix: [number, number, number] } {
  // nifti_mat44_to_quatern (orthonormal columns assumed)
  const pix: [number, number, number] = [0, 1, 2].map((c) => Math.hypot(A[c], A[4 + c], A[8 + c])) as [number, number, number];
  const R = [0, 1, 2].map((r) => [0, 1, 2].map((c) => A[4 * r + c] / pix[c]));
  let det = R[0][0] * (R[1][1] * R[2][2] - R[1][2] * R[2][1]) - R[0][1] * (R[1][0] * R[2][2] - R[1][2] * R[2][0]) + R[0][2] * (R[1][0] * R[2][1] - R[1][1] * R[2][0]);
  let qfac = 1;
  if (det < 0) {
    qfac = -1;
    for (let r = 0; r < 3; r++) R[r][2] = -R[r][2];
    det = -det;
  }
  let a = R[0][0] + R[1][1] + R[2][2] + 1;
  let b: number, c: number, d: number;
  if (a > 0.5) {
    a = 0.5 * Math.sqrt(a);
    b = (0.25 * (R[2][1] - R[1][2])) / a;
    c = (0.25 * (R[0][2] - R[2][0])) / a;
    d = (0.25 * (R[1][0] - R[0][1])) / a;
  } else {
    const xd = 1 + R[0][0] - (R[1][1] + R[2][2]), yd = 1 + R[1][1] - (R[0][0] + R[2][2]), zd = 1 + R[2][2] - (R[0][0] + R[1][1]);
    if (xd > 1) {
      b = 0.5 * Math.sqrt(xd);
      c = (0.25 * (R[0][1] + R[1][0])) / b;
      d = (0.25 * (R[0][2] + R[2][0])) / b;
      a = (0.25 * (R[2][1] - R[1][2])) / b;
    } else if (yd > 1) {
      c = 0.5 * Math.sqrt(yd);
      b = (0.25 * (R[0][1] + R[1][0])) / c;
      d = (0.25 * (R[1][2] + R[2][1])) / c;
      a = (0.25 * (R[0][2] - R[2][0])) / c;
    } else {
      d = 0.5 * Math.sqrt(zd);
      b = (0.25 * (R[0][2] + R[2][0])) / d;
      c = (0.25 * (R[1][2] + R[2][1])) / d;
      a = (0.25 * (R[1][0] - R[0][1])) / d;
    }
    if (a < 0) (b = -b), (c = -c), (d = -d);
  }
  return { b, c, d, qfac, pix };
}

export function writeNifti(
  data: Float32Array | Uint8Array,
  dims: [number, number, number],
  affine: Mat4,
  description = "SimCortex (browser)",
  coordCode = 1,
): Uint8Array {
  const isU8 = data instanceof Uint8Array;
  const bpv = isU8 ? 1 : 4;
  const n = dims[0] * dims[1] * dims[2];
  const out = new Uint8Array(352 + n * bpv);
  const dv = new DataView(out.buffer);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  for (let i = 0; i < 3; i++) dv.setInt16(42 + 2 * i, dims[i], true);
  for (let i = 3; i < 7; i++) dv.setInt16(42 + 2 * i, 1, true);
  dv.setInt16(70, isU8 ? 2 : 16, true);
  dv.setInt16(72, bpv * 8, true);
  const q = affineToQuaternion(affine);
  dv.setFloat32(76, q.qfac, true);
  for (let i = 0; i < 3; i++) dv.setFloat32(80 + 4 * i, q.pix[i], true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setUint8(123, 10); // xyzt_units: mm, s
  const desc = new TextEncoder().encode(description.slice(0, 79));
  out.set(desc, 148);
  dv.setInt16(252, coordCode, true);
  dv.setInt16(254, coordCode, true);
  dv.setFloat32(256, q.b, true);
  dv.setFloat32(260, q.c, true);
  dv.setFloat32(264, q.d, true);
  dv.setFloat32(268, affine[3], true);
  dv.setFloat32(272, affine[7], true);
  dv.setFloat32(276, affine[11], true);
  for (let i = 0; i < 12; i++) dv.setFloat32(280 + 4 * i, affine[i], true);
  out.set(new TextEncoder().encode("n+1\0"), 344);
  let o = 352;
  const [ni, nj, nk] = dims;
  for (let k = 0; k < nk; k++)
    for (let j = 0; j < nj; j++)
      for (let i = 0; i < ni; i++) {
        const v = data[(i * nj + j) * nk + k];
        if (isU8) out[o++] = v;
        else {
          dv.setFloat32(o, v, true);
          o += 4;
        }
      }
  return out;
}

export async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Binary little-endian PLY (float32 vertices, int32 triangle indices). */
export function writePly(verts: ArrayLike<number>, faces: Int32Array): Uint8Array {
  const nv = verts.length / 3, nf = faces.length / 3;
  const header = new TextEncoder().encode(
    `ply\nformat binary_little_endian 1.0\ncomment SimCortex (browser)\nelement vertex ${nv}\nproperty float x\nproperty float y\nproperty float z\nelement face ${nf}\nproperty list uchar int vertex_indices\nend_header\n`,
  );
  const out = new Uint8Array(header.length + nv * 12 + nf * 13);
  out.set(header);
  const dv = new DataView(out.buffer);
  let o = header.length;
  for (let i = 0; i < verts.length; i++, o += 4) dv.setFloat32(o, verts[i], true);
  for (let f = 0; f < nf; f++) {
    dv.setUint8(o++, 3);
    for (let c = 0; c < 3; c++, o += 4) dv.setInt32(o, faces[3 * f + c], true);
  }
  return out;
}
