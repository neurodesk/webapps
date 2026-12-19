import { combineAtlas, emptyAtlas } from '../src/mission-control.js';
import { united } from '../src/world.js';
import { validPolicy, baseline, drive, cascade, connectedRounds } from '../src/connected-games.js';
export function openConnected(room, e, m) {
  e.atlas = combineAtlas(m.atlas, room.atlas);
  e.works = united(m.works, room.works);
  e.history = [];
  if (e.kind === 'relayRescue') e.carry = [4, 0, 0, 0];
}
export function connectedPrompt(e, roll) {
  const title = connectedRounds[e.kind][e.stage];
  if (e.kind === 'roverConvoy') {
    const demand = Array.from({ length: 16 }, (_, i) => ((roll % 12) + 5 * i + e.stage * 7) % 12);
    return {
      title,
      demand,
      code: '16 sectors · one second each. Program 12 sensor decisions. Each crew earns its mean percentage of ideal distance.',
    };
  }
  const loads = [1, 3, 5, 6, 7, 8];
  const demand = loads.map((_, i) => loads[(i + (roll >>> 3)) % 6]);
  return {
    title,
    demand,
    code: 'Loads · ' + demand.join('  ') + '\nPower → water → transit → radio → power',
  };
}
// Score one bounded run per committed seat. Only sums survive until settlement.
export function enterConnected(e, lane, j, v) {
  if (!validPolicy(e.kind, v)) return null;
  const rover = e.kind === 'roverConvoy';
  const lap = rover ? drive(e, v) : null;
  const values = rover ? lap.rows.map((r) => r[3]) : v;
  lane.path ??= values.map(() => 0);
  values.forEach((n, h) => (lane.path[h] += n));
  if (rover) {
    lane.total += lap.points;
    return lap.ok;
  }
  return baseline(e, j).every((n, h) => v[h] === n);
}
function build(room, e) {
  // Persist only the room's additions. Older tutorial maps stay in the semester file.
  const cells = [...(room.atlas || emptyAtlas)],
    bank = [...united(room.works)];
  const plot = ((e.week - 1) * 2 + e.stage * 11) % 35;
  const height = 1 + Math.floor((e.week - 1) / 5);
  const tile = (2 + 3 * (height - 1) + e.stage).toString(11);
  if (cells[plot] < tile) cells[plot] = tile;
  bank[e.week - 1] = String(Math.max(+bank[e.week - 1], 1 + e.stage));
  room.atlas = cells.join('');
  room.works = bank.join('');
  e.atlas = combineAtlas(e.atlas, room.atlas);
  e.works = united(e.works, room.works);
}
export function closeConnected(room, e, broad) {
  if (e.kind === 'roverConvoy') {
    if (!broad) e.friendly = true;
    if (!e.friendly) {
      for (const [j, l] of e.lanes.entries()) e.points[j] += Math.round(l.total / l.n);
      e.board = e.points.map((points, club) => ({ club, points })).sort((a, b) => b.points - a.points);
      e.history.push(e.lanes.map((l) => l.path.map((x) => Math.round((10 * x) / l.n) / 10)));
      e.reveal =
        'Crew means · cumulative points out of ' + 100 * (e.stage + 1) + '. Equal points share a place.';
    } else {
      delete e.board;
      e.history = [];
      e.reveal = 'Practice race. Results need at least three entries from every crew in every heat.';
    }
    if (e.stage === 2)
      e.ending = e.friendly
        ? 'Finish · review your private run.'
        : 'Finish · ' + e.board[0].points + ' points leads the field.';
    return;
  }
  const plans = e.lanes.map((l, j) => (l.n < 3 ? baseline(e, j) : l.path.map((x) => Math.round(x / l.n))));
  const result = cascade(e, plans);
  e.carry = result.rows.at(-1);
  e.history.push(result.rows);
  const earned = result.ok && broad && 2 * e.hits >= e.entries;
  if (earned) build(room, e);
  e.reveal =
    (result.ok ? 'Network restored. ' : 'Faults remain. ') +
    (earned
      ? 'Construction secured.'
      : !broad
        ? 'Backup controls used. No construction.'
        : 'Review the control errors.');
  if (e.stage === 2)
    e.ending =
      'Final reserve · ' +
      e.carry[0] +
      ' units. Outstanding faults · ' +
      e.carry.slice(1).reduce((a, b) => a + b, 0) +
      '.';
}
