// One short-lived seat per tab. No identity or credentials in shared links.
const slot = 'engg1001:rally:v1';
export const validCode = s => /^[A-HJ-NP-Z2-9]{8}$/.test(s);

export function roomClient({ update, status, exit }) {
  let session, ws, retry, heartbeat;
  let failures = 0;
  function remember() {
    try {
      if (session) sessionStorage.setItem(slot, JSON.stringify(session));
      else sessionStorage.removeItem(slot);
    } catch { /* Rooms still work without browser storage until reload. */ }
  }
  function disconnect() {
    clearInterval(heartbeat);
    clearTimeout(retry);
    const old = ws;
    ws = null;
    old?.close();
  }
  function leave(message) {
    disconnect();
    session = null;
    remember();
    exit(message);
  }
  function connect() {
    disconnect();
    if (!session) return;
    const url = new URL('/api/class/' + session.code, location.origin);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    status(failures ? 'Reconnecting to the rally…' : 'Connecting to the rally…');
    const socket = new WebSocket(url, ['rover-v1', 'seat-' + session.key]);
    ws = socket;
    let last = Date.now();
    heartbeat = setInterval(() => {
      if (Date.now() - last > 45000 || socket.readyState === 0) socket.close();
      else if (socket.readyState === 1) socket.send('ping');
    }, 18000);
    socket.onmessage = event => {
      if (ws !== socket) return;
      last = Date.now();
      if (event.data === 'pong') return;
      const state = JSON.parse(event.data);
      if (state.error) {
        status(state.error, true);
        return;
      }
      failures = 0;
      update(state, session.code);
    };
    socket.onclose = event => {
      if (ws !== socket) return;
      clearInterval(heartbeat);
      if (event.code >= 4400 && event.code < 4500) {
        leave(event.reason || 'The class has ended.');
        return;
      }
      ws = null;
      failures++;
      status('Connection lost. Reconnecting automatically…');
      retry = setTimeout(connect, Math.min(15000, 800 * 2 ** Math.min(failures, 5)) + Math.random() * 400);
    };
  }
  function join(code, key = crypto.randomUUID()) {
    session = { code, key };
    failures = 0;
    remember();
    connect();
  }
  function resume(code) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(slot));
      if (!saved || !validCode(saved.code) || (code && saved.code !== code) || !/^[a-f0-9-]{36}$/.test(saved.key)) return false;
      join(saved.code, saved.key);
      return true;
    } catch { return false; }
  }
  window.addEventListener('pagehide', disconnect);
  window.addEventListener('pageshow', event => { if (session && event.persisted) connect(); });
  window.addEventListener('online', () => { if (session && !ws) connect(); });
  return {
    resume, join, leave,
    send(data) {
      if (ws?.readyState !== 1) return false;
      ws.send(JSON.stringify(data));
      return true;
    },
  };
}
