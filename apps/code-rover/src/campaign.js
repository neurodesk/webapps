import {tournament,contestView,contests} from './contests.js';
import { diagnostic } from './voyage-data.js';

export const campaigns = [
  ['diagnose', 'Pre-lecture check'],
  ['demo', 'Code along'],
  ['relay', 'Mission Relay'],
  ['breakCode', 'Break My Code'],
  ['olympics', 'Rover Olympics'],
  ...contests,
  ['market', 'Code Trading'],
];
export const titleOf = (kind) => campaigns.find(([k]) => k === kind)?.[1];
export const squads = ['Sensors', 'Modelling', 'Flight control'];
export const relayStations = [
  'Solar array',
  'Radio mast',
  'Guidance',
  'Airlock',
  'Water',
  'Navigation',
  'Weather',
  'Imaging',
  'Signals',
  'Fuel',
  'Trajectory',
  'Robotics',
  'Launcher',
  'Liftoff',
];
export function relayTask(e) {
  const { stage, seed, week } = e;
  const values =
    e.input || Array.from({ length: 6 }, (_, i) => (i === seed % 4 ? 0 : 3 + ((seed + week + 5 * i) % 11)));
  // Keep the first relay arithmetic-only. Later weeks reuse the previous team's
  // actual readings in increasingly specialised operations, including the finale.
  const online = relayStations.filter((_, i) => i < 13 && (e.completed || 0) & (1 << i)).length;
  const limit = week === 14 ? 15 + online : 6 + (week % 5);
  const gains = [2, 3, 2, 3, 4, 3, 2, 4, 3, 2, 3, 4, 2, 4];
  const gain = gains[week - 1],
    loss = 1 + (week % 3);
  const transforms = [
    ['Multiply by gain and subtract loss.', 'v * gain - loss', (v) => v * gain - loss],
    ['Convert minutes to seconds. Subtract loss seconds.', 'v * 60 - loss', (v) => v * 60 - loss],
    ['Find the number of whole panels. Each uses gain units of area.', 'v // gain', (v) => Math.floor(v / gain)],
    ['Double a reading if it is below 7. Otherwise keep it.', '2*v if v < 7 else v', (v) => (v < 7 ? 2 * v : v)],
    [
      'For each prefix, sum its readings, including the current one.',
      'sum(values[:i+1])',
      (_, i) => values.slice(0, i + 1).reduce((a, b) => a + b, 0),
    ],
    [
      'Calibrate each reading by subtracting loss. Do not subtract it from the total.',
      'v - loss',
      (v) => v - loss,
    ],
    [
      'For each reading, count its occurrences in the complete list.',
      'values.count(v)',
      (v) => values.filter((x) => x === v).length,
    ],
    ['Scale each element of the vector by gain.', 'v * gain', (v) => v * gain],
    [
      'Apply a threshold. Keep readings at least 8 and zero the rest.',
      'v if v >= 8 else 0',
      (v) => (v >= 8 ? v : 0),
    ],
    [
      'Compute the absolute percentage error against 10 in whole percent.',
      'abs(v - 10) * 10',
      (v) => Math.abs(v - 10) * 10,
    ],
    [
      'Find the change from the previous reading. Start at zero before the first reading.',
      'v - (values[i-1] if i else 0)',
      (v, i) => v - (values[i - 1] || 0),
    ],
    ['Your sensor objects have a shared gain. Add gain to every reading.', 'v + gain', (v) => v + gain],
    [
      'Run a trial for each reading. Reward a reading above 6 with its square, otherwise zero.',
      'v**2 if v > 6 else 0',
      (v) => (v > 6 ? v * v : 0),
    ],
    [
      'Calculate cumulative impulse through each burn. Add gain times the current reading minus loss to the running total.',
      'sum(x*gain-loss for x in values[:i+1])',
      (_, i) => values.slice(0, i + 1).reduce((a, x) => a + x * gain - loss, 0),
    ],
  ];
  const [operation, expression, transform] = transforms[week - 1];
  const goals = [
    'Recover the six sensor readings. Keep valid readings. Replace each zero with any whole number from 5 to 8.',
    'Use the readings from Sensors. ' + operation,
    week === 14
      ? 'Apply the launch limit. For each cumulative reading return its remainder after division by limit. Each station powered in earlier weeks adds one unit of capacity.'
      : 'Direct each incoming pulse to the engines. Clip it into the range 0 to limit, inclusive. Preserve in-range values.',
  ];
  const prefix =
    'values = ' + JSON.stringify(values) + '\nlimit = ' + limit + '\ngain = ' + gain + '\nloss = ' + loss + '\n';
  const solution = [
    'samples = [v or 6 for v in values]',
    'samples = [' + expression + ' for i,v in enumerate(values)]',
    week === 14 ? 'samples = [v % limit for v in values]' : 'samples = [max(0,min(v, limit)) for v in values]',
  ][stage];
  const target = values.map((v, i) =>
    stage === 0
      ? v || 6
      : stage === 1
      ? transform(v, i)
      : week === 14
      ? v % limit
      : Math.max(0, Math.min(v, limit)),
  );
  const accepts = (a) =>
    Array.isArray(a) &&
    a.length === 6 &&
    a.every((v, i) => Number.isInteger(v) && (stage === 0 && !values[i] ? v >= 5 && v <= 8 : v === target[i]));
  return {
    prefix,
    goal: goals[stage],
    starter:
      week === 1
        ? '# Edit these six values\nsamples = ' + JSON.stringify(values)
        : week === 12 && stage === 1
        ? 'class Sensor:\n    def __init__(self, value):\n        self.value = value\n    def read(self):\n        return self.value\n\nsamples = [Sensor(v).read() for v in values]'
        : (week === 8 || week === 9) && stage === 1
        ? 'import numpy as np\na = np.array(values)\nsamples = a.tolist()'
        : 'samples = []\nfor i, v in enumerate(values):\n    samples.append(v)',
    solution,
    accepts,
    target,
  };
}

