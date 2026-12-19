import { inputs, simKind } from './simulator.js';

// Only fixed Python templates and bounded integers can cross the room boundary.
export const checks17 = [
  'Energy budget',
  'Grip limit',
  'Change in stock',
  '7-day practice',
  '28-day practice',
];
const inside = (n, a, b) => Number.isSafeInteger(n) && n >= a && n <= b;
export function problem(topic, x, y) {
  if (topic >= 3)
    return {
      code:
        'Think of your first private ' +
        (topic === 3 ? 7 : 28) +
        '-day check for this topic. Skip if you have no result.',
      options: ['Correct first try', 'Needed another try'],
    };
  const city = topic === 0,
    race = topic === 1;
  const start = city
    ? 'solar = ' + x + '\ngenerator = ' + y
    : race
    ? 'pace = ' + x + '\npenalty = ' + y
    : 'stock = ' + x + '\nused = ' + y;
  const formulas = city
    ? ['solar + 2 * generator', 'solar + generator', x ? '2 * (solar + generator)' : 'solar + 3 * generator']
    : race
    ? ['pace - penalty', y ? 'pace + penalty' : 'pace + 1', y ? 'pace' : 'pace - 1']
    : ['stock - used', 'stock + used', 'stock'];
  const numbers = city
    ? [x + 2 * y, x + y, x ? 2 * (x + y) : 3 * y]
    : race && !y
    ? [x, x + 1, x - 1]
    : [x - y, x + y, x];
  const order = [0, 1, 2].map((n) => (n + ((x + y) % 3)) % 3);
  const why = city
    ? [
        'Double only the generator output.',
        'One fuel unit produces two energy units.',
        x ? 'Solar output is already measured in energy.' : 'Multiply fuel by two, never by three.',
      ]
    : race
    ? [
        'Take the grip penalty off the dry pace.',
        y ? 'A hazard reduces the limit.' : 'A clear straight grants no extra speed.',
        y ? 'A dry pace omits the hazard.' : 'A clear straight costs no grip.',
      ]
    : ['Subtract each unit used.', 'Using stock cannot increase it.', 'Take away the used units.'];
  return {
    code: start + '\nresult = ' + formulas[0] + '\nprint(result)',
    options: order.map((i) => numbers[i]),
    correct: order.indexOf(0),
    why: order.map((i) => why[i]),
    lines: order.map((i) => formulas[i]),
  };
}
export function question(e, m) {
  const { topic, tick } = m;
  if (!inside(topic, 0, 4)) return;
  if (topic >= 3) return { topic, x: 0, y: 0 };
  if (topic === 2) return inside(m.x, 1, 999) && inside(m.y, 1, m.x) ? { topic, x: m.x, y: m.y } : undefined;
  if (!simKind(e?.kind) || topic !== +(e.kind === 'pitLane') || !inside(tick, 0, e.prompt.demand.length - 1))
    return;
  const [, a, b, c] = inputs(e, tick);
  // Set generation to water demand for this demonstration.
  return topic === 0
    ? { topic, tick, x: a, y: b }
    : { topic, tick, x: 5 - Math.max(0, a), y: Math.abs(b) + Number(c !== 0) };
}
export function publicPrediction(p) {
  if (!p) return {};
  const { id, topic, x, y, tick, closed, ran, week } = p;
  return {
    prediction: {
      id,
      topic,
      x,
      y,
      week,
      ...(tick == null ? {} : { tick }),
      ...(closed
        ? {
            closed: true,
            ...(p.counts?.reduce((a, b) => a + b, 0) >= 3 ? { counts: p.counts.slice() } : {}),
            ...(ran ? { ran: true } : {}),
          }
        : {}),
    },
  };
}
export function mistake(p) {
  const q = problem(p.topic, p.x, p.y);
  if (!p.counts || p.topic >= 3) return -1;
  return p.counts.reduce(
    (worst, n, i) => (i !== q.correct && n >= 3 && (worst < 0 || n > p.counts[worst]) ? i : worst),
    -1,
  );
}
export function validForecast(rows) {
  return (
    Array.isArray(rows) &&
    rows.length <= 42 &&
    rows.every((r) => {
      if (
        !Array.isArray(r) ||
        r.length !== 7 ||
        !inside(r[0], 1, 14) ||
        !inside(r[1], 0, 4) ||
        !inside(r[2], 3, 1200) ||
        !inside(r[3], 0, r[2])
      )
        return false;
      const [, topic, n, h, x, y, i] = r;
      if (topic >= 3) return x === 0 && y === 0 && i === -1;
      if (
        !(topic === 0
          ? inside(x, 0, 4) && inside(y, 1, 3)
          : topic === 1
          ? inside(x, 4, 5) && inside(y, 0, 2)
          : inside(x, 1, 999) && inside(y, 1, x))
      )
        return false;
      return i === -1 || (inside(i, 0, 2) && i !== problem(topic, x, y).correct && n - h >= 3);
    })
  );
}
