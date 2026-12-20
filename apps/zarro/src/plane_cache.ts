import type { NVSlideLevelManifest, NVSlideTileManifest } from '@niivue/niivue'
import opening from '../opening.json' with { type: 'json' }
import type { PlaneRevision } from './opening_revision.ts'
import { publicPlaneStore, sha256, type PlaneStore } from './plane_store.ts'
import type { Shape3, VolumePlane } from './volume_plane_source.ts'

type Bundle = (typeof opening.bundles)[number]
const MAX_PLANE_BYTES = 8 * 1024 * 1024
// Only unsigned scalar uint8/uint16 sources enter this path. The current
// viewer always samples t=0, c=0. Change this identity and regenerate the
// prepared views if sampling, overlap blending or channel selection changes.
const SAMPLING = 't0-c0-trilinear-v1'

// Fall back on inactivity. Opening IndexedDB, getting a plane and verifying
// it can span long WebGL startup tasks even when each step is responsive.
async function optional<T>(
  start: (progress: () => void, signal: AbortSignal) => Promise<T>,
  idleMs: number,
  initialMs = idleMs,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const controller = new AbortController()
  try {
    return await new Promise<T | null>((resolve, reject) => {
      const timeout = () => {
        controller.abort()
        resolve(null)
      }
      const arm = (ms: number) => {
        if (controller.signal.aborted) return
        clearTimeout(timer)
        const deadline = performance.now() + ms
        timer = setTimeout(() => {
          // A long WebGL frame can delay both this timer and the response
          // behind it. Give queued work one short turn, never a renewed budget.
          if (performance.now() - deadline > 32) timer = setTimeout(timeout, 100)
          else timeout()
        }, ms)
      }
      arm(initialMs)
      start(() => arm(idleMs), controller.signal).then(resolve, reject)
    })
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function unpack(bundle: Bundle, lifetime: AbortSignal): Promise<Uint8Array | null> {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(3500)])
  const base = import.meta.env?.BASE_URL ?? './'
  const response = await fetch(`${base}openings/${bundle.sha256}.bin`, {
    signal, redirect: 'error', credentials: 'omit',
  })
  if (!response.ok || !response.body) return null
  const reader = response.body.getReader()
  const packed = new Uint8Array(bundle.bytes)
  let offset = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (offset + value.length > packed.length) {
      await reader.cancel()
      return null
    }
    packed.set(value, offset)
    offset += value.length
  }
  if (offset !== packed.length || await sha256(packed) !== bundle.sha256) return null
  const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'))
  const pixels = new Uint8Array(await new Response(stream).arrayBuffer())
  return pixels.length === bundle.slices.reduce((sum, slice) => sum + slice.bytes, 0) ? pixels : null
}

interface Slice {
  level: NVSlideLevelManifest
  shape: Shape3
  plane: VolumePlane
  index: number
  bytesPerVoxel: number
}

export class PlaneCache {
  private readonly revision: Promise<PlaneRevision | null>
  private readonly lifetime: AbortSignal
  private readonly store: PlaneStore
  private lookup?: Promise<PlaneRevision | null>
  private unavailable = false
  private readonly bundles = new Map<number, Promise<Uint8Array | null>>()

  constructor(revision: Promise<PlaneRevision | null>, lifetime: AbortSignal, store = publicPlaneStore) {
    this.revision = revision.catch(() => null).then(value => {
      this.unavailable = !value
      this.lookup = this.revision
      return value
    })
    this.lifetime = lifetime
    this.store = store
  }

  open(slice: Slice): CachedPlane | null {
    const { level, plane, index, shape, bytesPerVoxel } = slice
    const size = level.width * level.height * bytesPerVoxel
    if (size > MAX_PLANE_BYTES || size <= 0 || level.tiles.length > 4096) return null
    if (this.unavailable || this.lifetime.aborted) return null
    // One shared waiting budget. A slow verification may still validate the
    // native tiles for storage, without blocking each subsequent slice.
    const lookup = this.lookup ??= optional(() => this.revision, 900)
    const key = (revision: PlaneRevision) =>
      JSON.stringify([SAMPLING, revision.key, level.index, shape, plane, index, bytesPerVoxel])
    const save = async (pixels: Uint8Array) => {
      const revision = await this.revision
      if (!revision || this.lifetime.aborted) return false
      await this.store.write(key(revision), pixels)
      return true
    }
    const load = async () => {
      const revision = await lookup
      if (!revision || this.lifetime.aborted) return null
      // Cold database startup also competes with the first WebGL frame.
      const stored = await optional(
        (progress, signal) => this.store.read(key(revision), size, progress, signal),
        750,
        1500,
      )
      if (stored || !revision.prepared || this.lifetime.aborted) return stored
      const pixels = await this.prepared(slice, size)
      if (pixels) void save(pixels).catch(() => {})
      return pixels
    }
    return new CachedPlane(slice, load().catch(() => null), save, () => !this.unavailable && !this.lifetime.aborted)
  }

