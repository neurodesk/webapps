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
