// Error types and explanations for the remote compute client.

export class ComputeError extends Error {
  constructor(code, message, { status = 0, job = null } = {}) {
    super(message);
    this.name = 'ComputeError';
    this.code = code;
    this.status = status;
    this.job = job;
  }
}

export const PAIRING_CODE_REJECTED = 'The server rejected the pairing code. Copy the code it prints after “pair code:” when it starts.';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Turn what a user typed into an origin. Accepts `host`, `host:port`,
 * `https://host:port/`, and strips any `/api/v1` suffix. A bare host gets
 * `https://`, loopback hosts get `http://`, and schemeless addresses default to port 8765.
 */
export function normalizeBaseUrl(input) {
  const text = String(input ?? '').trim();
  if (!text) throw new ComputeError('invalid-address', 'Enter the address of a compute server');
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  const withScheme = hasScheme ? text : `${LOOPBACK.has(text.split(':')[0]) ? 'http' : 'https'}://${text}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw new ComputeError('invalid-address', `"${text}" is not a valid server address`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new ComputeError('invalid-address', 'The server address must start with http:// or https://');
  if (!hasScheme && !url.port && !/:\d+(?:\/|$)/.test(text)) url.port = '8765';
  const path = url.pathname.replace(/\/api\/v1\/?$/, '').replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${path}`;
}

export function isLoopback(baseUrl) {
  try {
    return LOOPBACK.has(new URL(baseUrl).hostname) || LOOPBACK.has(`[${new URL(baseUrl).hostname}]`);
  } catch {
    return false;
  }
}

function isPrivateOrLocalHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (LOOPBACK.has(h) || LOOPBACK.has(`[${h}]`)) return true;
  if (h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan')) return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(h)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(h)) return true;
  const m172 = /^172\.(\d+)\.\d+\.\d+$/.exec(h);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return false;
}

/**
 * Explain a failed connection in words a clinician can act on. Browsers report
 * blocked mixed content, untrusted certificates, denied local-network permissions,
 * CORS origin rejections and unreachable hosts with the same opaque TypeError, so
 * the explanation is derived from the two origins and environment.
 */
export function describeConnectionError(error, { pageOrigin = '', baseUrl = '', isDesktopOffline = false, setupSteps = '' } = {}) {
  if (error instanceof ComputeError && error.code === 'invalid-address') return { code: error.code, message: error.message };
  if (error?.name === 'AbortError') return { code: 'cancelled', message: 'Connection cancelled' };
  if (error instanceof ComputeError && error.status === 401) {
    return { code: 'unauthorized', message: PAIRING_CODE_REJECTED };
  }
  if (error instanceof ComputeError && error.status === 403 && error.code === 'http-403') {
    return {
      code: 'origin-denied',
      message: 'This origin is not permitted by the compute server. Add this site with --allow-origin on neurodesk-compute.',
    };
  }
  if (error instanceof ComputeError && error.status) {
    return { code: error.code, message: `The server answered with an error: ${error.message}` };
  }
  let page = null;
  let target = null;
  try {
    page = pageOrigin ? new URL(pageOrigin) : null;
    target = baseUrl ? new URL(baseUrl) : null;
  } catch {
    page = null;
  }
  if (page?.protocol === 'https:' && target?.protocol === 'http:' && !isLoopback(baseUrl)) {
    const port = target.port || '8765';
    return {
      code: 'mixed-content',
      message: `This page is served over HTTPS, so the browser blocks a plain http:// server at ${target.host}. `
        + `Use its https:// address (neurodesk-compute makes its own certificate by default), or reach a plain-HTTP server through an SSH tunnel at http://localhost:${port}.`,
    };
  }
  const crossOrigin = Boolean(page && target && page.origin !== target.origin);
  const privateTarget = Boolean(target && isPrivateOrLocalHost(target.hostname));
  const desktopHint = isDesktopOffline
    ? ' In the desktop suite, confirm this server origin is listed in NEURODESK_COMPUTE_ORIGINS.'
    : '';
  const pnaHint = crossOrigin && privateTarget && !isDesktopOffline
    ? ' If the browser asked about devices on your local network, allow it; if you blocked it, turn on Local network access for this site '
      + 'in the browser settings. Also confirm the server was started with --allow-origin for this site.'
    : crossOrigin && !isDesktopOffline
      ? ' Also confirm the server was started with --allow-origin for this site.'
      : '';
  if (target?.protocol === 'https:') {
    const certificate = isDesktopOffline
      ? 'The desktop suite needs a server certificate that this computer trusts; it cannot accept the server’s own.'
      : `If the server uses its own certificate, check and accept it first${setupSteps && `: “${setupSteps}” shows how`}. Clinical use needs a certificate that the browser already trusts.`;
    return {
      code: 'unreachable',
      message: `Could not reach ${target.host}. ${certificate} Otherwise check the address, port and firewall.${pnaHint}${desktopHint}`,
    };
  }
  return {
    code: 'unreachable',
    message: `Could not reach ${target?.host || 'the server'}. Check that neurodesk-compute is running and that the address, port and firewall allow this connection.${pnaHint}${desktopHint}`,
  };
}
