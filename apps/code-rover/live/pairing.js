// A paired editor is separate from the student's mission draft. Persist only
// membership, consent and the turn token. Code goes directly to the two sockets.
export function pairInfo(room, seat, seats) {
  const pair = seat.duo;
  if (room.phase !== 'code' || pair?.round !== room.weeks.length) return null;
  const other = seats.get(pair.peer);
  return {
    token: pair.token, invite: pair.invite, active: pair.active, driver: pair.driver,
    peer: other?.name, waiting: pair.waiting,
  };
}

export function pairAction(room, seat, msg, seats, issue, now) {
  const round = room.weeks.length;
  if (!seat || msg.round !== round || room.phase !== 'code' || msg.phase !== 'code') return;
  const pair = seat.duo?.round === round ? seat.duo : null;
  if (!pair) {
    if (msg.action === 'create') {
      seat.duo = { round, token: issue(), invite: issue().slice(0, 8).toUpperCase() };
      return { save: [seat] };
    }
    if (msg.action !== 'request' || !/^[0-9A-F]{8}$/.test(msg.invite)) return;
    const host = [...seats.values()].find(s => s.duo?.round === round && s.duo.invite === msg.invite);
    if (!host || host === seat) return;
    const token = issue();
    host.duo = { round, token, peer: seat.id, driver: true, waiting: true };
    seat.duo = { round, token, peer: host.id, driver: false, waiting: true };
    return { save: [seat, host] };
  }
  if (msg.token !== pair.token) return;
  const other = seats.get(pair.peer);
  if (msg.action === 'leave') {
    delete seat.duo;
    if (other?.duo?.token !== msg.token) return { save: [seat] };
    delete other.duo;
    return { save: [seat, other] };
  }
  if (!other || other.duo?.token !== pair.token || other.duo.peer !== seat.id) return;
  const peer = other.duo;
  if (msg.action === 'accept' && pair.driver && pair.waiting) {
    pair.active = peer.active = true;
    pair.waiting = peer.waiting = false;
    pair.token = peer.token = issue();
    return { save: [seat, other] };
  }
  if (!pair.active || !peer.active) return;
  if (msg.action === 'sync' && !pair.driver) return { target: other, event: { token: pair.token, sync: true } };
  if (msg.action === 'recover' && pair.driver) return { target: other, event: { token: pair.token, recover: true } };
  const restore = !pair.driver && msg.action === 'copy';
  if (!(restore || (pair.driver && ['pass', 'edit'].includes(msg.action))) || typeof msg.code !== 'string' ||
      new TextEncoder().encode(msg.code).length > 6144) return;
  if (msg.action === 'pass') {
    pair.driver = false;
    peer.driver = true;
    pair.token = peer.token = issue();
    return { save: [seat, other], target: other, event: { token: pair.token, code: msg.code, handover: true } };
  }
  if (seat.lastEdit && now - seat.lastEdit < 650) {
    // Ask the sender to resend its latest draft after the normal quiet period.
    return { target: seat, event: { token: pair.token, ...(restore ? { recover: true } : { sync: true }) } };
  }
  Object.defineProperty(seat, 'lastEdit', { configurable: true, writable: true, value: now });
  return { target: other, event: { token: pair.token, code: msg.code, ...(restore && { restore: true }) } };
}
