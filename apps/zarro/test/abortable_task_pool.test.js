import assert from 'node:assert/strict'
import test from 'node:test'
import { AbortableTaskPool } from '../src/abortable_task_pool.ts'

test('slow backlogged reads ramp up to a bound and return to the initial limit after draining', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const pool = new AbortableTaskPool(2, 4)
  const signal = new AbortController().signal
  const pending = []
  const run = () => pool.run(signal, async () => {
    const gate = Promise.withResolvers()
    pending.push(gate)
    await gate.promise
  })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const reads = Array.from({ length: 9 }, run)
  await tick()
  assert.equal(pending.length, 2)
  // A quick response leaves just one slot for the next read.
  now += 5
  pending.shift().resolve()
  await tick()
  assert.equal(pending.length, 2)
  for (const expected of [3, 4, 4]) {
    now += 200
    pending.shift().resolve()
    await tick()
    assert.equal(pending.length, expected)
  }
  while (pending.length) {
    for (const gate of pending.splice(0)) gate.resolve()
    await tick()
  }
  await Promise.all(reads)
  const fresh = Array.from({ length: 3 }, run)
  await tick()
  assert.equal(pending.length, 2)
  for (const gate of pending.splice(0)) gate.resolve()
  await tick()
  pending[0].resolve()
  await Promise.all(fresh)
})

test('a throttle burst cuts concurrency once and a successful retry cannot raise it', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const pool = new AbortableTaskPool(4, 8)
  const signal = new AbortController().signal
  const active = []
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const tasks = Array.from({ length: 14 }, () => pool.run(signal, () => {
    const gate = Promise.withResolvers()
    active.push(gate)
    return gate.promise
  }))
  await tick()
  assert.equal(active.length, 4)
  pool.backOff(1000)
  pool.backOff(2000)
  now = 1500
  for (const gate of active.splice(0)) gate.resolve()
  await tick()
  assert.equal(active.length, 2)
  // Results started during Retry-After are still ineligible for ramp-up.
  now = 2250
  for (const gate of active.splice(0)) gate.resolve()
  await tick()
  assert.equal(active.length, 2)
  now += 150
  active.shift().resolve()
  await tick()
  assert.equal(active.length, 3)
  while (active.length) {
    for (const gate of active.splice(0)) gate.resolve()
    await tick()
  }
  await Promise.all(tasks)
})

test('sustained throttling can step down again before the last retry delay expires', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const pool = new AbortableTaskPool(8, 16)
  const signal = new AbortController().signal
  const gate = Promise.withResolvers()
  const started = []
  // Responses keep coming every 800 ms. Two reductions are due by 1600 ms.
  for (now of [0, 800, 1600]) pool.backOff()
  const tasks = Array.from({ length: 6 }, (_, i) => pool.run(signal, async () => {
    started.push(i)
    await gate.promise
  }))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(started, [0, 1])
  gate.resolve()
  await Promise.all(tasks)
})

test('single-origin reads stay in the priority queue after repeated slow responses', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const pool = new AbortableTaskPool(2, 8)
  pool.limitToInitial()
  const signal = new AbortController().signal
  const started = []
  const gates = Array.from({ length: 5 }, () => Promise.withResolvers())
  const tasks = gates.map((gate, i) => pool.run(signal, () => {
    started.push(i)
    return gate.promise
  }, () => i === 4 ? 'active' : 'visible'))
  await new Promise(resolve => setImmediate(resolve))
  now += 500
  gates[0].resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(started, [0, 1, 4])
  for (const gate of gates) gate.resolve()
  await Promise.all(tasks)
})

test('runs at the configured concurrency and cancels obsolete queued work', async () => {
  const pool = new AbortableTaskPool(2)
  const activeController = new AbortController()
  const obsoleteController = new AbortController()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let active = 0
  let maximumActive = 0
  const started = []
  const run = (name, signal = activeController.signal) =>
    pool.run(signal, async () => {
      started.push(name)
      active++
      maximumActive = Math.max(maximumActive, active)
      await gate
      active--
      return name
    })

  const first = run('first')
  const second = run('second')
  const obsolete = run('obsolete', obsoleteController.signal)
  await Promise.resolve()
  obsoleteController.abort(new DOMException('superseded', 'AbortError'))

  await assert.rejects(obsolete, { name: 'AbortError' })
  assert.deepEqual(started, ['first', 'second'])
  assert.equal(maximumActive, 2)
  release()
  assert.equal(await first, 'first')
  assert.equal(await second, 'second')
})

