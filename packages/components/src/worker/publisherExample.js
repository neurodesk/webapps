import { sha256 } from '../file-io/hash.js';
import { createNiftiFromData, createNiftiHeaderFromVolume, parseNiftiHeader } from '../file-io/NiftiUtils.js';
import { VERIFIED_ASSET_CACHE } from './fetchModel.js';

// Bounded page-lifetime LRU (up to 4 entries / 64 MiB) for extracted publisher
// buffers; reads return defensive `.slice(0)` copies so transferring a buffer to
// a Worker cannot detach the cached entry.
const MEMORY_CACHE_MAX_ENTRIES = 4;
const MEMORY_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const memoryCache = new Map();
let memoryCacheBytes = 0;

function readMemoryCache(key) {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  return entry.slice(0);
}

function writeMemoryCache(key, buffer) {
  if (buffer.byteLength > MEMORY_CACHE_MAX_BYTES) return;
  const existing = memoryCache.get(key);
  if (existing) {
    memoryCacheBytes -= existing.byteLength;
    memoryCache.delete(key);
  }
  while (memoryCache.size >= MEMORY_CACHE_MAX_ENTRIES || memoryCacheBytes + buffer.byteLength > MEMORY_CACHE_MAX_BYTES) {
    const oldest = memoryCache.entries().next().value;
    if (!oldest) break;
    memoryCache.delete(oldest[0]);
    memoryCacheBytes -= oldest[1].byteLength;
  }
  const copy = buffer.slice(0);
  memoryCache.set(key, copy);
  memoryCacheBytes += copy.byteLength;
}

export function clearPublisherExampleCache() {
  memoryCache.clear();
  memoryCacheBytes = 0;
}

function browserCacheTarget(expectedSha, options) {
  if (options?.cache === null) return null;
  if (options?.cache !== undefined && typeof options.cache !== 'string') return null;
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) return null;
  const origin = globalThis.location?.origin;
  if (!/^https?:\/\//.test(origin || '')) return null;
  return {
    name: typeof options?.cache === 'string' ? options.cache : VERIFIED_ASSET_CACHE,
    key: new URL(`/__neurodesk_cache__/sha256/${expectedSha}`, origin).href,
  };
}

async function openVerifiedCache(name) {
  try {
    return await globalThis.caches?.open(name) || null;
  } catch {
    return null;
  }
}

// Only pinned publisher releases. Single-member ranges contain the payload
// alone. The multi-slice series also pins the intervening ZIP records.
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
  ['tmj-space', {
    ...dentVoxel, bounds: [0, 440, 220, 390, 220, 344], step: 1,
    member: {
      offset: 5047233393, length: 89117446, bytes: 89483286,
      sha256: 'de3cf4c777f89599ba8fb53469bb7c3fe554437a88b7d4352d02981023cb8ac6',
    },
  }],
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

const preparation = {
  url: 'https://ndownloader.figshare.com/files/69648822',
  source: 'https://doi.org/10.6084/m9.figshare.34067511.v1',
  archiveBytes: 455283638,
  member: {
    offset: 71, length: 1012978, bytes: 4203098,
    sha256: 'd791f4bc63e6153fe4dc87bdb5b704488672406f194e79a74ad14baaa7349aa7',
  },
  unchanged: true,
};

// Case 1, first axial series, slices 65 through 174 in increasing patient Z.
// Pin the contiguous range including its ZIP descriptors before unpacking it.
const periapical = {
  url: 'https://zenodo.org/api/records/16738223/files/Case%201%20Pre-operative%20CBCT%20DICOM.zip/content',
  source: 'https://doi.org/10.5281/zenodo.16738223',
  archiveBytes: 45428429,
  member: {
    offset: 3402905, length: 5547367, bytes: 5547367, stored: true,
    sha256: 'd71b867127961d2e7bea160f02bf6635f03d8e1deae1edf766a7c024654c9280',
  },
};

const pvrRevision = '9918e88717c2665f2f668cf584b5a992476e724c';
const stackSource = 'https://github.com/bkainz/fetalReconstruction/tree/' + pvrRevision;
const stacks = new Map([
  ['14', 8685938, '56611636bbfbee12fbc2f56a2383ea2ba31e51eb691403a3176ca5038267da4b'],
  ['10', 8492020, 'e2ded04eb18c693943adcb42249e54c997fd5cb6beafef48697dea467789f065'],
  ['21', 8157612, '11d3303a0ca6497f38f0843577284eba179eb504448dc584beb11f55700faad1'],
  ['23', 7591573, '0e16e381143591ce110072a454c242747c38b04fed51a987f561a2745f329098'],
].map(([id, bytes, digest]) => {
  const name = id + '_3T_nody_001.nii.gz';
  return [name, {
    url: 'https://raw.githubusercontent.com/bkainz/fetalReconstruction/' + pvrRevision + '/data/' + name,
    source: stackSource,
    license: 'PVR example · MIT project, no separate data licence',
    member: { bytes, sha256: digest },
    unchanged: true,
  }];
}));

