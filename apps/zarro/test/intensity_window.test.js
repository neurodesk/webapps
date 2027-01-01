import assert from 'node:assert/strict'
import test from 'node:test'
import {
  IntensityWindowEstimator,
  isGenericDtypeWindow,
  resolveIntensityWindow,
} from '../src/intensity_window.ts'

test('recognises the generic uint16 display range from rounded share controls', () => {
  assert.equal(
    isGenericDtypeWindow('uint16', { min: 0.5, max: 65535.5 }),
    true,
  )
  assert.equal(
    isGenericDtypeWindow('uint16', { min: 0, max: 6500 }),
    false,
  )
})

test('estimates a useful uint16 window while ignoring zero background', () => {
  const values = new Uint16Array(4096)
  for (let index = 512; index < values.length; index++) {
    values[index] = 800 + ((index * 37) % 5701)
  }

  const estimator = new IntensityWindowEstimator('uint16')
  const window = estimator.observe(
    new Uint8Array(values.buffer, values.byteOffset, values.byteLength),
  )

  assert.ok(window)
  assert.equal(window.min, 0)
  assert.ok(window.max >= 6000)
  assert.ok(window.max <= 6500)
})

test('automatic windowing accumulates signal across chunks and excludes a lone hot pixel', () => {
  const estimator = new IntensityWindowEstimator('uint16')
  const stored = { min: 100, max: 500 }
  const background = estimator.observe(new Uint8Array(4096))
  assert.deepEqual(resolveIntensityWindow(stored, background, true), stored)

  // Of 200 nonzero samples, the 199th in sorted order is in the first chunk.
  const first = new Uint16Array(32).fill(2048)
  const second = new Uint16Array(168).fill(1024)
  second[167] = 65535
  estimator.observe(new Uint8Array(first.buffer))
  const estimate = estimator.observe(new Uint8Array(second.buffer))
  assert.deepEqual(resolveIntensityWindow(stored, estimate, true), { min: 0, max: 2048 })
  assert.deepEqual(resolveIntensityWindow(stored, estimate, false), stored)
})
