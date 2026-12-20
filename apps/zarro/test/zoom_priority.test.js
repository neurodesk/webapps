import assert from 'node:assert/strict'
import test from 'node:test'
import { isVisibleRequest, prioritiseZoom } from '../src/zoom_priority.ts'

test('a same-level pan drops old positions even when the grid objects are shared', () => {
  const level = { index: 2, width: 128 }
  const view = (...tiles) => ({ level, tiles: tiles.map(tile => ({ tile })) })
  const left = { x: 0, y: 1 }
  const right = { x: 1, y: 1 }
  const consumer = { tiles: [left] }
  assert.equal(isVisibleRequest(view({ ...left }, right), consumer), true)
  const moved = view(right)
  assert.equal(isVisibleRequest(moved, consumer), false)
  assert.equal(isVisibleRequest(moved, { tiles: [{ ...right }] }), true)
})

test('wheel priority uses the visible level, centre and both sides of a high-DPI tile corner', () => {
  const screen = { widthCss: 400, heightCss: 300, devicePixelRatio: 2 }
  const tiles = Array.from({ length: 48 }, (_, i) => ({
    key: i, level: { index: 2 }, tile: { x: i % 8, y: Math.floor(i / 8) },
    screenX: (i % 8) * 100, screenY: Math.floor(i / 8) * 100,
    screenWidth: 100, screenHeight: 100,
  }))
  let request
  const slide = {
    visibleTiles: () => ({ tiles, fallback: [{ ...tiles[14], key: 'coarse' }] }),
    screenToSlide: (x, y) => ({ x: x * 5, y: (300 - y) * 3 }),
    createRequestOwner: kind => ({
      want(wanted, focus) {
        request = { kind, keys: wanted.map(tile => tile.key), focus }
      },
      release() { request = null },
    }),
  }
  const zoom = prioritiseZoom(slide, screen, { x: 304, y: 54 })
  assert.deepEqual(request, {
    kind: 'readout', keys: [28, 14, 5, 6, 13], focus: { x: 1000, y: 450 },
  })
  const task = (...indices) => ({
    signal: new AbortController().signal,
    tiles: indices.map(i => tiles[i].tile),
  })
  assert.equal(zoom.level, 2)
  assert.equal(zoom.priority([task(0, 5)]), 'nearby')
  assert.equal(zoom.priority([task(14), task(28)]), 'centre')
  assert.equal(zoom.priority([task(5), task(14), { ...task(28), signal: AbortSignal.abort() }]), 'pointer')
  assert.equal(zoom.priority([task(9)]), 'active')
  zoom.release()
  assert.equal(request, null)
  prioritiseZoom(slide, screen, { x: 225, y: 175 })
  assert.deepEqual(request.keys, [28])
})

test('a pointer over padding or beyond the canvas leaves ordinary centre priority alone', () => {
  const screen = { widthCss: 180, heightCss: 120 }
  const slide = {
    visibleTiles: () => ({
      tiles: [{ screenX: -20, screenY: 40, screenWidth: 220, screenHeight: 40 }],
    }),
  }
  for (const [x, y] of [[-1, 60], [180, 60], [80, 30], [80, 81]]) {
    assert.equal(prioritiseZoom(slide, screen, { x, y }), null)
  }
})
