import { createServer } from 'node:http';
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import {
  hostedOrigin,
  hostedOrigins,
  loopbackHostHeaders,
  originAllowed,
  safeRequestPathname,
  sendPlainText,
} from '@neurodesk/local-http';
import { Bridge, registerCoreTools, toolContext } from '@niivue/nv-mcp/server';
import { WebSocketServer } from 'ws';

export const defaultPort = 4242;
export { hostedOrigin, hostedOrigins, originAllowed };

const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024;
const MAX_DRAIN_BYTES = 64 * 1024 * 1024;
const DRAIN_TIMEOUT_MS = 1000;

const instructions = [
  'Each tab is a Neurodesk webapp in a browser on this computer whose user chose "Connect an agent".',
  'The page loads volumes itself, so a load can only fetch an http(s) URL that allows the page to read it under CORS;',
  'a local path on this computer cannot be loaded. Files the user opened in the page are already listed in its state.',
].join(' ');

function readRequestBody(req, limit = MAX_MCP_BODY_BYTES) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    req.pause();
    return Promise.reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const onData = chunk => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > limit) {
        settled = true;
        req.off('data', onData);
        req.pause();
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', error => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function drainOversizedRequest(req) {
  if (req.complete || req.destroyed) return;
  let drained = 0;
  const finish = () => clearTimeout(timer);
  const timer = setTimeout(() => req.socket?.destroy(), DRAIN_TIMEOUT_MS);
  timer.unref();
  req.on('data', chunk => {
    drained += chunk.length;
    if (drained > MAX_DRAIN_BYTES) {
      finish();
      req.socket?.destroy();
    }
  });
  req.once('end', finish);
  req.once('close', finish);
  req.once('error', finish);
  req.resume();
}

async function toWebRequest(req, hostHeader) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  const hasBody = !['GET', 'HEAD'].includes(req.method);
  const body = hasBody ? await readRequestBody(req) : undefined;
  return new Request(`http://${hostHeader}${req.url}`, {
    method: req.method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
}

async function writeWebResponse(webResponse, res) {
  const headers = {};
  for (const [key, value] of webResponse.headers.entries()) {
    headers[key] = value;
  }
  res.writeHead(webResponse.status, headers);
  if (!webResponse.body) {
    res.end();
    return;
  }
  res.flushHeaders?.();
  const reader = webResponse.body.getReader();
  const abortRead = () => {
    void reader.cancel().catch(() => {});
  };
  res.once('close', abortRead);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || res.destroyed || res.writableEnded) break;
      if (value?.byteLength) {
        if (!res.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) {
          await new Promise(resolveDrain => {
            res.once('drain', resolveDrain);
            res.once('close', resolveDrain);
          });
        }
      }
    }
  } finally {
    res.off('close', abortRead);
    void reader.cancel().catch(() => {});
    if (!res.writableEnded && !res.destroyed) res.end();
  }
}

/**
 * nv-mcp's server for Node: agents call `/mcp`, and pages that connected an agent hold the `/app` socket. It listens on
 * loopback only, so an agent on this computer reaches only the pages a person on this computer connected.
 */
