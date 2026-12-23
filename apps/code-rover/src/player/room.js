// The browser's side of a live lecture room.
const rooms = 'engg1001.rooms';
const lifetime = 3 * 60 * 60 * 1000;
const seatKey = 'engg1001.seat';

export const shapeOf = lecture => lecture.blocks.map(block => (block.type === 'question' ? block.options.length : 0));

// The lecturer keys this browser holds for rooms that can still be open.
export function heldRooms() {
  try {
    const stored = JSON.parse(localStorage.getItem(rooms)) || {};
    return Object.fromEntries(Object.entries(stored).filter(([, room]) => Date.now() - room.created < lifetime));
  } catch {
    return {};
  }
}

function writeRooms(held) {
  try {
    localStorage.setItem(rooms, JSON.stringify(held));
  } catch { /* The desk still opens in this tab. */ }
}

export const dropRoom = code => {
  const held = heldRooms();
  delete held[code];
  writeRooms(held);
};

export async function createRoom(lecture) {
  const response = await fetch('/api/lecture', { method: 'POST', body: JSON.stringify({ lecture: lecture.id, shape: shapeOf(lecture) }) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'The class could not be started. Please try again.');
  writeRooms({ ...heldRooms(), [data.code]: { key: data.key, lecture: lecture.id, created: Date.now() } });
  return data.code;
}

// A reload keeps the same seat, and with it the answers already sent.
export function seatId() {
  try {
    const seat = sessionStorage.getItem(seatKey) || crypto.randomUUID();
    sessionStorage.setItem(seatKey, seat);
    return seat;
  } catch {
    return crypto.randomUUID();
  }
}

// Stays connected until the room turns the page away or closes. `params` says
// who this is: { key }, { seat } or { screen: '' }.
export function connect(code, params, { view, closed, status }) {
  let socket;
  let retry;
  let silence;
  let delay = 1000;
  let dropped = false;
  const open = () => {
    const url = new URL('/api/lecture/' + code, location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.search = new URLSearchParams(params).toString();
    socket = new WebSocket(url);
    socket.onmessage = ({ data }) => {
      clearTimeout(silence);
      delay = 1000;
      if (dropped) {
        dropped = false;
        status('Connected again.', true);
      }
      if (data !== 'pong') view(JSON.parse(data));
    };
    socket.onclose = event => {
      clearTimeout(silence);
      if (event.code === 4404 || event.code === 4403) return stop(event.reason);
      dropped = true;
      status(event.reason || 'Connection lost. Reconnecting…', false);
      retry = setTimeout(open, delay);
      delay = Math.min(delay * 2, 10000);
    };
  };
  // A phone that slept can hold a socket that no longer reaches the room.
  const probe = () => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send('ping');
    clearTimeout(silence);
    silence = setTimeout(() => socket.close(), 10000);
  };
  const heartbeat = setInterval(probe, 30000);
  const visible = () => document.visibilityState === 'visible' && probe();
  document.addEventListener('visibilitychange', visible);
  function stop(reason) {
    clearInterval(heartbeat);
    clearTimeout(retry);
    clearTimeout(silence);
    document.removeEventListener('visibilitychange', visible);
    closed(reason);
  }
  open();
  return {
    // False when the message could not be sent.
    send(message) {
      if (socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
  };
}
