import {puzzleFields} from '../src/lesson-bank.js';
import {
  validWeek,
  operations,
  checkLevel,
  diagnostic,
  stationCard,
  component,
  evaluatePolicy,
  same,
  storyRoute,
} from '../src/voyage-data.js';
import { squad } from './colony.js';

const available = (room) => ['lobby', 'results'].includes(room.phase);
const current = (room) => (available(room) && room.voyage?.id === room.segment?.id ? room.voyage : null);
const index = (i, n) => Number.isInteger(i) && i >= 0 && i < n;
const empty = () => Array(14).fill(0);
const answered = (s, e) => s?.submission?.step === e.id;
const check = (kind) => Object.hasOwn(checkLevel, kind);

function currentEscape(room){
  const e=room.campaign;
  if (e?.kind==='labEscape'&&!e.closed&&e.id===room.segment?.id&&available(room))return e;
}
export function suspend(room, mode, now, week) {
  if (!['pause', 'paper', 'resume', 'drill'].includes(mode)) return false;
  const event=currentEscape(room);
  if (mode === 'resume') {
    if (!room.hold) return false;
    if (room.hold.remaining) room.deadline = Math.min(room.expires, now + room.hold.remaining);
    if(event&&event.pausedAt!==undefined){
      const delta=now-event.pausedAt;
      event.deadline+=delta;
      event.begun+=delta;
      for(const team of Object.values(event.teams)) team.since+=delta;
      delete event.pausedAt;
    }
    delete room.hold;
  } else {
    if (!validWeek(week)) return false;
    const remaining = room.hold?.remaining ?? (room.deadline ? Math.max(1, room.deadline - now) : 0);
    if(event)event.pausedAt??=now;
    room.hold = { mode, week, remaining, ...(mode==='drill'?{event:Math.floor(Math.random()*4)}:{}) };
    room.deadline = 0;
  }
  delete room.prediction;
  room.pauseId = (room.pauseId || 0) + 1;
  return true;
}
export function termExtras(room) {
  return {
    ...(room.decisions ? { decisions: room.decisions } : {}),
    ...(room.insights?.length ? { insights: room.insights } : {}),
  };
}
function propose(room, seat, msg) {
  if (
    (seat.proposals || 0) >= 2 ||
    (room.puzzles || []).length >= 12 ||
    !puzzleFields(msg)
  )
    return false;
  seat.proposals = (seat.proposals || 0) + 1;
  room.puzzleCount = (room.puzzleCount || 0) + 1;
  const puzzle = {
    number: room.puzzleCount,
    ...(msg.reuse===true?{reuse:true}:{}),
    title: msg.title,
    options: msg.options,
    key: msg.key,
    explain: msg.explain,
  };
  (room.puzzles ??= []).push(puzzle);
  return 'both';
}
export function expeditionAction(room, seat, msg, seats, random) {
  if (room.hold || msg.round !== room.weeks.length || msg.phase !== room.phase) return false;
  if (msg.type === 'propose' && seat) return propose(room, seat, msg);
  const step = room.segment?.id || 0;
  if (msg.type === 'dismissPuzzle' && !seat) {
    const i = room.puzzles?.findIndex((p) => p.number === msg.number) ?? -1;
    if (i < 0) return false;
    room.puzzles.splice(i, 1);
    return 'room';
  }
  if (!available(room) || msg.step !== step) return false;
  if (msg.type === 'expedition' && !seat) {
    const { kind, week } = msg;
    if (!validWeek(week) || !(kind === 'puzzle' || operations.some(([id]) => id === kind)) || step >= 500)
      return false;
    const puzzle = kind === 'puzzle' && (msg.library!==undefined?puzzleFields(msg.library):room.puzzles?.find((p) => p.number === msg.number));
    if (kind === 'puzzle' && !puzzle) return false;
    if (!room.routes) {
      if (!Array.isArray(msg.routes) || msg.routes.length !== 14 || !msg.routes.every((x) => index(x, 3)))
        return false;
      room.routes = [...msg.routes];
    }
    if (puzzle?.number) room.puzzles = room.puzzles.filter((p) => p !== puzzle);
    const route = storyRoute(room.routes, week);
    // Keep payloads with answer keys and hidden seeds out of the public slide.
    room.segment = { id: step + 1, part: 'off', week };
    room.voyage = {
      id: step + 1,
      kind,
      week,
      route,
      secret: random(),
      ...(puzzle ? { puzzle } : {}),
      ...(kind === 'assembly' ? { parts: {} } : {}),
      ...(kind === 'return' ? { lights: Array(13).fill(0), paths: [...room.routes] } : {}),
    };
    return 'room';
  }
  const e = current(room);
  if (!e) return false;
  const { kind, week } = e;
  if (msg.type === 'seal' && !seat && !e.closed) {
    if (['return', 'assembly'].includes(kind)) return false;
    const entries = seats.filter((s) => answered(s, e));
    if (!entries.length) return false;
    e.closed = true;
    if (kind === 'council') {
      const left = entries.filter((s) => s.submission.pick === 0).length;
      e.winner = left * 2 >= entries.length ? 1 : 2;
      (room.decisions ??= empty())[week - 1] = e.winner;
      room.routes[week - 1] = e.winner;
    }
    if (check(kind) && entries.length >= 3 && (room.insights?.length || 0) < 42) {
      const key = diagnostic(week, checkLevel[kind]).key;
      (room.insights ??= []).push({
        week,
        level: checkLevel[kind],
        votes: entries.length,
        correct: entries.filter((s) => s.submission.pick === key).length,
        day: Math.floor((Date.now() + 36000000) / 86400000),
      });
    }
    return 'room';
  }
  if (!seat) return false;
  const existing = answered(seat, e) ? seat.submission : null;
  if (
    kind === 'puzzle' &&
    msg.type === 'rate' &&
    e.closed &&
    existing &&
    !existing.rating &&
    index(msg.stars - 1, 5) &&
    Number.isInteger(msg.stars)
  ) {
    existing.rating = msg.stars;
    return 'seat';
  }
  if (msg.type !== 'solve' || e.closed) return false;
  const item = { step: e.id };
  if (kind === 'assembly') {
    const team = squad(seat.id);
    if (
      !index(msg.part, 4) ||
      (e.parts[team] || 0) & (1 << msg.part) ||
      !same(msg.values, component(week, e.route, msg.part).expected)
    )
      return false;
    e.parts[team] = (e.parts[team] || 0) | (1 << msg.part);
    item.mask = (existing?.mask || 0) | (1 << msg.part);
  } else if (kind === 'return') {
    if (
      !index(msg.part, 13) ||
      (existing?.mask || 0) & (1 << msg.part) ||
      String(msg.value) !== stationCard(msg.part + 1, storyRoute(e.paths, msg.part + 1)).answer ||
      !Number.isInteger(msg.value)
    )
      return false;
    e.lights[msg.part]++;
    item.mask = (existing?.mask || 0) | (1 << msg.part);
  } else if (existing) return false;
  else if (kind === 'duel') {
    const result = evaluatePolicy(msg.values, e.secret);
    if (!result) return false;
    item.policy = msg.values;
    item.score = result.score;
  } else {
    if (!index(msg.pick, kind === 'council' ? 2 : 3)) return false;
    item.pick = msg.pick;
  }
  seat.submission = item;
  return ['assembly', 'return'].includes(kind) ? 'both' : 'seat';
}
export function myVoyage(room, seat) {
  const e = current(room);
  const item = e && answered(seat, e) ? seat.submission : null;
  const team = squad(seat.id);
  return {
    voyager: {
      sent: !!item,
      mask: item?.mask || 0,
      proposed: seat.proposals || 0,
      ...(item?.pick !== undefined ? { pick: item.pick } : {}),
      rated: !!item?.rating,
      ...(e?.kind === 'assembly' ? { team, parts: e.parts[team] || 0, role: (seat.id - 1) % 4 } : {}),
      ...(e?.kind === 'duel' && e.closed && item ? { score: item.score } : {}),
    },
  };
}
export function voyageReport(room, seats) {
  const e = current(room);
  if (!e) return { public: null };
  const { id, kind, week, route, closed } = e;
  const entries = seats.filter((s) => answered(s, e));
  const n = entries.length;
  const out = { id, kind, week, route, closed: !!closed, n };
  let insight;
  if (kind === 'return') Object.assign(out, { lights: e.lights, paths: e.paths });
  if (kind === 'assembly') {
    const teams = Object.values(e.parts);
    out.complete = teams.filter((n) => n === 15).length;
    out.fitted = teams.reduce((n, mask) => n + mask.toString(2).split('1').length - 1, 0);
  }
  if (kind === 'duel' && closed) {
    out.leaders = entries
      .sort((a, b) => b.submission.score - a.submission.score || a.id - b.id)
      .slice(0, 5)
      .map((s) => ({
        name: s.name,
        score: s.submission.score,
        trail: evaluatePolicy(s.submission.policy, e.secret).trail,
      }));
    out.waves = evaluatePolicy([0, 0, 0, 0], e.secret).waves;
  }
  if (kind === 'puzzle') {
    out.title = e.puzzle.title;
    out.options = e.puzzle.options;
    if (closed) {
      out.key = e.puzzle.key;
      out.explain = e.puzzle.explain;
      const ratings = entries.map((s) => s.submission.rating).filter(Boolean);
      if (ratings.length >= 3) out.rating = (ratings.reduce((a, b) => a + b, 0) / ratings.length).toFixed(1);
    }
  }
  if (kind === 'council' && closed) out.winner = e.winner;
  if (check(kind) || kind === 'council' || kind === 'puzzle') {
    const counts = Array(kind === 'council' ? 2 : 3).fill(0);
    for (const s of entries) counts[s.submission.pick]++;
    if (n >= 3 && closed) out.counts = counts;
    if (check(kind) && n >= 3) insight = counts;
  }
  return { public: out, insight };
}

export function readiness(connections) {
  const states = { ready: 0, paper: 0, waiting: 0, failed: 0 };
  for (const a of connections) if (a.id) states[a.ready || 'waiting']++;
  const times=connections.filter(a=>a.id&&a.firstRun).map(a=>a.firstRun).sort((a,b)=>a-b);
  if(times.length>=3)states.execution={n:times.length,median:times[Math.ceil(times.length/2)-1],p90:times[Math.ceil(times.length*.9)-1]};
  for(const key of ['startup','rejoined','admission']){
    const values=connections.filter(a=>a.id&&a[key]>0).map(a=>a[key]).sort((a,b)=>a-b);
    if(values.length>=3)states[key]={n:values.length,median:values[Math.ceil(values.length/2)-1],p90:values[Math.ceil(.9*values.length)-1]};
  }
  return states;
}
