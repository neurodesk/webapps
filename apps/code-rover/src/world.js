// A synthetic eight-hour control exercise. No student source is evaluated by the room.
export const worlds = [
  ['floodWatch', 'Flood response'],
  ['smartCity', 'Smart city'],
  ['marsWorks', 'Mars civilisation'],
  ['designStorm', 'Student challenge · design a storm'],
];
export const isWorld = (k) => worlds.some(([id]) => id === k);
// The presenter also applies this to an already filtered view.
export function publicWorld(e) {
  if (!isWorld(e.kind)) return {};
  const w = e.world || e;
  return {
    world: {
      works: w.works,
      ...(e.kind === 'designStorm' && e.stage === 2 ? { challenge: e.selected ?? w.challenge } : {}),
      start: w.start.slice(),
      credits: w.credits.slice(),
      weather: w.weather?.map((r) => r.slice()),
      history: w.history.map(
        ({ rows, plans, delta, initial, fault, event, peak, works, automatic, trades }) => ({
          rows,
          plans,
          delta,
          initial,
          event: fault ?? event,
          peak,
          works,
          automatic,
          trades,
        }),
      ),
    },
  };
}
export const worldStages = Object.fromEntries(
  worlds.map(([k]) => [
    k,
    k === 'designStorm'
      ? ['Propose a scenario', 'Choose the challenge', 'Survive the winning forecast']
      : ['Commission the network', 'Trade and adapt', 'Protect critical services'],
  ]),
);
export const faults = [
  'Normal operation',
  'Cloudburst',
  'Pump breakdown',
  'Generation outage',
  'Sensor drift +3',
  'Supply shortage',
];
export const jobs = ['Water pumps', 'Electric grid', 'Transport', 'Emergency barriers'];
export const options = [0, 1, 2].flatMap((n) =>
  faults
    .slice(1)
    .flatMap((f, i) =>
      [0, 1].map((v) => [
        n * 10 + i * 2 + v,
        f + ' · ' + (v ? 'late peak' : 'early peak') + ' · +' + n + ' arrivals/h',
      ]),
    ),
);
export function stormProfile(id) {
  return { fault: 1 + Math.floor((id % 10) / 2), peak: id % 2 ? 5 : 1, traffic: Math.floor(id / 10) };
}
export function networkForecast(week, stage, kind, choice) {
  const storm = kind === 'designStorm' ? stormProfile(choice) : null;
  const rows = forecast(week, stage, kind, storm?.peak === 5);
  if (storm) for (const r of rows) r[2] += storm.traffic;
  return rows;
}
export const validWorks = (s) => typeof s === 'string' && /^[0-3]{14}$/.test(s);
export const united = (a = '0'.repeat(14), b = a) => [...a].map((c, i) => Math.max(+c, +b[i])).join('');
export const settlement = (records, skip) =>
  Object.entries(records).reduce((s, [id, r]) => (id === String(skip) ? s : united(s, r.works)), united());
export const bonus = (s) => [...(s || '')].reduce((t, c) => t + Number(c), 0);
const clamp = (a, b, v) => Math.max(a, Math.min(b, v));
export function forecast(week, stage, kind, late = false) {
  const mars = kind === 'marsWorks',
    city = kind === 'smartCity';
  return [1, 2, 5, 7, 6, 4, 2, 1].map((load, t) => {
    const j = late ? 7 - t : t;
    return [
      [1, 3, 6, 8, 5, 3, 2, 1][j] + ((week + stage + t) % 3) + (mars ? 1 : 0),
      [4, 6, 8, 8, 6, 5, 4, 3][t],
      load + (city ? 3 : 1),
    ];
  });
}
// A public, repeatable trial checks the controller on the announced forecast.
// Hidden disruptions only affect the joint outcome, never this personal check.
export function demandFor(row, job) {
  return [row[0], row[0] + row[2], row[2], Math.max(0, row[0] - 3)][job];
}
export const targets = (rows, j) =>
  rows.map((r) => Math.min(4, Math.ceil(demandFor(r, j) / [2, 4, 2, 2][j])));
export const validControl = (v) =>
  Array.isArray(v) && v.length === 8 && v.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 4);
export const validOrder = (v) =>
  Array.isArray(v) &&
  v.length === 10 &&
  validControl(v.slice(0, 8)) &&
  Number.isInteger(v[8]) &&
  Math.abs(v[8]) <= 2 &&
  Number.isInteger(v[9]) &&
  v[9] >= 1 &&
  v[9] <= 4;
