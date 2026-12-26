// MRC2014 reading for display: micrographs, power spectra, image stacks and
// maps. Modes 0 (int8), 1 (int16), 2 (float32), 6 (uint16) and 12 (float16),
// either byte order (MACHST). Pure, so the tests run it under Node.

const HEADER_BYTES = 1024;

const MODES = {
  0: { bytes: 1, read: (view, offset) => view.getInt8(offset) },
  1: { bytes: 2, read: (view, offset, little) => view.getInt16(offset, little) },
  2: { bytes: 4, read: (view, offset, little) => view.getFloat32(offset, little) },
  6: { bytes: 2, read: (view, offset, little) => view.getUint16(offset, little) },
  12: { bytes: 2, read: (view, offset, little) => float16(view.getUint16(offset, little)) },
};

function float16(bits) {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 0x1f) return fraction ? Number.NaN : sign * Infinity;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

/**
 * Whether a file holds a stack of images rather than a volume. RELION decides by
 * name: `.mrcs` is a stack, `.mrc` a map. The header alone cannot tell them
 * apart: class averages have ISPG 0 with MZ = NZ, and so do the 3D maps of
 * RELION 5.0 and older, which never set ISPG. Only ISPG 0 with MZ 1 is a stack
 * whatever the file is called.
 */
function isStack({ nz, mz, ispg }, name) {
  return nz > 1 && (/\.mrcs$/i.test(name) || (ispg === 0 && mz === 1));
}

/**
 * Read an MRC file. `stack` is true for an image stack, which takes the file's
 * name to recognise (see isStack); `angpix` is the cell size over the sampling,
 * 1 when the header has none. Data are float32 in file order (x fastest).
 * @param {ArrayBuffer} buffer
 * @param {string} name the file's name or path
 */
export function readMrc(buffer, name) {
  if (buffer.byteLength < HEADER_BYTES) throw new Error('Not an MRC file: shorter than its 1024-byte header');
  const view = new DataView(buffer);
  const little = view.getUint8(212) !== 0x11;
  const nx = view.getInt32(0, little);
  const ny = view.getInt32(4, little);
  const nz = view.getInt32(8, little);
  const mode = view.getInt32(12, little);
  const format = MODES[mode];
  if (!format) throw new Error(`MRC mode ${mode} is not supported`);
  if (!(nx > 0 && ny > 0 && nz > 0)) throw new Error('MRC dimensions must be positive');
  const extended = view.getInt32(92, little);
  const offset = HEADER_BYTES + Math.max(0, extended);
  const count = nx * ny * nz;
  if (offset + count * format.bytes > buffer.byteLength) throw new Error('MRC file is shorter than its dimensions');
  const mx = view.getInt32(28, little);
  const mz = view.getInt32(36, little);
  const cell = view.getFloat32(40, little);
  const ispg = view.getInt32(88, little);
  const data = new Float32Array(count);
  if (mode === 2 && little && offset % 4 === 0) {
    data.set(new Float32Array(buffer, offset, count));
  } else {
    for (let index = 0; index < count; index += 1) data[index] = format.read(view, offset + index * format.bytes, little);
  }
  return {
    nx,
    ny,
    nz,
    mode,
    angpix: mx > 0 && cell > 0 ? cell / mx : 1,
    stack: isStack({ nz, mz, ispg }, name),
    data,
  };
}

/** One image of a stack (or the only image of a 2D file). */
export function mrcImage(mrc, index = 0) {
  const size = mrc.nx * mrc.ny;
  return mrc.data.subarray(index * size, (index + 1) * size);
}

/** The 1st and 99th percentiles of up to 100 000 evenly strided samples. */
export function displayRange(data) {
  const step = Math.max(1, Math.floor(data.length / 100000));
  const sample = [];
  for (let index = 0; index < data.length; index += step) if (Number.isFinite(data[index])) sample.push(data[index]);
  if (!sample.length) return [0, 1];
  sample.sort((a, b) => a - b);
  const low = sample[Math.floor(0.01 * (sample.length - 1))];
  const high = sample[Math.ceil(0.99 * (sample.length - 1))];
  return high > low ? [low, high] : [sample[0], sample[0] + 1];
}

/**
 * Greyscale RGBA pixels of one image, row 0 of the file at the bottom as MRC
 * images are shown (origin lower left).
 */
export function imagePixels(image, nx, ny, [low, high] = displayRange(image)) {
  const pixels = new Uint8ClampedArray(nx * ny * 4);
  const scale = 255 / (high - low);
  for (let y = 0; y < ny; y += 1) {
    const row = (ny - 1 - y) * nx;
    for (let x = 0; x < nx; x += 1) {
      const value = (image[y * nx + x] - low) * scale;
      const target = (row + x) * 4;
      pixels[target] = value;
      pixels[target + 1] = value;
      pixels[target + 2] = value;
      pixels[target + 3] = 255;
    }
  }
  return pixels;
}

/** Pick the first MRC/MRCS file from a dropped or chosen list, else the first file. */
export function pickMrcFile(files) {
  const list = Array.from(files ?? []);
  return list.find(item => /\.mrcs?$/i.test(item.name)) ?? list[0] ?? null;
}

/** Short status text for an MRC map, micrograph or stack opened directly in the viewer. */
export function mrcStatusLabel(name, mrc) {
  if (mrc.stack) {
    const images = `${mrc.nz} image${mrc.nz === 1 ? '' : 's'}`;
    return `Opened ${name} · ${images} of ${mrc.nx} × ${mrc.ny}`;
  }
  const volume = mrc.nz > 1 ? ` × ${mrc.nz}` : '';
  return `Opened ${name} · ${mrc.nx} × ${mrc.ny}${volume} · ${mrc.angpix.toFixed(3)} Å/px`;
}

/**
 * Decide where local MRC preview feedback goes: leave the status bar alone while
 * a server job is running or after a newer status notice superseded this preview,
 * and log preview failures instead of showing a red status error when a server is
 * connected (the upload itself may still succeed).
 */
export function localMrcFeedback({ name, mrc = null, error = null, connected = false, busy = false, stale = false }) {
  if (error) {
    if (connected || busy || stale) {
      return { target: 'log', level: 'warning', message: `Could not preview ${name}: ${error.message}` };
    }
    return { target: 'status', level: 'error', message: `Could not open ${name}: ${error.message}` };
  }
  const message = mrcStatusLabel(name, mrc);
  return { target: busy || stale ? 'log' : 'status', level: 'info', message };
}
