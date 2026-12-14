export const contests = [
  ['defence', 'Rover Defence'],
  ['auction', 'Python Auction'],
  ['mystery', 'Mystery Mission'],
  ['court', 'Code Court'],
  ['hack', 'Engineering Hackathon'],
];
export const tournament = (kind) => contests.some(([id]) => id === kind);
export const crews = ['Dawn', 'Zenith', 'Dusk'];
export const team = (id) => (id - 1) % 3;
export const second = (e) => ['court', 'auction'].includes(e.kind) && e.stage === 0;
export const fragments = [
  'def calibrate(v): return v * 2',
  'def offset(v): return v - 3',
  'def guard(v): return max(0, v)',
];
export const lotNames = ['Calibrate', 'Offset', 'Guard'];
export const validList = (a, n, max) =>
  Array.isArray(a) && a.length === n && a.every((x) => Number.isInteger(x) && x >= 0 && x <= max);
const sum = (a) => a.reduce((x, y) => x + y, 0);
const match = (a, b) => a.every((v, i) => v === b[i]);
export const weeklyGoals = [
  'beacon',
  'battery bank',
  'solar array',
  'crater lab',
  'sample vault',
  'radio',
  'autopilot',
  'data hub',
  'thermal camera',
  'drivetrain',
  'navigation',
  'robot hangar',
  'storm shelter',
  'launch pad',
];
export function conditions(e) {
  const event = (e.seed >>> 4) % 3;
  return {
    name: ['Clear orbit', 'Dust front', 'Aurora surge'][event],
    bonus: [0, -2, 3][event],
    goal: weeklyGoals[e.week - 1],
  };
}
export function hearing(e) {
  const threshold = 4 + (e.seed % 7);
  const programs = [
    'def safe(x):\n    for v in x:\n        if v >= ' + threshold + ': return False\n    return True',
    'def safe(x):\n    return len([v for v in x if v >= ' + threshold + ']) == 0',
    'def safe(x):\n    return all(v <= ' + threshold + ' for v in x)',
  ];
  const shift = e.seed % 3;
  const choices = programs.map((_, i) => programs[(i + shift) % 3]);
  const witnesses = [[threshold, 0], [threshold + 1, 1, 2], [], [1, 2, 3]];
  const results = witnesses.map((x) =>
    choices.map((_, i) => {
      const id = (i + shift) % 3;
      const index = x.findIndex((v) => (id === 2 ? v > threshold : v >= threshold));
      return (index < 0 ? 'True' : 'False') + ' / ' + (index < 0 || id === 1 ? x.length : index + 1);
    }),
  );
  const correct = (3 - shift) % 3;
  return {
    choices,
    witnesses,
    results,
    correct,
    threshold,
    reason:
      'Only ' +
      'ABC'[correct] +
      ' rejects equality and stops at the first unsafe reading. The list comprehension inspects every reading. The inclusive test accepts the limit.',
  };
}
export function design(e, crew) {
  const { kind, seed } = e;
  const values = Array.from({ length: 6 }, (_, i) => 2 + (((seed % 17) + i * (2 + (e.week % 4)) + i * i) % 7));
  const budget = 20 + conditions(e).bonus;
  const prefix = 'readings = ' + JSON.stringify(values) + '\nbudget = ' + budget + '\n';
  const starter = 'samples = [1 for v in readings]';
  if (kind === 'mystery') {
    const at = seed % 6,
      fault = (seed >>> 3) % 3;
    const log = values.map((v, i) => (i !== at ? v : [0, v + 2, v * 3][fault]));
    return {
      prefix: 'reference = ' + JSON.stringify(values) + '\nmeasured = ' + JSON.stringify(log) + '\n',
      goal: 'Find the one damaged sensor. Submit [zero-based index, fault] where 0 = dropout, 1 = two units high, 2 = triple gain.',
      starter: 'samples = [0, 0]',
      solution: 'samples = [' + at + ', ' + fault + ']',
      score: (a) =>
        validList(a, 2, 5) && a[1] <= 2 ? 50 * Number(a[0] === at) + 50 * Number(a[1] === fault) : null,
      reason:
        'Sensor ' +
        at +
        ' changed from ' +
        values[at] +
        ' to ' +
        log[at] +
        ' · ' +
        ['dropout', 'offset +2', 'triple gain'][fault] +
        '.',
    };
  }
  if (kind === 'auction') {
    const lots = fragments.filter((_, i) => e.owners?.[i] === crew);
    const target = values.map((v) => Math.max(0, v * 2 - 3));
    return {
      prefix: prefix + lots.join('\n') + '\n',
      starter,
      goal: 'Double each reading, subtract three, then clamp at zero. Use your purchased helpers or write the missing steps. A correct list earns 70 plus 10 per owned helper.',
      score: (a) => (validList(a, 6, 100) ? (match(a, target) ? 70 + 10 * lots.length : 0) : null),
      solution: 'samples = [max(0, v*2-3) for v in readings]',
      reason: 'The order matters. Double before subtracting the offset.',
    };
  }
  const defence = kind === 'defence';
  return {
    demand: values,
    prefix,
    starter,
    goal:
      'Assign six integer power settings (0–8). Total at most ' +
      budget +
      '. ' +
      (defence
        ? 'Shield each of six shelters from the meteor shower. Each unit up to local demand earns 3 points. Fully covering a shelter earns 5 more.'
        : 'Design a water network. Gain 2 points per unit delivered up to demand, plus 12 per unit of minimum delivery. Lose 1 per unit of change between adjacent pumps.'),
    score: (a) => {
      if (!validList(a, 6, 8) || sum(a) > budget) return null;
      const met = a.map((v, i) => Math.min(v, values[i]));
      return defence
        ? 3 * sum(met) + 5 * met.filter((v, i) => v === values[i]).length
        : Math.max(0, 2 * sum(met) + 12 * Math.min(...met) - sum(a.slice(1).map((v, i) => Math.abs(v - a[i]))));
    },
    solution: 'samples = [budget // 6 for v in readings]',
    reason: defence
      ? 'Compare fully protecting smaller shelters with spreading the last units.'
      : 'Compare a steady supply against prioritising peak demand. Which design sacrifices less at the weakest pump?',
  };
}
// Both the projector and students use this allowlist. No open ballots, bids or
// private team records are derived from a spread of the underlying room.
export function contestView(e) {
  const { kind, stage, seed, closed, goal } = e;
  if (!goal) return {};
  const out = { seed, goal };
  if (kind === 'auction' && stage) Object.assign(out, { owners: e.owners, prices: e.prices });
  if (kind === 'court' && stage) out.arguments = e.arguments.map((a) => a.slice());
  if (closed) {
    out.table = e.table.map(({ crew, score, count }) => ({ crew, score, count }));
    if (kind === 'court') out.verdict = e.verdict;
    if (e.best) out.best = { crew: e.best.crew, values: e.best.values.slice() };
  }
  return out;
}
