
// mz3 is the only mesh format the niimath WebAssembly build can read and write (its STL and GIfTI
// writers are behind HAVE_FORMATS, which that build omits), so it is how simplified and smoothed
// geometry travels to and from niimath. STL is what slicers and 3D printers take.
const MZ3_SIGNATURE = 23117;

// `colors`, when given, is one RGBA byte quadruple per vertex (mz3 attribute 4).
export function writeMz3(vertices, faces, colors = null) {
  if (colors && colors.length !== (vertices.length / 3) * 4) throw new Error('mz3 colours need four bytes per vertex.');
  const colorBytes = colors ? colors.length : 0;
  const buffer = new ArrayBuffer(16 + faces.length * 4 + vertices.length * 4 + colorBytes);
  const view = new DataView(buffer);
  view.setUint16(0, MZ3_SIGNATURE, true);
  view.setUint16(2, colors ? 7 : 3, true); // faces and vertices, then colours when given
  view.setUint32(4, faces.length / 3, true);
  view.setUint32(8, vertices.length / 3, true);
  view.setUint32(12, 0, true);
  let offset = 16;
  for (const value of faces) {
    view.setInt32(offset, value, true);
    offset += 4;
  }
  for (const value of vertices) {
    view.setFloat32(offset, value, true);
    offset += 4;
  }
  if (colors) new Uint8Array(buffer, offset, colorBytes).set(colors);
  return buffer;
}

// A scalar-only mz3 (attribute 8): one float per vertex and no geometry, which NiiVue
// loads as a layer on a mesh with that many vertices (addMeshLayer).
export function writeMz3Scalars(values) {
  const buffer = new ArrayBuffer(16 + values.length * 4);
  const view = new DataView(buffer);
  view.setUint16(0, MZ3_SIGNATURE, true);
  view.setUint16(2, 8, true);
  view.setUint32(4, 0, true);
  view.setUint32(8, values.length, true);
  view.setUint32(12, 0, true);
  values.forEach((value, index) => view.setFloat32(16 + index * 4, value, true));
  return buffer;
}

// A FreeSurfer curvature file (new format: 0xFFFFFF, then big-endian vertex count,
// face count, values per vertex and one float per vertex).
export function readFreeSurferCurv(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  if (input.byteLength < 15 || input[0] !== 0xff || input[1] !== 0xff || input[2] !== 0xff) throw new Error('Not a FreeSurfer curvature file.');
  const count = view.getInt32(3, false);
  if (view.getInt32(11, false) !== 1) throw new Error('The curvature file has more than one value per vertex.');
  if (input.byteLength < 15 + count * 4) throw new Error('Truncated curvature file.');
  const values = new Float32Array(count);
  for (let index = 0; index < count; index++) values[index] = view.getFloat32(15 + index * 4, false);
  return values;
}

async function gunzipBytes(input) {
  const reader = new Blob([input]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    const msg = String(error?.message ?? error ?? '');
    if (/trailing|junk found after/i.test(msg) || error?.code === 'ERR_TRAILING_JUNK_AFTER_STREAM_END') {
      throw new Error('This gzip file has multiple compressed members (such as bgzip) or trailing padding, which the browser gzip decoder does not support; re-compress it as a single standard .gz file.');
    }
    if (/truncat|unexpected end|eof|buf_error/i.test(msg) || error?.code === 'Z_BUF_ERROR') {
      throw new Error('Compressed input was truncated.');
    }
    throw new Error('This compressed file is damaged or incomplete.');
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readMz3(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const raw = input[0] === 0x1f && input[1] === 0x8b // niimath gzips the mz3 it writes
    ? await gunzipBytes(input)
    : input;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw.byteLength < 16 || view.getUint16(0, true) !== MZ3_SIGNATURE) throw new Error('Not an mz3 mesh.');
  if ((view.getUint16(2, true) & 3) !== 3) throw new Error('The mz3 mesh has no faces or vertices.');
  const faceBytes = view.getUint32(4, true) * 12;
  const vertexBytes = view.getUint32(8, true) * 12;
  const start = 16 + view.getUint32(12, true);
  if (raw.byteLength < start + faceBytes + vertexBytes) throw new Error('Truncated mz3 mesh.');
  // slice() copies into fresh buffers, so the typed-array views are aligned whatever NSKIP was.
  const faces = raw.slice(start, start + faceBytes);
  const vertices = raw.slice(start + faceBytes, start + faceBytes + vertexBytes);
  return { vertices: new Float32Array(vertices.buffer), faces: new Int32Array(faces.buffer) };
}

export function writeStl(vertices, faces) {
  const triangles = faces.length / 3;
  const buffer = new ArrayBuffer(84 + triangles * 50);
  const view = new DataView(buffer);
  view.setUint32(80, triangles, true); // the 80-byte header stays zeroed: "solid" there reads as ASCII STL
  let offset = 84;
  for (let i = 0; i < faces.length; i += 3) {
    const [a, b, c] = [faces[i] * 3, faces[i + 1] * 3, faces[i + 2] * 3];
    const [ux, uy, uz] = [vertices[b] - vertices[a], vertices[b + 1] - vertices[a + 1], vertices[b + 2] - vertices[a + 2]];
    const [vx, vy, vz] = [vertices[c] - vertices[a], vertices[c + 1] - vertices[a + 1], vertices[c + 2] - vertices[a + 2]];
    const normal = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const length = Math.hypot(...normal) || 1; // a degenerate triangle keeps a zero normal
    for (const value of [...normal.map((n) => n / length),
      vertices[a], vertices[a + 1], vertices[a + 2],
      vertices[b], vertices[b + 1], vertices[b + 2],
      vertices[c], vertices[c + 1], vertices[c + 2]]) {
      view.setFloat32(offset, value, true);
      offset += 4;
    }
    offset += 2; // attribute byte count
  }
  return buffer;
}
