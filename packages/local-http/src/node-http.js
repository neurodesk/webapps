import { extname } from 'node:path';

export {
  CATALOG_ORIGINS,
  LOOPBACK_HOSTNAMES,
  computeBuiltinOrigins,
  hostedOrigin,
  hostedOrigins,
  isAllowedLoopbackHost,
  isLoopbackHostname,
  isLoopbackOrigin,
  loopbackHostHeaders,
  originAllowed,
  parseOriginList,
} from './origins.js';

export const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
});

export function mimeType(filePath, { fallback = 'application/octet-stream' } = {}) {
  return MIME_TYPES[extname(String(filePath)).toLowerCase()] ?? fallback;
}

export const ISOLATION_HEADERS = Object.freeze({
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
});

export const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'no-referrer',
});

/**
 * Builds standard response headers for local static/offline servers: MIME type,
 * cross-origin isolation (COOP/COEP), optional CORP and browser hardening
 * headers, and cache-control policy.
 */
export function staticResponseHeaders({
  contentType,
  isolation = true,
  security = true,
  corp = null,
  cacheControl = 'no-store',
  legacyNoCache = false,
  extra = {},
} = {}) {
  const headers = {};
  if (contentType) headers['Content-Type'] = contentType;
  if (isolation) Object.assign(headers, ISOLATION_HEADERS);
  if (corp) headers['Cross-Origin-Resource-Policy'] = corp;
  if (security) Object.assign(headers, SECURITY_HEADERS);
  if (cacheControl && cacheControl !== 'none') {
    headers['Cache-Control'] = cacheControl;
    if (legacyNoCache) {
      headers.Pragma = 'no-cache';
      headers.Expires = '0';
    }
  }
  return Object.assign(headers, extra);
}

/** Parses and URL-decodes a request pathname, returning null when malformed. */
export function safeRequestPathname(rawUrl, base = 'http://localhost') {
  try {
    return decodeURIComponent(new URL(rawUrl, base).pathname);
  } catch {
    return null;
  }
}

export function sendPlainText(
  res,
  status,
  text,
  { contentType = 'text/plain; charset=utf-8', headers = {}, includeLength = true } = {},
) {
  const responseHeaders = { 'Content-Type': contentType, ...headers };
  if (includeLength) responseHeaders['Content-Length'] = Buffer.byteLength(text);
  res.writeHead(status, responseHeaders).end(text);
}
