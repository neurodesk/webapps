import type * as zarr from 'zarrita'
import type { RegionRequest } from './region_reads.ts'

type VolumeArray = zarr.Array<zarr.DataType, zarr.AsyncReadable>

/**
 * A fitted plane can be tiny while the corresponding row of 3D chunks
 * exceeds the entire decoded LRU. Keep a few planes from each already
 * requested chunk. Never cross a chunk boundary to populate this cache.
 */
export class NeighbourSlices {
  private readonly tiles = new Map<string, Uint8Array>()
  private readonly ids = new WeakMap<VolumeArray, number>()
  private readonly unsupported = new WeakSet<VolumeArray>()
  private nextId = 0
  private readonly budget: number
  private readonly capacity: number
  private readonly resize: () => void
  private bytes = 0

  constructor(budget: number, resize: () => void) {
    this.budget = budget
    this.capacity = Math.floor(budget / 16)
    this.resize = resize
  }

  get byteLength(): number {
    return this.bytes
  }

  // One LRU for all eligible arrays and levels. A late decode can only
  // contribute its own slices and never replace another slice's pixels.
  private remember(key: string, pixels: Uint8Array): void {
    this.tiles.set(key, pixels)
    this.bytes += pixels.byteLength
    while (this.bytes > this.capacity) {
      const oldest = this.tiles.keys().next().value!
      this.bytes -= this.tiles.get(oldest)!.byteLength
      this.tiles.delete(oldest)
    }
  }

  async read(
    array: VolumeArray,
    request: RegionRequest,
    signal: AbortSignal,
  ): Promise<Uint8Array | undefined> {
    const [x, y, z] = request.texOrigin
    const [width, height, depth] = request.texDims
    signal.throwIfAborted()
    if (request.normalAxis !== 2 || depth !== 1 || !request.displayTile ||
        array.shape.length !== 3 || this.unsupported.has(array)) return
    const [nz, ny, nx] = array.shape
    const [cz, cy, cx] = array.chunks
    const step = request.bytesPerVoxel
    if (cz < 8 || x < 0 || y < 0 || !Number.isInteger(z) || z < 0 || z >= nz ||
        width < 1 || height < 1 || x % cx || y % cy ||
        width !== Math.min(cx, nx - x) || height !== Math.min(cy, ny - y) ||
        step !== (array.dtype === 'uint16' ? 2 : array.dtype === 'uint8' ? 1 : 0)) return
    const chunkBytes = cz * cy * cx * step
    const workingSet = Math.ceil(nx / cx) * Math.ceil(ny / cy) * chunkBytes
    if (workingSet <= this.budget || nx * ny * step * 5 > this.capacity) return

    let id = this.ids.get(array)
    if (id === undefined) {
      id = this.nextId++
      this.ids.set(array, id)
    }
    const prefix = `${id}:${x},${y},`
    const key = prefix + z
    const size = width * height * step
    const hit = this.tiles.get(key)
    if (hit) {
      this.tiles.delete(key)
      this.tiles.set(key, hit)
      return hit.slice()
    }

    const slab = Math.floor(z / cz)
    const { data, shape, stride } = await array.getChunk([slab, y / cy, x / cx], { signal })
    signal.throwIfAborted()
    const joined = this.tiles.get(key)
    if (joined) return joined.slice()
    // Let Zarrita handle non-contiguous layouts through the regular path.
    if (!(data instanceof Uint8Array || data instanceof Uint16Array) ||
        data.BYTES_PER_ELEMENT !== step || data.byteLength !== chunkBytes ||
        shape[0] !== cz || shape[1] !== cy || shape[2] !== cx ||
        stride[0] !== cy * cx || stride[1] !== cx || stride[2] !== 1) {
      this.unsupported.add(array)
      return
    }
    const first = Math.max(slab * cz, z - 2)
    const end = Math.min((slab + 1) * cz, nz, z + 3)
    const source = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    // Copy only the valid rows. Never pin the backing 3D buffer.
    for (let i = first; i < end; i++) {
      const name = prefix + i
      if (this.tiles.has(name)) continue
      const offset = (i - slab * cz) * cy * cx * step
      if (width === cx) {
        this.remember(name, source.slice(offset, offset + size))
        continue
      }
      const pixels = new Uint8Array(size)
      for (let row = 0; row < height; row++) {
        const from = offset + row * cx * step
        pixels.set(source.subarray(from, from + width * step), row * width * step)
      }
      this.remember(name, pixels)
    }
    this.resize()
    return this.tiles.get(key)!.slice()
  }
}
