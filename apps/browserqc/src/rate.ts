/**
 * Manual quality rating, as in MRIQC's report widget: the same fields, the same JSON keys
 * (so MRIQC's rating tools read it) and the same 10 s minimum before Save unlocks.
 */

// MRIQC artifact keys and labels.
const ARTIFACTS = [
  ['head-motion', 'Head motion artifacts'],
  ['eye-spillover', 'Eye spillover through PE axis'],
  ['noneye-spillover', 'Non-eye spillover through PE axis'],
  ['coil-failure', 'Coil failure'],
  ['noise-global', 'Global noise'],
  ['noise-local', 'Local noise'],
  ['em-perturbation', 'EM interference/perturbation'],
  ['wrap-around', 'Problematic FoV prescription / wrap-around'],
  ['ghost-aliasing', 'Aliasing ghosts'],
  ['ghost-other', 'Other ghosts (for example, RF spoiling)'],
  ['inu', 'Intensity non-uniformity (B1 bias)'],
  ['field-variation', 'Temporal B1 field non-uniformity variation'],
  ['processing', 'Processing such as denoising, defacing or resamplings happened'],
  ['uncategorized', 'Other uncategorized artifact(s)'],
] satisfies readonly (readonly [string, string])[]

export const MIN_RATING_SECONDS = 10 // MRIQC's MINIMUM_RATING_TIME: discourages click-through ratings

const MIN_RATING_MS = MIN_RATING_SECONDS * 1000
const IDLE_HINT = 'Load an image to rate it.'
const INTERACTION_HINT = 'Adjust rating or add a note to save.'
const READY_HINT = 'Ready to download rating.'

function unrefTimer(handle: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  ;(handle as { unref?: () => void }).unref?.()
}

export interface RatingController {
  resetRating(): void
  clearRating(): void
  readRating(subject: string): {
    dataset: string
    subject: string
    rating: string
    artifacts: string[]
    time_sec: number
    confidence: string
    comments: string
  }
}

export function createRatingController(root: Document = document): RatingController {
  function $<T extends HTMLElement>(id: string): T {
    const element = root.querySelector<T>(`#${id}`)
    if (!element) throw new Error(`Missing rating control ${id}`)
    return element
  }

  const form = $<HTMLFormElement>('rateForm')
  const slider = $<HTMLInputElement>('rating')
  const confidence = $<HTMLInputElement>('rateConfidence')
  const comments = $<HTMLTextAreaElement>('rateComments')
  const artifacts = $('rateArtifacts')
  const saveBtn = $<HTMLButtonElement>('rateSave')
  const ratingValue = $('ratingValue')
  const confidenceValue = $('confidenceValue')
  const hint = root.querySelector<HTMLElement>('#rateHint')

  let started = 0 // set by resetRating() once an image is displayed
  let interacted = false // require at least one user input so untouched defaults are not exported
  let unlockTimer: ReturnType<typeof setTimeout> | null = null
  let countdownTimer: ReturnType<typeof setInterval> | null = null

  artifacts.replaceChildren(...ARTIFACTS.map(([name, text]) => {
    const label = root.createElement('label')
    label.className = 'nd-check'
    label.append(Object.assign(root.createElement('input'), { type: 'checkbox', name }), text)
    return label
  }))

  const stopTimers = (): void => {
    if (unlockTimer !== null) {
      clearTimeout(unlockTimer)
      unlockTimer = null
    }
    if (countdownTimer !== null) {
      clearInterval(countdownTimer)
      countdownTimer = null
    }
  }

  const syncRatingGate = (): void => {
    if (!started) {
      saveBtn.disabled = true
      if (hint) hint.textContent = IDLE_HINT
      stopTimers()
      return
    }
    const remainingMs = MIN_RATING_MS - (Date.now() - started)
    if (remainingMs <= 0) {
      stopTimers()
      if (!interacted) {
        saveBtn.disabled = true
        if (hint) hint.textContent = INTERACTION_HINT
        return
      }
      saveBtn.disabled = false
      if (hint) hint.textContent = READY_HINT
      return
    }
    saveBtn.disabled = true
    const remainingSec = Math.ceil(remainingMs / 1000)
    if (hint) hint.textContent = `Review image before saving (${remainingSec}s remaining)`
  }

  const scheduleUnlock = (): void => {
    stopTimers()
    if (!started) return
    const remainingMs = MIN_RATING_MS - (Date.now() - started)
    if (remainingMs <= 0) {
      syncRatingGate()
      return
    }
    unlockTimer = setTimeout(syncRatingGate, remainingMs)
    unrefTimer(unlockTimer)
    countdownTimer = setInterval(syncRatingGate, 250)
    unrefTimer(countdownTimer)
  }

  const updateOutputs = (): void => {
    if (started) interacted = true
    const value = Number(slider.value)
    const band = value < 1.5 ? 'Exclude' : value < 2.5 ? 'Poor' : value <= 3.5 ? 'Acceptable' : 'Excellent'
    ratingValue.textContent = `${value.toFixed(1)} · ${band}`
    confidenceValue.textContent = `${Number(confidence.value).toFixed(1)} · ${Number(confidence.value) < 2 ? 'Doubtful' : 'Confident'}`
    syncRatingGate()
  }

  slider.oninput = slider.onchange = confidence.oninput = confidence.onchange = comments.oninput = artifacts.onchange = updateOutputs
  syncRatingGate()

  // A new image: a blank form and a fresh 10 s review clock.
  const resetRating = (): void => {
    stopTimers()
    form.reset()
    saveBtn.disabled = true
    ratingValue.textContent = '3.0 · Acceptable'
    confidenceValue.textContent = '2.0 · Confident'
    started = Date.now()
    interacted = false
    syncRatingGate()
    scheduleUnlock()
  }

  const clearRating = (): void => {
    stopTimers()
    started = 0
    interacted = false
    syncRatingGate()
  }

  const readRating = (subject: string) => ({
    dataset: '<unset>', // as MRIQC without a dataset name
    subject,
    rating: slider.value,
    artifacts: [...artifacts.querySelectorAll<HTMLInputElement>('input:checked')].map((i) => i.name),
    time_sec: (Date.now() - started) / 1000,
    confidence: confidence.value,
    comments: comments.value,
  })

  return { resetRating, clearRating, readRating }
}

const defaultController = typeof document !== 'undefined' && document.querySelector('#rateForm')
  ? createRatingController(document)
  : null

export function resetRating(): void {
  defaultController?.resetRating()
}

export function clearRating(): void {
  defaultController?.clearRating()
}

export function readRating(subject: string) {
  if (!defaultController) throw new Error('Missing rating control rateForm')
  return defaultController.readRating(subject)
}