export function evaluatePlan(plan, rows, j) {
  const need = targets(rows, j);
  const errors = need.map((n, t) => Math.abs(n - plan[t]));
  const deviation = errors.reduce((a, b) => a + b, 0);
  return { deviation, ok: deviation <= 5, first: errors.findIndex((v) => v !== 0), need };
}
export function policyText(rows, job, week) {
  const demand = rows.map((row) => demandFor(row, job)),
    div = [2, 4, 2, 2][job];
  const comment = '# Aim for load / ' + div + ', rounded up, capped at 4. Set eight whole levels in plan.\n';
  if (week < 5)
    return comment + '# Loads in order: ' + demand.join(', ') + '\nplan = -1, -1, -1, -1, -1, -1, -1, -1';
  if (week < 8) return comment + 'loads = ' + JSON.stringify(demand) + '\nplan = [-1] * 8';
  return (
    comment +
    'import numpy as np\n# Columns: water, generation, arrivals\nreadings = np.array(' +
    JSON.stringify(rows) +
    ')\nload = ' +
    [
      'readings[:, 0]',
      'readings[:, 0] + readings[:, 2]',
      'readings[:, 2]',
      'np.maximum(0, readings[:, 0] - 3)',
    ][job] +
    '\nplan = np.full(8, -1)\nprint(load)'
  );
}
export const controlProgram = (code) => code + '\nsamples = list(plan)';
// One two-sided auction per shift, highest bid first, then lowest ask.
// A price-time tie rotates with the shift. No borrowing or short selling.
export function exchange(orders, credits, stage) {
  const delta = [0, 0, 0, 0],
    money = credits.slice(),
    trades = [];
  const by = (sign) =>
    orders
      .map(([amount, price], j) => ({ j, n: sign * amount, price }))
      .filter((o) => o.n > 0)
      .sort((a, b) => sign * (b.price - a.price) || ((a.j + stage) % 4) - ((b.j + stage) % 4));
  const sellers = by(-1);
  for (const buyer of by(1))
    for (const seller of sellers) {
      if (!seller.n || buyer.price < seller.price) continue;
      const price = seller.price,
        n = Math.min(buyer.n, seller.n, Math.floor(money[buyer.j] / price));
      if (!n) continue;
      buyer.n -= n;
      seller.n -= n;
      delta[seller.j] -= n;
      delta[buyer.j] += n;
      money[buyer.j] -= price * n;
      money[seller.j] += price * n;
      trades.push([seller.j, buyer.j, n, price]);
    }
  return { delta, money, trades };
}
// Water in mm-equivalents, energy in kWh, queues in vehicles. One-hour steps.
// Each department has four capacity permits. Trades move permits, not energy.
export function simulate(
  {
    rows,
    plans,
    delta = [0, 0, 0, 0],
    event: released = 0,
    fault = released,
    peak = 2,
    initial = [0, 6, 0],
    works,
  },
  change,
) {
  let [water, charge, queue] = initial;
  const cap = 12 + Math.floor(bonus(works) / 3);
  let cost = 0,
    energy = 0,
    reliable = 0,
    served = 0,
    exposure = 0;
  const ticks = rows.map(([rain, sun, cars], t) => {
    const event = t >= peak && t < peak + 3 ? fault : 0;
    const settings = plans.map((p, j) => (change?.job === j && change.tick === t ? change.value : p[t]));
    const [pump, grid, bus, wall] = settings.map((n, j) => Math.round((n * (4 + delta[j])) / 4));
    const inflow = rain + (event === 1 ? 6 : 0);
    const generation = event === 3 ? 0 : sun;
    const power = Math.min(generation, grid * 2);
    const available = power + Math.min(charge, grid);
    const defence = Math.min(wall, available);
    const pumping = Math.min(event === 2 ? 1 : pump, available - defence);
    const removed = Math.min(water + inflow, defence + 2 * pumping);
    water += inflow - removed;
    const road = water > 8 ? 1 : water > 4 ? 2 : 6;
    const transit = Math.min(bus, road, available - defence - pumping);
    const arrivals = cars + (event === 5 ? 4 : 0);
    const moved = Math.min(queue + arrivals, 3 * transit);
    queue += arrivals - moved;
    const used = defence + pumping + transit;
    charge = clamp(0, cap, charge + generation - used - (event === 5 ? 2 : 0));
    energy += used;
    cost += used + grid + Number(event === 5) * used;
    exposure += water;
    served += moved;
    if (water <= 8 && queue <= 12) reliable++;
    return {
      water,
      charge,
      queue,
      settings,
      inflow,
      generation,
      used,
      moved,
      reading: water + (event === 4 ? 3 : 0),
      event,
    };
  });
  return { ticks, energy, cost, served, reliable, exposure, end: [water, charge, queue] };
}
export function worldPractice(kind, i, w) {
  const rain = 3 + (w % 7),
    arrivals = kind === 'smartCity' ? 6 : 3;
  const pump = 2 + (w % 2);
  const problem = (code, n, why, follow) => ({ code, answer: String(n), why, follow });
  if (i === 0) {
    if (w >= 8)
      return problem(
        'import numpy as np\nwater = np.array([2, ' +
          rain +
          ', 10])\nlevels = np.minimum(4, (water + 1) // 2)\nprint(int(levels.sum()))',
        5 + Math.min(4, Math.ceil(rain / 2)),
        'Round each pump level up and cap it at four before summing.',
        'Which reading needs more than four levels?',
      );
    return problem(
      'inflow = ' + rain + '\npumps = ' + pump + '\nprint(inflow - 2 * pumps)',
      rain - 2 * pump,
      'Each pump can remove two units. A negative balance means spare capacity.',
      'Which pump setting covers this inflow?',
    );
  }
  if (i === 1)
    return problem(
      'credits = 8\nprice = ' + (1 + (w % 4)) + '\nprint(credits - 2 * price)',
      8 - 2 * (1 + (w % 4)),
      'Two permits each cost the agreed price. Subtract the purchase once.',
      'How many credits would one permit leave?',
    );
  if (w >= 8)
    return problem(
      'import numpy as np\nwater = np.array([8, 9, ' +
        rain +
        '])\nqueue = np.array([12, 3, 10])\nprint(int(((water <= 8) & (queue <= 12)).sum()))',
      1 + Number(rain <= 8),
      'A reliable hour meets both limits. Equality counts.',
      'Change one limit to a strict inequality and recompute.',
    );
  return problem(
    'waiting = ' +
      rain +
      '\narrivals = ' +
      arrivals +
      '\ntransport = 2\nprint(waiting + arrivals - 3 * transport)',
    rain + arrivals - 6,
    'The queue grows by arrivals and each transport unit moves three vehicles.',
    'What if only one transport unit gets power?',
  );
}
