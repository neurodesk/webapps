import { capacity, change, expireTurn, newRoom, newSeat, summary } from './engine.js';

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const json = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
const code = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), b => alphabet[b % 32]).join('');

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (request.headers.get('Origin') !== url.origin || url.search) return new Response(null, { status: 403 });
    const room = name => env.CLASSROOMS.get(env.CLASSROOMS.idFromName(name));
    if (url.pathname === '/api/class' && request.method === 'POST' && request.headers.get('X-Code-Rover') === 'create') {
      // Limit creation only. A lecture hall can share one public address.
      const bucket = room('hosts:' + (request.headers.get('CF-Connecting-IP') || 'local'));
      const allowed = await bucket.fetch('https://internal/limit');
      if (!allowed.ok) return json({ error: 'Please wait a minute before opening another class.' }, 429);
      for (let i = 0; i < 3; i++) {
        const id = code();
        const result = await room(id).fetch('https://internal/create');
        if (result.ok) return json({ code: id, key: await result.text() });
      }
      return json({ error: 'Please try creating a room again.' }, 503);
    }
    const match = /^\/api\/class\/([A-HJ-NP-Z2-9]{8})$/.exec(url.pathname);
    if (!match || request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response(null, { status: 404 });
    }
    return room(match[1]).fetch(request);
  },
};

function send(socket, data) {
  try { socket.send(JSON.stringify(data)); } catch { /* A seat can reconnect. */ }
}

function reject(reason) {
  const [client, socket] = Object.values(new globalThis.WebSocketPair());
  socket.accept();
  socket.close(4404, reason);
  return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'rover-v1' } });
}

// A single SQLite-backed Durable Object serialises a class. Persist a row per
// seat so a vote does not rewrite everyone else's work. Hibernating sockets
// retain only a seat number. Keys never appear in URLs or broadcast state.
export class Classroom {
  constructor(ctx) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.seats = new Map();
    this.keys = new Map();
    if (this.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='rover'").toArray().length) {
      for (const { key, value } of this.sql.exec('SELECT key, value FROM rover')) {
        const data = JSON.parse(value);
        if (key === 'room') this.room = data;
        else if (key === 'limit') this.limit = data;
        else this.add(key, data);
      }
    }
  }

  add(key, seat) {
    this.seats.set(seat.id, seat);
    this.keys.set(key, seat.id);
    seat.key = key;
  }

  save(key, data) {
    const { key: privateKey, ...value } = data;
    this.sql.exec('INSERT OR REPLACE INTO rover (key, value) VALUES (?, ?)', key, JSON.stringify(value));
  }

  schedule() {
    this.ctx.waitUntil(this.ctx.storage.setAlarm(this.room.deadline || this.room.expires));
  }

  fetch(req) {
    const now = Date.now();
    const path = new URL(req.url).pathname;
    if (path === '/limit' || path === '/create') {
      this.sql.exec('CREATE TABLE IF NOT EXISTS rover (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      if (path === '/limit') {
        if (!this.limit || now >= this.limit.until) {
          this.limit = { count: 0, until: now + 60000 };
          this.ctx.waitUntil(this.ctx.storage.setAlarm(this.limit.until));
        }
        if (++this.limit.count > 12) return new Response(null, { status: 429 });
        this.save('limit', this.limit);
        return new Response(null);
      }
      if (this.room || this.closed) return new Response(null, { status: 409 });
      this.room = newRoom(crypto.randomUUID(), now);
      this.save('room', this.room);
      this.schedule();
      return new Response(this.room.host);
    }
    if (!this.room || this.closed || now >= this.room.expires) return reject('Room closed or code not found.');
    const protocols = req.headers.get('Sec-WebSocket-Protocol') || '';
    const key = /^rover-v1,\s*seat-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/.exec(protocols)?.[1];
    if (!key) return reject('Invalid session.');
    let id = key === this.room.host ? 0 : this.keys.get(key);
    if (id === undefined) {
      if (this.seats.size >= capacity) return reject('This room is full.');
      id = this.seats.size + 1;
      this.add(key, newSeat(id));
      this.save(key, this.seats.get(id));
    }
    const label = 'seat-' + id;
    for (const old of this.ctx.getWebSockets(label)) {
      old.serializeAttachment(null);
      old.close(4409, 'Session opened in another tab.');
    }
    const [client, socket] = Object.values(new globalThis.WebSocketPair());
    this.ctx.acceptWebSocket(socket, [label]);
    socket.serializeAttachment({ id, since: now, messages: 0 });
    this.queue();
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'rover-v1' } });
  }

  queue() {
    if (this.pending || this.closed) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      if (this.closed) return;
      const now = Date.now();
      if (now >= this.room.expires) return this.end();
      this.advance(now);
      const clients = this.ctx.getWebSockets().filter(s => s.readyState === 1)
        .map(s => [s, s.deserializeAttachment()?.id]).filter(([, id]) => id !== undefined);
      const report = summary(this.room, [...this.seats.values()], new Set(clients.map(([, id]) => id)), now);
      for (const [ws, id] of clients) send(ws, id === 0 ? report.host : report.student(this.seats.get(id)));
    }, 250);
  }

  advance(now) {
    if (!expireTurn(this.room, now)) return;
    this.save('room', this.room);
    this.schedule();
    this.queue();
  }

  webSocketMessage(ws, text) {
    const auth = ws.deserializeAttachment();
    if (!auth || this.closed) return;
    const now = Date.now();
    if (now >= this.room.expires) return this.end();
    if (now - auth.since >= 1000) {
      auth.since = now;
      auth.messages = 0;
    }
    if (typeof text !== 'string' || text.length > 512 || ++auth.messages > 15) {
      ws.close(4400, 'Too many messages or invalid data.');
      return;
    }
    ws.serializeAttachment(auth);
    if (text === 'ping') return ws.send('pong');
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    this.advance(now);
    if (auth.id === 0 && msg?.type === 'end') return this.end();
    const seat = auth.id === 0 ? null : this.seats.get(auth.id);
    if (seat === undefined || !change(this.room, seat, msg, now)) {
      send(ws, { error: 'That action could not be applied. Check the current round.' });
      return;
    }
    if (seat) this.save(seat.key, seat);
    else {
      this.save('room', this.room);
      this.schedule();
    }
    this.queue();
  }

  webSocketClose(ws) {
    try { ws.close(); } catch { /* Already disconnected. */ }
    this.queue();
  }

  webSocketError(ws) { this.webSocketClose(ws); }

  async end() {
    this.closed = true;
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(4404, 'The class has ended.'); } catch { /* Already disconnected. */ }
    }
    this.seats.clear();
    this.keys.clear();
    this.room = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  async alarm() {
    const now = Date.now();
    if (this.limit) {
      if (this.limit.until <= now) {
        this.limit = null;
        this.sql.exec("DELETE FROM rover WHERE key = 'limit'");
      } else await this.ctx.storage.setAlarm(this.limit.until);
    } else if (!this.room || now >= this.room.expires) await this.end();
    else {
      this.advance(now);
      this.schedule();
      this.queue();
    }
  }
}
