// Only complete public scalar slices are persisted. Keep one shared budget
// across layers and tabs without cloning pixel data just to update recency.
const MAX_BYTES = 32 * 1024 * 1024
const MAX_PLANES = 64
const STORE = 'planes'
const USAGE = 'usage'

export interface PlaneStore {
  read(key: string, size: number, progress?: () => void, signal?: AbortSignal): Promise<Uint8Array | null>
  write(key: string, bytes: Uint8Array): Promise<void>
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('')
}

let connection: Promise<IDBDatabase> | undefined

function openStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('zarro-public-slices', 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE)
      request.result.createObjectStore(USAGE)
    }
    let blocked = false
    request.onblocked = () => {
      blocked = true
      reject(new Error('Slice cache is blocked'))
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      if (blocked) {
        db.close()
        return
      }
      db.onversionchange = db.onclose = () => {
        db.close()
        connection = undefined
      }
      resolve(db)
    }
  })
}

interface Usage {
  key: string
  size: number
}

// This small list changes in the same transaction as an insert or eviction.
// Its order is independent of the system clock. No timestamps or URLs
// from the user's share link are persisted.
function touch(store: IDBObjectStore, key: string, size: number): void {
  const usage = store.transaction.objectStore(USAGE)
  const request = usage.get('recent')
  request.onsuccess = () => {
    const previous: Usage[] = request.result ?? []
    const recent: Usage[] = [{ key, size }]
    let total = size
    for (const item of previous) {
      if (item.key === key) continue
      total += item.size
      if (recent.length >= MAX_PLANES || total > MAX_BYTES) store.delete(item.key)
      else recent.push(item)
    }
    usage.put(recent, 'recent')
  }
}

async function run<T>(
  start: (store: IDBObjectStore) => IDBRequest<T>,
  mode: IDBTransactionMode = 'readwrite',
): Promise<T> {
  const db = await (connection ??= openStore().catch(error => {
    connection = undefined
    throw error
  }))
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction([STORE, USAGE], mode)
    const request = start(tx.objectStore(STORE))
    tx.oncomplete = () => resolve(request.result)
    tx.onabort = () => reject(tx.error)
  })
}

export const publicPlaneStore: PlaneStore = {
  async read(key, size, progress, signal) {
    // Let all panes read in parallel. A readwrite transaction here would
    // serialize the next two panes behind the first pane's GPU uploads.
    const item = await run(store => {
      signal?.throwIfAborted()
      progress?.()
      return store.get(key)
    }, 'readonly')
    if (signal?.aborted || !(item?.bytes instanceof Uint8Array) || item.bytes.byteLength !== size) return null
    progress?.()
    if (await sha256(item.bytes) !== item.digest || signal?.aborted) return null
    // Touch only verified entries and don't resurrect a concurrently evicted
    // slice. Updating the LRU never delays delivery of the pixels.
    void run(store => {
      const request = store.getKey(key)
      request.onsuccess = () => {
        if (request.result !== undefined) touch(store, key, size)
      }
      return request
    }).catch(() => {})
    return item.bytes
  },
  async write(key, bytes) {
    if (!bytes.length || bytes.length > MAX_BYTES) return
    const pixels = bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice()
    const digest = await sha256(pixels)
    await run(store => {
      const put = store.put({ bytes: pixels, digest }, key)
      touch(store, key, pixels.length)
      return put
    })
  },
}
