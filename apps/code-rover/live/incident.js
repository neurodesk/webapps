import {
  formulas,
  identifiers,
  matchRobots,
  meanPlan,
  previewPlan,
  restoreSystems,
  exchangeDay,
} from '../src/incident.js';
import { garages } from '../src/festival.js';
import { checkpoint } from '../src/rescue-cases.js';
import { cupRepair } from './cup-repairs.js';

const four = (f) => Array.from({ length: 4 }, (_, i) => f(i));
const kit = (e, v) => formulas(e.week, e.kind, identifiers[e.kind], v);
const line = (values) => values.map((v, i) => garages[i] + ' ' + v).join(' · ');
const stages = ['intake', 'converter', 'transmitter'];
export function beginIncident(e, m) {
  if (e.kind === 'cascade') {
    e.stability = 60;
    e.impact = [0, 0, 0];
  }
  if (e.kind === 'exchange') e.stock = four(() => [36, 3]);
  if (e.kind === 'decathlon') e.group = m.group;
  e.history = [];
}
export function scenario(e, r) {
  const i = e.stage;
  if (e.kind === 'cascade') {
    const demand = [5, 5, 5].map(
      (v, j) => v + (i === j ? 3 : 0) + ((r >>> j) & 1) + Math.min(1, e.impact[j])
    );
    return {
      title:
        'Power → cooling → water. Allocate up to 24 repair units. Each missing unit takes one unit of the next system offline. Any remaining fault adds one to its next demand.',
      demand,
      starter: kit(e, [5, 5, 5]),
    };
  }
  if (e.kind === 'exchange') {
    const prices = [5 + (r % 4), 2 + ((r >>> 3) % 2), 8 + ((r >>> 6) % 4)];
    if (i === 1) prices.reverse();
    if (i === 2) [prices[0], prices[1]] = [prices[1], prices[0]];
    return {
      title:
        'Set your orders for low (1–4), medium (5–7) and high (8+) prices, first for stock under 3, then 3+. The bot checks stock and price at each tick. Buy with +1 to +3, sell with −1 to −3, hold with 0. Trades stop at available cash or ore.',
      prices,
      starter: kit(e, [1, 0, 0, 0, 0, -1]),
    };
  }
  if (e.kind === 'bots') {
    const map = r % 63;
    const par = Math.max(
      ...[
        [2, 4, 4],
        [1, 8, 0],
        [3, 1, 8],
      ].map((v) => matchRobots(map, [[...v, ...v]]).scores[0])
    );
    return {
      title:
        'Program a crystal collector for 18 moves. Choose a rule for starting play and a second rule after collecting 6 energy. Each targets the highest value × weight minus distance × penalty. Ties use the first crystal in the list. Steering 0–3 favours vertical, 4 alternates, 5–8 favours horizontal.',
      map,
      par,
      starter: kit(e, [1, 3, 4, 2, 1, 5]),
    };
  }
  if (e.kind === 'sabotage') {
    const factor = 2 + i,
      bias = 1 + (r % 5);
    return {
      title: !i
        ? 'Choose where your crew’s sensor should give one faulty reading. Another crew will try to catch it.'
        : 'Probe the rival rover. Send one input where it misreads and the correct output for that input.',
      code: '# Reference sensor for x from 0 to 8\nprint(' + factor + ' * x + ' + bias + ')',
      factor,
      bias,
    };
  }
  if (e.kind === 'inspector') {
    e.solution = r % 3;
    const start = 1 + ((r >>> 2) % 8);
    let x = start;
    const log = stages.map((name, k) => {
      const operation = ['+ ' + (2 + i), '* ' + (2 + i), '- ' + (i + 1)][k];
      x = [x + 2 + i, x * (2 + i), x - i - 1][k] + (k === e.solution ? (r % 2 ? -1 : 1) : 0);
      return name + ' = ' + (stages[k - 1] || 'x') + ' ' + operation + '   # sent ' + x;
    });
    return {
      title:
        'One component is faulty. Each component reads the value actually sent by the last. Which component first broke its rule?',
      code: 'x = ' + start + '\n' + log.join('\n'),
      choices: stages,
    };
  }
  const w = e.week === 14 ? [5, 8, 14][i] : e.week;
  if (i === 1) {
    const repair = cupRepair(w, r % 3, r);
    e.solution = repair.solution;
    return repair.question;
  }
  const challenge = checkpoint(w, r, 1, i === 0 ? 7 : 29);
  e.solution = challenge.key;
  return {
    title: (e.week === 14 ? 'Grand final · W' + w + ' · ' : '') + challenge.prompt,
    code: 'Input · ' + challenge.input,
  };
}
const whole = (x, min, max) => Number.isInteger(x) && x >= min && x <= max;
export function enterIncident(e, m, slot, lane) {
  if (e.prompt.starter) {
    const test = previewPlan(e.kind, e.prompt, m.values);
    if (!test) return null;
    if (e.kind === 'cascade') m.values.forEach((v, j) => (lane.designs[j] += v));
    else {
      const votes = (lane.preferences ??= Array.from({ length: 6 }, () => Array(12).fill(0)));
      m.values.forEach((v, j) => votes[j][v + 3]++);
    }
    return test.ok;
  }
  if (e.kind === 'sabotage') {
    if (!whole(m.x, 0, 8)) return null;
    if (!e.stage) {
      if (!whole(m.pick, 0, 2)) return null;
      (lane.traps ??= Array(27).fill(0))[m.pick * 9 + m.x]++;
      return true;
    }
    if (!whole(m.expected, -100, 100)) return null;
    return m.expected === m.x * e.prompt.factor + e.prompt.bias && sensor(e, slot, m.x) !== m.expected;
  }
  if (e.prompt.choices) return whole(m.pick, 0, 2) ? m.pick === e.solution : null;
  return whole(m.x, -1000000, 1000000) ? m.x === e.solution : null;
}
export function sensor(e, slot, x) {
  const trap = e.targets[slot],
    limit = trap % 9,
    rule = Math.floor(trap / 9);
  const { factor, bias } = e.prompt;
  const correct = x * factor + bias;
  if (rule === 0) return correct + Number(x === limit);
  if (rule === 1) return x >= limit ? limit * factor + bias - 1 : correct;
  return x <= limit ? correct + (limit + 1 - x) * 2 : correct;
}
export function mistakeIndex(e, m, crew) {
  switch (e.kind) {
    case 'cascade':
      return m.values.findIndex((x, i) => x < e.prompt.demand[i]);
    case 'exchange':
      return m.values[2] >= 0 && m.values[5] >= 0 ? 1 : 0;
    case 'sabotage':
      return sensor(e, crew, m.x) !== m.x * e.prompt.factor + e.prompt.bias ? 1 : 0;
    case 'inspector':
      return m.pick < e.solution ? 0 : 1;
    case 'bots':
      return !m.values[1] ? 0 : 1;
    default:
      return -1;
  }
}
function settleCascade(e) {
  const pooled = [0, 1, 2].map((k) => e.lanes.reduce((s, l) => s + l.designs[k], 0));
  const plan = e.entries < 3 ? [6, 6, 6] : meanPlan(pooled, e.entries);
  const { gaps, score, effective } = restoreSystems(e.prompt.demand, plan);
  e.stability = Math.max(0, Math.min(100, e.stability + (score === 100 ? 14 : -Math.min(25, 100 - score))));
  e.impact = gaps;
  e.history.push(effective);
  e.reveal =
    (e.entries < 3 ? 'Practice crew. ' : 'Class plan. ') +
    plan.join(' / ') +
    ' → effective ' +
    effective.join(' / ') +
    '. ' +
    score +
    '% online. Shortfalls ' +
    gaps.join(' / ') +
    '.';
  if (e.stage === 2)
    e.ending =
      e.stability >= 60 && !gaps.some(Boolean)
        ? 'Station saved. All systems running!'
        : 'Emergency power engaged. Repair upstream systems first.';
}
export function closeIncident(room, e, broad) {
  const i = e.stage,
    end = i === 2;
  let scores = e.lanes.map((l) => (l.n ? Math.round((100 * l.correct) / l.n) : 0));
  const plans = (fallback) =>
    broad
      ? e.lanes.map((l) => {
          const v = l.preferences.map((ballot) => {
            const count = Math.max(...ballot);
            return ballot
              .flatMap((n, j) => (n === count ? [j - 3] : []))
              .sort((a, b) => Math.abs(a) - Math.abs(b) || a - b)[0];
          });
          if (e.kind === 'bots') for (const j of [0, 3]) if (!v[j] && !v[j + 1]) v[j + 1] = 1;
          return v;
        })
      : fallback;
  let ranked = true;
  if (e.kind === 'cascade') {
    settleCascade(e);
    ranked = false;
  } else if (e.kind === 'exchange') {
    const orders = plans([
      [2, 0, -1, 1, 0, -2],
      [1, 1, 0, 0, 0, -3],
      [3, 0, 0, 2, 0, -1],
      [1, 0, -1, 1, 0, -2],
    ]);
    const { prices, stock, wealth } = exchangeDay(e.stock, e.prompt.prices, orders);
    e.stock = stock;
    e.history.push(prices);
    scores = wealth;
    e.reveal = 'Trades cleared at ' + prices.join(' → ') + '. Assets at closing price · ' + line(scores);
    if (end) e.ending = 'Exchange closed. Richest portfolio wins.';
  } else if (e.kind === 'bots') {
    const policies = plans([
      [2, 4, 4, 1, 4, 5],
      [3, 1, 8, 2, 4, 0],
      [1, 8, 1, 1, 6, 1],
      [5, 4, 7, 1, 1, 8],
    ]);
    scores = four(() => 0);
    for (let rotation = 0; rotation < 4; rotation++) {
      const trial = matchRobots(
        e.prompt.map,
        four((k) => policies[(k + rotation) % 4])
      );
      if (!rotation)
        e.replay = {
          map: e.prompt.map,
          positions: trial.frames.map((f) => f.positions.map(([x, y]) => x + y * 9)),
        };
      trial.scores.forEach((n, k) => (scores[(k + rotation) % 4] += Math.round(12 * n)));
    }
    e.reveal =
      'All four starting corners · ' +
      line(scores) +
      '. Each energy unit adds 12 points. Shared crystals split evenly. Replay shows the first heat.';
    if (end) e.ending = 'Arena complete. Highest cumulative energy wins.';
  } else if (e.kind === 'sabotage') {
    if (!i) {
      e.faults = broad ? e.lanes.map((l) => l.traps.indexOf(Math.max(...l.traps))) : [1, 13, 24, 2];
      e.targets = four((j) => e.faults[(j + 1) % 4]);
      e.reveal =
        'Sensors armed. Most popular trigger wins each crew vote. Ties favour spike, then clip, then drift, then the lowest input.';
      ranked = false;
    } else {
      e.reveal =
        'Faults for each testing crew · ' +
        line(e.targets.map((v) => v % 9)) +
        '. Use the reference formula at that input.';
      if (!end) e.targets = four((j) => 26 - e.faults[(j + 2) % 4]);
      else
        e.ending = 'Inspection complete. Each round adds the percentage who found and corrected the fault.';
    }
  } else {
    e.reveal = 'Correct response · ' + (e.prompt.choices ? e.prompt.choices[e.solution] : e.solution) + '.';
    if (end && e.kind === 'decathlon') {
      const complete = e.results.length === 3;
      if (complete) {
        const mean = e.results.reduce((s, row) => s + row[4] / row[3], 0) / 3;
        const count = Math.min(...e.results.map((r) => r[3]));
        (room.championship ??= []).push([e.week, e.group, count, Math.round(100 * mean * count)]);
      }
      e.ending = complete
        ? (e.week === 14 ? 'Grand final complete! ' : '') +
          'Tutorial score recorded. See the semester trophy table.'
        : 'Practice only. Each heat needs three responses.';
    } else if (end) e.ending = 'Relay repaired. Every correct inspection helped your crew.';
  }
  if (!broad && e.kind !== 'cascade') e.friendly = true;
  if (!broad && ['exchange', 'bots', 'sabotage'].includes(e.kind)) e.reveal = 'Practice crews · ' + e.reveal;
  if (ranked) {
    e.points = scores.map((v, j) => v + (e.kind === 'exchange' ? 0 : e.points[j]));
    if (!e.friendly) {
      e.board = e.points.map((points, club) => ({ club, points })).sort((a, b) => b.points - a.points);
      if (end)
        e.ending +=
          ' 🏆 ' +
          e.board
            .filter((r) => r.points === e.board[0].points)
            .map((r) => garages[r.club])
            .join(' + ');
    } else delete e.board;
  }
  if (end) {
    delete e.faults;
    delete e.targets;
    delete e.solution;
  }
}
