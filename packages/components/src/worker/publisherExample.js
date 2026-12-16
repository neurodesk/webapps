import { sha256 } from '../file-io/hash.js';
import { createNiftiFromData, createNiftiHeaderFromVolume, parseNiftiHeader } from '../file-io/NiftiUtils.js';

// The publisher's immutable release, not a user-supplied archive. Each range
// starts after its ZIP local header and ends before the data descriptor.
const dentVoxel = {
  url: 'https://ndownloader.figshare.com/files/71291560',
  source: 'https://doi.org/10.6084/m9.figshare.31239889.v4',
  archiveBytes: 8799308259,
  shape: [440, 440, 344],
  origin: [66, 66, -51.6],
  spacing: [-0.3, -0.3, 0.3],
  voxelType: Int32Array,
};
const paired = {
  url: 'https://ndownloader.figshare.com/files/49083148',
  source: 'https://doi.org/10.6084/m9.figshare.26965903.v3',
  archiveBytes: 4299519849,
};
const mandible = {
  offset: 6088810762, length: 87928432, bytes: 88260918,
  sha256: 'bfa4fa7620532fecfc613b4a5679f7acf2104b53e773f66f77a705277352db41',
};
const sinus = {
  offset: 5742873186, length: 87561747, bytes: 87889789,
  sha256: 'cb14727888304f323071da79eb3bdf24e006b25c885f80b7a9a685530be9eec1',
};

const regions = new Map([
  ['canal-tracer', { ...dentVoxel, member: mandible, bounds: [274, 390, 80, 284, 40, 202], step: 2 }],
  ['third-molar', { ...dentVoxel, member: mandible, bounds: [278, 371, 136, 248, 68, 179], step: 1 }],
  ['dental-airway', { ...dentVoxel, member: sinus, bounds: [248, 354, 106, 258, 210, 344], step: 1 }],
]);

const fusion = {
  cbct: {
    ...paired, shape: [604, 604, 412], origin: [0, -150.147, -103],
    spacing: [-0.249, 0.249, 0.25], voxelType: Int16Array,
    bounds: [156, 474, 290, 516, 44, 162], step: 1,
    member: {
      offset: 135, length: 190992863, bytes: 190992863, stored: true,
      sha256: 'df1b3dc7519633aa6cd63c745cab506a2432e21c60ea5d8231b5057e01615aca',
    },
  },
  ios: {
    ...paired,
    member: {
      offset: 190993102, length: 4450516, bytes: 9830784,
      sha256: '5bd4ee20e0173b946bcb9974392e3d8fdf1815f731d05aced02492fb2b111610',
    },
  },
};

const halle = {
  url: 'https://zenodo.org/api/records/6108435/files/halle_skull_segmented.nrrd/content',
  source: 'https://doi.org/10.5281/zenodo.6108435',
  member: {
    bytes: 37249251,
    sha256: '7cbb67ff56c2682515f3dd681044a36231be8526b9101332f9b720dec9c185e8',
  },
};

const exposure = {
  url: 'https://zenodo.org/api/records/6108435/files/halle_skull_2D_projections.zip/content',
  source: halle.source,
  archiveBytes: 15291349469,
  member: {
    offset: 3252093227, length: 6164280, bytes: 7000126,
    sha256: '282062ae09e184706c33665d93c5ac4925f5bf646140bf2b55cab1faebe5e803',
  },
};

export function publisherSpec({ publisher, role }) {
  if (publisher === 'pa-ceph' && role === 'image') return exposure;
  if (publisher === 'ceph-3d' && role === 'cbct') return halle;
  if (publisher === 'cbct-ceph' && role === 'image') return halle;
  if (publisher === 'cbct-ios-fuse') return Object.hasOwn(fusion, role) ? fusion[role] : undefined;
  if (role === 'image') return regions.get(publisher);
}

export async function fetchExampleFile(asset, fetchAsset, options) {
  const integrity = { bytes: asset.bytes, sha256: asset.sha256 };
  if (asset.publisher === undefined) return fetchAsset({ url: asset.url, integrity }, options);
  const spec = publisherSpec(asset);
  if (!spec || asset.url !== spec.url || !integrity.sha256 || !integrity.bytes) {
    throw new Error('Unrecognised publisher example');
  }
  const { offset, length, bytes, sha256: digest } = spec.member;
  const range = spec.archiveBytes ? offset + '-' + (offset + length - 1) : null;
  // The shared fetcher bounds the decompressed member, handles a stalled
  // transfer and verifies its digest before the inner NIfTI is ever decoded.
  const member = await fetchAsset({ url: spec.url, integrity: { bytes, sha256: digest } }, {
    ...options,
    cache: null,
    fetch: async (source, init) => {
      const response = await fetch(source, {
        ...init,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        headers: range ? { Range: 'bytes=' + range } : undefined,
      });
      if (!response.ok || !range) return response;
      // Zenodo does not expose Content-Range to cross-origin JS. Require
      // partial content, the exact length and verified member digest there.
      const contentRange = response.headers.get('content-range');
      const expectedRange = 'bytes ' + range + '/' + spec.archiveBytes;
      if (response.status !== 206 || (contentRange !== expectedRange && !(spec === exposure && contentRange === null))
          || Number(response.headers.get('content-length')) !== length) {
        await response.body?.cancel();
        throw new Error('Publisher did not return the requested archive member');
      }
      if (spec.member.stored) return response;
      return new Response(response.body.pipeThrough(new DecompressionStream('deflate-raw')));
    },
  });
  options.signal?.throwIfAborted();
  const result = await extractPublisherFile(member, spec, options.signal);
  if (result.byteLength !== integrity.bytes || await sha256(result, options.signal) !== integrity.sha256) {
    throw new Error('Extracted example SHA-256 mismatch');
  }
  return result;
}

