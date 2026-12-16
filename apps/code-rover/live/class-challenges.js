import { questionFor } from './questions.js';
import { duel, stormTask, shields, targetFor, problems, validShields } from '../src/class-challenges.js';
import { crewIndex } from '../src/fleet.js';

const option = (i, n = 3) => Number.isInteger(i) && i >= 0 && i < n;
export function validStart(m) {
  if (m.kind === 'duel')
    return (
      (m.edit===undefined||option(m.edit,2)) &&
      (m.rule === undefined || option(m.rule, problems.length)) &&
      (m.limit === undefined || (option(m.limit, 31) && m.limit >= 3))
    );
  return m.kind !== 'tempest' || m.shields === undefined || validShields(m.shields);
}
export function startChallenge(room, e, m, n) {
  if (e.kind === 'tempest') {
    e.target = targetFor(n);
    e.shields = shields(room.shields, m.shields);
  } else if (e.kind === 'duel') {
    e.edit=m.edit??0;e.found=[];
    e.rule = m.rule ?? e.seed % 4;
    e.limit = m.limit ?? 4 + (e.seed % 16);
  } else if (e.kind === 'apply') e.matched = [e.week, 0, 0, 0, 0];
  else e.scores = [0, 0, 0, 0];
}
function close(room, e) {
  if (e.kind === 'apply') {
    if (!e.stage) {
      e.stage = 1;
      e.entries = 0;
      return;
    }
    if (e.matched[1] >= 3 && (room.applications ??= []).length < 42) {
      e.matched.push(e.traps >= 3 ? e.traps : 0);
      room.applications.push([...e.matched]);
    }
  }
  if (e.kind === 'tempest' && e.entries) {
    const damage = shields();
    damage[e.week - 1] = Math.min(100, Math.floor((100 * e.entries) / e.target));
    room.shields = shields(room.shields, damage);
    e.shields = shields(e.shields, room.shields);
  }
  e.closed = true;
}
export function playChallenge(room, s, m) {
  const e = room.campaign;
  if (!s) {
    if (m.type !== 'sealCampaign') return false;
    close(room, e);
    return 'room';
  }
  const old = s.cadet?.id === e.id ? s.cadet : null;
  if (m.type !== 'contribute' || old?.stage === e.stage) return false;
  const seat = { id: e.id, stage: e.stage };
  if (e.kind === 'duel') {
    if (!duel(e.rule,e.limit,e.edit).accepts(m.x,m.y)) return false;
    e.found??=[];if(!e.found.includes(m.x))e.found.push(m.x);
    if (e.best == null || m.x < e.best) {
      e.best = m.x;
      e.tied = 0;
      e.podium = [];
    }
    if (m.x === e.best) {
      e.tied++;
      if (e.podium.length < 5) e.podium.push(s.name);
    }
  } else if (e.kind === 'reasons') {
    if (!option(m.pick) || typeof m.answer !== 'string' || !m.answer.trim() || m.answer.length > 100)
      return false;
    const q = questionFor(e);
    e.scores[crewIndex(s.id)] += Number(m.answer.trim() === q.answer) + 2 * Number(m.pick === q.key);
  } else if (e.kind === 'tempest') {
    if (!stormTask(e).accepts(m.values)) return false;
  } else {
    if (!option(m.pick)) return false;
    const q = questionFor(e);
    const correct = Number(m.pick === q.key);
    if (!e.stage) seat.baseline = correct;
    else if (old?.baseline != null) {
      if (q.options[m.pick] === q.trap) e.traps = (e.traps || 0) + 1;
      e.matched[1]++;
      e.matched[2] += old.baseline;
      e.matched[3] += correct;
      e.matched[4] += correct * old.baseline;
    }
  }
  if (!old) e.participants++;
  e.entries++;
  s.cadet = seat;
  return 'both';
}