  private async prepared(slice: Slice, size: number): Promise<Uint8Array | null> {
    const { level, plane, index, shape, bytesPerVoxel } = slice
    const bundle = opening.bundles.find(item => item.level === level.index)
    if (!bundle || bytesPerVoxel !== 2 || !bundle.shape.every((n, i) => n === shape[i])) return null
    let offset = 0
    for (const part of bundle.slices) {
      if (part.plane === plane && part.index === index && part.bytes === size) {
        let pending = this.bundles.get(level.index)
        if (!pending) {
          pending = unpack(bundle, this.lifetime).catch(() => null)
          this.bundles.set(level.index, pending)
        }
        const pixels = await pending
        return pixels?.slice(offset, offset + size) ?? null
      }
      offset += part.bytes
    }
    return null
  }
}

// One instance per NVSlide plane/level. Accumulate only tiles NVSlide actually
// requested. A pan, abort or partial view never writes a zero-padded slice.
export class CachedPlane {
  private readonly slice: Slice
  private readonly ready: Promise<Uint8Array | null>
  private readonly save: (bytes: Uint8Array) => Promise<boolean>
  private readonly canSave: () => boolean
  private readonly seen = new Set<number>()
  private assembly?: Uint8Array
  persisted = false

  constructor(
    slice: Slice,
    ready: Promise<Uint8Array | null>,
    save: (bytes: Uint8Array) => Promise<boolean>,
    canSave: () => boolean,
  ) {
    this.slice = slice
    this.ready = ready
    this.save = save
    this.canSave = canSave
  }

  async read(tile: NVSlideTileManifest, signal?: AbortSignal): Promise<Uint8Array | null> {
    signal?.throwIfAborted()
    // One tile can leave the viewport while other consumers still need the
    // shared bundle. Release its NVSlide slot without cancelling their read.
    const pixels = signal ? await new Promise<Uint8Array | null>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      this.ready.then(value => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      }).catch(error => {
        signal.removeEventListener('abort', abort)
        reject(error)
      })
    }) : await this.ready
    signal?.throwIfAborted()
    if (!pixels) return null
    const bytes = new Uint8Array(tile.width * tile.height * this.slice.bytesPerVoxel)
    this.copy(tile, pixels, bytes, true)
    return bytes
  }

  record(tile: NVSlideTileManifest, bytes: Uint8Array): void {
    if (!this.canSave()) {
      this.assembly = undefined
      return
    }
    const { level, bytesPerVoxel } = this.slice
    const id = tile.y * level.columns + tile.x
    if (this.seen.has(id) || bytes.length !== tile.width * tile.height * bytesPerVoxel) return
    this.assembly ??= new Uint8Array(level.width * level.height * bytesPerVoxel)
    this.copy(tile, this.assembly, bytes, false)
    this.seen.add(id)
    if (this.seen.size === level.tiles.length) {
      void this.save(this.assembly).then(written => {
        this.persisted = written
      }).catch(() => {})
      this.assembly = undefined
    }
  }

  private copy(tile: NVSlideTileManifest, plane: Uint8Array, bytes: Uint8Array, reading: boolean): void {
    const { level, bytesPerVoxel } = this.slice
    const x = tile.x * (level.tileWidth ?? tile.width)
    const y = tile.y * (level.tileHeight ?? tile.height)
    const row = tile.width * bytesPerVoxel
    for (let i = 0; i < tile.height; i++) {
      const offset = ((y + i) * level.width + x) * bytesPerVoxel
      if (reading) bytes.set(plane.subarray(offset, offset + row), i * row)
      else plane.set(bytes.subarray(i * row, (i + 1) * row), offset)
    }
  }
}
