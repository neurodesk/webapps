import { evaluate } from '../src/orbit-data.js';

export const games = ['colony', 'race', 'golf', 'escape', 'storm', 'project'];
export const squad = (id) => 1 + Math.floor((id - 1) / 4);
const integer = (x, n) => Number.isInteger(x) && x >= 0 && x <= n;
const open = (room) => ['lobby', 'results'].includes(room.phase);
export function epoch(room) {
  return [room.weeks.length, room.phase, room.segment?.id || 0].join('/');
}
export function launch(room, msg, seed) {
  if (
    !open(room) ||
    msg.step !== (room.segment?.id || 0) ||
    !games.includes(msg.mode) ||
    !integer(msg.week, 14) ||
    !msg.week ||
    !integer(msg.goal, 1200) ||
    !msg.goal ||
    !integer(msg.variant, 5) ||
    (msg.mode !== 'project' && msg.variant !== 0)
  )
    return false;
  if (!room.base) {
    if (!Array.isArray(msg.prior) || msg.prior.length !== 14 || !msg.prior.every((n) => integer(n, 1000000)))
      return false;
    room.base = { prior: msg.prior, units: Array(14).fill(0), goal: msg.goal };
  }
  room.base.goal = msg.goal;
  room.locks = {};
  room.segment = { id: msg.step + 1, part: 'orbit', mode: msg.mode, week: msg.week, seed, variant: msg.variant };
  return true;
}
export function myEvent(room, seat) {
  const seg = room.segment;
  if (!open(room) || seg?.part !== 'orbit') return {};
  const done = seat.flight?.step === seg.id;
  return {
    flight: done ? seat.flight.score : 0,
    ...(seg.mode === 'escape' ? { squad: squad(seat.id), lock: room.locks?.[squad(seat.id)] || 0 } : {}),
  };
}
export function contribute(room, seat, msg) {
  const seg = room.segment;
  if (!open(room) || !room.base || seg?.part !== 'orbit' || msg.step !== seg.id) return false;
  const team = squad(seat.id);
  const escape = seg.mode === 'escape';
  const variant = escape ? room.locks[team] || 0 : seg.variant;
  if (variant !== msg.variant || (escape && variant >= 3)) return false;
  const result = evaluate(seg.mode, seg.week, seg.seed, variant, msg.values);
  if (!result.ok || !Number.isSafeInteger(result.score)) return false;
  if (!escape && seat.flight?.step === seg.id && seat.flight.score >= result.score) return false;
  if (escape) room.locks[team] = variant + 1;
  const race = ['race', 'golf'].includes(seg.mode);
  seat.flight = { step: seg.id, score: result.score, ...(race ? { speeds: msg.values } : {}) };
  seat.built ??= [];
  if (!seat.built.includes(seg.week)) {
    seat.built.push(seg.week);
    room.base.units[seg.week - 1]++;
  }
  return true;
}
export function board(room, seats) {
  const seg = room.segment;
  if (!room.base || !open(room) || seg?.part !== 'orbit') return;
  const { prior, units, goal } = room.base;
  const counts = units.map((n, i) => n + prior[i]);
  const done = seats.filter((s) => s.flight?.step === seg.id);
  const out = {
    counts,
    goal,
    done: done.length,
    week: seg.week,
    mode: seg.mode,
    seed: seg.seed,
    variant: seg.variant,
    step: seg.id,
  };
  if (seg.mode === 'escape') {
    const locks = Object.values(room.locks);
    out.locks = locks.reduce((a, b) => a + b, 0);
    out.escaped = locks.filter((v) => v === 3).length;
  }
  if (['race', 'golf'].includes(seg.mode)) {
    done.sort((a, b) => b.flight.score - a.flight.score || a.id - b.id);
    out.top = done.slice(0, 8).map(({ name, flight }) => ({ name, cost: 500 - flight.score }));
    out.paceCar = done[0]?.flight.speeds;
  }
  return out;
}

// Durable classroom state holds per-seat requests for the current round only.
// A confusion signal is scoped to a socket and never saved to a roster.
export function support(room, seats, connections) {
  const signals = connections.filter((a) => a.id && a.lost === epoch(room)).length;
  const queue = [],
    bins = Array(9).fill(0);
  for (const s of seats) {
    const turn = s.turns[room.weeks.length - 1];
    if (!turn) continue;
    if (turn.help) queue.push({ id: s.id, name: s.name, assigned: turn.assigned || 0, order: turn.order || 0 });
    if (!turn.passed && integer(turn.issue, 8)) bins[turn.issue]++;
  }
  queue.sort((a, b) => a.order - b.order || a.id - b.id);
  return {
    signals: signals >= 3 ? signals : 0,
    bins: bins.map((n) => (n >= 3 ? n : 0)),
    queue: queue.map(({ id, name, assigned }) => ({ id, name, assigned })),
  };
}
export function dispatch(room, seat, msg) {
  const turn = seat?.turns[room.weeks.length - 1];
  if (room.phase !== 'code' || !turn?.help || !integer(msg.tutor, 8)) return false;
  if (!msg.tutor) turn.help = false;
  turn.assigned = msg.tutor;
  return true;
}
export function termReport(room, history) {
  const results = history.filter(
    (h) => h.votes >= 3 && (h.round < room.weeks.length || room.phase === 'results') && !h.custom,
  );
  return {
    units: room.base?.units || Array(14).fill(0),
    lessons: results.map(({ week, votes, correct }) => ({ week, votes, correct })),
  };
}
