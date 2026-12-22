const TRANSIENT_EXAMPLE_ERROR_RE = /^(?:Failed to fetch|Load failed|NetworkError\b|The download of .+ stalled \(|Could not download .+ \(HTTP (?:429|502|503|504)\))/i;

/** @param {string} message */
export function isTransientExampleError(message) {
  return TRANSIENT_EXAMPLE_ERROR_RE.test(message.trim());
}

/** @param {string} app @param {{text: string, value: number | null, max: number}} status */
export function pipelineSettled(app, status) {
  if (/\b(error|failed|unable)\b/i.test(status.text)) return true;
  if (app === 'calmar') return /^(Complete|Threshold projection complete|Review and confirm the lesion mask)$/.test(status.text.trim());
  if (app === 'dwi2trx') return status.value !== null;
  return status.value !== null && status.value >= status.max;
}
