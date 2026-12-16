import { inStudio, isWorking, zones } from '../src/live-rescue.js';
import { validTrack, moduleOK, race, decode, finals, stock } from '../src/circuit.js';
import { checkpoint, matches, specimen } from '../src/rescue-cases.js';

const index = (n, length) => Number.isInteger(n) && n >= 0 && n < length;
const validRoutes = (r) => Array.isArray(r) && r.length === 14 && r.every((v) => index(v, 3));
export const validStudio = (m) => m.kind !== 'lifeline' || m.routes === undefined || validRoutes(m.routes);
export function beginStudio(room, e, m, random) {
  if (e.kind === 'grandprix') {
    Object.assign(e, { offers: [], serial: 0, leaders: [], version: 1 });
    return;
  }
  room.routes ??= m.routes?.slice() || Array(14).fill(0);
  e.prior = room.routes[e.week - 2] || 0;
  e.caseId = (random() + e.prior * 71) % 99991;
  e.question = checkpoint(e.week, random(), 1, 12);
  e.votes = 0;
  e.hits = 0;
  e.reports = [];
}
function mapAction(e, seat, m) {
  if (!seat) {
    if (e.stage === 1) {
      if (m.type !== 'sealCampaign') return false;
      e.result = finals(e.tracks, e.leaders);
      delete e.leaders;
      e.closed = true;
      return 'room';
    }
    let course = stock(e.week);
    if (m.type === 'curate') {
      const i = e.offers.findIndex((o) => o.n === m.n);
      if (i === -1 || typeof m.publish !== 'boolean') return false;
      if (!m.publish) {
        e.offers.splice(i, 1);
        e.entries--;
        return 'room';
      }
      course = e.offers[i].track;
    } else if (m.type !== 'sealCampaign' || e.offers.length) return false;
    e.stage = 1;
    e.entries = 0;
    e.tracks = [course, stock(e.week + 1), stock(e.week + 2), stock(e.week + 3)];
    delete e.offers;
    return 'room';
  }
  if (m.type !== 'contribute') return false;
  const prev = seat.cadet?.id === e.id ? seat.cadet : null;
  if (!e.stage) {
    if (m.move === 'withdraw') {
      const i = e.offers.findIndex((o) => o.n === prev?.n);
      if (i < 0) return false;
      e.offers.splice(i, 1);
      e.entries--;
      return 'both';
    }
    if (
      m.consent !== true ||
      !validTrack(m.track) ||
      e.offers.length >= 12 ||
      prev?.tries >= 5 ||
      e.offers.some((o) => o.n === prev?.n)
    )
      return false;
    const n = ++e.serial;
    e.offers.push({ n, track: m.track });
    seat.cadet = { id: e.id, stage: 0, n, tries: (prev?.tries || 0) + 1 };
    e.entries++;
    return 'both';
  }
  if (
    prev?.stage === 1 ||
    m.version !== 1 ||
    m.consent !== true ||
    !moduleOK(m.mod) ||
    !Array.isArray(m.policies) ||
    m.policies.length !== 4 ||
    !m.policies.every((s) => typeof s === 'string' && s.length === 40 && /^[0-3]+$/.test(s))
  )
    return false;
  const result = race(e.tracks[0], decode(m.policies[0]), m.mod);
  if (!result?.win) return false;
  // A randomized tie number avoids favouring join order. Retain at most
  // eight compact policies. Never put these into a student or lecturer frame.
  e.leaders.push({
    id: seat.id,
    mod: m.mod,
    policies: m.policies,
    score: result.score,
    tie: (seat.id * 2654435761 + e.seed) >>> 0,
  });
  e.leaders.sort((a, b) => b.score - a.score || a.tie - b.tie);
  e.leaders.length = Math.min(8, e.leaders.length);
  seat.cadet = { id: e.id, stage: 1, score: result.score };
  e.entries++;
  return 'both';
}
function advance(room, e, random) {
  e.reports.push(e.entries >= 3 ? [e.hits, e.entries] : null);
  if (e.stage === 0) {
    e.firstAnswer = e.question.key;
    e.route = e.votes * 2 >= e.entries ? 1 : 2;
    (room.decisions ??= Array(14).fill(0))[e.week - 1] = e.route;
    room.routes[e.week - 1] = e.route;
    delete e.question;
    e.aid = {};
  } else if (e.stage === 1) {
    delete e.aid;
    const seed = random();
    for (let i = 0; i < 100; i++) {
      e.question = checkpoint(e.week, seed + i, e.route, 24);
      if (e.question.key !== e.firstAnswer) break;
    }
  } else {
    e.lastAnswer = e.question.key;
    e.closed = true;
    // Small classes get the same story outcome regardless of a single answer.
    e.outcome = e.reports[1] && e.reports[1][0] / e.reports[1][1] < 0.6 ? 1 : 2;
    return 'room';
  }
  e.stage++;
  e.entries = 0;
  e.hits = 0;
  return 'room';
}
export function playStudio(room, seat, m, random) {
  const e = room.campaign;
  if (e.kind === 'grandprix') return mapAction(e, seat, m);
  if (!seat) return m.type === 'sealCampaign' && advance(room, e, random);
  const prior = seat.cadet?.id === e.id ? seat.cadet : null;
  if (m.type !== 'contribute' || m.part !== e.stage || prior?.stage === e.stage) return false;
  const record = { ...prior, id: e.id, stage: e.stage };
  let hit;
  if (e.stage === 1) {
    if (
      !index(m.lane, 3) ||
      !Array.isArray(m.values) ||
      !m.values.every((v) => Number.isSafeInteger(v) && Math.abs(v) <= 1e6) ||
      m.values.length > 9
    )
      return false;
    hit = matches(m.values, specimen(e.week, e.caseId, m.lane, e.route));
    record.lane = m.lane;
  } else {
    if (!Number.isSafeInteger(m.answer) || Math.abs(m.answer) > 1e6) return false;
    if (e.stage === 0) {
      if (!index(m.route - 1, 2) || !Number.isInteger(m.route)) return false;
      if (m.route === 1) e.votes++;
    }
    hit = m.answer === e.question.key;
  }
  record[['initial', 'work', 'final'][e.stage]] = hit ? 2 : 1;
  if (hit) e.hits++;
  e.entries++;
  seat.cadet = record;
  return 'both';
}
export function studioSeat(e, seat) {
  if (!inStudio(e.kind)) return {};
  const c = seat.cadet?.id === e.id ? seat.cadet : null;
  if (e.kind === 'grandprix') {
    if (!e.stage) return { sent: e.offers.some((o) => o.n === c?.n), tries: c?.tries || 0 };
    return e.closed && c?.stage === 1 ? { points: c.score } : {};
  }
  const item = e.aid?.[seat.id];
  return {
    initial: e.stage ? c?.initial : undefined,
    work: c?.work,
    lane: c?.lane,
    final: e.closed ? c?.final : undefined,
    ...(item ? { zone: item.zone, assigned: item.assigned } : {}),
  };
}
export function studioReport(e, view, desk) {
  if (e.kind === 'grandprix' && !e.stage) {
    view.space = e.offers.length < 12;
    desk.tracks = e.offers.map(({ n, track }) => ({ n, track }));
  }
  if (e.kind === 'lifeline') desk.stages = e.reports;
}
// The help map is tied to this one open coding stage. Staff frames contain
// only pseudonyms and student-selected zones, never the student's pathway.
export function manageAid(room, actor, seat, m) {
  if (
    !isWorking(room) ||
    room.hold ||
    m.step !== room.campaign.id ||
    m.stage !== 1 ||
    m.round !== room.weeks.length ||
    m.phase !== room.phase
  )
    return false;
  const aid = room.campaign.aid;
  if (actor.id > 0 && m.type === 'raiseAid' && seat?.id === actor.id) {
    if (m.zone === -1) delete aid[seat.id];
    else if (index(m.zone, zones.length) && !aid[seat.id]) aid[seat.id] = { zone: m.zone, assigned: 0 };
    else return false;
  } else if (m.type === 'routeAid' && seat && aid[seat.id] && index(m.tutor, 9)) {
    if (actor.tutor) {
      if (
        room.tutors?.[actor.tutor - 1] !== actor.key ||
        ![0, actor.tutor].includes(m.tutor) ||
        (aid[seat.id].assigned && aid[seat.id].assigned !== actor.tutor)
      )
        return false;
    } else if (actor.id !== 0 || !actor.dashboard) return false;
    if (m.tutor) aid[seat.id].assigned = m.tutor;
    else delete aid[seat.id];
  } else return false;
  return true;
}
