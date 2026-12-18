import assert from 'node:assert/strict'
import test from 'node:test'
import { encodeCompactShareState } from '../src/compact_share_state.ts'
import { dandiZarrStoreUrl } from '../src/dandi_archive.ts'
import { createExampleAssetFetch } from '../src/example_asset_fetch.js'
import { readInitialShare, StartupMetadata } from '../src/initial_share.ts'

const store = (n) => dandiZarrStoreUrl(`00000000-0000-4000-8000-${String(n).padStart(12, '0')}`)
const key = (n) => store(n) + '.zmetadata'
const layer = (id, ...storeUrls) => ({ id: `stain-${id}`, name: id, source: 'dandi', storeUrls })

function share(...urls) {
  const params = new URLSearchParams({ source: 'dandi' })
  for (const url of urls) params.append('url', url)
  return params
}

test('an expanded active-layer override wins over the compact selection and repeated URLs', async (t) => {
  const inner = share(store(0))
  inner.set('layers', JSON.stringify([layer('a', store(0)), layer('b', store(1), store(2))]))
  inner.set('activeLayer', 'stain-a')
  const outer = share(store(3), store(4))
  outer.set('state', await encodeCompactShareState(inner))
  outer.set('activeLayer', 'stain-b')
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([url, options.credentials, options.redirect])
    return new Response('metadata')
  })
  const initial = await readInitialShare(outer.toString())
  assert.deepEqual(initial.storeUrls, [store(3), store(4)])
  const metadata = new StartupMetadata()
  metadata.start(initial)
  assert.deepEqual(requests, [[key(1), 'omit', 'error'], [key(2), 'omit', 'error']])
  metadata.dispose()
})

test('startup accepts only public DANDI roots and never fetches unrelated or custom URLs', async (t) => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(url)
    return new Response('metadata')
  })
  const metadata = new StartupMetadata()
  const custom = share(store(0))
  custom.set('source', 'custom')
  metadata.start(await readInitialShare(custom.toString()))
  const params = share(
    store(1), store(1).slice(0, -1), store(2) + '?key=private',
    store(2) + '#fragment', store(2) + 'extra/zarr/' + store(3).split('/').at(-2),
    store(2).replace('.com/', '.com.example.org/'), store(2).replace('https:', 'http:'),
    'https://dandiarchive.s3.amazonaws.com/zarr/invalid/',
  )
  metadata.start(await readInitialShare(params.toString()))
  assert.deepEqual(requests, [key(1)])
  metadata.dispose()
})

test('interrupted startup cancels partial reads and leaves the shared stores available on demand', async (t) => {
  globalThis.window = {
    crossOriginIsolated: true,
    location: { search: share(store(0), store(1)).toString() },
  }
  t.after(() => { delete globalThis.window })
  let firstSignal
  t.mock.method(globalThis, 'fetch', (input, init) => {
    if (input instanceof Request) return Promise.resolve(new Response('on demand'))
    if (input === key(1)) throw new TypeError('preload setup failed')
    firstSignal = init.signal
    return Promise.resolve(new Response('early'))
  })
  const { startupMetadata, takeInitialShare } = await import('../src/startup.ts')
  await new Promise(setImmediate)
  assert.equal(firstSignal.aborted, true)
  assert.deepEqual((await takeInitialShare()).storeUrls, [store(0), store(1)])
  const response = await startupMetadata.fetch(new Request(key(0)))
  assert.equal(await response.text(), 'on demand')
})

test('a pending response is consumed once, including normal 429 retry and wire accounting', async (t) => {
  const response = Promise.withResolvers()
  const calls = t.mock.method(globalThis, 'fetch', async (input) =>
    input === key(1)
      ? response.promise
      : new Response('fresh', { headers: { 'Content-Length': '5' } }),
  )
  const metadata = new StartupMetadata()
  metadata.start(await readInitialShare(share(store(1)).toString()))
  const retries = []
  const get = createExampleAssetFetch([], {
    fetch: metadata.fetch,
    onRetry: ({ status }) => retries.push(status),
  })
  const first = get(new Request(key(1)))
  assert.equal(calls.mock.callCount(), 1)
  response.resolve(new Response(null, { status: 429, headers: { 'Retry-After': '0' } }))
  const result = await first
  assert.equal(result.wireBytes, 5)
  assert.equal(await result.response.text(), 'fresh')
  assert.deepEqual(retries, [429])
  assert.equal(calls.mock.callCount(), 2)
  await get(new Request(key(1)))
  assert.equal(calls.mock.callCount(), 3)
})

