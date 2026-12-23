import {isWorking} from '../src/live-rescue.js';
import { evaluate } from '../src/orbit-data.js';

export const games = ['colony', 'race', 'golf', 'escape', 'storm', 'project'];
export const squad = (id) => 1 + Math.floor((id - 1) / 4);
export const clubs = ['Meteor', 'Comet', 'Pulsar', 'Nova'];
export const squadSeed = (seed, team) => 1 + ((seed - 1 + 37 * (team - 1)) % 100000000);
const club = (id) => (id - 1) % clubs.length;
const racing = (seg) => ['race', 'golf'].includes(seg?.mode);
const integer = (x, n) => Number.isInteger(x) && x >= 0 && x <= n;
const open = (room) => ['lobby', 'results'].includes(room.phase);
export function epoch(room) {
  return [room.weeks.length, room.phase, room.segment?.id || 0].join('/');
}
export function foundation(room, msg) {
  if (!integer(msg.goal, 1200) || !msg.goal) return false;
  if (!room.base) {
    const cups = msg.cups ?? Array(28).fill(0);
    if (
      !Array.isArray(msg.prior) ||
      msg.prior.length !== 14 ||
      !msg.prior.every((n) => integer(n, 1000000)) ||
      !Array.isArray(cups) ||
      cups.length !== 28 ||
      !cups.every((n) => integer(n, 15))
    )
      return false;
    room.base = { prior: msg.prior, units: Array(14).fill(0), priorCups: cups, cups: Array(28).fill(0) };
  }
  room.base.goal = msg.goal;
  return true;
}
// A club can win at most one pennant per discipline per week, including tied finishes.
export function standings(cups) {
  return clubs
    .map((name, i) => ({ name, points: cups.filter((mask) => mask & (1 << i)).length }))
    .sort((a, b) => b.points - a.points);
}
export function season(room) {
  if (!room.base) return;
  const { prior, units, goal, priorCups, cups } = room.base;
  const built = units.filter((v, i) => v + prior[i] >= goal).length;
  return { built, cups: (cups || Array(28).fill(0)).map((mask, i) => mask | (priorCups?.[i] || 0)) };
}
export function closeRace(room, seats, step) {
  const seg = room.segment;
  if (!open(room) || seg?.part !== 'orbit' || !racing(seg) || step !== seg.id || seg.closed) return false;
  const results = seats.filter((s) => s.flight?.step === step);
  if (!results.length) return false;
  if (results.length >= 3) {
    const best = Math.max(...results.map((s) => s.flight.score));
    const index = 2 * (seg.week - 1) + Number(seg.mode === 'golf');
    room.base.cups ??= Array(28).fill(0);
    for (const s of results) if (s.flight.score === best) room.base.cups[index] |= 1 << club(s.id);
  }
  seg.closed = true;
  return true;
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
  if (!foundation(room, msg)) return false;
  room.locks = {};
  room.drivers = {};
  room.relayUntil = {};
  room.segment = { id: msg.step + 1, part: 'orbit', mode: msg.mode, week: msg.week, seed, variant: msg.variant };
  return true;
}
function waitForPartner(room, seat, online) {
  const team = squad(seat.id);
  if (room.drivers?.[team] !== seat.id || !(room.relayUntil?.[team] > Date.now())) return false;
  for (let i = 4 * team - 3; i <= 4 * team; i++) if (i !== seat.id && online?.has(i)) return true;
  return false;
}
export function myEvent(room, seat, online) {
  const seg = room.segment;
  if (!open(room) || seg?.part !== 'orbit') return {};
  const done = seat.flight?.step === seg.id;
  return {
    flight: done ? seat.flight.score : 0,
    ...(racing(seg) ? { club: clubs[club(seat.id)] } : {}),
    ...(seg.mode === 'escape'
      ? {
          squad: squad(seat.id),
          lock: room.locks?.[squad(seat.id)] || 0,
          relay: waitForPartner(room, seat, online),
          relayMs: Math.max(0, (room.relayUntil?.[squad(seat.id)] || 0) - Date.now()),
        }
      : {}),
  };
}
export function contribute(room, seat, msg, online) {
  const seg = room.segment;
  if (!open(room) || !room.base || seg?.part !== 'orbit' || msg.step !== seg.id || seg.closed) return false;
  const team = squad(seat.id);
  const escape = seg.mode === 'escape';
  const variant = escape ? room.locks[team] || 0 : seg.variant;
  if (variant !== msg.variant || (escape && (variant >= 3 || waitForPartner(room, seat, online)))) return false;
  const result = evaluate(seg.mode, seg.week, escape ? squadSeed(seg.seed, team) : seg.seed, variant, msg.values);
  if (!result.ok || !Number.isSafeInteger(result.score)) return false;
  if (!escape && seat.flight?.step === seg.id && seat.flight.score >= result.score) return false;
  if (escape) {
    room.locks[team] = variant + 1;
    (room.drivers ??= {})[team] = seat.id;
    (room.relayUntil ??= {})[team] = Date.now() + 75000;
  }
  const race = racing(seg);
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
  if (racing(seg)) {
    done.sort((a, b) => b.flight.score - a.flight.score || a.id - b.id);
    out.top = done.slice(0, 8).map(({ name, flight }) => ({ name, cost: 500 - flight.score }));
    out.closed = !!seg.closed;
    if (seg.closed) out.paceCar = done[0]?.flight.speeds;
  }
  return out;
}

// Durable classroom state holds per-seat requests for the current round only.
// A confusion signal is scoped to a socket and never saved to a roster.
export function support(room, seats, connections) {
  const step = epoch(room);
  const requests = new Set();
  for (const a of connections) if (a.id > 0 && a.lost === step) requests.add(a.id);
  const queue = [],
    bins = Array(9).fill(0);
  for (const s of seats) {
    if(isWorking(room)){
      const item=room.campaign.aid?.[s.id];
      if(item)queue.push({id:s.id,name:s.name,...item,order:s.id});
      continue;
    }
    const turn = s.turns[room.weeks.length - 1];
    if (!turn) continue;
    if (turn.help) queue.push({ id: s.id, name: s.name, assigned: turn.assigned || 0, order: turn.order || 0 });
    if (!turn.passed && integer(turn.issue, 8)) bins[turn.issue]++;
  }
  queue.sort((a, b) => a.order - b.order || a.id - b.id);
  return {
    signals: requests.size,
    bins: bins.map((n) => (n >= 3 ? n : 0)),
    queue: queue.map(({ id, name, assigned, zone }) => ({ id, name, assigned, ...(zone==null?{}:{zone}) })),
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
    ...(room.base?.cups?.some(Boolean) ? { cups: room.base.cups } : {}),
    lessons: results.map(({ week, votes, correct }) => ({ week, votes, correct })),
  };
}
