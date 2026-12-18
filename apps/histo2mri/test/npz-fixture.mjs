// Synthetic histo2mri transform grids, built in code for the unit and browser tests: .npy arrays in
// a ZIP written the way np.savez_compressed writes it (deflate, zip64 extra fields). No run output
// or lab data is used; the sheet is a gently curved plane inside a volume of the given layout.
import { deflateRawSync } from "node:zlib";

function npyHeader(descr, shape) {
  const shapeText = shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(", ")})`;
  let dict = `{'descr': '${descr}', 'fortran_order': False, 'shape': ${shapeText}, }`;
  const total = 10 + dict.length + 1;
  dict += " ".repeat((64 - (total % 64)) % 64) + "\n";
  const header = Buffer.alloc(10);
  Buffer.from([0x93, ...Buffer.from("NUMPY"), 1, 0]).copy(header);
  header.writeUInt16LE(dict.length, 8);
  return Buffer.concat([header, Buffer.from(dict, "latin1")]);
}

/** One .npy file. `data` is a typed array, an array of numbers (with a descr), or a string. */
export function npy(data, { descr, shape } = {}) {
  if (typeof data === "string") {
    const width = Math.max(1, [...data].length);
    const body = Buffer.alloc(width * 4);
    [...data].forEach((char, i) => body.writeUInt32LE(char.codePointAt(0), i * 4));
    return Buffer.concat([npyHeader(`<U${width}`, shape ?? []), body]);
  }
  const kind = descr ?? { Float32Array: "<f4", Float64Array: "<f8", Uint8Array: "|u1", Int32Array: "<i4", BigInt64Array: "<i8" }[data.constructor.name];
  let body;
  if (kind === "<i8") body = Buffer.from(BigInt64Array.from(Array.from(data, (v) => BigInt(v))).buffer);
  else if (kind === "|b1") body = Buffer.from(Uint8Array.from(data, (v) => (v ? 1 : 0)).buffer);
  else if (kind === "<f8") body = Buffer.from(Float64Array.from(data).buffer);
  else if (kind === "<f4") body = Buffer.from(Float32Array.from(data).buffer);
  else if (kind === "<i4") body = Buffer.from(Int32Array.from(data).buffer);
  else if (kind === "|u1") body = Buffer.from(Uint8Array.from(data).buffer);
  else throw new Error(`fixture cannot write ${kind}`);
  return Buffer.concat([npyHeader(kind, shape ?? [data.length]), body]);
}

/**
 * A ZIP of the given members. `deflate` compresses them; `zip64` saturates the 32-bit sizes in
 * both directories and carries them in zip64 extra fields, as Python's force_zip64 does locally.
 */
export function zip(members, { deflate = true, zip64 = true } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(members)) {
    const nameBytes = Buffer.from(name);
    const stored = deflate ? deflateRawSync(content) : content;
    const extra = Buffer.alloc(zip64 ? 20 : 0);
    if (zip64) {
      extra.writeUInt16LE(1, 0);
      extra.writeUInt16LE(16, 2);
      extra.writeBigUInt64LE(BigInt(content.length), 4);
      extra.writeBigUInt64LE(BigInt(stored.length), 12);
    }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(45, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(zip64 ? 0xffffffff : stored.length, 18);
    local.writeUInt32LE(zip64 ? 0xffffffff : content.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(45, 4);
    central.writeUInt16LE(45, 6);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(zip64 ? 0xffffffff : stored.length, 20);
    central.writeUInt32LE(zip64 ? 0xffffffff : content.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, extra, stored);
    centrals.push(central, nameBytes, extra);
    offset += 30 + nameBytes.length + extra.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(members).length, 8);
  end.writeUInt16LE(Object.keys(members).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/**
 * The arrays of a synthetic version-5 transform grid for an MRI laid out as `layout`
 * (mriViewGeometry's size, spacing, permute and viewFlip for `orientation`).
 */
export function syntheticGridArrays(layout, { orientation = "coronal", height = 24, width = 20, version = 5, crop = [-1, -1], sourceShape = [-1, -1] } = {}) {
  const [sx, sy, sz] = layout.size;
  const xyz = new Float32Array(height * width * 3);
  const xyHist = new Float32Array(height * width * 2);
  const valid = new Uint8Array(height * width);
  const histo = new Float32Array(height * width);
  const mri = new Float32Array(height * width);
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) {
      const i = r * width + c;
      const u = c / (width - 1);
      const v = r / (height - 1);
      const x = 2 + u * (sx - 5);
      const y = 2 + v * (sy - 5);
      const z = (sz - 1) / 2 + 0.25 * (sz - 1) * (u - 0.5) - 0.1 * (sz - 1) * (v - 0.5) + 0.6 * Math.sin(3 * u);
      xyz.set([x / (sx - 1), y / (sy - 1), z / (sz - 1)], 3 * i);
      xyHist.set([2 * c + 1, 2 * r + 1], 2 * i);
      valid[i] = ((u - 0.5) / 0.48) ** 2 + ((v - 0.5) / 0.48) ** 2 <= 1 ? 1 : 0;
      histo[i] = 20 + 200 * (((r >> 2) + (c >> 2)) % 2);
      mri[i] = 0.2 + 0.6 * u;
    }
  }
  const matrix = (rows) => Float64Array.from(rows.flat());
  return {
    A_common_to_hr: npy(matrix([[2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]), { shape: [4, 4] }),
    xyz_norm_final: npy(xyz, { shape: [height, width, 3] }),
    xy_hist_map: npy(xyHist, { shape: [height, width, 2] }),
    valid_surf: npy(valid, { shape: [height, width] }),
    mri_spacing: npy(Float64Array.from(layout.spacing)),
    mri_size: npy(layout.size, { descr: "<i8" }),
    mri_permute: npy(layout.permute, { descr: "<i8" }),
    mri_view_flip: npy(layout.viewFlip, { descr: "|b1" }),
    mri_orientation: npy(orientation),
    mri_canonical: npy("LPS"),
    mri_source: npy("/somewhere/sub-01_T1w.nii.gz"),
    histo_on_surface: npy(histo, { shape: [height, width] }),
    mri_on_surface: npy(mri, { shape: [height, width] }),
    A_hr_to_tif: npy(matrix([[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]), { shape: [4, 4] }),
    crop_origin_xy: npy(crop, { descr: "<i8" }),
    source_shape_hw: npy(sourceShape, { descr: "<i8" }),
    histo_source: npy("sub-01_sample-A_stain-HE_desc-clean_BF.tif"),
    section_id: npy("sub-01_sample-A_stain-HE"),
    profile: npy("default"),
    version: npy(Int32Array.of(version), { shape: [1] }),
  };
}

/** A synthetic transform grid .npz (Buffer). */
export function syntheticTransformGrid(layout, options = {}) {
  const arrays = syntheticGridArrays(layout, options);
  return zip(Object.fromEntries(Object.entries(arrays).map(([name, bytes]) => [`${name}.npy`, bytes])), options);
}
