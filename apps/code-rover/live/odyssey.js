import { activeTactic, football, rivals } from '../src/football.js';
import { tutorials, groupFloor } from '../src/odyssey-live.js';
import { comparisonQuestion } from './explanations.js';

export function validGame(m) {
  if (m.kind === 'compare') return m.optIn === true;
  if(m.stars!==undefined&&(!Number.isInteger(m.stars)||m.stars<0||m.stars>16383))return false;
  if (['football','decathlon','fieldMeet','orbitalBuild','districts'].includes(m.kind)) return Number.isInteger(m.group) && m.group >= 0 && m.group < tutorials.length;
  return true;
}
export function beginGame(e, m) {
  if (e.kind === 'football') Object.assign(e, { group: m.group, best: [null, null, null, null], sum: 0 });
  else
    Object.assign(e, {
      arms: [
        [0, 0, 0, 0],
        [0, 0, 0, 0],
      ],
      deck: [],
    });
}
const question = (e, stage = e.stage) => comparisonQuestion(e, stage);
function append(room, kind, r) {
  const a = (room[kind] ??= []);
  // The room accepts 500 segments. Preserve prefixes for duplicate cup imports.
  a.push(r);
}
function finishMatch(room, e) {
  if (e.entries >= 3) {
    append(room, 'fixtures', [e.week, e.group, e.entries, e.sum]);
    e.average = Math.round((10 * e.sum) / e.entries) / 10;
    e.final = [];
    // At most six matches. Never publish strategy tables or rover names.
    for (let i = 0; i < 4; i++)
      for (let j = i + 1; j < 4; j++) {
        if (e.best[i] && e.best[j]) {
          const { goals } = football(e.best[i].policy, e.best[j].policy, e.week + 7);
          e.final.push([i, j, ...goals]);
        }
      }
  }
  delete e.best;
}
export function playGame(room, s, m, random) {
  const e = room.campaign;
  if (!s) {
    if (m.type !== 'sealCampaign') return false;
    if (e.kind === 'football') {
      if (m.confirmGroup !== e.group) return false;
      finishMatch(room, e);
    } else if (!e.stage) {
      e.stage = 1;
      e.entries = 0;
      return 'room';
    } else if (e.arms.every((a) => a[1] >= groupFloor)) {
      e.trial = [e.week, ...e.arms.flat()];
      append(room, 'trials', e.trial);
    }
    e.closed = true;
    return 'room';
  }
  const old = s.cadet?.id === e.id ? s.cadet : null;
  if (m.type !== 'contribute' || old?.stage === e.stage) return false;
  const record = { id: e.id, stage: e.stage };
  if (e.kind === 'football') {
    if (!activeTactic(m.values)) return false;
    const team = (s.id - 1) % 4,
      score = football(m.values, rivals[0], e.week + 7).points;
    record.score = score;
    if (!e.best[team] || score > e.best[team].score) e.best[team] = { score, policy: [...m.values] };
    e.sum += score;
  } else {
    if (!Number.isInteger(m.pick) || m.pick < 0 || m.pick > 2 || m.optIn !== true) return false;
    const hit = Number(m.pick === question(e).key);
    if (!e.stage) {
      // Randomised blocks of four, independent of crew and join order.
      if (!e.deck.length) {
        e.deck = [0, 1, 0, 1];
        for (let i = 3; i > 0; i--) {
          const k = random() % (i + 1);
          [e.deck[i], e.deck[k]] = [e.deck[k], e.deck[i]];
        }
      }
      record.arm = e.deck.pop();
      record.hit = hit;
      e.arms[record.arm][0]++;
    } else {
      if (old?.stage !== 0) return false;
      const counts = e.arms[old.arm];
      counts[1]++;
      counts[2] += old.hit;
      counts[3] += hit;
      record.arm = old.arm;
    }
  }
  if (!old) e.participants++;
  s.cadet = record;
  e.entries++;
  return 'both';
}
export function gameSeat(e, s) {
  const record = s.cadet?.id === e.id ? s.cadet : null;
  if (e.kind === 'compare' && e.stage && !e.closed && record)
    return { explanation: question(e, 0).explanations[record.arm] };
  if (e.kind === 'football' && e.closed && record) return { matchPoints: record.score };
  return {};
}
export function gameReport(e, view, desk) {
  if (e.kind === 'football') desk.tutorial = e.group;
  if (e.kind !== 'compare') return;
  if (!e.closed) desk.turnout = [e.participants, e.stage ? e.entries : 0];
  view.question = question(e);
  if (e.closed) {
    view.reveal = [0, 1].map((i) => {
      const q = question(e, i);
      return {
        code: q.code,
        result: q.options[q.key],
        why: q.explanations[0],
        analogy: q.explanations[1],
      };
    });
    if (e.trial) desk.trial = e.trial;
  }
}