const pcntoolkitDemoRevision = '4a8c71f98a8c9ce8285fe89bec6d14080691c359';
const fcon1000 = {
  url: 'https://raw.githubusercontent.com/predictive-clinical-neuroscience/PCNtoolkit-demo/' + pcntoolkitDemoRevision + '/data/fcon1000.csv',
  source: 'https://github.com/predictive-clinical-neuroscience/PCNtoolkit-demo/tree/' + pcntoolkitDemoRevision,
  license: 'PCNtoolkit-demo · GPL-3.0 project (FCON1000, Biswal et al. 2010)',
  member: {
    bytes: 2087292,
    sha256: '6cff2415da82466f5b3cac197947fd30ab2891a2427adedc590fb403844c73fc',
  },
  unchanged: true,
};

function figure(doi, path, bytes, digest) {
  return {
    url: 'https://cdn.ncbi.nlm.nih.gov/pmc/blobs/' + path,
    source: 'https://doi.org/' + doi,
    member: { bytes, sha256: digest },
    unchanged: true,
  };
}

const radiographs = new Map([
  ['ceph-superimpose', new Map([
    ['baseline', figure('10.7759/cureus.57665', '7988/11070212/925c8ce0d7a2/cureus-0016-00000057665-i03.jpg',
      149556, 'afd0e8620c084091a18852214fd355cdd6d04ec6c5ce63b9327d14aa289f9853')],
    ['followup', figure('10.7759/cureus.57665', '7988/11070212/3f330e8e9c63/cureus-0016-00000057665-i12.jpg',
      157291, 'd4d349c41b780ff050a24727bcb1fed7ac8cd7476171d9c8b1f5ec843681fcd6')],
  ])],
  ['root-resorption', new Map([
    ['baseline', figure('10.1155/crid/6262904', '7023/12588763/61c18c5ddef4/CRID2025-6262904.015.jpg',
      69797, '2afcff92f149584d76b8b9d78c55d9e498dd474cf41cd98e6379cf60ddefb601')],
    ['followup', figure('10.1155/crid/6262904', '7023/12588763/6b1e41f1e5dc/CRID2025-6262904.016.jpg',
      76460, 'bc3875755796d9ed7f262d3ad4fce1bead70b239f0da9579e3740be6197fb032')],
  ])],
]);

export function publisherSpec({ publisher, role, name }) {
  if (radiographs.has(publisher)) return radiographs.get(publisher).get(role);
  if (publisher === 'nesvor' && role === 'stacks') return stacks.get(name);
  if (publisher === 'pcntoolkit' && role === 'dataset') return fcon1000;
  if (publisher === 'prep-checker' && role === 'preparation') return preparation;
  if (publisher === 'periapical-cbct' && role === 'baseline') return periapical;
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
  options?.signal?.throwIfAborted();
  const expectedSha = integrity.sha256.toLowerCase();
  const useCache = options?.cache !== null;
  const memoryKey = `${expectedSha}:${integrity.bytes}`;
  if (useCache) {
    const inMemory = readMemoryCache(memoryKey);
    if (inMemory) {
      options?.onProgress?.({ received: integrity.bytes, total: integrity.bytes, fraction: 1 });
      return inMemory;
    }
  }
  const cacheTarget = browserCacheTarget(expectedSha, options);
  let storage = null;
  if (cacheTarget) {
    storage = await openVerifiedCache(cacheTarget.name);
    options?.signal?.throwIfAborted();
    if (storage) {
      let cached = null;
      try {
        cached = await storage.match(cacheTarget.key);
      } catch {
        cached = null;
      }
      options?.signal?.throwIfAborted();
      if (cached) {
        let cachedBytes = null;
        try {
          cachedBytes = await cached.arrayBuffer();
        } catch {
          cachedBytes = null;
        }
        options?.signal?.throwIfAborted();
        if (cachedBytes && cachedBytes.byteLength === integrity.bytes && await sha256(cachedBytes, options?.signal) === expectedSha) {
          writeMemoryCache(memoryKey, cachedBytes);
          options?.onProgress?.({ received: integrity.bytes, total: integrity.bytes, fraction: 1 });
          return cachedBytes;
        }
        options?.signal?.throwIfAborted();
        try {
          await storage.delete?.(cacheTarget.key);
        } catch {
          // Storage failures must not prevent a fresh download.
        }
      }
    }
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
      const hiddenZenodoRange = (spec === exposure || spec === periapical) && contentRange === null;
      if (response.status !== 206 || (contentRange !== expectedRange && !hiddenZenodoRange)
          || Number(response.headers.get('content-length')) !== length) {
        await response.body?.cancel();
        throw new Error('Publisher did not return the requested archive member');
      }
      if (spec.member.stored) return response;
      return new Response(response.body.pipeThrough(new DecompressionStream('deflate-raw')));
    },
  });
  options?.signal?.throwIfAborted();
  const result = await extractPublisherFile(member, spec, options?.signal);
  if (result.byteLength !== integrity.bytes || await sha256(result, options?.signal) !== expectedSha) {
    throw new Error('Extracted example SHA-256 mismatch');
  }
  options?.signal?.throwIfAborted();
  if (useCache) writeMemoryCache(memoryKey, result);
  if (storage && cacheTarget) {
    try {
      await storage.put(cacheTarget.key, new Response(result.slice(0), {
        headers: { 'Content-Type': 'application/octet-stream' },
      }));
    } catch {
      // Storage failures must not fail an already verified download.
    }
  }
  options?.signal?.throwIfAborted();
  return result;
}

