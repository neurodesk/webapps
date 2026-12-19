import assert from 'node:assert/strict'
import test from 'node:test'
import { dandiZarrStoreUrl } from '../src/dandi_archive.ts'
import { dandiChunkFetch } from '../src/dandi_chunk_fetch.ts'

const root = dandiZarrStoreUrl('0576c583-98de-47fd-917b-8f9d9fd094fc')

test('only unsigned chunk overflow from selected public roots may use the same regional bucket', async () => {
  const gate = Promise.withResolvers()
  const sent = []
  const send = async request => {
    sent.push(request)
    if (sent.length <= 6) await gate.promise
    return new Response('ok')
  }
  for (const other of [root + '?signed=1', root + 'other/', 'https://example.org/private/']) {
    assert.equal(dandiChunkFetch([root, other], send), undefined)
  }
  const fetchChunk = dandiChunkFetch([root], send)
  const canonical = new URL(root).host
  const pending = Array.from({ length: 6 }, (_, i) => fetchChunk(new Request(root + 's0/0.1.' + i)))
  assert.ok(sent.every(req => new URL(req.url).host === canonical))
  for (const path of ['s0/1.2.3', '0/c/4/5/6']) {
    await fetchChunk(new Request(root + path))
    const request = sent.at(-1)
    assert.equal(new URL(request.url).pathname, new URL(root + path).pathname)
    assert.equal(request.credentials, 'omit')
    assert.equal(request.redirect, 'error')
  }
  assert.deepEqual(sent.slice(6).map(req => new URL(req.url).host), [
    'dandiarchive.s3.us-east-2.amazonaws.com', 'dandiarchive.s3.dualstack.us-east-2.amazonaws.com',
  ])
  const url = root + '0/0.2.0'
  for (const request of [
    new Request(root + '.zmetadata'),
    new Request(url + '?X-Amz-Signature=example'),
    new Request(url, { method: 'HEAD' }),
    new Request(url, { credentials: 'include' }),
    new Request(url, { headers: { Range: 'bytes=2-8' } }),
    new Request(url, { headers: { Authorization: 'Bearer example' } }),
    new Request(url.replace('0576c583', '00000000')),
  ]) {
    await fetchChunk(request)
    assert.equal(sent.at(-1).url, request.url)
  }
  gate.resolve()
  await Promise.all(pending)
  await fetchChunk(new Request(url))
  assert.equal(sent.at(-1).url, url)
})

test('a blocked regional host falls back once, while aborted and missing chunks are never retried', async () => {
  const gate = Promise.withResolvers()
  const sent = []
  const fetchChunk = dandiChunkFetch([root], async request => {
    sent.push(request.url)
    if (sent.length <= 6) await gate.promise
    if (request.url.startsWith(root)) return new Response('canonical')
    if (!request.url.includes('dualstack')) throw new TypeError('blocked')
    if (request.url.endsWith('/0/8')) {
      await new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason)))
    }
    return new Response(null, { status: 404 })
  })
  const pending = Array.from({ length: 6 }, (_, i) => fetchChunk(new Request(root + '0/' + i)))
  assert.equal(await (await fetchChunk(new Request(root + '0/6'))).text(), 'canonical')
  assert.equal(sent.at(-1), root + '0/6')
  assert.equal((await fetchChunk(new Request(root + '0/7'))).status, 404)
  const controller = new AbortController()
  const aborted = fetchChunk(new Request(root + '0/8'), { signal: controller.signal })
  controller.abort()
  await assert.rejects(aborted, { name: 'AbortError' })
  assert.equal(sent.length, 10)
  assert.ok(sent.slice(8).every(url => url.includes('dualstack')))
  gate.resolve()
  await Promise.all(pending)
})

test('a silent endpoint times out, and a successful response body stays bound to its caller', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = Promise.withResolvers()
  const signals = []
  const fetchChunk = dandiChunkFetch([root], async request => {
    if (request.url.startsWith(root)) {
      if (!request.url.endsWith('/0/6')) await gate.promise
      return new Response('canonical')
    }
    signals.push(request.signal)
    if (signals.length === 1) {
      await new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason)))
    }
    return new Response('regional')
  })
  const pending = Array.from({ length: 6 }, (_, i) => fetchChunk(new Request(root + '0/' + i)))
  const blocked = fetchChunk(new Request(root + '0/6'))
  t.mock.timers.tick(4000)
  assert.equal(await (await blocked).text(), 'canonical')
  assert.equal(signals[0].aborted, true)
  const controller = new AbortController()
  const response = await fetchChunk(new Request(root + '0/7'), { signal: controller.signal })
  t.mock.timers.tick(8000)
  assert.equal(signals[1].aborted, false)
  assert.equal(await response.text(), 'regional')
  controller.abort()
  assert.equal(signals[1].aborted, true)
  gate.resolve()
  await Promise.all(pending)
})
