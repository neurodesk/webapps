// The simulated histo2mri result of the reference compute server: a synthetic version-5
// transform grid that matches the registration MRI, written as a real .npz (a stored ZIP of .npy
// members with CRC-32), and the placeholder prepared MRI of `--preprocess-mri` / `preprocess-mri`. Specified in docs/architecture/remote-compute-protocol.md, "The simulated
// histo2mri tool"; exes/compute-server/src/tools/histo2mri/grid.rs writes the same grid.
import { crc32, gzipSync } from 'node:zlib';
import { HISTO2MRI_VERSION } from '../apps/histo2mri/src/remote-spec.js';
import { mriViewGeometry } from '../apps/histo2mri/src/section-geometry.js';
import { NIFTI_HEADER_BYTES, decompressIfNeeded, isGzip, readVolume } from './nifti-fixture.mjs';

export const CANVAS_WIDTH = 48;

// A single grey pixel for each simulated QC download, as in the Rust simulator.
export const QC_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGOoBwAAgQCA05RTSgAAAABJRU5ErkJggg==', 'base64');

/**
 * Rows of the voxel-to-RAS matrix of a NIfTI-1 header (linear part only): the sform when
 * sform_code > 0, else the qform when qform_code > 0, else diag(pixdim).
 * @param {Uint8Array} bytes NIfTI-1 file or header, gzipped or not.
 */
export function niftiLinearAffine(bytes) {
  const header = decompressIfNeeded(bytes);
  const little = header.readInt32LE(0) === 348;
  const i16 = (offset) => (little ? header.readInt16LE(offset) : header.readInt16BE(offset));
  const f32 = (offset) => (little ? header.readFloatLE(offset) : header.readFloatBE(offset));
  const dims = [1, 2, 3].map((index) => Math.max(1, i16(40 + index * 2)));
  const pixdim = [f32(80), f32(84), f32(88)];
  let rows;
  if (i16(254) > 0) {
    rows = [0, 1, 2].map((row) => [0, 1, 2].map((column) => f32(280 + row * 16 + column * 4)));
  } else if (i16(252) > 0) {
    const [b, c, d] = [f32(256), f32(260), f32(264)];
    const a = Math.sqrt(Math.max(0, 1 - (b * b + c * c + d * d)));
    const qfac = f32(76) < 0 ? -1 : 1;
    const rotation = [
      [a * a + b * b - c * c - d * d, 2 * (b * c - a * d), 2 * (b * d + a * c)],
      [2 * (b * c + a * d), a * a + c * c - b * b - d * d, 2 * (c * d - a * b)],
      [2 * (b * d - a * c), 2 * (c * d + a * b), a * a + d * d - c * c - b * b],
    ];
    const scale = [pixdim[0], pixdim[1], pixdim[2] * qfac];
    rows = rotation.map((row) => row.map((value, column) => value * scale[column]));
  } else {
    rows = [[pixdim[0], 0, 0], [0, pixdim[1], 0], [0, 0, pixdim[2]]];
  }
  return { affine: rows, dims };
}

/** (width, height) of the first image of a TIFF or BigTIFF, or null. */
export function tiffDimensions(bytes) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    if (buffer.length < 8) return null;
    const little = buffer[0] === 0x49;
    const big = buffer[2] === 0x2b || buffer[3] === 0x2b;
    const u16 = (offset) => (little ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset));
    const u32 = (offset) => (little ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset));
    const u64 = (offset) => Number(little ? buffer.readBigUInt64LE(offset) : buffer.readBigUInt64BE(offset));
    let offset;
    let count;
    let entry;
    if (big) {
      const ifd = u64(8);
      count = u64(ifd);
      offset = ifd + 8;
      entry = 20;
    } else {
      const ifd = u32(4);
      count = u16(ifd);
      offset = ifd + 2;
      entry = 12;
    }
    let width = null;
    let height = null;
    for (let n = 0; n < Math.min(count, 4096); n++, offset += entry) {
      const tag = u16(offset);
      if (tag !== 256 && tag !== 257) continue;
      const kind = u16(offset + 2);
      const value = offset + (big ? 12 : 8);
      const number = kind === 3 ? u16(value) : kind === 4 ? u32(value) : kind === 16 ? u64(value) : null;
      if (number === null) continue;
      if (tag === 256) width = number;
      else height = number;
    }
    return width > 0 && height > 0 ? [width, height] : null;
  } catch {
    return null;
  }
}

