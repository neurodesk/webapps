import * as zarr from 'zarrita'

// These are Zarrita's dynamically imported codecs. V2 uses numcodecs.*
// aliases for the same loaders. Never construct imports from store metadata.
const lazyCodec = /^(?:numcodecs\.)?(?:blosc|lz4|zstd)$/
const started = new WeakSet<() => Promise<unknown>>()

function preload(name: string): void {
  const load = zarr.registry.get(name)
  if (!load || started.has(load)) return
  started.add(load)
  Promise.resolve().then(load).catch(() => {
    // Let Zarrita's normal decode path handle unavailable codecs and retries.
    started.delete(load)
  })
}

function decoderNames(bytes: Uint8Array): string[] {
  try {
    const meta: zarr.ArrayMetadataV2 | zarr.ArrayMetadata | zarr.GroupMetadata =
      JSON.parse(new TextDecoder().decode(bytes))
    if (meta.zarr_format === 2) {
      const pipeline = [meta.compressor, ...(meta.filters ?? [])]
      return pipeline.flatMap(codec => {
        const id = codec?.id
        if (!id || !lazyCodec.test(id)) return []
        return [id.startsWith('numcodecs.') ? id : `numcodecs.${id}`]
      })
    }
    if (meta.node_type !== 'array') return []
    const names: string[] = []
    const visit = (codecs: unknown): void => {
      if (!Array.isArray(codecs)) return
      for (const codec of codecs) {
        if (codec?.name === 'sharding_indexed') {
          visit(codec.configuration?.index_codecs)
          visit(codec.configuration?.codecs)
        } else if (lazyCodec.test(codec?.name)) {
          names.push(codec.name)
        }
      }
    }
    visit(meta.codecs)
    return names
  } catch {
    // Metadata validation, version fallback and errors belong to zarr.open.
    return []
  }
}

const preloadOnRead = zarr.defineArrayExtension((array, names: string[]) => {
  let first = true
  return {
    getChunk(coords, options, chunkOptions) {
      const chunk = array.getChunk(coords, options, chunkOptions)
      if (first && !options?.signal?.aborted) {
        first = false
        for (const name of names) preload(name)
      }
      return chunk
    },
  }
})

// Observe the array metadata already returned by the consolidated or plain
// store. The array extension runs inside the decoded cache, so a prepared
// plane, IndexedDB hit or unused pyramid level never starts a decoder import.
export const withDecoderPreload = zarr.defineStoreExtension(store => {
  const hints = new Map<string, string[]>()
  return {
    get(path, options) {
      const result = store.get(path, options)
      if (!path.endsWith('/.zarray') && !path.endsWith('/zarr.json')) return result
      return Promise.resolve(result).then(bytes => {
        if (bytes) {
          const directory = path.slice(0, path.lastIndexOf('/'))
          const names = decoderNames(bytes)
          if (names.length) hints.set(directory, names)
          else hints.delete(directory)
        }
        return bytes
      })
    },
    arrayExtensions: [array => {
      const path = array.path.replace(/\/$/, '')
      const names = hints.get(path)
      if (!names) return array
      // Multiple simultaneous opens can share the same metadata read.
      return preloadOnRead(array, names)
    }],
  }
})