export function faulty({ seed, week }) {
  const n = 5 + (seed % 17);
  const tests = [
    [
      'Charge one credit per started block of ' + n + ' units. Zero needs no credits.',
      '(x + ' + (n - 2) + ') // ' + n,
      (x) => Math.ceil(x / n),
      (x) => Math.floor((x + n - 2) / n),
    ],
    [
      'Flag with 1 exactly when the reading is at least ' + n + '. Otherwise return 0.',
      'int(x > ' + n + ')',
      (x) => +(x >= n),
      (x) => +(x > n),
    ],
    [
      'Limit output to ' + n + ' even at overload.',
      'x if x <= ' + n + ' else ' + (n - 1),
      (x) => Math.min(n, x),
      (x) => (x <= n ? x : n - 1),
    ],
    [
      'Every ' + n + 'th day is a maintenance day, including day 0. Return 1 on maintenance days, else 0.',
      'int(x > 0 and x % ' + n + ' == 0)',
      (x) => +(x % n === 0),
      (x) => +(x > 0 && x % n === 0),
    ],
    ['Use the distance from ' + n + ' in either direction.', 'x - ' + n, (x) => Math.abs(x - n), (x) => x - n],
  ];
  const [goal, expr, correct, wrong] = tests[(seed + week) % tests.length];
  const ok = (x, y) => Number.isInteger(x) && x >= 0 && x <= 60 && correct(x) === y && wrong(x) !== y;
  const example = Array.from({ length: 61 }, (_, i) => i).find((x) => ok(x, correct(x)));
  return { code: 'def measure(x):\n    return ' + expr, goal, correct, wrong, ok, example };
}
export const disciplinesOfPlay = ['Accuracy', 'Efficiency', 'Reliability', 'Creativity'];
export function olympics(e) {
  const target = 24 + ((e.seed + e.week) % 17);
  const prefix = 'goal = ' + target + '\n';
  const goal =
    'Land near ' +
    target +
    ' m in eight seconds. Set samples to eight whole speeds from 1 to 7 m/s. Accuracy rewards distance, efficiency penalises squared speed, reliability tests each one-second engine outage and creativity rewards distinct speeds. All four penalise missing the target.';
  function scores(a) {
    if (!Array.isArray(a) || a.length !== 8 || !a.every((v) => Number.isInteger(v) && v >= 1 && v <= 7))
      return null;
    const distance = a.reduce((s, v) => s + v, 0);
    const miss = 10 * Math.abs(distance - target);
    const penalty = a.reduce((s, v) => s + v * v, 0);
    const maxLoss = Math.max(...a.map((v) => Math.abs(distance - v - target)));
    return [100 - miss, 300 - penalty - miss, 200 - 10 * maxLoss - miss, 20 * new Set(a).size - miss];
  }
  return {
    prefix,
    goal,
    scores,
    starter: 'samples = [3] * 8',
    solution: 'samples = [goal // 8 + int(i < goal % 8) for i in range(8)]',
  };
}

export const diagnosticSet = (e) => [0, 1, 2].map((i) => diagnostic(e.week, (e.seed + i) % 3));
export function codeTrade(n, expr) {
  return 'def tool_' + n + '(x):\n    return ' + expr;
}
export const usableDemo = (code) =>
  typeof code === 'string' &&
  code.length <= 3200 &&
  code.trim().length > 0 &&
  !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(code.replace(/[\n\t]/g, ''));

// Explicit allowlist shared by the student feed and the one-way projector.
export function screenCampaign(e) {
  const { id, kind, week, stage, closed, participants, entries } = e;
  const out = { id, kind, week, stage, closed, participants, entries };
  if(tournament(kind))return {...out,...contestView(e)};
  if (kind === 'demo') return { ...out, code: e.code, version: e.version };
  if (kind === 'market') return { ...out, full: e.full, tools: e.tools.map(({ n, expr }) => ({ n, expr })) };
  if (kind === 'diagnose') {
    const cards = e.cards.map(({ code, options }) => ({ code, options }));
    return {
      ...out,
      cards,
      ...(closed && e.summary
        ? { summary: e.summary.map(({ answer, why }) => ({ answer, why })), advice: e.advice }
        : {}),
    };
  }
  out.seed = e.seed;
  if (kind === 'relay')
    return { ...out, input: e.input, completed: e.completed, remaining: e.remaining, handoff: e.handoff };
  if (closed && e.winners) out.winners = e.winners.map(({ name, score }) => ({ name, score }));
  return out;
}