function npyHeader(descr, shape) {
  const shapeText = shape.length === 0 ? '()' : shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(', ')})`;
  let dict = `{'descr': '${descr}', 'fortran_order': False, 'shape': ${shapeText}, }`;
  dict += ' '.repeat((64 - ((10 + dict.length + 1) % 64)) % 64) + '\n';
  const header = Buffer.alloc(10);
  Buffer.from([0x93, ...Buffer.from('NUMPY'), 1, 0]).copy(header);
  header.writeUInt16LE(dict.length, 8);
  return Buffer.concat([header, Buffer.from(dict, 'latin1')]);
}

function npy(kind, data, shape = [data.length]) {
  if (kind === 'text') {
    const chars = [...data];
    const width = Math.max(1, chars.length);
    const body = Buffer.alloc(width * 4);
    chars.forEach((char, i) => body.writeUInt32LE(char.codePointAt(0), i * 4));
    return Buffer.concat([npyHeader(`<U${width}`, []), body]);
  }
  const bodies = {
    '<f4': () => Buffer.from(Float32Array.from(data).buffer),
    '<f8': () => Buffer.from(Float64Array.from(data).buffer),
    '<i8': () => Buffer.from(BigInt64Array.from(data, (value) => BigInt(value)).buffer),
    '<i4': () => Buffer.from(Int32Array.from(data).buffer),
    '|u1': () => Buffer.from(Uint8Array.from(data).buffer),
    '|b1': () => Buffer.from(Uint8Array.from(data, (value) => (value ? 1 : 0)).buffer),
  };
  return Buffer.concat([npyHeader(kind, shape), bodies[kind]()]);
}

/** A ZIP of stored members with CRC-32, as the Rust server writes it. */
function zip(members) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of members) {
    const nameBytes = Buffer.from(name);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(0x21, 8);
    fields.writeUInt32LE(crc32(content), 10);
    fields.writeUInt32LE(content.length, 14);
    fields.writeUInt32LE(content.length, 18);
    fields.writeUInt16LE(nameBytes.length, 22);
    const local = Buffer.alloc(4);
    local.writeUInt32LE(0x04034b50, 0);
    const central = Buffer.alloc(6);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    // Comment length, disk, internal and external attributes, then the local header offset.
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    locals.push(local, fields, nameBytes, content);
    centrals.push(central, fields, tail, nameBytes);
    offset += 30 + nameBytes.length + content.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/**
 * The placeholder outputs of a simulated MRI preparation, as the Rust simulator writes them:
 * the prepared T1w is the raw MRI (gzipped), the brain mask is a uint8 volume on the same grid
 * (1 where the raw MRI is nonzero) and the sidecar carries histo2mri's `Measurements` fields.
 * @param {Uint8Array} mri Raw MRI bytes, gzipped or not.
 * @param {string} mriFile Stored file name of the raw MRI.
 * @returns {{ t1w: Buffer, mask: Buffer, sidecar: Buffer }}
 */
export function simulatedPreparedMri(mri, mriFile = 'mri.nii.gz') {
  const t1w = isGzip(mri) ? Buffer.from(mri) : gzipSync(Buffer.from(mri));
  const { header: rawHeader, dims, data } = readVolume(mri);
  const header = Buffer.from(rawHeader);
  header.writeInt16LE(2, 70);
  header.writeInt16LE(8, 72);
  header.writeFloatLE(NIFTI_HEADER_BYTES, 108);
  header.writeFloatLE(1, 112);
  header.writeFloatLE(0, 116);
  header.fill(0, 348, NIFTI_HEADER_BYTES);
  const body = Buffer.from(Uint8Array.from(data, (value) => (Number.isFinite(value) && value !== 0 ? 1 : 0)));
  const mask = gzipSync(Buffer.concat([header, body]));
  const spacing = [80, 84, 88].map((offset) => Math.abs(header.readFloatLE(offset)));
  const voxels = body.reduce((sum, value) => sum + value, 0);
  const cm3 = Math.round((voxels * spacing[0] * spacing[1] * spacing[2]) / 1000 * 1000) / 1000;
  const size = dims.map((value) => Math.max(1, value));
  const sidecar = Buffer.from(`${JSON.stringify({
    SkullStripped: true,
    Sources: [`/job/in/${mriFile}`],
    GeneratedBy: [{ Name: 'histo2mri', Version: HISTO2MRI_VERSION, Description: 'histo2mri preprocess-mri (SIMULATED placeholder)' }],
    Simulated: true,
    Measurements: {
      raw_size: size,
      raw_spacing_mm: spacing,
      crop_index_xyz: [0, 0, 0],
      crop_size_xyz: size,
      resampled_isotropic: false,
      final_size: size,
      final_spacing_mm: spacing,
      brain_mask_cm3: cm3,
      n4_sec: 0,
      synthseg_sec: 0,
      total_sec: 0,
    },
  }, null, 2)}\n`);
  return { t1w, mask, sidecar };
}

/**
 * The synthetic transform grid (.npz bytes).
 * @param {{ mri: Uint8Array, mriFile?: string, mriSource?: string, histo: Uint8Array,
 *   orientation: string, profile?: string, cleanslide?: boolean }} request
 */
export function syntheticTransformGrid({ mri, mriFile, mriSource = `/job/in/${mriFile}`, histo, orientation, profile = 'default', cleanslide = false }) {
  const { affine, dims } = niftiLinearAffine(mri);
  const geometry = mriViewGeometry(affine, dims, orientation);
  const [width, height] = tiffDimensions(histo) ?? [48, 48];
  const wc = CANVAS_WIDTH;
  const hc = Math.min(96, Math.max(8, Math.round((CANVAS_WIDTH * height) / width)));
  const [sx, sy, sz] = geometry.size;
  const count = hc * wc;
  const xyz = new Float32Array(count * 3);
  const xyHist = new Float32Array(count * 2);
  const valid = new Uint8Array(count);
  const histoValues = new Float32Array(count);
  const mriValues = new Float32Array(count);
  const norm = (value, size) => value / Math.max(1, size - 1);
  for (let r = 0; r < hc; r++) {
    for (let c = 0; c < wc; c++) {
      const i = r * wc + c;
      const u = c / (wc - 1);
      const v = r / (hc - 1);
      const x = 2 + u * (sx - 5);
      const y = 2 + v * (sy - 5);
      const z = (sz - 1) / 2 + 0.25 * (sz - 1) * (u - 0.5) - 0.1 * (sz - 1) * (v - 0.5) + 0.6 * Math.sin(3 * u);
      xyz.set([norm(x, sx), norm(y, sy), norm(z, sz)], 3 * i);
      xyHist.set([c, r], 2 * i);
      valid[i] = ((u - 0.5) / 0.48) ** 2 + ((v - 0.5) / 0.48) ** 2 <= 1 ? 1 : 0;
      histoValues[i] = 20 + 200 * (((r >> 2) + (c >> 2)) % 2);
      mriValues[i] = 0.2 + 0.6 * u;
    }
  }
  const commonToHr = [width / wc, 0, 0, 0, 0, height / hc, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const arrays = [
    ['A_common_to_hr', npy('<f8', commonToHr, [4, 4])],
    ['xyz_norm_final', npy('<f4', xyz, [hc, wc, 3])],
    ['xy_hist_map', npy('<f4', xyHist, [hc, wc, 2])],
    ['valid_surf', npy('|u1', valid, [hc, wc])],
    ['mri_spacing', npy('<f8', geometry.spacing)],
    ['mri_size', npy('<i8', geometry.size)],
    ['mri_permute', npy('<i8', geometry.permute)],
    ['mri_view_flip', npy('|b1', geometry.viewFlip)],
    ['mri_orientation', npy('text', orientation)],
    ['mri_canonical', npy('text', 'LPS')],
    ['mri_source', npy('text', mriSource)],
    ['histo_on_surface', npy('<f4', histoValues, [hc, wc])],
    ['mri_on_surface', npy('<f4', mriValues, [hc, wc])],
    ['A_hr_to_tif', npy('<f8', identity, [4, 4])],
    ['crop_origin_xy', npy('<i8', cleanslide ? [0, 0] : [-1, -1])],
    ['source_shape_hw', npy('<i8', cleanslide ? [height, width] : [-1, -1])],
    ['histo_source', npy('text', '/job/in/histo.tif')],
    ['section_id', npy('text', 'section')],
    ['profile', npy('text', profile)],
    ['version', npy('<i4', [5])],
    ['simulated', npy('|b1', [true])],
  ];
  return zip(arrays.map(([name, bytes]) => [`${name}.npy`, bytes]));
}
