import * as mindgrab from '@brainchop/core'
import { type SegmentOptions } from '@brainchop/core'
import { withBackendChoice } from '@neurodesk/runtime-support/mindgrab/backend'
import { segmentForQc } from '@neurodesk/browserqc'
import { parseModel } from './models'

const segmenter = withBackendChoice(mindgrab)

self.onmessage = async ({ data }: MessageEvent<unknown>) => {
  try {
    if (!data || typeof data !== 'object' || !('input' in data) || !(data.input instanceof Uint8Array)
      || !('backend' in data) || (data.backend !== 'auto' && data.backend !== 'cpu')
      || !('assetPath' in data) || typeof data.assetPath !== 'string' || !('model' in data)) throw new Error('Invalid segmentation request.')
    const model = parseModel(data.model)
    const options = { backend: data.backend, worker: false, assetPath: data.assetPath, timeoutMs: 15 * 60_000 } satisfies Omit<SegmentOptions, 'model'>
    const result = await segmentForQc(segmenter, data.input, model, options)
    const images = result.kind === 'pve' ? [result.tissues.csf, result.tissues.gm, result.tissues.wm] : [result.image]
    self.postMessage(result, { transfer: [result.mask, ...images] })
  } catch (error) {
    const base = error instanceof Error ? error.message : String(error)
    const rawLog = error && typeof error === 'object' && 'log' in error ? (error as { log?: unknown }).log : undefined
    const lines = Array.isArray(rawLog)
      ? rawLog.map(String).map((line) => line.trim()).filter(Boolean)
      : typeof rawLog === 'string'
        ? rawLog.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        : []
    const detail = lines.at(-1)
    const message = detail && !base.includes(detail) ? `${base}: ${detail}` : base
    self.postMessage({ error: message })
  }
}
