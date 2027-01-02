import catalogOriginsData from './catalog-origins.json' with { type: 'json' };

export const CATALOG_ORIGINS = Object.freeze({
  ...catalogOriginsData,
  catalogs: Object.freeze(catalogOriginsData.catalogs.map((entry) => Object.freeze({ ...entry }))),
  origins: Object.freeze([...catalogOriginsData.origins]),
  computeOrigins: Object.freeze([...catalogOriginsData.computeOrigins]),
});

/** Primary hosted Neurodesk catalogue origin (`https://webapps.neurodesk.org`). */
export const hostedOrigin = CATALOG_ORIGINS.primary;

/** Every hosted Neurodesk and SciGet catalogue origin derived from `registry/apps.yml`. */
export const hostedOrigins = CATALOG_ORIGINS.origins;

/** Built-in CORS origins accepted by `neurodesk-compute` (all catalogues + legacy Pages mirror). */
export const computeBuiltinOrigins = CATALOG_ORIGINS.computeOrigins;

export const LOOPBACK_HOSTNAMES = Object.freeze(['localhost', '127.0.0.1', '[::1]']);

export function isLoopbackHostname(hostname) {
  return typeof hostname === 'string' && LOOPBACK_HOSTNAMES.includes(hostname.toLowerCase());
}

export function isLoopbackOrigin(origin) {
  if (typeof origin !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return false;
  return isLoopbackHostname(parsed.hostname);
}

/**
 * Whether a browser page may connect to a local server: a non-browser client
 * sends no Origin; a page on loopback or on this server's own host is local;
 * anything else must appear in `allowedOrigins`.
 */
export function originAllowed(origin, host = '127.0.0.1', allowedOrigins = hostedOrigins) {
  if (origin === undefined || allowedOrigins.includes(origin)) return true;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return false;
  return isLoopbackHostname(parsed.hostname) || parsed.hostname === host;
}

/** Host header values accepted for a loopback listener on `(host, port)`. */
export function loopbackHostHeaders({ host = '127.0.0.1', port, extraHosts = [] } = {}) {
  const names = host ? [...LOOPBACK_HOSTNAMES, host] : [...LOOPBACK_HOSTNAMES];
  const withPort = Number.isInteger(port) ? names.map((name) => `${name}:${port}`) : [];
  return [...new Set([...withPort, ...extraHosts])];
}

/** Whether `hostHeader` names this loopback server on `port` (or one of `extraHosts`). */
export function isAllowedLoopbackHost(hostHeader, { host = '127.0.0.1', port, extraHosts = [] } = {}) {
  if (!hostHeader || !Number.isInteger(port)) return false;
  return loopbackHostHeaders({ host, port, extraHosts }).includes(hostHeader);
}

/** Parses a comma-separated list of absolute http(s) origins without credentials. */
export function parseOriginList(value, { label = 'origin list' } = {}) {
  const origins = new Set();
  for (const entry of String(value || '').split(',')) {
    const text = entry.trim();
    if (!text) continue;
    let url;
    try {
      url = new URL(text);
    } catch {
      throw new Error(`${label} entry is not a URL: ${text}`);
    }
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new Error(`${label} entry must be http or https: ${text}`);
    }
    if (url.username || url.password) {
      throw new Error(`${label} entry must not contain credentials: ${text}`);
    }
    origins.add(url.origin);
  }
  return origins;
}
