import { blueprint, contract, correct, capacity, incident, systems, flightPlan } from '../src/academy-data.js';

export function beginAcademy(e, m, online) {
  if (e.kind === 'spaceport') e.prior = m.modules?.slice() || systems.map(() => 0);
  if (e.kind === 'makers') Object.assign(e, { proposals: [], serial: 0 });
  if (e.kind === 'disaster') {
    const targets = Array(4).fill(0);
    for (const id of online || []) targets[(id - 1) % 4]++;
    if (!targets.some(Boolean)) targets[0] = 1;
    e.targets = targets.map((n) => Math.ceil(n / 2));
    e.damage = targets.map(() => 0);
    e.repairs = targets.map(() => 0);
    e.history = [];
  }
}
export function manifest(room, e) {
  return e.prior.map((v, i) => Math.max(v, room.modules?.[i] || 0));
}
function manage(room, e, m) {
  if (e.kind === 'makers' && !e.stage && m.type === 'curate') {
    const i = e.proposals.findIndex((p) => p.n === m.n);
    if (i < 0 || typeof m.accept !== 'boolean') return false;
    const [p] = e.proposals.splice(i, 1);
    if (m.accept) {
      e.parts = p.parts;
      e.proposals = [];
      e.stage = 1;
      e.entries = 0;
    } else e.entries--;
    return 'room';
  }
  if (m.type !== 'sealCampaign') return false;
  if (e.kind === 'makers' && e.proposals.length) return false;
  if (e.kind === 'disaster') {
    const missed = e.targets.map((n, i) => Math.max(0, n - e.repairs[i]));
    const loss = missed.reduce((s, n) => s + n, 0);
    e.history.push(loss);
    // A struggling crew affects the common supply as well as its own stores.
    e.damage = e.damage.map((d, i) => d + Math.min(8, missed[i]) + (loss ? 1 : 0));
    if (e.stage < 2) {
      e.stage++;
      e.entries = 0;
      e.repairs.fill(0);
      return 'room';
    }
  }
  if (e.kind === 'spaceport' && e.week === 14) {
    if (flightPlan(manifest(room, e)).missing.length) return false;
    e.launched = true;
  }
  e.closed = true;
  return 'room';
}
export function playAcademy(room, s, m) {
  const e = room.campaign;
  if (!s) return manage(room, e, m);
  if (m.type !== 'contribute') return false;
  const old = s.cadet?.id === e.id ? s.cadet : null;
  if (e.kind === 'makers' && !e.stage) {
    const i = e.proposals.findIndex((p) => p.n === old?.offer);
    if (m.move === 'withdraw') {
      if (i < 0) return false;
      e.proposals.splice(i, 1);
      e.entries--;
      return 'both';
    }
    if (i >= 0 || e.proposals.length >= 12 || (old?.tries || 0) >= 5 || m.consent !== true) return false;
    const t = blueprint(m);
    if (!t || !correct(m.values, t.answer) || e.proposals.some((p) => p.parts.join() === t.parts.join()))
      return false;
    const n = ++e.serial;
    e.proposals.push({ n, parts: t.parts });
    if (!old) e.participants++;
    s.cadet = { id: e.id, stage: 0, offer: n, tries: (old?.tries || 0) + 1 };
    e.entries++;
    return 'both';
  }
  let w = e.week;
  const next = { ...old, id: e.id, stage: e.stage, built: true };
  if (e.kind === 'spaceport') {
    if (
      !Number.isInteger(m.system) ||
      m.system < 0 ||
      m.system > 13 ||
      (w !== 14 && m.system !== w - 1) ||
      !Number.isInteger(m.path) ||
      m.path < 0 ||
      m.path > 4 ||
      old?.repairs & (1 << m.system)
    )
      return false;
    w = m.system + 1;
    if (!correct(m.values, contract(w, m.path).answer)) return false;
    next.repairs = (old?.repairs || 0) | (1 << m.system);
    room.modules ??= systems.map(() => 0);
    room.modules[m.system] = Math.max(room.modules[m.system], capacity(m.values));
  } else {
    if (old?.stage === e.stage) return false;
    if (e.kind === 'disaster') {
      const crew = (s.id - 1) % 4;
      if (!correct(m.values, incident(e.stage, crew, e.seed, e.damage[crew]).answer)) return false;
      e.repairs[crew]++;
    } else if (!correct(m.values, blueprint(e).answer)) return false;
  }
  if (!old) e.participants++;
  s.cadet = next;
  s.built ??= [];
  if (!s.built.includes(w)) {
    s.built.push(w);
    room.base.units[w - 1]++;
  }
  e.entries++;
  return 'both';
}
export function academySeat(e, s, c) {
  const built = !!c?.built;
  if (e.kind === 'spaceport') return { built, repairs: c?.repairs || 0 };
  if (e.kind === 'disaster') return { built, crew: (s.id - 1) % 4 };
  if (e.stage || e.closed) return { built };
  return { sent: e.proposals.some((p) => p.n === c?.offer), tries: c?.tries || 0 };
}
export function academyReport(room, e, view, desk) {
  if (e.kind === 'spaceport') view.modules = manifest(room, e);
  if (e.kind === 'makers' && !e.stage && !e.closed)
    desk.designs = e.proposals.map(({ n, parts }) => ({ n, parts: [...parts] }));
}
