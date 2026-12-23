import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { JSDOM } from 'jsdom'

const indexHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8')

test('ratings require inspection, export MRIQC fields and reset on a new image', async () => {
  const dom = new JSDOM(indexHtml)
  const previousDocument = globalThis.document
  const previousNow = Date.now
  let now = 1000
  globalThis.document = dom.window.document
  Date.now = () => now
  let clearRating
  try {
    const mod = await import('../src/rate.ts')
    const { resetRating, readRating } = mod
    clearRating = mod.clearRating
    const doc = dom.window.document
    const save = doc.querySelector('#rateSave')
    const hint = doc.querySelector('#rateHint')
    const rating = doc.querySelector('#rating')
    const comments = doc.querySelector('#rateComments')
    assert.equal(save.disabled, true)
    assert.equal(hint.textContent, 'Load an image to rate it.')
    resetRating()
    rating.value = '1.2'
    rating.dispatchEvent(new dom.window.Event('input'))
    assert.equal(save.disabled, true)
    assert.equal(hint.textContent, 'Review image before saving (10s remaining)')
    assert.equal(doc.querySelector('#ratingValue').textContent, '1.2 · Exclude')
    now += 10001
    comments.value = 'Motion affected this scan'
    comments.dispatchEvent(new dom.window.Event('input'))
    doc.querySelector('input[name="head-motion"]').checked = true
    assert.equal(save.disabled, false)
    assert.equal(hint.textContent, 'Ready to download rating.')
    assert.deepEqual(readRating('scan.nii'), {
      dataset: '<unset>', subject: 'scan.nii', rating: '1.2', confidence: '2',
      artifacts: ['head-motion'], comments: 'Motion affected this scan', time_sec: 10.001,
    })
    resetRating()
    assert.equal(save.disabled, true)
    assert.equal(hint.textContent, 'Review image before saving (10s remaining)')
    assert.equal(readRating('next.nii').comments, '')
    assert.deepEqual(readRating('next.nii').artifacts, [])
  } finally {
    clearRating?.()
    globalThis.document = previousDocument
    Date.now = previousNow
    dom.window.close()
  }
})

test('rating countdown requires both 10 s review and user interaction before unlocking download', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 5000 })
  const dom = new JSDOM(indexHtml)
  const { createRatingController } = await import('../src/rate.ts')
  const controller = createRatingController(dom.window.document)
  try {
    const doc = dom.window.document
    const save = doc.querySelector('#rateSave')
    const hint = doc.querySelector('#rateHint')
    const rating = doc.querySelector('#rating')
    const comments = doc.querySelector('#rateComments')

    // Editing before any image loads must not enable Download rating.
    comments.value = 'Before load'
    comments.dispatchEvent(new dom.window.Event('input'))
    t.mock.timers.tick(15000)
    assert.equal(save.disabled, true)
    assert.equal(hint.textContent, 'Load an image to rate it.')

    // Loading an image starts a live 10 s countdown; untouched defaults stay locked at 10 s.
    controller.resetRating()
    assert.equal(save.disabled, true)
    assert.equal(hint.textContent, 'Review image before saving (10s remaining)')

    t.mock.timers.tick(4000)
    assert.equal(save.disabled, true)
    assert.equal(hint.textContent, 'Review image before saving (6s remaining)')

    t.mock.timers.tick(6000)
    assert.equal(save.disabled, true)
    assert.equal(hint.textContent, 'Adjust rating or add a note to save.')

    // Once the reviewer interacts after 10 s, Download rating unlocks immediately.
    comments.value = 'Checked slices'
    comments.dispatchEvent(new dom.window.Event('input'))
    assert.equal(save.disabled, false)
    assert.equal(hint.textContent, 'Ready to download rating.')

    // Interacting during the countdown unlocks automatically when the 10 s timer finishes.
    controller.resetRating()
    t.mock.timers.tick(2000)
    rating.value = '3.5'
    rating.dispatchEvent(new dom.window.Event('input'))
    assert.equal(save.disabled, true)
    assert.equal(hint.textContent, 'Review image before saving (8s remaining)')

    t.mock.timers.tick(8000)
    assert.equal(save.disabled, false)
    assert.equal(hint.textContent, 'Ready to download rating.')
  } finally {
    controller.clearRating()
    dom.window.close()
  }
})

test('resetRating restarts the timer and clearRating cancels pending unlock', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 10000 })
  const dom = new JSDOM(indexHtml)
  const { createRatingController } = await import('../src/rate.ts')
  const controller = createRatingController(dom.window.document)
  try {
    const doc = dom.window.document
    const save = doc.querySelector('#rateSave')
    const hint = doc.querySelector('#rateHint')

    controller.resetRating()
    t.mock.timers.tick(7000)
    assert.equal(hint.textContent, 'Review image before saving (3s remaining)')

    // Loading a new image cancels the old timer so it does not unlock 3 s later.
    controller.resetRating()
    t.mock.timers.tick(4000)
    assert.equal(save.disabled, true)
    assert.equal(hint.textContent, 'Review image before saving (6s remaining)')

    // Clearing (e.g. failed load or teardown) cancels the countdown completely.
    controller.clearRating()
    assert.equal(save.disabled, true)
    assert.equal(hint.textContent, 'Load an image to rate it.')
    t.mock.timers.tick(15000)
    assert.equal(save.disabled, true)
    assert.equal(hint.textContent, 'Load an image to rate it.')
  } finally {
    controller.clearRating()
    dom.window.close()
  }
})
