// One deterministic model for the practice preview, the room and the projector.
// Student Python stays in the browser. Only bounded numeric answers and decision tables enter a room.
export const incidents = [
  ['cascade', 'Emergency • Save the station'],
  ['exchange', 'Mars Stock Exchange'],
  ['sabotage', 'Sabotage the Rover'],
  ['inspector', 'Python • Find the impostor'],
  ['bots', 'Build your own robot'],
  ['decathlon', 'Semester Championship • tutorial teams'],
];
export const incidentRounds = {
  cascade: ['Grid failure', 'Cooling leak', 'Restore the water loop'],
  exchange: ['Mine opens', 'Supply shock', 'Last cargo ship'],
  sabotage: ['Build a faulty sensor', 'Test the rival rover', 'Surprise inspection'],
  inspector: ['Trace the relay', 'Isolate the fault', 'Inspect the launch sequence'],
  bots: ['Collect the ice', 'Cross the canyon', 'Aurora arena'],
  decathlon: ['Forecast', 'Pit repair', 'Championship sprint'],
};
export const incident = (k) => Object.hasOwn(incidentRounds, k);
export const validVector = (v, lo, hi) =>
  Array.isArray(v) && v.length === 3 && v.every((x) => Number.isInteger(x) && x >= lo && x <= hi);
