// The URL is read once, here, and says which page this visit is. Everything
// that is not a lecture page is the practice app, unchanged.
export const roomCode = value => (value || '').replace(/\s/g, '').toUpperCase();
export const validRoomCode = value => /^[A-HJ-NP-Z2-9]{8}$/.test(value);

// `course` is true on the course site, the only host with live rooms. The
// catalogue copy of the app keeps the practice app at its root.
export function parseRoute(search, course) {
  const params = new URLSearchParams(search);
  if (![...params].length) return { view: course ? 'home' : 'legacy' };
  if (params.has('lecture')) return { view: 'lecture', id: params.get('lecture'), notes: params.has('notes') };
  if (params.has('join')) return { view: 'join', code: roomCode(params.get('join')) };
  if (params.has('lecturer')) return { view: 'lecturer' };
  if (params.has('host')) return { view: 'host', code: roomCode(params.get('host')) };
  if (params.has('screen')) return { view: 'screen', code: roomCode(params.get('screen')) };
  return { view: 'legacy' };
}
