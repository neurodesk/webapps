/**
 * Status-message formatting for the diffusion tensor fitting worker.
 * Keeps non-WebGPU automatic brain-mask fallbacks calm and clear instead of
 * phrasing them like fatal runtime errors.
 */

const WEBGPU_UNAVAILABLE_PATTERN = /requestAdapter|no compatible adapter|webgpu.*unavail|gpu.*unavail|software-rendered/i

export function formatTensorProgressMessage(
  maskFailure: string | null,
  options: { webgpuUnavailable?: boolean } = {},
): string {
  if (!maskFailure) {
    return 'Fitting the diffusion tensor (niimath dtifit)…'
  }
  if (/software/i.test(maskFailure)) {
    return 'Software WebGPU detected — skipping brain mask and fitting tensor unmasked.'
  }
  if (options.webgpuUnavailable || WEBGPU_UNAVAILABLE_PATTERN.test(maskFailure)) {
    return 'WebGPU unavailable for automatic brain masking — fitting tensor without a brain mask.'
  }
  return 'Skipping automatic brain mask — fitting tensor without a brain mask.'
}
