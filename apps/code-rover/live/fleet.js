import {
  cityGoal,
  continuing,
  crewIndex,
  galleryLimit,
  golfResult,
  multiplier,
  navigator,
  pair,
  task,
  visibleExcerpt,
} from '../src/fleet.js';
import { usableDemo } from '../src/campaign.js';

const valid = (n, limit) => Number.isInteger(n) && n >= 0 && n < limit;
export function initFleet(e) {
  switch (e.kind) {
    case 'gallery':
      Object.assign(e, { pending: [], items: [], next: 1 });
      break;
    case 'signal':
      e.links = 0;
      break;
    case 'blocks':
      e.blocks = Array.from({ length: 16 }, () => [0, 0, 0, 0]);
      break;
    case 'rescue':
      e.systems = 0;
      break;
    case 'shortest':
      e.leaders = [];
      break;
    case 'pulse':
      e.totals = [0, 0, 0];
      break;
    case 'detective':
      e.totals = [0, 0, 0];
      break;
    case 'orbit':
      e.scores = [0, 0, 0, 0];
      break;
  }
}
function transmission(e, id) {
  let x = (e.seed + pair(id) * 2921 + e.stage * 893) >>> 0;
  return Array.from({ length: 5 }, () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return 2 + ((x >>> 16) % 17);
  });
}
export function fleetSeat(e, s) {
  if (!e) return {};
  const same = s.cadet?.id === e.id;
  const sent = same && s.cadet.stage === e.stage;
  if (e.kind === 'rescue') return { sent: false, repairs: same ? s.cadet.repairs || 0 : 0 };
  if (e.kind === 'signal') {
    const read = navigator(e, s.id) || (s.radio?.id === e.id && s.radio.stage === e.stage);
    return read && !e.closed ? { radio: transmission(e, s.id) } : {};
  }
  if (e.kind === 'gallery' && same) {
    const n = s.cadet.offered,
      review = e.pending.some((x) => x.n === n),
      shown = e.items.some((x) => x.n === n);
    return {
      offered: review || shown ? n : 0,
      review,
      sent: e.stage === 0 ? review || shown : sent,
      ...(e.stage === 0 ? { remaining: galleryLimit - (s.cadet.offers || 0) } : {}),
    };
  }
  return {};
}
export function galleryRoom(e) {
  return e.pending.length < 10 && e.items.length < 6;
}
function offerOK(code) {
  return (
    usableDemo(code) &&
    visibleExcerpt(code) &&
    code.split('\n').length <= 20 &&
    new TextEncoder().encode(code).length <= 1200
  );
}
export function fleetAction(room, s, m) {
  const e = room.campaign;
  const kind = e.kind;
  const same = s?.cadet?.id === e.id;
  const already = same && s.cadet.stage === e.stage;
  if (kind === 'gallery' && m.type === 'curate' && !e.stage) {
    if (!Number.isInteger(m.n) || typeof m.accept !== 'boolean') return false;
    if (s && (m.accept || !same || s.cadet.offered !== m.n)) return false;
    const source = e.pending.some((x) => x.n === m.n) ? e.pending : e.items;
    const i = source.findIndex((x) => x.n === m.n);
    if (i < 0 || (m.accept && (source !== e.pending || e.items.length >= 6))) return false;
    const [item] = source.splice(i, 1);
    if (m.accept) e.items.push(item);
    else e.entries--;
    return s ? 'both' : 'room';
  }
  if (!s) {
    if (m.type !== 'sealCampaign') return false;
    if (continuing(e)) {
      if (kind === 'gallery') {
        if (e.items.length < 2) return false;
        e.pending = [];
      }
      e.stage++;
      e.entries = 0;
    } else {
      e.closed = true;
      if (kind === 'pulse' && e.entries >= 3) {
        const rows = (room.pulses ??= []);
        if (rows.length < 42) rows.push([e.week, e.entries, ...e.totals]);
      }
    }
    return 'room';
  }
  if (kind === 'signal' && m.type === 'radio' && !navigator(e, s.id) && !already) {
    s.radio = { id: e.id, stage: e.stage };
    return 'both';
  }
  if (m.type !== 'contribute') return false;
  if (already && kind !== 'rescue' && !(kind === 'gallery' && !e.stage && !fleetSeat(e, s).sent)) return false;
  const a = m.values;
  const cadet = { id: e.id, stage: e.stage };
  switch (kind) {
    case 'signal': {
      if (
        navigator(e, s.id) ||
        !Array.isArray(a) ||
        a.length !== 5 ||
        !transmission(e, s.id).every((n, i) => a[i] === n * multiplier(e) - 1)
      )
        return false;
      e.links++;
      break;
    }
    case 'blocks': {
      if (!cityGoal(e).valid(a)) return false;
      const lot = e.blocks[(s.id - 1) % 16];
      a.forEach((n, i) => (lot[i] += n));
      break;
    }
    case 'shortest': {
      const entry = golfResult(e, m.expr);
      if (!entry) return false;
      e.leaders.push({ ...entry, name: s.name });
      e.leaders.sort((a, b) => a.score - b.score);
      e.leaders.length = Math.min(5, e.leaders.length);
      break;
    }
    case 'orbit': {
      if (!task(e).accepts(a)) return false;
      e.scores[crewIndex(s.id)]++;
      break;
    }
    case 'rescue': {
      if (!valid(m.system, 14)) return false;
      const flag = 1 << m.system;
      if ((same && s.cadet.repairs & flag) || !task(e, m.system + 1).accepts(a)) return false;
      e.systems |= flag;
      cadet.repairs = (same ? s.cadet.repairs : 0) | flag;
      break;
    }
    case 'gallery': {
      if (!e.stage) {
        cadet.offers = 1 + (same ? s.cadet.offers || 0 : 0);
        if (!galleryRoom(e) || m.consent !== true || !offerOK(m.code) || cadet.offers > galleryLimit) return false;
        cadet.offered = e.next++;
        e.pending.push({ n: cadet.offered, code: m.code, counts: [0, 0] });
      } else {
        if (!Array.isArray(a) || a.length !== 2) return false;
        const votes = a.map((n) => e.items.find((x) => x.n === n));
        if (!votes.every((x) => x && (!same || x.n !== s.cadet.offered))) return false;
        votes.forEach((x, i) => x.counts[i]++);
        if (same) cadet.offered = s.cadet.offered;
      }
      break;
    }
    case 'pulse':
      if (!Array.isArray(a) || a.length !== 3 || !a.every((n) => valid(n, 5))) return false;
      a.forEach((n, i) => (e.totals[i] += n + 1));
      break;
    case 'detective':
      if (!valid(m.pick, 3)) return false;
      e.totals[m.pick]++;
      break;
    default:
      return false;
  }
  if (!same) e.participants++;
  s.cadet = cadet;
  e.entries++;
  return 'both';
}
