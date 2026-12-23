// One Durable Object per live lecture. It admits sockets, applies the rules in
// room-rules.js, stores the room and sends each socket its own view.
import { lectureId } from '../src/lectures/validate.js';
import { capacity } from './engine.js';
import { apply, limits, newRoom, view } from './room-rules.js';
import { admit, code, json, networkGroup } from './shared.js';

const lifetime = 3 * 60 * 60 * 1000;
const seatId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;

function parseCreate(body) {
  try {
    const { lecture, shape } = JSON.parse(body);
    const valid = typeof lecture === 'string' && lectureId.test(lecture) &&
      Array.isArray(shape) && shape.length > 0 && shape.length <= limits.blocks &&
      shape.every(options => [0, 2, 3, 4].includes(options));
    return valid ? { lecture, shape } : null;
  } catch {
    return null;
  }
}

// POST /api/lecture creates a room. GET /api/lecture/CODE joins its socket.
export async function lectureApi(request, env) {
  const url = new URL(request.url);
  if (request.headers.get('Origin') !== url.origin) return new Response(null, { status: 403 });
  const room = name => env.LECTURES.get(env.LECTURES.idFromName(name));
  if (url.pathname === '/api/lecture' && request.method === 'POST') {
    const body = await request.text();
    if (body.length > 1000 || !parseCreate(body)) return json({ error: 'That lecture cannot be started.' }, 400);
    const bucket = env.CLASSROOMS.get(env.CLASSROOMS.idFromName('hosts:' + networkGroup(request.headers.get('CF-Connecting-IP'))));
    if (!(await bucket.fetch('https://internal/limit')).ok) return json({ error: 'Please wait a minute before opening another class.' }, 429);
    for (let attempt = 0; attempt < 3; attempt++) {
      const id = code();
      const created = await room(id).fetch('https://internal/create', { method: 'POST', body });
      if (created.ok) return json({ code: id, key: await created.text() });
    }
    return json({ error: 'Please try starting the class again.' }, 503);
  }
  const match = /^\/api\/lecture\/([A-HJ-NP-Z2-9]{8})$/.exec(url.pathname);
  if (!match || request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return new Response(null, { status: 404 });
  }
  return room(match[1]).fetch(request);
}

function send(socket, data) {
  try {
    socket.send(JSON.stringify(data));
  } catch { /* The client reconnects and receives the current view. */ }
}