// Only the selected slabs survive decompression. Do not copy the original
// header, patient metadata, extensions or any voxels outside the region.
export async function extractPublisherFile(member, spec, signal) {
  if (spec === exposure) return member;
  if (spec === halle) return halleBoneFraction(member, signal);
  if (spec === fusion.ios) {
    // Strip the free-text binary STL header, retaining every measured triangle.
    new Uint8Array(member, 0, 80).fill(0);
    return member;
  }
  const { bounds, step, voxelType, shape: [width, height, depth] } = spec;
  const [x0, x1, y0, y1, z0, z1] = bounds;
  const shape = [(x1 - x0) / step, (y1 - y0) / step, (z1 - z0) / step];
  const output = new Int16Array(shape[0] * shape[1] * shape[2]);
  const plane = new voxelType(width * height);
  const subsums = step === 2 ? new Int32Array(shape[0] * shape[1]) : null;
  const header = new Uint8Array(352);
  let buffer = header;
  let filled = 0;
  let z = 0;
  let base = 0;
  const reader = new Blob([member]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  try {
    while (z < z1) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) throw new Error('Truncated publisher image');
      let pos = 0;
      while (pos < value.length && z < z1) {
        const count = Math.min(buffer.length - filled, value.length - pos);
        buffer.set(value.subarray(pos, pos + count), filled);
        filled += count;
        pos += count;
        if (filled !== buffer.length) continue;
        filled = 0;
        if (buffer === header) {
          const h = parseNiftiHeader(header.buffer);
          if (!h.littleEndian || h.datatype !== (voxelType === Int32Array ? 8 : 4) || h.voxOffset !== 352 || h.sclSlope !== 1 || h.sclInter !== 0
              || h.nx !== width || h.ny !== height || h.nz !== depth
              || spec.spacing.some((scale, i) => Math.abs(h.affine[i][i] - scale) > 1e-5
                || Math.abs(h.affine[i][3] - spec.origin[i]) > 1e-4)) {
            throw new Error('Unexpected publisher image grid');
          }
          buffer = new Uint8Array(plane.buffer);
          continue;
        }
        if (z >= z0) {
          // Reverse each negative axis for RAS. At half resolution, take
          // the mean of each 2x2x2 block at its physical centre.
          let index = base;
          for (let row = 0; row < shape[1]; row++) {
            const y = spec.spacing[1] < 0 ? y1 - 1 - row * step : y0 + row * step;
            for (let x = x1 - 1; x >= x0; x -= step) {
              const i = y * width + x;
              if (step === 1) output[index++] = plane[i];
              else {
                const sum = plane[i] + plane[i - 1] + plane[i - width] + plane[i - width - 1];
                if ((z - z0) % 2 === 0) subsums[index - base] = sum;
                else output[index] = Math.round((subsums[index - base] + sum) / 8);
                index++;
              }
            }
          }
          if ((z - z0 + 1) % step === 0) base = index;
        }
        z++;
      }
    }
  } finally {
    await reader.cancel();
  }
  const spacing = spec.spacing.map(scale => step * Math.abs(scale));
  const origin = spec.spacing.map((scale, axis) => {
    const start = scale < 0 ? bounds[2 * axis + 1] - step : bounds[2 * axis];
    return spec.origin[axis] + (start + (step - 1) / 2) * scale;
  });
  return rasVolume(output, shape, spacing, origin);
}

function rasVolume(output, shape, spacing, origin) {
  const affine = origin.map((translation, i) => [
    i === 0 ? spacing[0] : 0,
    i === 1 ? spacing[1] : 0,
    i === 2 ? spacing[2] : 0,
    translation,
  ]);
  const hdr = createNiftiHeaderFromVolume({
    hdr: { dims: [3, ...shape, 1, 1, 1, 1], pixDims: [1, ...spacing, 1, 1, 1, 1], affine },
  });
  const view = new DataView(hdr);
  origin.forEach((value, i) => view.setFloat32(268 + 4 * i, value, true));
  return createNiftiFromData(output, hdr);
}

// The pin identifies one binary int16 NRRD with a 315-byte header and a
// trailing newline. Accumulate the 5.47 GB grid a plane at a time. Each
// output voxel records how many of its 1,000 measured voxels are bone.
async function halleBoneFraction(member, signal) {
  const raw = new Blob([member]).slice(315, -1);
  const reader = raw.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const plane = new Uint16Array(1150 * 1700);
  const buffer = new Uint8Array(plane.buffer);
  const output = new Uint16Array(115 * 170 * 140);
  let z = 0;
  let filled = 0;
  let boneCount = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      let pos = 0;
      while (pos < value.length) {
        if (z === 1400) throw new Error('Unexpected skull mask size');
        const count = Math.min(buffer.length - filled, value.length - pos);
        buffer.set(value.subarray(pos, pos + count), filled);
        pos += count;
        filled += count;
        if (filled !== buffer.length) continue;
        filled = 0;
        const base = Math.floor(z / 10) * 115 * 170;
        for (let i = 0; i < plane.length; i++) {
          if (!plane[i]) continue;
          const row = Math.floor(i / 1150);
          output[base + Math.floor(row / 10) * 115 + Math.floor((i - row * 1150) / 10)]++;
          boneCount++;
        }
        z++;
        if (z % 32 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
  } finally {
    await reader.cancel();
  }
  if (z !== 1400 || boneCount !== 179318081) throw new Error('Unexpected Halle bone segmentation');
  // The ex vivo specimen faces positive J with the vault at positive K.
  // Centre the specimen grid and keep the measured right-handed axes.
  return rasVolume(output, [115, 170, 140], [1.25, 1.25, 1.25], [-71.25, -105.625, -86.875]);
}
