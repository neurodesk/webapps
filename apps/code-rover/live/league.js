import {challenge} from '../src/class-challenges.js';
import {startChallenge,playChallenge} from './class-challenges.js';
import {
  blankSeason,
  combineTables,
  competition,
  infected,
  jobFor,
  lectureProblem,
  more,
  operate,
  origin,
  spread,
} from '../src/league.js';

export function startLeague(room, e, m, attendance = 1) {
  if(challenge(e.kind))return startChallenge(room,e,m,attendance);
  if (competition(e.kind)) {
    e.bases = Array.from({ length: 4 }, origin);
    e.mask = e.kind === 'outbreak' ? 273 : 0;
    if (e.mask) e.repairsPerSector = Math.max(1, Math.ceil(attendance / 12));
    // The target is fixed at launch. Extra attempts and reconnects cannot
    // lower a club's score or change how much the last shift is worth.
    if (e.kind !== 'industry') e.clubTarget = Math.max(1, Math.ceil(attendance / 4));
    e.shifts = [];
    e.points = [0, 0, 0, 0];
    e.season = combineTables(m.season, room.league);
    resetVotes(e);
  } else if (e.kind === 'clinic') {
    if (Number.isInteger(m.focus) && m.focus >= 0 && m.focus < 8) e.focus = m.focus;
  } else e.trend = [e.week, 0, 0, 0, e.kind === 'later' ? 0 : -1];
}

function resetVotes(e) {
  e.totals = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
}
function settle(room, e) {
  const scores = [];
  for (const [i, [n, ...sum]] of e.totals.entries()) {
    let points = 0;
    if (n && e.kind === 'industry') {
      const next = sum.map((x) => Math.floor(x / n));
      points = Math.min(100, 3 * (next[2] - e.bases[i][2]));
      e.bases[i] = next;
    } else if (n) {
      const outbreak = e.kind === 'outbreak';
      const participation = Math.min(1, n / (e.clubTarget || 1));
      points = Math.ceil((outbreak ? 80 : 100) * participation) + (outbreak && !e.mask ? 20 : 0);
    }
    scores.push(points);
    e.points[i] += points;
  }
  e.shifts.push(scores);
  if (e.stage < 2) {
    if (e.kind === 'outbreak') e.mask = spread(e.mask);
    resetVotes(e);
  } else if (e.participants) {
    const sheet = blankSeason();
    sheet[e.kind === 'finale' ? 14 : e.week - 1] = e.points;
    room.league = combineTables(room.league, sheet);
    e.season = combineTables(e.season, room.league);
  }
}

export function leagueAction(room, s, m) {
  const e = room.campaign;
  if(challenge(e.kind))return playChallenge(room,s,m);
  if (!s) {
    if (m.type !== 'sealCampaign') return false;
    if (competition(e.kind)) settle(room, e);
    if (more(e)) {
      e.stage++;
      e.entries = 0;
    } else {
      e.closed = true;
      if (e.trend?.[1] >= 3 && (room.trends ??= []).length < 42) room.trends.push([...e.trend]);
    }
    return 'room';
  }
  const old = s.cadet?.id === e.id ? s.cadet : null;
  if (m.type !== 'contribute' || old?.stage === e.stage || e.kind === 'clinic') return false;
  const record = { ...old, id: e.id, stage: e.stage };
  if (competition(e.kind)) {
    const i = m.club;
    if (!Number.isInteger(i) || i < 0 || i > 3 || (s.club != null && s.club !== i)) return false;
    const tally = e.totals[i];
    if (e.kind === 'industry') {
      const outcome = operate(e, e.bases[i], m.values);
      if (!outcome) return false;
      outcome.forEach((x, j) => (tally[j + 1] += x));
    } else {
      if (!jobFor(e).accepts(m.values)) return false;
      const [first] = infected(e.mask);
      if (first !== undefined) {
        e.repairs = (e.repairs || 0) + 1;
        if (e.repairs >= (e.repairsPerSector || 1)) {
          e.mask &= ~(1 << first);
          e.repairs = 0;
        }
      }
    }
    tally[0]++;
    s.club = i;
  } else {
    if (e.stage === 1 || typeof m.answer !== 'string' || !m.answer.trim() || m.answer.length > 100) return false;
    const later = e.kind === 'later';
    const hit = Number(m.answer.trim() === lectureProblem(e.week, later ? 2 : e.stage ? 1 : 0).answer);
    if (later) {
      if (m.pair !== undefined) {
        if (
          !Array.isArray(m.pair) ||
          m.pair.length !== 2 ||
          !m.pair.every((v) => v === 1 || v === 2) ||
          m.consent !== true
        )
          return false;
        e.trend[1]++;
        e.trend[2] += m.pair[0] - 1;
        e.trend[3] += m.pair[1] - 1;
        e.trend[4] += hit;
      }
      record.later = hit + 1;
    } else if (!e.stage) record.first = hit + 1;
    else {
      record.second = hit + 1;
      if (record.first) {
        e.trend[1]++;
        e.trend[2] += record.first - 1;
        e.trend[3] += hit;
      }
    }
  }
  if (!old) e.participants++;
  e.entries++;
  s.cadet = record;
  return 'both';
}
export function ownLeague(e, s) {
  const out = {};
  if (competition(e.kind) && s.club != null) out.club = s.club;
  if (s.cadet?.id === e.id) {
    if (e.stage >= 1 && s.cadet.first) out.first = s.cadet.first;
    if (e.closed && s.cadet.second) out.second = s.cadet.second;
    if (e.closed && s.cadet.later) out.later = s.cadet.later;
  }
  if (s.reacted === e.id) out.reacted = true;
  return out;
}
export function react(room, e, s, m) {
  if (!s || !e.closed || s.reacted === e.id || ![0, 1, 2].includes(m.value)) return false;
  s.reacted = e.id;
  (e.reactions ??= [0, 0, 0])[m.value]++;
  return 'both';
}