test('failed early transfers fall back and HTTP misses reach the normal Zarr reader', async (t) => {
  const requests = []
  let failedSignal
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    requests.push(input.url ?? input)
    if (input === key(0)) {
      failedSignal = init.signal
      throw new TypeError('network disconnected')
    }
    if (input === key(1)) return new Response(null, { status: 404 })
    return new Response('retried')
  })
  const metadata = new StartupMetadata()
  metadata.start(await readInitialShare(share(store(0), store(1)).toString()))
  const get = createExampleAssetFetch([], { fetch: metadata.fetch })
  const controller = new AbortController()
  const retried = await get(new Request(key(0), { signal: controller.signal }))
  assert.equal(await retried.response.text(), 'retried')
  controller.abort()
  assert.equal(failedSignal.aborted, false)
  const missing = await get(new Request(key(1)))
  assert.equal(missing.response.status, 404)
  assert.deepEqual(requests, [key(0), key(1), key(0)])
})

test('session cancellation stops a claimed request and cleanup stops only unclaimed reads', async (t) => {
  const signals = new Map()
  t.mock.method(globalThis, 'fetch', (url, { signal }) => {
    signals.set(url, signal)
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  })
  const metadata = new StartupMetadata()
  metadata.start(await readInitialShare(share(store(1), store(2)).toString()))
  const get = createExampleAssetFetch([], { fetch: metadata.fetch })
  const controller = new AbortController()
  const result = get(new Request(key(2), { signal: controller.signal }))
  metadata.dispose()
  assert.equal(signals.get(key(1)).aborted, true)
  assert.equal(signals.get(key(2)).aborted, false)
  controller.abort()
  await assert.rejects(result, { name: 'AbortError' })
  assert.equal(signals.get(key(2)).aborted, true)
  assert.equal(signals.size, 2)
})

test('mixed-case keys are reused and the session can still cancel the body after the header timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const root = dandiZarrStoreUrl('56509720-870C-4f43-Ae41-7b75f9590722')
  const urls = []
  let networkSignal
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    urls.push(url)
    networkSignal = signal
    return new Response(new ReadableStream({
      start(stream) {
        signal.addEventListener('abort', () => stream.error(signal.reason), { once: true })
      },
    }))
  })
  const metadata = new StartupMetadata()
  metadata.start(await readInitialShare(share(root).toString()))
  const controller = new AbortController()
  const get = createExampleAssetFetch([], { fetch: metadata.fetch, stallTimeout: 100 })
  const { response } = await get(new Request(root + '.zmetadata', { signal: controller.signal }))
  const body = response.json()
  t.mock.timers.tick(200)
  assert.equal(networkSignal.aborted, false)
  controller.abort()
  await assert.rejects(body, { name: 'AbortError' })
  assert.deepEqual(urls, [root + '.zmetadata'])
})

test('only plain GETs claim prefetched metadata, and excess stores open on demand', async (t) => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (input) => {
    requests.push(input.url ?? input)
    return new Response(input instanceof Request ? 'on demand' : 'early')
  })
  const metadata = new StartupMetadata()
  const roots = Array.from({ length: 20 }, (_, i) => store(i))
  metadata.start(await readInitialShare(share(...roots).toString()))
  assert.deepEqual(requests, roots.slice(0, 12).map((root) => root + '.zmetadata'))
  const request = new Request(key(0))
  const partial = await metadata.fetch(request, { headers: { Range: 'bytes=0-4' } })
  assert.equal(await partial.text(), 'on demand')
  const full = await metadata.fetch(request)
  assert.equal(await full.text(), 'early')
  const last = await metadata.fetch(new Request(key(19)))
  assert.equal(await last.text(), 'on demand')
  metadata.dispose()
})
