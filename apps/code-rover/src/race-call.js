import { limit, sensors } from './connected-games.js';

// Distances are published in tenths of a metre. Use integer tenths for
// comparisons so a brief tie doesn't turn into a spurious pass.
export function commentary(course, heat, paths, names) {
  let leader = 0,
    maxGain = 0,
    pivot = 0;
  const rows = course.map((sensor, i) => {
    const distances = paths.map((path) => Math.round(path[i] * 10));
    const speeds = paths.map((p, j) => distances[j] - Math.round((p[i - 1] || 0) * 10));
    const gap = distances[0] - distances[1],
      gain = speeds[0] - speeds[1];
    const ahead = Math.sign(gap);
    const pass = !!(leader && ahead && leader !== ahead);
    if (Math.abs(gain) > maxGain) {
      pivot = i;
      maxGain = Math.abs(gain);
    }
    const name = names[ahead > 0 ? 0 : 1];
    const call = !ahead
      ? 'Level at ' + distances[0] / 10 + ' m.'
      : name +
        (pass ? ' overtakes' : leader ? ' leads' : ' takes the lead') +
        ' by ' +
        Math.abs(gap) / 10 +
        ' m.';
    if (ahead) leader = ahead;
    const [s, l, d] = sensors(sensor);
    const edge = gain
      ? names[gain > 0 ? 0 : 1] + ' gained ' + Math.abs(gain) / 10 + ' m.'
      : 'No change in the gap.';
    const line =
      'Second ' +
      (i + 1) +
      ' · ' +
      call +
      ' ' +
      edge +
      ' Slope ' +
      s +
      ', load ' +
      l +
      ', dust ' +
      d +
      ' · safe limit ' +
      limit(sensor, heat) +
      ' m/s.';
    return { pass, line, gap, gain };
  });
  const final = rows.at(-1).gap;
  const winning = final > 0 ? 0 : 1;
  const net = rows.reduce((v, r) => v + Math.max(0, r.gain * (winning ? -1 : 1)), 0);
  const margin = final
    ? names[winning] +
      ' gained ' +
      net / 10 +
      ' m in faster sectors and gave back ' +
      (net - Math.abs(final)) / 10 +
      ' m elsewhere. Winning margin ' +
      Math.abs(final) / 10 +
      ' m.'
    : 'The two runs finished level.';
  return { rows, pivot, margin, passes: rows.filter((r) => r.pass).length };
}
