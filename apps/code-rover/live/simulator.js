import { isRace, simulate } from '../src/simulator.js';

// Score on receipt. Only aggregate paths remain for the crew photo and the replay.
export function scoreSimulation(e, lane, m) {
  const trial = simulate(e, m.values);
  if (!trial) return null;
  lane.total += trial.points;
  lane.progress ??= Array(trial.frames.length).fill(0);
  trial.frames.forEach(({ value }, i) => (lane.progress[i] += value));
  return trial.ok;
}
export function settleSimulation(e, broad) {
  if (!broad) e.friendly = true;
  if (e.friendly) {
    delete e.board;
    delete e.finish;
    e.reveal = 'Practice only. Standings need three entries per crew in every round.';
  } else {
    e.lanes.forEach((l, j) => (e.points[j] += Math.round(l.total / l.n)));
    e.board = e.points.map((points, club) => ({ club, points })).sort((a, b) => b.points - a.points);
    e.reveal = 'Crew points use the rounded mean of all entries. Equal totals share a place.';
    if (e.stage === 2) {
      // Distances in decimetres and service counts. Publish the final course only.
      e.finish = e.lanes.map((l) => l.progress.map((n) => Math.round((n * 10) / l.n) / 10));
    }
  }
  if (e.stage === 2)
    e.ending = e.friendly
      ? 'Private trials complete.'
      : (isRace(e) ? 'Grand Prix' : 'City challenge') +
        ' · ' +
        e.board[0].points +
        ' points leads after three rounds.';
}
