import assert from 'node:assert/strict'
import test from 'node:test'
import { hostingCatalog, initialSource } from '../src/catalog.ts'

const page = (attributes) => ({
  documentElement: { getAttribute: (name) => attributes[name] ?? null },
})

test('the hosting page selects NextBrain for microscopy and DANDI elsewhere', () => {
  for (const catalog of [null, 'microscopy', 'neuro', 'preclinical', 'msk', 'unknown', 'toString']) {
    const doc = page(catalog ? { 'data-neurodesk-catalog': catalog } : {})
    const source = initialSource(null, hostingCatalog(doc))
    assert.equal(source, catalog === 'microscopy' ? 'nextbrain' : 'dandi', String(catalog))
  }
})

test('a source named in the link wins over the catalogue default', () => {
  assert.equal(initialSource('dandi', 'microscopy'), 'dandi')
  assert.equal(initialSource('nextbrain', 'neuro'), 'nextbrain')
  assert.equal(initialSource('custom', null), 'custom')
  assert.equal(initialSource('custom', 'neuro'), 'custom')
})

test('an unknown requested source falls back to the catalogue default', () => {
  assert.equal(initialSource('synthetic', 'microscopy'), 'nextbrain')
  assert.equal(initialSource('', null), 'dandi')
})
