import assert from 'node:assert/strict'
import test from 'node:test'
import { RecentSlices } from '../src/recent_slices.ts'

function view(cacheBytes, cachedLevel = null) {
  return {
    cachedLevel,
    source: { releasePlaneBuffers() { this.released = true } },
    slide: {
      cacheBytes,
      pendingCount: 0,
      stats: { failures: 0 },
      disposed: 0,
      dispose() {
        this.disposed++
        this.cacheBytes = 0
      },
    },
  }
}

test('recent slices evict by bytes and refresh recency when a slice is revisited', () => {
  const recent = new RecentSlices(100)
  const a = view(45)
  const b = view(50)
  const c = view(55)
  recent.put('axial', 0, a)
  recent.put('axial', 1, b)
  assert.equal(a.source.released, true)
  const revisit = recent.take('axial', 0, null)
  assert.equal(revisit, a)
  recent.put('axial', 0, revisit)
  recent.put('axial', 2, c)
  assert.equal(b.slide.disposed, 1)
  assert.equal(recent.take('axial', 1, null), undefined)
  assert.equal(recent.take('axial', 0, null), a)
  recent.clear('axial')
  assert.equal(c.slide.disposed, 1)
  assert.equal(a.slide.disposed, 0)
  assert.equal(recent.take('axial', 2, null), undefined)
})

test('a ninth inactive slice evicts the oldest even for tiny views and rejects changed grids', () => {
  const recent = new RecentSlices(1_000_000)
  const views = Array.from({ length: 9 }, () => view(32, 3))
  views.forEach((item, index) => recent.put('axial', index, item))
  assert.equal(views[0].slide.disposed, 1)
  assert.equal(recent.take('axial', 1, 3), views[1])
  assert.equal(recent.take('axial', 2, null), undefined)
  assert.equal(views[2].slide.disposed, 1)
  recent.clear('axial')
  assert.deepEqual(views.map(v => v.slide.disposed), [1, 0, 1, 1, 1, 1, 1, 1, 1])
})

test('oversized, empty, failed and still-loading slides leave the settled working set intact', () => {
  const recent = new RecentSlices(100)
  const active = view(100)
  recent.put('axial', 0, active)
  const pending = view(20)
  pending.slide.pendingCount = 1
  const failed = view(10)
  failed.slide.stats.failures = 1
  for (const item of [view(101), view(0), failed, pending]) {
    recent.put('axial', 1, item)
    assert.equal(item.slide.disposed, 1)
    assert.equal(recent.take('axial', 1, null), undefined)
  }
  assert.equal(recent.take('axial', 0, null), active)
})

test('a zoomed slice can borrow idle space without sharing indices or disposals across planes', () => {
  const recent = new RecentSlices(32)
  const small = view(6)
  const large = view(25)
  recent.put('axial', 2, small)
  recent.put('coronal', 2, large)
  assert.equal(recent.take('sagittal', 2, null), undefined)
  // An eviction must subtract the bytes at insertion, even if the
  // renderer has since dropped the resident data.
  small.slide.cacheBytes = 0
  const extra = view(6)
  recent.put('sagittal', 2, extra)
  assert.equal(small.slide.disposed, 1)
  assert.equal(large.slide.disposed, 0)
  recent.clear('coronal')
  assert.equal(large.slide.disposed, 1)
  assert.equal(recent.take('sagittal', 2, null), extra)
})