export function startAgentServer({
  host = '127.0.0.1',
  port = defaultPort,
  allowedOrigins = hostedOrigins,
  allowedHosts = [],
  version = '0.0.0',
  log = line => console.error(line),
} = {}) {
  const bridge = new Bridge({
    noTabHint: 'Open a Neurodesk webapp in Chrome or Firefox, open an image, and choose "Connect an agent".',
  });
  const hostNames = () => loopbackHostHeaders({ host, port: server.address().port, extraHosts: allowedHosts });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });

  async function mcp(req, res) {
    const allowed = hostNames();
    if (!allowed.includes(req.headers.host)) {
      log(`refused an mcp request to host ${req.headers.host}`);
      return send(res, 403, 'Forbidden host.');
    }
    if (req.headers.origin !== undefined && !originAllowed(req.headers.origin, host, allowedOrigins)) {
      log(`refused an mcp request from origin ${req.headers.origin}`);
      return send(res, 403, 'Forbidden origin.');
    }
    if (!['GET', 'POST', 'DELETE'].includes(req.method)) {
      res.writeHead(405, { 'Content-Type': 'text/plain', Allow: 'GET, POST, DELETE' }).end('Method not allowed.');
      return;
    }
    const agent = new McpServer({ name: 'neurodesk', version }, { instructions });
    registerCoreTools(agent, toolContext(bridge));
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      enableDnsRebindingProtection: true,
      allowedHosts: allowed,
    });
    res.on('close', () => void agent.close());
    await agent.connect(transport);
    try {
      const webRequest = await toWebRequest(req, req.headers.host);
      const webResponse = await transport.handleRequest(webRequest);
      if (!res.headersSent) await writeWebResponse(webResponse, res);
    } finally {
      await agent.close();
    }
  }

  function status(req, res) {
    if (!hostNames().includes(req.headers.host)) {
      log(`refused the status page to host ${req.headers.host}`);
      return send(res, 403, 'Forbidden host.');
    }
    const tabs = bridge.list();
    const lines = tabs.length ? tabs.map(tab => `  ${tab.bound ? '*' : ' '} ${tab.id}  ${tab.title}  ${tab.url}`) : ['  none'];
    send(res, 200, `neurodesk-mcp\nmcp endpoint: ${running.url}\napp socket: ${running.appUrl}\ntabs (* answers):\n${lines.join('\n')}\n`);
  }

  const server = createServer((req, res) => {
    const pathname = safeRequestPathname(req.url);
    if (pathname === '/mcp') {
      mcp(req, res).catch(error => {
        log(`mcp request failed: ${error.message}`);
        if (res.headersSent) return;
        if (error.status === 413) {
          const body = 'Payload too large.';
          res.writeHead(413, {
            'Content-Type': 'text/plain',
            'Content-Length': Buffer.byteLength(body),
            Connection: 'close',
          }).end(body);
          drainOversizedRequest(req);
          return;
        }
        send(res, error.status ?? 500, 'Internal error.');
      });
    } else if (pathname === '/') status(req, res);
    else if (pathname === '/app') send(res, 426, 'Expected a WebSocket.');
    else send(res, 404, 'Not found.');
  });

  server.on('upgrade', (req, socket, head) => {
    // Node stops handling a socket's errors once it is upgraded, so a client that resets a refused socket would
    // otherwise end the process.
    socket.on('error', () => socket.destroy());
    const pathname = safeRequestPathname(req.url);
    const origin = req.headers.origin;
    if (pathname !== '/app') return refuse(socket, 404, 'Not Found');
    if (!hostNames().includes(req.headers.host)) {
      log(`refused a socket to host ${req.headers.host}`);
      return refuse(socket, 403, 'Forbidden');
    }
    if (!originAllowed(origin, host, allowedOrigins)) {
      log(`refused a socket from ${origin}`);
      return refuse(socket, 403, 'Forbidden');
    }
    sockets.handleUpgrade(req, socket, head, ws => {
      const tab = { send: text => ws.send(text) };
      bridge.attach(tab);
      ws.on('message', (data, binary) => {
        if (binary) return;
        const before = bridge.list().length;
        bridge.receive(tab, data.toString());
        const tabs = bridge.list();
        if (tabs.length !== before) log(`tab connected: ${tabs.map(entry => `${entry.id} "${entry.title}"`).join(', ')}`);
      });
      // An invalid frame closes this socket; without a listener its error would end the process.
      ws.on('error', error => log(`socket error: ${error.message}`));
      ws.on('close', () => {
        const before = bridge.list().length;
        bridge.detach(tab);
        if (bridge.list().length !== before) log(`tab disconnected (${bridge.list().length} left)`);
      });
    });
  });

  const running = {
    bridge,
    host,
    get port() { return server.address().port; },
    get url() { return `http://${host}:${this.port}/mcp`; },
    get appUrl() { return `ws://${host}:${this.port}/app`; },
    listening: new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    }),
    close() {
      for (const ws of sockets.clients) ws.terminate();
      sockets.close();
      server.closeAllConnections();
      return new Promise(resolve => server.close(() => resolve()));
    },
  };
  return running;
}

function send(res, code, text) {
  sendPlainText(res, code, text, { contentType: 'text/plain', includeLength: false });
}

// Closed once the answer is sent, as ws closes a handshake it refuses. Otherwise a client that never closes its side
// keeps the socket, and with it the server, open.
function refuse(socket, code, reason) {
  socket.once('finish', socket.destroy);
  socket.end(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
