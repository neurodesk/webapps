import {
  toolYield,
  formulaResults,
  legalOrbit,
  taskRange,
  subsystem,
  orbitalRounds,
} from '../src/orbit-games.js';
export function startOrbit(room, e, m) {
  e.stars = (room.stars || 0) | (m.stars || 0);
  if (e.kind === 'duelLive') e.formula = m.formula.trim();
  if (e.kind === 'fieldMeet' || e.kind === 'orbitalBuild') e.group = m.group;
  if (e.kind === 'orbitalBuild') e.bits = (room.stationBits || 0) | m.stationBits;
  if (e.kind === 'toolMarket') {
    e.balances = Array(4).fill(24);
    e.kit = Array(4).fill(0);
  }
}
const operations = ['+ 2', '* 2', '+ 3', '* 3', '+ 4', '+ 5'];
function process(j, x) {
  return [x + 2, x * 2, x + 3, x * 3, x + 4, x + 5][j];
}
export function orbitPrompt(e, r) {
  const i = e.stage,
    k = e.kind,
    a = 2 + (r % 5),
    b = 2 + ((r >>> 5) % 6);
  const p = { title: orbitalRounds[k][i], starter: 'answer = None' };
  if (k === 'duelLive') {
    const [lo, hi] = taskRange(i);
    p.code =
      'Expected: 2 * x + 3\nLecturer wrote:\ndef convert(x):\n    return ' +
      e.formula +
      '\nFind any integer from ' +
      lo +
      ' to ' +
      hi +
      ' where these differ.';
    e.solution = formulaResults(e.formula)
      .slice(i * 6, i * 6 + 6)
      .flatMap((v, j) => (v !== 2 * (lo + j) + 3 ? [lo + j] : []));
  } else if (k === 'cpuRelay') {
    e.registers ??= [a, a + 1, a + 2, a + 3];
    p.demand = [b];
    p.code =
      [
        'Load the input plus ' + b + ' into your variable.',
        'Store double the incoming value in memory.',
        'Call f(memory) where f(x) = x − ' + b + '.',
      ][i] +
      '\nPass the rounded mean clockwise. If fewer than half are correct, the backup register supplies the reference value.';
    e.solution = e.registers.map((x) => [x + b, x * 2, x - b][i]);
  } else if (k === 'orbitalBuild') {
    const j = e.group % 6;
    p.title = subsystem[j] + ' · ' + p.title;
    p.demand = [0, 1, a, 10, b + 11, i === 2 ? 40 : 30 + i];
    p.code =
      'Write class Module with process(self, x). Return x ' +
      operations[j] +
      (i > 0 ? ' for positive inputs, and 1 at zero.' : '.') +
      (i === 2 ? ' Limit the output to 40.' : '') +
      '\nThe station uses six standard interfaces. Pass all six samples. A majority including ties in each of three heats commissions this subsystem (at least three entries each).';
    p.starter = 'class Module:\n    def process(self, x):\n        return None';
    e.solution = p.demand.map((x) => Math.min(i === 2 ? 40 : Infinity, i && x === 0 ? 1 : process(j, x)));
  } else if (k === 'fieldMeet') {
    p.code = [
      'A cable supports ' +
        a * b * 10 +
        ' N on ' +
        b +
        ' mm². Calculate tensile stress in MPa. Use integer division here because the ratio is exact.',
      'Start with ' + a + ' L. Add ' + b + ' L/s for ' + (a + 3) + ' s without loss. Find the final litres.',
      'A DC load draws ' + b + ' A at ' + a * 6 + ' V. Find the power in watts.',
    ][i];
    e.solution = [a * 10, a + b * (a + 3), a * 6 * b][i];
  } else if (k === 'blackBox') {
    const f = (x) => [a * x + b, x * x + b, (x % a) + b][i];
    p.demand = [9, 11, 14];
    p.code =
      'Infer a ' +
      ['linear rule', 'quadratic rule', 'repeating remainder rule'][i] +
      '.\n' +
      Array.from({ length: 9 }, (_, x) => x + ' → ' + f(x)).join('   ') +
      '\nImplement machine(x). Your predictions will be tested for 9, 11 and 14.';
    p.starter = 'def machine(x):\n    return None';
    e.solution = p.demand.map(f);
  } else {
    p.code =
      [
        'Convert ' + a + ' minutes to seconds.',
        'At ' + b + ' m/s, how far in ' + (a + 2) + ' s?',
        'Return the shorter distance. Via A is ' +
          b +
          ' + ' +
          a +
          ' km. Via B is ' +
          (a + 4) +
          ' + ' +
          (b - 2) +
          ' km.',
      ][i] +
      '\nBid 0–12 credits, within your balance. The top positive crew bid (rounded mean) buys the item. Ties share it. Every tool recovers delivery losses this heat and later heats. Your bid is spent only if you win. Unspent credits score at the finish.';
    p.demand = [a, b, a + b];
    p.code +=
      '\nSavings this trip · unit converter ' +
      a +
      ', distance sensor ' +
      b +
      ', route planner ' +
      (a + b) +
      ' points.';
    p.starter = 'answer = None\nbid = 0';
    e.solution = [a * 60, b * (a + 2), a + b][i];
  }
  return p;
}
export function enterOrbit(e, lane, slot, values) {
  if (!legalOrbit(e, slot, values)) return null;
  if (e.kind === 'duelLive') return e.solution.includes(values[0]);
  if (e.kind === 'cpuRelay') {
    lane.total += values[0];
    return values[0] === e.solution[slot];
  }
  if (e.kind === 'toolMarket') lane.total += values[1];
  return Array.isArray(e.solution) ? values.every((v, i) => v === e.solution[i]) : values[0] === e.solution;
}
export function settleOrbit(room, e, broad) {
  const i = e.stage,
    k = e.kind;
  if (!broad) e.friendly = true;
  e.reveal =
    (k === 'duelLive' ? 'Counterexamples · ' : k === 'cpuRelay' ? 'Register outputs · ' : 'Reference · ') +
    [e.solution].flat().join(', ') +
    '. ';
  const ok = e.lanes.map((l) => l.n > 0 && l.correct * 2 >= l.n);
  if (k === 'cpuRelay') {
    e.registers = e.solution.map((_, j) => {
      const from = (j + 3) % 4;
      return broad && ok[from] ? Math.round(e.lanes[from].total / e.lanes[from].n) : e.solution[from];
    });
    e.reveal += broad
      ? 'Forwarded · ' +
        ok.filter(Boolean).length +
        ' crew results and ' +
        ok.filter((x) => !x).length +
        ' backups.'
      : 'Using backup registers for a small group.';
  }
  if (k === 'toolMarket' && broad) {
    const bids = e.lanes.map((l) => Math.round(l.total / l.n));
    const price = Math.max(...bids);
    bids.forEach((v, j) => {
      if (price && v === price) {
        e.balances[j] -= price;
        e.kit[j] |= 1 << i;
      }
    });
    e.reveal += price
      ? 'Sold for ' +
        price +
        ' credits. Delivery points in crew order · ' +
        e.kit.map((bits) => toolYield(bits, e.prompt.demand)).join(', ') +
        '.'
      : 'No sale.';
  }
  if (broad) {
    e.lanes.forEach(
      (l, j) =>
        (e.points[j] +=
          Math.round((100 * l.correct) / l.n) +
          (k === 'toolMarket' ? toolYield(e.kit[j], e.prompt.demand) + (i === 2 ? e.balances[j] : 0) : 0)),
    );
    if (k === 'fieldMeet' && !e.friendly) (e.heats ??= []).push(...e.points);
    if (!e.friendly)
      e.board = e.points.map((points, club) => ({ club, points })).sort((a, b) => b.points - a.points);
  }
  if (e.friendly) {
    delete e.board;
    e.reveal += ' Friendly round · standings need three people in every crew throughout.';
  }
  if (i !== 2) return;
  if (e.results.length === 3 && e.results.every((r) => r[4] * 2 >= r[3])) {
    room.stars = (room.stars || 0) | (1 << (e.week - 1));
    e.stars |= room.stars;
  }
  if (k === 'orbitalBuild') {
    const unlock = e.results.length === 3 && e.results.every((r) => r[4] * 2 >= r[3]);
    if (unlock) {
      room.stationBits = (room.stationBits || 0) | (1 << e.group % 6);
      e.bits |= room.stationBits;
    }
    e.registers = [1];
    for (let j = 0; j < 6; j++) {
      const x = e.registers[j];
      e.registers.push(e.bits & (1 << j) ? Math.min(40, process(j, x)) : x);
    }
    e.ending =
      (unlock ? 'Module commissioned. ' : 'Keep testing this design. ') +
      (e.bits === 63 ? 'All six systems online! ' : 'Missing systems run in bypass. ') +
      'Station bus · ' +
      e.registers.join(' → ') +
      '.';
  } else if (k === 'fieldMeet') {
    if (e.results.length === 3) {
      const record = [e.week, e.group, ...e.results.map((r) => Math.round((100 * r[4]) / r[3]))];
      const scores = (room.meet ??= []);
      const at = scores.findIndex((row) => row[0] === e.week && row[1] === e.group);
      const total = (row) => row.slice(2).reduce((x, y) => x + y, 0);
      if (at === -1) {
        scores.push(record);
        if (scores.length > 48) scores.shift();
      } else if (total(record) > total(scores[at])) scores[at] = record;
      e.ending = 'Tutorial finish · ' + total(record) + ' / 300. Best complete relay counts for the week.';
    } else e.ending = 'Practice finish · tutorial results need at least three entries in each event.';
  } else
    e.ending = e.board ? 'Finish · ' + e.board[0].points + ' points in first place.' : 'Practice complete.';
}
