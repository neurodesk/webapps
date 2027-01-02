import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';

const mimeTypes = new Map([
  ['.bin', 'application/octet-stream'],
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.wasm', 'application/wasm'],
  ['.woff2', 'font/woff2'],
]);

export function siteContentType(path) {
  return mimeTypes.get(extname(path)) ?? 'application/octet-stream';
}

export async function serveSite(dist, {
  isolationHeaders = true,
  coep = 'credentialless',
  port = 0,
  files = new Map(),
  mountPrefix = '',
  notFoundFile = null,
  skipIsolationPaths = [],
  onRequest = null,
} = {}) {
  let sendIsolationHeaders = isolationHeaders;
  const normalizedPrefix = mountPrefix.replace(/\/+$/, '');

  function resolveRequest(pathname) {
    let decoded = decodeURIComponent(pathname);
    if (normalizedPrefix) {
      if (decoded.startsWith(`${normalizedPrefix}/`)) decoded = decoded.slice(normalizedPrefix.length);
      else if (decoded === normalizedPrefix) decoded = '/';
      else return null;
    }
    const relative = normalize(decoded).replace(/^[/\\]+/, '');
    if (relative.startsWith('..')) return null;
    return join(dist, relative);
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (onRequest) {
        const handled = await onRequest(request, response, url);
        if (handled || response.writableEnded || response.headersSent) return;
      }
      if (url.pathname === '/qsm-nav.js') {
        // QSMbly deliberately selects a local ecosystem-bar script on localhost.
        // Production uses qsmxt.github.io; this fixture keeps the composite smoke
        // focused on the deployed subpath without requiring that external script.
        const body = '/* QSM ecosystem navigation smoke fixture */';
        response.writeHead(200, {
          'content-length': Buffer.byteLength(body),
          'content-type': 'text/javascript; charset=utf-8',
        }).end(body);
        return;
      }
      const mapped = files.get(url.pathname);
      let path = (typeof mapped === 'string' ? mapped : mapped?.path) || resolveRequest(url.pathname);
      if (!path) {
        response.writeHead(400).end('Bad request');
        return;
      }

      let metadata;
      try {
        metadata = await stat(path);
      } catch {
        if (notFoundFile) {
          response.writeHead(404, { 'content-type': 'text/html; charset=utf-8' })
            .end(await readFile(notFoundFile));
        } else {
          response.writeHead(404).end('Not found');
        }
        return;
      }

      if (metadata.isDirectory()) {
        if (!url.pathname.endsWith('/')) {
          response.writeHead(308, { location: `${url.pathname}/${url.search}` }).end();
          return;
        }
        path = join(path, 'index.html');
        metadata = await stat(path);
      }

      const skipIsolation = skipIsolationPaths.some((prefix) => url.pathname.startsWith(prefix));
      response.writeHead(200, {
        'content-length': metadata.size,
        'content-type': mapped?.contentType ?? siteContentType(path),
        ...(sendIsolationHeaders && !skipIsolation ? {
          'cross-origin-embedder-policy': coep,
          'cross-origin-opener-policy': 'same-origin',
        } : {}),
        ...(files.has(url.pathname) ? { 'access-control-allow-origin': '*' } : {}),
        'x-content-type-options': 'nosniff',
      });
      if (request.method === 'HEAD') response.end();
      else createReadStream(path).pipe(response);
    } catch (error) {
      response.writeHead(500).end(error.message);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  // Chromium keeps a spare keep-alive socket that never carried a request; Node counts it as active,
  // so server.close() alone waits until the browser exits (issue #347).
  const close = () => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  });
  const setIsolationHeaders = (enabled) => {
    sendIsolationHeaders = Boolean(enabled);
  };
  return { origin, close, setIsolationHeaders };
}