export class LectureRoom {
  constructor(ctx) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.joins = new Map();
    if (this.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='lecture'").toArray().length) {
      for (const { value } of this.sql.exec("SELECT value FROM lecture WHERE key = 'room'")) this.stored = JSON.parse(value);
    }
    // Keep-alives are answered without waking a hibernating room.
    ctx.setWebSocketAutoResponse?.(new globalThis.WebSocketRequestResponsePair('ping', 'pong'));
  }

  save() {
    this.sql.exec('INSERT OR REPLACE INTO lecture (key, value) VALUES (?, ?)', 'room', JSON.stringify(this.stored));
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/create') return this.create(await request.text());
    return this.join(request, url);
  }

  async create(body) {
    if (this.stored) return new Response(null, { status: 409 });
    const { lecture, shape } = parseCreate(body);
    this.sql.exec('CREATE TABLE IF NOT EXISTS lecture (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.stored = { room: newRoom(lecture, shape), key: crypto.randomUUID(), expires: Date.now() + lifetime };
    this.save();
    await this.ctx.storage.setAlarm(this.stored.expires);
    return new Response(this.stored.key);
  }

  accept() {
    const [client, socket] = Object.values(new globalThis.WebSocketPair());
    return { socket, response: new Response(null, { status: 101, webSocket: client }) };
  }

  // Close after the upgrade so the page can read why it was turned away.
  reject(reason, status = 4404) {
    const { socket, response } = this.accept();
    this.ctx.acceptWebSocket(socket);
    socket.close(status, reason);
    return response;
  }

  join(request, url) {
    if (!this.stored || Date.now() >= this.stored.expires) return this.reject('Room closed or code not found.');
    let actor;
    if (url.searchParams.has('key')) {
      if (url.searchParams.get('key') !== this.stored.key) return this.reject('This is not the lecturer key for the room.', 4403);
      actor = 'host';
    } else if (url.searchParams.has('screen')) {
      actor = 'screen';
    } else {
      actor = url.searchParams.get('seat') || '';
      if (!seatId.test(actor)) return this.reject('Invalid seat.', 4403);
      if (!admit(this.joins, networkGroup(request.headers.get('CF-Connecting-IP')), Date.now())) {
        return this.reject('Many students are joining. Retrying shortly.', 4013);
      }
      if (this.online().size >= capacity) return this.reject('This room is full.', 4013);
    }
    const { socket, response } = this.accept();
    this.ctx.acceptWebSocket(socket);
    socket.serializeAttachment({ actor, since: Date.now(), messages: 0 });
    // Only the host's view counts the people online.
    this.publish(new Set(['host', actor]));
    return response;
  }

  clients() {
    return this.ctx.getWebSockets()
      .filter(socket => socket.readyState === 1)
      .map(socket => [socket, socket.deserializeAttachment()])
      .filter(([, attached]) => attached);
  }

  online(clients = this.clients()) {
    return new Set(clients.map(([, { actor }]) => actor).filter(actor => actor !== 'host' && actor !== 'screen'));
  }

  // Pace belongs to connected seats, never to the saved lecture or its answers.
  // Multiple sockets for one seat share one choice, including during a reload.
  publish(actors, change) {
    const clients = this.clients();
    const online = this.online(clients).size;
    const pace = new Map();
    for (const [, { actor, signal }] of clients) {
      if (signal != null) pace.set(actor, signal);
    }
    if (change) {
      if (change.value === null) pace.delete(change.actor);
      else pace.set(change.actor, change.value);
    }
    const counts = [0, 0, 0];
    for (const value of pace.values()) counts[value]++;
    for (const [socket, attached] of clients) {
      const { actor } = attached;
      if (actors && !actors.has(actor)) continue;
      const seen = view(this.stored.room, actor);
      if (actor === 'host') Object.assign(seen, { online, pace: counts });
      else if (actor !== 'screen') {
        seen.pace = pace.get(actor) ?? null;
        if ((attached.signal ?? null) !== seen.pace) {
          attached.signal = seen.pace;
          socket.serializeAttachment(attached);
        }
      }
      send(socket, seen);
    }
  }

  webSocketMessage(socket, text) {
    const attached = socket.deserializeAttachment();
    if (!attached || !this.stored) return;
    const now = Date.now();
    if (now >= this.stored.expires) return this.end();
    if (now - attached.since >= 1000) {
      attached.since = now;
      attached.messages = 0;
    }
    if (typeof text !== 'string' || text.length > 1000 || ++attached.messages > 15) {
      socket.close(4400, 'Too many messages or invalid data.');
      return;
    }
    socket.serializeAttachment(attached);
    // The projector only watches.
    if (attached.actor === 'screen') return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message?.type === 'pace') {
      const { actor } = attached;
      if (actor === 'host' || ![null, 0, 1, 2].includes(message.value)) return;
      return this.publish(new Set(['host', actor]), { actor, value: message.value });
    }
    const room = apply(this.stored.room, attached.actor, message);
    if (room === this.stored.room) return;
    this.stored.room = room;
    if (room.ended) return this.end();
    this.save();
    // A seat changes only what it and the lecturer see.
    this.publish(attached.actor === 'host' ? null : new Set(['host', attached.actor]));
  }

  webSocketClose(socket) {
    try {
      socket.close();
    } catch { /* Already closed. */ }
    if (this.stored) this.publish(new Set(['host']));
  }

  webSocketError(socket) {
    this.webSocketClose(socket);
  }

  async end() {
    this.stored = null;
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.close(4404, 'The class has ended.');
      } catch { /* Already closed. */ }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  async alarm() {
    await this.end();
  }
}