// Only the selected slabs survive decompression. Do not copy the original
// header, patient metadata, extensions or any voxels outside the region.
export async function extractPublisherFile(member, spec, signal) {
  if (spec === exposure || spec.unchanged) return member;
  if (spec === periapical) return axialRegion(member, signal);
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

// This fixed release was checked independently with pydicom. Each ZIP entry
// holds a 204 x 204 unsigned 16-bit LE plane at the end of the record, with
// slope 1 and intercept -1000. No file names, tags or headers leave this step.
// Walk backwards because the writer put each compressed size after the data.
async function axialRegion(member, signal) {
  const entries = new DataView(member);
  const values = new Int16Array(110 * 100 * 110);
  const planeBytes = 204 * 204 * 2;
  let end = entries.byteLength;
  for (let z = 109; z >= 0; z--) {
    signal?.throwIfAborted();
    const descriptor = end - 16;
    const length = entries.getUint32(descriptor + 8, true);
    const size = entries.getUint32(descriptor + 12, true);
    const start = descriptor - length;
    // Local ZIP header including the fixed 61-byte name and extra fields.
    end = start - 91;
    if (end < 0 || entries.getUint32(end, true) !== 0x04034b50 ||
        entries.getUint32(descriptor, true) !== 0x08074b50 || size < planeBytes || size > 86000) {
      throw new Error('Unexpected axial series layout');
    }
    const compressed = new Uint8Array(member, start, length);
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const record = await new Response(stream).arrayBuffer();
    if (record.byteLength !== size) throw new Error('Truncated axial slice');
    const plane = new DataView(record, size - planeBytes);
    // The acquired columns and rows increase towards left and posterior.
    let index = z * 110 * 100;
    for (let y = 147; y >= 48; y--) {
      for (let x = 133; x >= 24; x--) {
        values[index++] = plane.getUint16(2 * (y * 204 + x), true) - 1000;
      }
    }
  }
  if (end !== 0) throw new Error('Unexpected axial slice count');
  return rasVolume(values, [110, 100, 110], [0.3, 0.3, 0.3], [-9.3, -13.5, -10.65]);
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

/**
 * Accumulate one 1150x1700 uint16 plane (viewed as 575x1700 uint32 words) into
 * its 115x170 downsampled slice at `zBase`, returning the plane's bone voxel count.
 */
export function accumulateHallePlane(words, output, zBase) {
  let planeBoneCount = 0;
  let p = 0;
  for (let by = 0; by < 170; by++) {
    const rowOutBase = zBase + by * 115;
    for (let subY = 0; subY < 10; subY++) {
      for (let bx = 0; bx < 115; bx++, p += 5) {
        const w0 = words[p];
        const w1 = words[p + 1];
        const w2 = words[p + 2];
        const w3 = words[p + 3];
        const w4 = words[p + 4];
        if ((w0 | w1 | w2 | w3 | w4) === 0) continue;
        const hits = (w0 & 0xffff ? 1 : 0) + (w0 >>> 16 ? 1 : 0)
          + (w1 & 0xffff ? 1 : 0) + (w1 >>> 16 ? 1 : 0)
          + (w2 & 0xffff ? 1 : 0) + (w2 >>> 16 ? 1 : 0)
          + (w3 & 0xffff ? 1 : 0) + (w3 >>> 16 ? 1 : 0)
          + (w4 & 0xffff ? 1 : 0) + (w4 >>> 16 ? 1 : 0);
        output[rowOutBase + bx] += hits;
        planeBoneCount += hits;
      }
    }
  }
  return planeBoneCount;
}

// The pin identifies one binary int16 NRRD with a 315-byte header and a
// trailing newline. Accumulate the 5.47 GB grid a plane at a time. Each
// output voxel records how many of its 1,000 measured voxels are bone.
async function halleBoneFraction(member, signal) {
  const raw = new Blob([member]).slice(315, -1);
  const reader = raw.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const plane = new Uint16Array(1150 * 1700);
  const words = new Uint32Array(plane.buffer);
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
        boneCount += accumulateHallePlane(words, output, Math.floor(z / 10) * 115 * 170);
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