const total = (a) => a.reduce((x, y) => x + y, 0);
export const meanPlan = (totals, n) => {
  // Largest remainders preserve the whole-class budget. Tied fractions favour upstream systems.
  const plan = totals.map((x) => Math.floor(x / n));
  const spare = Math.round(total(totals) / n) - total(plan);
  const order = [0, 1, 2].sort((a, b) => totals[b] - n * plan[b] - (totals[a] - n * plan[a]));
  for (let i = 0; i < spare; i++) plan[order[i]]++;
  return plan;
};
export function restoreSystems(demand, units) {
  if (!validVector(units, 0, 24) || total(units) > 24) return null;
  // Each missing MW stops a pump, each missing pump takes a filter offline.
  const effective = [];
  const gaps = [];
  units.forEach((count, i) => {
    effective.push(Math.max(0, count - (gaps[i - 1] || 0)));
    gaps.push(Math.max(0, demand[i] - effective[i]));
  });
  const score = Math.floor((100 * total(demand.map((d, i) => d - gaps[i]))) / total(demand));
  return { effective, gaps, score };
}
// Python supplies a policy for both stock states and all three price bands.
// Clear each tick together, then feed the previous demand into the next quote.
export function exchangeDay(accounts, quotes, policies) {
  const stock = accounts.map((x) => x.slice()),
    prices = [],
    orders = [],
    fills = [];
  for (let t = 0; t < 3; t++) {
    const price =
      t === 0
        ? quotes[0]
        : Math.max(
            1,
            quotes[t] + Math.max(-2, Math.min(2, Math.round(total(fills[t - 1]) / accounts.length)))
          );
    prices.push(price);
    const offer = stock.map(
      ([, ore], i) => policies[i][(ore < 3 ? 0 : 3) + (price <= 4 ? 0 : price <= 7 ? 1 : 2)]
    );
    orders.push(offer);
    fills.push(
      offer.map((amount, i) => {
        const result = Math.max(-stock[i][1], Math.min(amount, Math.floor(stock[i][0] / price)));
        stock[i][0] -= result * price;
        stock[i][1] += result;
        return result;
      })
    );
  }
  const wealth = stock.map(([cash, ore]) => cash + ore * prices[2]);
  return { stock, wealth, prices, orders, fills };
}
export const soloTrade = (prices, policy) => {
  const { wealth, prices: actual, fills } = exchangeDay([[36, 3]], prices, [policy]);
  return { gain: wealth[0] - 36 - 3 * actual[2], prices: actual, fills: fills.flat() };
};
export const robotStart = [
  [0, 0],
  [8, 6],
  [8, 0],
  [0, 6],
];
const distance = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);
export function robotField(variant) {
  const cells = [];
  // Rotate a permutation of 63 cells, omitting the four docks.
  for (let j = 0; cells.length < 15; j++) {
    const n = (variant * 17 + j * 11) % 63;
    const x = n % 9,
      y = Math.floor(n / 9);
    if ((x === 0 || x === 8) && (y === 0 || y === 6)) continue;
    cells.push([x, y, 1 + ((j * 3 + variant + x * y) % 5)]);
  }
  return cells;
}
export function matchRobots(variant, policies) {
  // At each tick choose the best remaining crystal, then move one square.
  // Simultaneous arrivals split the energy in twelfths, exactly even in a three-way tie.
  const ore = robotField(variant);
  const scores = policies.map(() => 0);
  let positions = robotStart.slice(0, policies.length);
  const frames = [];
  let mask = 0;
  const frame = () => frames.push({ positions, mask, scores: scores.map((x) => x / 12) });
  frame();
  for (let t = 0; t < 18 && mask !== 32767; t++) {
    positions = positions.map((pos, i) => {
      const [value, cost, axis] = policies[i].slice(scores[i] >= 72 ? 3 : 0);
      let best = -Infinity,
        target;
      ore.forEach((cell, j) => {
        if (mask & (1 << j)) return;
        const score = cell[2] * value - distance(cell, pos) * cost;
        if (score > best) {
          best = score;
          target = cell;
        }
      });
      const dx = target[0] - pos[0],
        dy = target[1] - pos[1];
      const horizontal = dx && (!dy || axis > 4 || (axis === 4 && t % 2 === 0));
      return [pos[0] + (horizontal ? Math.sign(dx) : 0), pos[1] + (horizontal ? 0 : Math.sign(dy))];
    });
    ore.forEach((cell, j) => {
      if (mask & (1 << j)) return;
      const team = positions.flatMap((p, i) => (distance(p, cell) ? [] : [i]));
      if (!team.length) return;
      mask |= 1 << j;
      team.forEach((i) => (scores[i] += (12 * cell[2]) / team.length));
    });
    frame();
  }
  return { ore, frames, scores: frames.at(-1).scores };
}
// Release only positions from the completed heat, never a submitted programme or the chosen policy.
export function watchRace(replay) {
  const ore = robotField(replay.map);
  let mask = 0;
  const totals = [0, 0, 0, 0];
  const frames = replay.positions.map((row) => {
    const positions = row.map((k) => [k % 9, Math.floor(k / 9)]);
    ore.forEach(([x, y, v], j) => {
      if (mask & (1 << j)) return;
      const count = row.filter((k) => k === x + y * 9).length;
      if (!count) return;
      mask |= 1 << j;
      row.forEach((k, i) => {
        if (k === x + y * 9) totals[i] += v / count;
      });
    });
    return { mask, positions, scores: totals.slice() };
  });
  return { ore, frames };
}
export function previewPlan(kind, q, v) {
  if (kind === 'cascade') {
    const model = restoreSystems(q.demand, v);
    if (!model) return null;
    return {
      ok: model.gaps.every((g) => g === 0),
      text:
        'Effective capacity ' +
        model.effective.join(' / ') +
        ' · shortfall ' +
        model.gaps.join(' / ') +
        ' · ' +
        model.score +
        '% online.',
    };
  }
  if (kind === 'exchange') {
    if (!validOrders(v, -3, 3)) return null;
    const result = soloTrade(q.prices, v);
    return {
      ok: result.gain > 0,
      text:
        'Benchmark from 36 credits and 3 ore · market prices ' +
        result.prices.join(' / ') +
        ' · fills ' +
        result.fills.join(' / ') +
        ' · gain over holding ' +
        result.gain +
        ' credits. Live prices and crew stock may differ.',
    };
  }
  if (kind === 'bots') {
    if (!validOrders(v, 0, 8) || v[0] + v[1] === 0 || v[3] + v[4] === 0) return null;
    const trial = matchRobots(q.map, [v]);
    const n = trial.scores[0];
    return {
      ok: n >= q.par,
      text:
        'Solo test from the top left · ' +
        n +
        ' energy · target ' +
        q.par +
        '. The live arena has four robots.',
      trial,
    };
  }
  return null;
}
export const parameters = {
  cascade: ['Grid repair', 'Cooling pumps', 'Water filters'],
  exchange: [
    'Stock under 3 · low',
    'Under 3 · medium',
    'Under 3 · high',
    'Stock 3+ · low',
    '3+ · medium',
    '3+ · high',
  ],
  bots: [
    'Value weight',
    'Distance penalty',
    'Steering',
    'After 6 energy · value',
    'After 6 · distance',
    'After 6 · steering',
  ],
};
export function incidentPrompt(p) {
  // Re-projecting a released question must be safe, including in a classroom replay.
  return {
    title: p.title,
    code: p.code,
    choices: p.choices?.slice(),
    starter: p.starter,
    demand: p.demand?.slice(),
    prices: p.prices?.slice(),
    map: p.map,
    par: p.par,
    factor: p.factor,
    bias: p.bias,
  };
}
export function incidentView(e) {
  return {
    prompt: incidentPrompt(e.prompt),
    impact: e.impact?.slice(),
    stock: e.stock?.map((a) => a.slice()),
    stability: e.stability,
    history: e.history?.map((a) => a.slice()),
    replay: e.replay ? { map: e.replay.map, positions: e.replay.positions.map((a) => a.slice()) } : undefined,
  };
}
export function formulas(week, kind, names, defaults) {
  // Weeks 1–4 enter scalars only. The browser constructs the message after the cell runs.
  const setup = names.map((n, i) => n + ' = ' + defaults[i]).join('\n');
  if (week < 5) return setup;
  if (kind === 'exchange' && week >= 6)
    return 'def order(stock, price):\n    if price <= 4:\n        return 1\n    if price >= 8 and stock >= 3:\n        return -1\n    return 0\n\n# Low and high stock, then low, medium and high prices\nsamples = [order(stock, price) for stock in [1, 3] for price in [4, 6, 9]]';
  if (kind === 'bots' && week >= 6)
    return 'def choose(energy):\n    if energy < 6:\n        return [1, 3, 4]\n    return [2, 1, 5]\n\n# Value, distance and steering for each energy band\nsamples = choose(0) + choose(6)';
  return setup + '\nsamples = [' + names.join(', ') + ']';
}
export const identifiers = {
  cascade: ['power', 'cooling', 'water'],
  exchange: ['low', 'mid', 'high', 'full_low', 'full_mid', 'full_high'],
  bots: ['value', 'distance', 'steer', 'loaded_value', 'loaded_distance', 'loaded_steer'],
  metropolis: ['air', 'water', 'power'],
};
export const validOrders = (v, min, max) =>
  Array.isArray(v) && v.length === 6 && v.every((x) => Number.isInteger(x) && x >= min && x <= max);
export function collectCode(e, code) {
  const keys = identifiers[e.kind];
  return e.week < 5 && keys ? code + '\nsamples = [' + keys.join(', ') + ']' : code;
}
