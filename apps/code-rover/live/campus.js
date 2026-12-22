import { diagnostic } from '../src/voyage-data.js';
import { traceCard } from '../src/study-bank.js';
import { accepts } from '../src/field-briefs.js';
import { labTeam, lectureVersion, isSnippet, openTime, assistance } from '../src/campus.js';

const current = (e, s) => (s.cadet?.id === e.id ? s.cadet : null);
export function startCampus(e, now) {
  if (e.kind === 'labEscape') Object.assign(e, { teams: {}, escaped: 0, begun: now, deadline: now + openTime });
  else if (e.kind === 'battle') Object.assign(e, { matches: {}, serial: 0, pairs: 0, finished: 0 });
  else Object.assign(e, { version: e.seed % 3, votes: [0, 0, 0] });
}
export function clue(e, team, part, lock) {
  // Adjacent versions give each person a different piece of the same puzzle.
  return traceCard(e.week, 1 + ((e.seed + 7 * team + 5 * lock + part) % 20));
}
export function unlockCode(e, team, lock) {
  let carry = 0;
  for (let i = 0; i <= lock; i++) {
    const [a, b, c] = [0, 1, 2].map((p) => Number(clue(e, team, p, i).answer));
    carry = [a + b + c, carry + a * 2 + b - c, carry + Math.max(a, b, c) - Math.min(a, b, c)][i];
  }
  return carry;
}
const lookup = (e, s) => {
  const c = current(e, s),
    match = e.matches[c?.table];
  return match?.ids.includes(s.id) && c.match === match.id ? match : null;
};
// Identify only the peers whose private view can change. For a withdrawal
// the Worker takes this snapshot before the match is discarded.
export function campusPeers(room, seat) {
  const e = room.campaign;
  if (e?.closed || e?.id !== room.segment?.id) return [];
  if (e?.kind === 'battle') return lookup(e, seat)?.ids || [];
  if (e?.kind === 'labEscape') {
    const first = 3 * (labTeam(seat.id) - 1) + 1;
    return [first, first + 1, first + 2];
  }
  return [];
}
function battle(e, s, m, random) {
  const c = current(e, s);
  const match = lookup(e, s);
  if (!match) {
    if (m.move !== 'invite' && m.move !== 'join') return false;
    let table = m.pin;
    if (m.move === 'invite') {
      table = 100000 + (random() % 900000);
      while (Object.hasOwn(e.matches, table)) table = table === 999999 ? 100000 : table + 1;
      e.matches[table] = { id: ++e.serial, ids: [s.id], answers: [] };
    } else {
      if (!Number.isInteger(table) || !Object.hasOwn(e.matches, table) || e.matches[table].ids.length !== 1)
        return false;
      e.matches[table].ids.push(s.id);
      e.pairs++;
    }
    s.cadet = { ...c, id: e.id, table, match: e.matches[table].id, stage: -1 };
    return 'both';
  }
  if (m.match !== match.id) return false;
  if (m.move === 'withdraw') {
    if (match.answers[0] && match.answers[1]) return false;
    if (match.ids.length === 2) e.pairs--;
    delete e.matches[c.table];
    return 'both';
  }
  if (match.ids.length !== 2 || c.stage === 0 || m.move !== 'submit' || !accepts(e.week, m.values))
    return false;
  const index = match.ids.indexOf(s.id);
  if (index < 0 || typeof m.share !== 'boolean' || (m.share && (m.consent !== true || !isSnippet(m.code))))
    return false;
  // A player can win without sharing their solution. Text is visible only
  // to this pair after both have submitted, and is never evaluated.
  match.answers[index] = { text: m.share ? m.code : '', strategy: m.strategy === 1 ? 1 : 0 };
  match.first ??= index;
  if (match.answers[0] && match.answers[1]) e.finished++;
  c.stage = 0;
  return 'success';
}
function escape(e, s, m, now) {
  const team = labTeam(s.id),
    r = (e.teams[team] ??= { lock: 0, since: e.begun });
  if (now >= e.deadline || r.lock === 3 || m.lock !== r.lock) return false;
  if (m.move === 'assist') {
    if (r.assisted || now < r.since + assistance) return false;
    r.assisted = true;
    return 'both';
  }
  if (r.last === s.id && !r.assisted) return false;
  if (m.move !== 'unlock' || !Number.isSafeInteger(m.answer) || m.answer !== unlockCode(e, team, r.lock))
    return false;
  r.last = s.id;
  r.lock++;
  r.since = now;
  r.assisted = false;
  if (r.lock === 3) e.escaped++;
  s.cadet = { id: e.id, stage: r.lock };
  return 'success';
}
const polling = (e) => diagnostic(e.week, lectureVersion(e.version, e.stage));
export function playCampus(room, s, m, random, now) {
  const e = room.campaign;
  if (!s) {
    if (m.type !== 'sealCampaign') return false;
    if (e.kind === 'lecture' && e.stage !== 1 && e.entries >= 3 && (room.insights?.length || 0) < 42) {
      (room.insights ??= []).push({
        week: e.week,
        // Variant selects the code. The reporting level describes when the class voted.
        level: e.stage === 2 ? 1 : 0,
        votes: e.entries,
        correct: e.votes[polling(e).key],
        day: Math.floor((now + 36000000) / 86400000),
      });
    }
    if (e.kind === 'lecture' && e.stage < 2) {
      e.stage++;
      if (e.stage === 2) {
        e.entries = 0;
        e.votes = [0, 0, 0];
      }
    } else {
      e.closed = true;
      if (e.kind === 'battle') delete e.matches;
    }
    return 'room';
  }
  if (m.type !== 'contribute') return false;
  const old = current(e, s);
  let result;
  if (e.kind === 'labEscape') result = escape(e, s, m, now);
  else if (e.kind === 'battle') result = battle(e, s, m, random);
  else {
    if (e.stage === 1 || ![0, 1, 2].includes(m.pick)) return false;
    const field = e.stage ? 'after' : 'before';
    if (old?.stage === e.stage) {
      const previous = old[field] - 1;
      if (previous === m.pick) return false;
      e.votes[previous]--;
      e.votes[m.pick]++;
      old[field] = m.pick + 1;
      return 'both'; // A revision cannot build another district or add a participant.
    }
    e.votes[m.pick]++;
    s.cadet = { ...old, id: e.id, stage: e.stage, [field]: m.pick + 1 };
    // Building a district rewards completing the pair, irrespective of
    // correctness. Shared progress must not act as an answer oracle.
    result = e.stage === 2 && old?.before ? 'success' : 'count';
  }
  if (!result || result === 'both') return result;
  if (!old?.entered) e.participants++;
  s.cadet.entered = true;
  if (e.kind !== 'battle' || !old?.entered) e.entries++;
  if (result === 'success') {
    s.cadet.built = true;
    s.built ??= [];
    if (!s.built.includes(e.week)) {
      s.built.push(e.week);
      room.base.units[e.week - 1]++;
    }
  }
  return 'both';
}
export function campusSeat(e, s) {
  const c = current(e, s);
  const own = { built: !!c?.built };
  if (e.kind === 'lecture') return { ...own, before: c?.before || 0, after: c?.after || 0 };
  if (e.closed) return own;
  if (e.kind === 'labEscape') {
    const team = labTeam(s.id),
      role = (s.id - 1) % 3;
    const r = e.teams[team] || { lock: 0, since: e.begun };
    return {
      ...own,
      team,
      role,
      lock: r.lock,
      last: r.last === s.id,
      assistAt: r.since + assistance,
      assisted: !!r.assisted,
      carry: r.lock ? unlockCode(e, team, r.lock - 1) : 0,
      clues:
        r.lock === 3
          ? []
          : [0, 1, 2].map((i) =>
              i === role || r.assisted ? 1 + ((e.seed + 7 * team + 5 * r.lock + i) % 20) : 0,
            ),
    };
  }
  const match = lookup(e, s);
  if (!match) return { ...own, sent: false };
  const i = match.ids.indexOf(s.id);
  if (i < 0) return own;
  const ready = match.ids.length === 2;
  const settled = match.answers[0] && match.answers[1];
  return {
    ...own,
    ready,
    match: match.id,
    ...(!ready ? { pin: c.table } : {}),
    ...(settled ? { won: i === match.first, mine: match.answers[i], other: match.answers[1 - i] } : {}),
  };
}
export function campusReport(room, e, view, desk) {
  const { prior, units, goal } = room.base;
  view.levels = units.map((n, i) => Math.min(100, Math.floor((100 * (prior[i] + n)) / goal)));
  if (e.kind !== 'lecture') return;
  const q = polling(e);
  view.card = q;
  if (e.closed || e.stage === 1) view.tally = [...e.votes];
  if (e.entries >= 3)
    desk.radar = {
      counts: [...e.votes],
      key: q.key,
      trap: q.trap,
      idea: q.idea,
      activity: q.activity,
      why: q.why,
    };
}
