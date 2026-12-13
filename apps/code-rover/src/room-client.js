// One short-lived seat per tab. No identity or credentials in shared links.
const slot = 'engg1001:rally:v1';
export const validCode = s => /^[A-HJ-NP-Z2-9]{8}$/.test(s);
const validKey = s => /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(s);

// Hidden tabs can sleep for a minute or more. A long gap between ticks
// doesn't mean the socket is dead. Only time out an unanswered probe.
export function probe(socket, since, now) {
  if (since && now - since >= 45000) socket.close();
  else if (!since && socket.readyState === 1) {
    socket.send('ping');
    return now;
  }
  return since;
}

export function roomClient({ update, status, exit, pairEvent }) {
  let session, ws, retry, heartbeat, tick;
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
    tick = null;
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
    const socket = new WebSocket(url, ['rover-v1', (session.host ? 'host-' : 'seat-') + session.key]);
    ws = socket;
    let since = Date.now(), snapshot;
    socket.onopen = () => { since = 0; };
    tick = () => { since = probe(socket, since, Date.now()); };
    heartbeat = setInterval(tick, 18000);
    socket.onmessage = event => {
      if (ws !== socket) return;
      since = 0;
      if (event.data === 'pong') return;
      const state = JSON.parse(event.data);
      if (state.error) {
        status(state.error, true);
        return;
      }
      failures = 0;
      if (state.pairEvent) {
        if (snapshot?.round === state.round && snapshot.phase === 'code') pairEvent?.(state.pairEvent);
        return;
      }
      if (state.patch) {
        if (!snapshot || state.round !== snapshot.round || state.phase !== snapshot.phase) return;
        snapshot = { ...snapshot, ...state, me: { ...snapshot.me, ...state.me } };
      } else snapshot = state;
      update(snapshot, session.code);
    };
    socket.onclose = event => {
      if (ws !== socket) return;
      clearInterval(heartbeat);
      tick = null;
      if (event.code >= 4400 && event.code < 4500) {
        leave(event.reason || 'The class has ended.');
        return;
      }
      ws = null;
      failures++;
      status(event.code === 4013 ? 'Busy classroom. Retrying automatically…' : 'Connection lost. Reconnecting automatically…');
      retry = setTimeout(connect, Math.min(15000, 800 * 2 ** Math.min(failures, 5)) + Math.random() * 5000);
    };
  }
  function join(code, key = crypto.randomUUID(), host = false) {
    session = { code, key, host };
    failures = 0;
    remember();
    connect();
  }
  function resume(code) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(slot));
      if (!saved || !validCode(saved.code) || (code && saved.code !== code) || !validKey(saved.key)) return false;
      join(saved.code, saved.key, saved.host === true);
      return true;
    } catch { return false; }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tick?.(); });
  window.addEventListener('beforeunload', event => {
    if (!session?.host) return;
    event.preventDefault();
    event.returnValue = true;
  });
  window.addEventListener('pagehide', disconnect);
  window.addEventListener('pageshow', event => { if (session && event.persisted) connect(); });
  window.addEventListener('online', () => { if (session && !ws) connect(); });
  return {
    resume, join, leave,
    backup() {
      if (!session?.host) return;
      return new File([JSON.stringify(session)], 'ENGG1001-lecturer-' + session.code + '.json', { type: 'application/json' });
    },
    async restore(file) {
      if (file.size > 1024) throw new Error('Invalid key file');
      const data = JSON.parse(await file.text());
      if (data?.host !== true || !validCode(data.code) || !validKey(data.key)) throw new Error('Invalid key file');
      join(data.code, data.key, true);
    },
    send(data) {
      if (ws?.readyState !== 1) return false;
      ws.send(JSON.stringify(data));
      return true;
    },
  };
}
