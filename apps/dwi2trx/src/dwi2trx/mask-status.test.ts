/**
 * Verify tensor-worker mask fallback progress wording stays clear, calm, and within
 * the 90-character status-line budget.
 * Run: node --experimental-strip-types src/dwi2trx/mask-status.test.ts
 */

import assert from 'node:assert/strict'
import { formatTensorProgressMessage } from './mask-status.ts'

const STATUS_MAX_CHARS = 90

const masked = formatTensorProgressMessage(null)
assert.equal(masked, 'Fitting the diffusion tensor (niimath dtifit)…')
assert.ok(masked.length <= STATUS_MAX_CHARS)

const noAdapter = formatTensorProgressMessage('requestAdapter returned null')
assert.equal(
  noAdapter,
  'WebGPU unavailable for automatic brain masking — fitting tensor without a brain mask.',
)
assert.ok(!/failed|requestAdapter/i.test(noAdapter))
assert.ok(noAdapter.length <= STATUS_MAX_CHARS)

const flaggedUnavailable = formatTensorProgressMessage('unsupported browser', { webgpuUnavailable: true })
assert.equal(flaggedUnavailable, noAdapter)

const software = formatTensorProgressMessage('WebGPU adapter is software-rendered', { webgpuUnavailable: true })
assert.equal(
  software,
  'Software WebGPU detected — skipping brain mask and fitting tensor unmasked.',
)
assert.ok(software.length <= STATUS_MAX_CHARS)

const networkFallback = formatTensorProgressMessage('HTTP 503 loading model')
assert.equal(
  networkFallback,
  'Skipping automatic brain mask — fitting tensor without a brain mask.',
)
assert.ok(!/failed/i.test(networkFallback))
assert.ok(networkFallback.length <= STATUS_MAX_CHARS)

console.log('mask-status.test: OK')
