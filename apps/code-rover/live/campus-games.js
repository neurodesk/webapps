import { buildTrial, legalCampus, stations } from '../src/campus-games.js';

// These generators and answers belong to the Worker. Only the bounded prompt
// is projected. Older rounds use the original crew eligibility and thresholds.
export function campusPrompt(e, r) {
  const i = e.stage;
  const n = 3 + (r % 7);
  const b = 2 + ((r >>> 6) % 5);
  const data = [n, n + b, n + b + 2, 2 * n + 1];
  const code = data.map((v, j) => 'p' + j + ' = ' + v).join('\n');
  const starter = '# Replace the placeholder calculation\nresult = 0\nprint(result)';
  if (e.kind === 'commandDeck') {
    const link = e.link ?? 0;
    const inputs = data.map((x) => x + link);
    const labels = inputs.map((x, j) => stations[j] + ' = ' + x).join('   ');
    e.solution = inputs.map((x) => [x * 2 + b, 32 - x - b, x * 3 + link - b][i]);
    return {
      title:
        [
          'Double your input, then add the shared cost of ' + b + '.',
          'Start at 32. Subtract your input and the pump draw of ' + b + '.',
          'Triple your input, add the reserve of ' + link + ' and subtract ' + b + '.',
        ][i] +
        ' Store the value in result. At least half correct earns a reserve per system. Small groups use backup reserves.',
      code: labels + '\nLinked reserve · ' + link,
      starter,
    };
  }
  if (e.kind === 'heist') {
    const token = e.token ?? 0;
    e.solution = [data[0] + data[3], (data[1] + data[2] + token) % 10, 10 * token + (data[3] % 10)][i];
    const log = e.week >= 5 ? 'packets = [' + data.join(', ') + ']' : code;
    const [a, c, d, f] = data.map((_, j) => (e.week >= 5 ? 'packets[' + j + ']' : 'p' + j));
    return {
      title:
        [
          'Combine ' + a + ' and ' + f + ' to recover the checksum.',
          'Take the last digit of ' + c + ' + ' + d + ' + token.',
          'Build the numeric code using token as tens and the last digit of ' + f + ' as units.',
        ][i] + ' Store the answer in result.',
      code: log + '\ntoken = ' + token,
      starter: log + '\ntoken = ' + token + '\n' + starter,
    };
  }
  if (e.kind === 'distortion') {
    const period = 2 + b;
    const rate = n + 2;
    const raw = [n, n + rate, n + rate * 2, n + rate * period];
    const plotted = raw.map((v) => [v + b, v, v * 1000][i]);
    const time = [0, 1, 2, period];
    e.solution = [plotted[2] - b, rate, raw[3]][i];
    return {
      title:
        [
          'The plot adds ' + b + ' m to every height. Recover the real height in metres at the third point.',
          'The chart spaces readings equally, but the intervals differ. Find the mean velocity in m/s from first to last.',
          'The label claims metres, but the data are millimetres. Recover the peak in metres.',
        ][i] + ' Write result.',
      code: 'Time (s)   ' + time.join('   ') + '\nPlot (m)   ' + plotted.join('   '),
      demand: plotted,
      starter:
        (e.week >= 5
          ? 't = [' + time.join(', ') + ']\ny = [' + plotted.join(', ') + ']'
          : 'first = ' +
            plotted[0] +
            '\nthird = ' +
            plotted[2] +
            '\nlast = ' +
            plotted[3] +
            '\nseconds = ' +
            period) +
        '\n' +
        starter,
    };
  }
  if (e.kind === 'breakLab') {
    const factor = 2 + i;
    if (!i) e.lanes.forEach((l) => (l.edges = Array(9).fill(0)));
    return {
      title: !i
        ? 'Design a trap for another crew. Choose boundary 1–9. Store the correct output at that input in sample.'
        : 'Find a failing integer x from 0 to 10 and give the correct expected value. Read your crew’s challenge.',
      code:
        'Reference output = ' +
        factor +
        ' × x + ' +
        b +
        (i === 2 ? '\nThe rival boundary is mirrored around 5.' : ''),
      demand: [factor, b],
      starter: !i ? 'boundary = 5\nsample = 0\nprint(sample)' : 'x = 0\nexpected = 0\nprint(expected)',
    };
  }
  const defence = e.kind === 'defenceGrid';
  const demand = defence
    ? [
        [3, 0, 24 + n],
        [3, 14, 31 + n],
        [4, 6, 24 + n],
      ][i]
    : [
        [5, 2, 20],
        [3, 3, 19],
        [5, 4, 22],
      ][i];
  return {
    title: defence
      ? 'Defend the base for 4 + slow ticks. Spend up to 12 whole tokens. Clear all targets before the last tick ends.'
      : 'Design a microgrid using up to 12 whole tokens. Meet both power targets. Demonstrate your design on your device.',
    code: defence
      ? demand[0] +
        ' drones · ' +
        demand[2] +
        ' HP each · one arrives per tick\nDamage per tick = max(0, 3 × burst − ' +
        demand[1] +
        ') + 2 × beam'
      : 'Day = ' +
        demand[0] +
        ' × solar + 2 × wind\nNight = 4 × storage + ' +
        demand[1] +
        ' × wind\nMinimum each period = ' +
        demand[2] +
        ' kW',
    demand,
    starter: defence
      ? 'burst = 2\nbeam = 1\nslow = 1\nprint(burst + beam + slow)'
      : 'solar = 2\nstorage = 1\nwind = 2\nprint(solar + storage + wind)',
  };
}
function threshold(e, slot) {
  const x = e.edges[(slot + 1) % 4];
  return e.stage === 2 ? 10 - x : x;
}
export function campusSeat(e, slot) {
  if (e.closed) return {};
  if (e.kind === 'commandDeck') return { station: stations[slot] };
  if (e.kind === 'breakLab' && e.stage) {
    const [m, b] = e.prompt.demand;
    const x = threshold(e, slot);
    const samples = Array.from({ length: 11 }, (_, j) => m * j + b + (j === x ? 1 : 0));
    return { observed: samples };
  }
  return {};
}
export function enterCampus(e, lane, slot, values) {
  if (!legalCampus(e, values)) return null;
  let ok;
  if (e.kind === 'defenceGrid' || e.kind === 'expo') {
    const result = buildTrial(e.kind, e.prompt.demand, values);
    lane.total += result.score;
    return result.pass;
  }
  const [x, y] = values;
  if (e.kind === 'breakLab') {
    const [m, b] = e.prompt.demand;
    ok = y === x * m + b;
    if (!e.stage) {
      if (ok) lane.edges[x - 1]++;
    } else ok = ok && x === threshold(e, slot);
  } else ok = x === (e.kind === 'commandDeck' ? e.solution[slot] : e.solution);
  lane.total += ok ? 100 : 0;
  return ok;
}
export function settleCampus(e, broad) {
  const kind = e.kind,
    i = e.stage;
  const build = kind === 'defenceGrid' || kind === 'expo';
  if (!broad) e.friendly = true;
  if (kind === 'commandDeck') {
    e.link = broad ? e.lanes.filter((l) => l.correct * 2 >= l.n).length : 2;
    e.reveal =
      'System outputs · ' +
      e.solution.join(' / ') +
      '. ' +
      (broad ? 'Reserves earned · ' : 'Backup reserves · ') +
      e.link +
      '.';
  } else if (kind === 'heist') {
    const key = e.solution;
    const unlocked = e.entries >= 3 && e.hits * 2 >= e.entries;
    e.token = key % 10;
    e.locks = (e.locks || 0) + Number(unlocked);
    e.reveal =
      (unlocked ? 'Lock opened' : 'Backup key issued') + ' · ' + key + '. Locks cracked ' + e.locks + ' / 3.';
  } else if (kind === 'breakLab') {
    if (!i) {
      e.edges = e.lanes.map((l, k) =>
        broad && Math.max(...l.edges) >= 3
          ? 1 + l.edges.indexOf(Math.max(...l.edges))
          : 1 + ((e.roll >>> k) % 9),
      );
      e.reveal = 'Test traps armed. A boundary needs three matching designs or the simulator supplies one.';
    } else e.reveal = 'Failing x by crew · ' + e.lanes.map((_, slot) => threshold(e, slot)).join(' / ') + '.';
  } else if (kind === 'distortion') {
    e.reveal =
      ['Undo the offset', 'Divide distance by elapsed time', 'Convert units before comparing'][i] +
      ' · ' +
      e.solution +
      '.';
  } else e.reveal = build ? 'A working plan earns 90, plus 2 per spare token up to 100.' : '';
  if (broad && !e.friendly) {
    e.lanes.forEach((l, k) => {
      e.points[k] += Math.round(l.total / l.n);
    });
    e.board = e.points.map((points, club) => ({ points, club })).sort((a, b) => b.points - a.points);
  } else {
    delete e.board;
    e.reveal += ' Practice round. Standings need three entries per crew in every phase.';
  }
  if (i === 2) {
    e.ending =
      kind === 'commandDeck'
        ? 'Return sequence complete · ' + e.link + ' reserves.'
        : kind === 'heist'
        ? 'Vault reached · ' + e.locks + ' locks without a backup key.'
        : e.board
        ? 'Final standings · tied scores share a place.'
        : 'Practice complete · compare approaches with another crew.';
    delete e.edges;
  }
}
