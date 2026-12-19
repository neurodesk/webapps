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
  for (const path of ['s0/1.2.4', '0/c/4/5/6']) {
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
  await fetchChunk(new Request(url, { method: 'POST', body: 'payload' }))
  assert.equal(await sent.at(-1).text(), 'payload')
  gate.resolve()
  await Promise.all(pending)
  await fetchChunk(new Request(url))
  assert.equal(sent.at(-1).url, url)
})

test('late regional headers are discarded and the same host can recover after a cooldown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const gate = Promise.withResolvers()
  const late = Promise.withResolvers()
  let discarded = false
  const attempts = []
  const fetchChunk = dandiChunkFetch([root], async request => {
    if (request.url.startsWith(root)) {
      if (!request.url.endsWith('/0/6')) await gate.promise
      return new Response('canonical')
    }
    attempts.push(request.url)
    if (attempts.length === 1) return late.promise
    return new Response('regional')
  })
  const pending = Array.from({ length: 6 }, (_, i) => fetchChunk(new Request(root + '0/' + i)))
  const read = () => fetchChunk(new Request(root + '0/6'))
  const first = read()
  t.mock.timers.tick(4000)
  late.resolve(new Response(new ReadableStream({ cancel() { discarded = true } })))
  assert.equal(await (await first).text(), 'canonical')
  assert.equal(discarded, true)
  assert.equal(await (await read()).text(), 'regional')
  assert.notEqual(attempts[1], attempts[0])
  now = 61_000
  assert.equal(await (await read()).text(), 'regional')
  assert.equal(attempts[2], attempts[0])
  gate.resolve()
  await Promise.all(pending)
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

test('regional rate limits reach the retry policy without retrying on another host', async () => {
  const gate = Promise.withResolvers()
  const requests = []
  const fetchChunk = dandiChunkFetch([root], async request => {
    requests.push(request.url)
    if (requests.length <= 6) await gate.promise
    if (request.url.startsWith(root)) return new Response('ok')
    const status = request.url.endsWith('/6') ? 429 : 503
    return new Response(null, { status, headers: { 'Retry-After': '3' } })
  })
  const pending = Array.from({ length: 6 }, (_, i) => fetchChunk(new Request(root + '0/' + i)))
  try {
    const responses = await Promise.all([6, 7].map(i => fetchChunk(new Request(root + '0/' + i))))
    assert.deepEqual(responses.map(r => [r.status, r.headers.get('Retry-After')]), [[429, '3'], [503, '3']])
    assert.equal(requests.length, 8)
  } finally {
    gate.resolve()
    await Promise.all(pending)
  }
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
