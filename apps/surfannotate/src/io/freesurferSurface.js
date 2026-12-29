// FreeSurfer binary triangle surface reader.
//
// NiiVue's NVMeshLoaders.readFreeSurfer reads the optional volume-geometry
// footer unconditionally after the face block without checking remaining byte
// length, so surfaces written without a footer (e.g. by nibabel or MNE-Python)
// throw "Offset is outside the bounds of the DataView". Reading the triangle
// geometry here guards the footer read while applying the exact same `cras`
// shift as NiiVue when a footer is present (see io/geometryOffset.js).

const TRIANGLE_MAGIC = [0xff, 0xff, 0xfe];

/**
 * True when `buffer` starts with FreeSurfer's 3-byte TRIANGLE_FILE magic.
 *
 * @param {ArrayBuffer|Uint8Array|null} buffer
 * @returns {boolean}
 */
export function isFreeSurferTriangle(buffer) {
  if (!buffer) return false;
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length < TRIANGLE_MAGIC.length) return false;
  return bytes[0] === TRIANGLE_MAGIC[0]
    && bytes[1] === TRIANGLE_MAGIC[1]
    && bytes[2] === TRIANGLE_MAGIC[2];
}

/**
 * Parse a FreeSurfer binary triangle surface, with or without the optional
 * volume-geometry footer.
 *
 * @param {ArrayBuffer} buffer
 * @returns {{positions: Float32Array, indices: Uint32Array}}
 */
export function readFreeSurferSurface(buffer) {
  if (!isFreeSurferTriangle(buffer)) {
    throw new Error('not a FreeSurfer binary triangle surface');
  }
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = bytes.byteLength;

  // Creator comment ends with a newline (and conventionally a second newline).
  let offset = 3;
  while (offset < length && bytes[offset] !== 0x0a) {
    offset++;
  }
  if (offset >= length) {
    throw new Error('FreeSurfer surface header is truncated');
  }
  offset++;
  if (offset < length && bytes[offset] === 0x0a) {
    offset++;
  }

  if (offset + 8 > length) {
    throw new Error('FreeSurfer surface header is missing vertex and face counts');
  }
  const vertexCount = view.getUint32(offset, false);
  offset += 4;
  const faceCount = view.getUint32(offset, false);
  offset += 4;

  if (vertexCount < 3 || faceCount < 1) {
    throw new Error('Mesh should have at least one triangle and three vertices');
  }
  const coordCount = vertexCount * 3;
  const indexCount = faceCount * 3;
  const bodyBytes = (coordCount + indexCount) * 4;
  if (offset + bodyBytes > length) {
    throw new Error('FreeSurfer surface file is shorter than its vertex and face counts');
  }

  const positions = new Float32Array(coordCount);
  for (let i = 0; i < coordCount; i++) {
    positions[i] = view.getFloat32(offset, false);
    offset += 4;
  }

  const indices = new Uint32Array(indexCount);
  for (let i = 0; i < indexCount; i++) {
    indices[i] = view.getUint32(offset, false);
    offset += 4;
  }

  // The volume-geometry footer is optional (FreeSurfer, NiBabel, MNE).
  if (offset + 4 <= length) {
    const head0 = view.getUint32(offset, false);
    offset += 4;
    let isHeadOk = head0 === 20;
    if (!isHeadOk && offset + 8 <= length) {
      const head1 = view.getUint32(offset, false);
      offset += 4;
      const head2 = view.getUint32(offset, false);
      offset += 4;
      isHeadOk = head0 === 2 && head1 === 0 && head2 === 20;
    }
    if (isHeadOk && offset < length) {
      const footer = new TextDecoder('utf-8', { fatal: false })
        .decode(bytes.subarray(offset))
        .trim();
      for (const line of footer.split('\n')) {
        if (!line.trimStart().startsWith('cras')) continue;
        const value = line.split('=')[1];
        if (!value) continue;
        const parts = value.trim().split(/\s+/).map(Number);
        if (parts.length >= 3 && parts.every(Number.isFinite)) {
          for (let v = 0; v < vertexCount; v++) {
            const base = v * 3;
            positions[base] += parts[0];
            positions[base + 1] += parts[1];
            positions[base + 2] += parts[2];
          }
        }
      }
    }
  }

  return { positions, indices };
}