test('releases an active slot immediately when obsolete work is aborted', async () => {
  const pool = new AbortableTaskPool(1)
  const obsoleteController = new AbortController()
  const never = new Promise(() => {})
  const started = []

  const obsolete = pool.run(obsoleteController.signal, async () => {
    started.push('obsolete')
    await never
  })
  await Promise.resolve()

  const replacement = pool.run(new AbortController().signal, async () => {
    started.push('replacement')
    return 'ready'
  })
  obsoleteController.abort(new DOMException('superseded', 'AbortError'))

  await assert.rejects(obsolete, { name: 'AbortError' })
  assert.equal(await replacement, 'ready')
  assert.deepEqual(started, ['obsolete', 'replacement'])
})

test('navigation holds starts, discards intermediate tiles and dispatches the newly active pane first', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pool = new AbortableTaskPool(1)
  const obsolete = new AbortController()
  const live = new AbortController()
  let focused = 'axial'
  const started = []
  const enqueue = (plane, tile, signal = live.signal) =>
    pool.run(signal, async () => started.push(tile), () =>
      focused === plane ? 'active' : 'visible',
    )

  pool.deferStarts(120, 450)
  const axial = enqueue('axial', 'axial centre')
  const outdated = enqueue('coronal', 'intermediate level', obsolete.signal)
  const coronal = enqueue('coronal', 'coronal centre')
  const edge = enqueue('coronal', 'coronal edge')
  t.mock.timers.tick(100)
  focused = 'coronal'
  pool.deferStarts(120, 450)
  obsolete.abort()
  await assert.rejects(outdated, { name: 'AbortError' })
  t.mock.timers.tick(119)
  await Promise.resolve()
  assert.deepEqual(started, [])
  t.mock.timers.tick(1)
  await Promise.all([axial, coronal, edge])
  assert.deepEqual(started, ['coronal centre', 'coronal edge', 'axial centre'])
})

test('a moving zoom centre reorders deferred reads while leaving slots for other panes', async () => {
  const pool = new AbortableTaskPool(1)
  const signal = new AbortController().signal
  const started = []
  // The previous view has already used both ordinary active starts.
  await pool.run(signal, async () => {}, () => 'active')
  await pool.run(signal, async () => {}, () => 'active')
  const priorities = ['centre', 'pointer', 'visible', 'active', 'active', 'fallback', 'nearby']
  pool.deferStarts(100, 500)
  const queued = priorities.map((_, i) =>
    pool.run(signal, async () => started.push(i), () => priorities[i]),
  )
  priorities[0] = 'active'
  priorities[1] = 'active'
  priorities[3] = 'pointer'
  priorities[4] = 'centre'
  pool.resumeStarts()
  await Promise.all(queued)
  assert.deepEqual(started, [4, 3, 2, 6, 0, 1, 5])
})

test('a zoom tile spanning many chunks cannot starve a second pane', async () => {
  const pool = new AbortableTaskPool(1)
  const signal = new AbortController().signal
  const started = []
  pool.deferStarts(100, 500)
  const reads = Array.from({ length: 10 }, (_, i) =>
    pool.run(signal, async () => started.push(i), () => i === 9 ? 'visible' : 'centre'),
  )
  pool.resumeStarts()
  await Promise.all(reads)
  assert.deepEqual(started, [0, 1, 2, 3, 9, 4, 5, 6, 7, 8])
})

test('continued panning leaves room for other panes and releasing flushes immediately', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pool = new AbortableTaskPool(1)
  const signal = new AbortController().signal
  const started = []
  const enqueue = (tile, focused) =>
    pool.run(signal, async () => started.push(tile), () => focused ? 'active' : 'visible')
  pool.deferStarts(75, 200)
  const pending = [
    pool.run(signal, async () => started.push('coarse'), () => 'fallback'),
    enqueue('sagittal', false),
    enqueue('axial centre', true),
    enqueue('axial neighbour', true),
    enqueue('axial edge', true),
  ]
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(60)
    pool.deferStarts(75, 200)
  }
  await Promise.resolve()
  assert.deepEqual(started, [])
  t.mock.timers.tick(20)
  await Promise.all(pending)
  assert.deepEqual(started, ['axial centre', 'axial neighbour', 'sagittal', 'axial edge', 'coarse'])

  pool.deferStarts(75, 200)
  const last = enqueue('release', true)
  pool.resumeStarts()
  await last
  assert.equal(started.at(-1), 'release')
})

test('deferred gesture resume syncs pending view changes before dispatching queued work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pool = new AbortableTaskPool(1)
  const stale = new AbortController()
  const live = new AbortController()
  let centre = 'old'
  const started = []
  const enqueue = (name, signal = live.signal) =>
    pool.run(signal, async () => started.push(name), () =>
      name === centre ? 'centre' : 'active',
    )

  pool.deferStarts(110, 500, () => {
    stale.abort()
    centre = 'new-centre'
    void enqueue('new-centre')
  })
  const abandoned = enqueue('old', stale.signal)
  const other = enqueue('other')
  t.mock.timers.tick(110)
  await assert.rejects(abandoned, { name: 'AbortError' })
  await other
  assert.deepEqual(started, ['new-centre', 'other'])
})
