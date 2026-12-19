import { readInitialShare, StartupMetadata } from './initial_share.ts'
import { dandiRevision, hasOpening, type PlaneRevision } from './opening_revision.ts'

export const startupMetadata = new StartupMetadata()
const initialShare = readInitialShare(window.location.search)
let earlyRevision: Promise<PlaneRevision | null> | undefined
let expires = 0
const openingController = new AbortController()

// On hosts without isolation headers the service worker may replace the first
// page. Wait for that decision only for speculative work, never for the viewer.
const willReload = !window.crossOriginIsolated && 'coiWillReload' in window && window.coiWillReload
let viewerStarted = false
Promise.all([initialShare, willReload])
  .then(([share, reloading]) => {
    if (reloading || viewerStarted) return
    startupMetadata.start(share)
    const roots = share.active?.storeUrls ?? share.storeUrls
    if ((share.active?.source ?? share.params.get('source')) === 'dandi' && hasOpening(roots)) {
      earlyRevision = dandiRevision(roots, openingController.signal)
      expires = performance.now() + 15_000
    }
  })
  .catch(() => {
    // Discard a partial preload. The viewer still opens the share on demand.
    startupMetadata.dispose()
  })

export function takeInitialShare() {
  viewerStarted = true
  return initialShare
}

export function takeDandiRevision(roots: readonly string[], lifetime: AbortSignal) {
  const revision = earlyRevision
  earlyRevision = undefined
  if (revision && hasOpening(roots) && performance.now() < expires) {
    if (lifetime.aborted) openingController.abort()
    else lifetime.addEventListener('abort', () => openingController.abort(), { once: true })
    return revision
  }
  if (revision) openingController.abort()
  return dandiRevision(roots, lifetime)
}
