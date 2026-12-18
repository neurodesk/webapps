import assert from 'node:assert/strict'
import test from 'node:test'
import { TileDrawBatch } from '../src/tile_draw_batch.ts'

const tile = 64 * 64 * 2

function pane(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  t.mock.method(performance, 'now', () => Date.now())
  const batch = new TileDrawBatch()
  const wake = t.mock.fn()
  const draw = (decoded, pending, resident = decoded) => {
    const slide = { pendingCount: pending, cacheBytes: resident * tile, stats: { decodedBytes: decoded * tile } }
    if (batch.defer(slide, wake)) return false
    batch.didDraw(slide)
    return true
  }
  return { batch, draw, wake }
}

test('a stream of arrivals schedules just one wakeup and cannot postpone a periodic paint', (t) => {
  const { draw, wake } = pane(t)
  assert.equal(draw(0, 32), true)
  assert.equal(draw(1, 31), true)
  for (let i = 1; i <= 4; i++) {
    t.mock.timers.tick(20)
    assert.equal(draw(1 + i, 31 - i), false)
  }
  t.mock.timers.tick(14)
  assert.equal(wake.mock.callCount(), 0)
  t.mock.timers.tick(1)
  assert.equal(wake.mock.callCount(), 1)
  assert.equal(draw(5, 27), true)
  t.mock.timers.tick(100)
  assert.equal(wake.mock.callCount(), 1)
})

test('large uploads beat the timer even when the live cache shrinks under eviction', (t) => {
  const { draw, wake } = pane(t)
  draw(0, 200)
  draw(100, 100)
  t.mock.timers.tick(16)
  assert.equal(draw(108, 92, 100), false)
  assert.equal(draw(124, 76, 98), true)
  t.mock.timers.tick(100)
  assert.equal(wake.mock.callCount(), 0)
})

test('navigation, the first new tiles and final completion paint immediately and cancel old timers', (t) => {
  const { batch, draw, wake } = pane(t)
  draw(0, 200)
  draw(1, 199)
  assert.equal(draw(2, 198), false)
  batch.invalidateView()
  assert.equal(draw(2, 20), true)
  assert.equal(draw(3, 19), true)
  assert.equal(draw(4, 18), false)
  assert.equal(draw(5, 0), true)
  t.mock.timers.tick(100)
  assert.equal(wake.mock.callCount(), 0)
})

test('discarding a pane with a deferred redraw leaves no callback for its replacement', (t) => {
  const { batch, draw, wake } = pane(t)
  draw(0, 32)
  draw(1, 31)
  assert.equal(draw(2, 30), false)
  batch.invalidateView()
  t.mock.timers.tick(500)
  assert.equal(wake.mock.callCount(), 0)
  assert.equal(draw(0, 12), true)
  assert.equal(draw(1, 11), true)
})
