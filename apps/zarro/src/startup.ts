import { readInitialShare, StartupMetadata } from './initial_share.ts'

export const startupMetadata = new StartupMetadata()
const initialShare = readInitialShare(window.location.search)

// On hosts without isolation headers the service worker may replace the first
// page. Wait for that decision only for speculative work, never for the viewer.
const willReload = !window.crossOriginIsolated && 'coiWillReload' in window && window.coiWillReload
let viewerStarted = false
void Promise.all([initialShare, willReload]).then(([share, reloading]) => {
  if (!reloading && !viewerStarted) startupMetadata.start(share)
})

export function takeInitialShare() {
  viewerStarted = true
  return initialShare
}
