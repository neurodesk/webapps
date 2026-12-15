// Small, fictional models for computing practice. Each track has its own physical
// conversion, units and test data. A weekly flight module needs all four readings.
export const careers = [
  ['Mechanical', 'wheel test', 'turns', 'cm', 'A test wheel travels 12 cm per turn.', 12],
  ['Electrical', 'solar rack', 'panels', 'W', 'A panel supplies 8 W under test lighting.', 8],
  ['Civil', 'bridge deck', 'spans', 'm', 'A prefabricated span covers 7 m.', 7],
  ['Chemical', 'recovery plant', 'cycles', 'L', 'A recovery cycle yields 5 L of clean water.', 5],
  ['Biomedical', 'sensor lab', 'seconds', 'samples', 'A bench sensor records 9 samples each second.', 9],
];
export const systems = [
  'Beacon',
  'Altimeter',
  'Payload bay',
  'Battery bank',
  'Data vault',
  'Radio link',
  'Air filter',
  'Star tracker',
  'Hydroponics',
  'Inverter',
  'Rail link',
  'Rover dock',
  'Dust shield',
  'Flight computer',
];
export const isAcademy = (kind) => ['spaceport', 'disaster', 'makers'].includes(kind);
export function contract(w, d = 0, seed = 0) {
  const [title, site, count, units, fact, k] = careers[d];
  const a = 2 + ((seed + w + d) % 5);
  let inputs = [a, 0, a + 1, 2 * a],
    calc = (x) => x * k,
    body = 'return x * ' + k;
  let task = 'Convert x ' + count + ' to ' + units + '.';
  const extras = [];
  switch (w) {
    case 2:
      inputs = inputs.map((x) => ' 0' + x + ' ');
      calc = (x) => Number(x) * k;
      task = 'The count arrives as text with spaces. Convert to an integer and scale it.';
      body = 'return int(x) * ' + k;
      break;
    case 3:
      task = 'Given x ' + units + ', return how many complete groups of ' + k + ' fit. Ignore any remainder.';
      inputs = [k * a - 1, 0, k, k + 1];
      calc = (x) => Math.floor(x / k);
      body = 'return x // ' + k;
      break;
    case 4:
      task =
        'Start at x ' +
        units +
        '. Add ' +
        k +
        ' at a time until the total reaches ' +
        a * k +
        '. Return the number of additions.';
      inputs = [k - 1, 0, k * a, k * a + 1];
      calc = (x) => Math.max(0, Math.ceil((k * a - x) / k));
      body = 'n = 0\nwhile x < ' + a * k + ':\n    x += ' + k + '\n    n += 1\nreturn n';
      break;
    case 5:
      task =
        'Two counters share a log. Make a copy, discard the first warm-up count and convert the sum of the rest. Leave x intact.';
      inputs = [[a, 3, 2], [0], [1, 1], [3, 0, a, 1]];
      calc = (x) => x.slice(1).reduce((s, n) => s + n * k, 0);
      body = 'kept = x[1:]\nreturn sum(kept) * ' + k;
      break;
    case 6:
      task = 'Read a comma-separated counter log. Skip gaps and convert the total count to ' + units + '.';
      inputs = [a + ',,3', '0', '1,2,', ',4,'];
      calc = (x) => x.split(',').reduce((s, n) => s + Number(n) * k, 0);
      body =
        'total = 0\nfor item in x.split(","):\n    if item:\n        total += int(item)\nreturn total * ' + k;
      break;
    case 7:
      task =
        'Look up "main" in the counter dictionary and scale it. Fall back to "spare" only if main is missing. Default to zero.';
      inputs = [{ main: a, spare: 2 }, {}, { main: 0, spare: 1 }, { spare: 3 }];
      calc = (x) => (x.main ?? x.spare ?? 0) * k;
      body = 'return x.get("main", x.get("spare", 0)) * ' + k;
      break;
    case 8:
    case 9:
    case 10:
    case 11: {
      inputs = [
        [a, 3, 7],
        [0, 1, 2],
        [a + 2, a, 2],
        [4, 4, 4],
      ];
      extras.push('import numpy as np');
      const tasks = [
        [
          'Make a NumPy array of counts. Scale all of it and return the largest reading.',
          (x) => Math.max(...x) * k,
          'return int((v * ' + k + ').max())',
        ],
        [
          'Keep only counts at least ' + a + ' using a Boolean mask. Return the scaled sum.',
          (x) => x.filter((n) => n >= a).reduce((s, n) => s + n * k, 0),
          'return int(v[v >= ' + a + '].sum()) * ' + k,
        ],
        [
          'These are measured ' +
            units +
            ' for batches of 1, 2 and 3. Return the largest absolute difference from your linear model.',
          (x) => Math.max(...x.map((n, i) => Math.abs(n - (i + 1) * k))),
          'return int(np.max(np.abs(v - np.arange(1, 4) * ' + k + ')))',
        ],
        [
          'Find the median count of three runs. Convert it to ' + units + '.',
          (x) => [...x].sort((p, q) => p - q)[1] * k,
          'return int(np.median(v)) * ' + k,
        ],
      ];
      [task, calc, body] = tasks[w - 8];
      body = 'v = np.array(x)\n' + body;
      break;
    }
    case 12:
      task =
        'Build two independent Meter objects. Add x counts to the first and one to the second. Return the difference between their scaled readings.';
      calc = (x) => (x - 1) * k;
      body =
        'class Meter:\n    def __init__(self):\n        self.value = 0\n    def add(self, n):\n        self.value += n * ' +
        k +
        '\nfirst, second = Meter(), Meter()\nfirst.add(x)\nsecond.add(1)\nreturn first.value - second.value';
      break;
    case 13:
      task =
        'Simulate x shifts starting from 0. Each shift adds ' +
        k +
        ' units then loses half the running total rounded down. Return the balance.';
      calc = (x) => {
        let v = 0;
        while (x--) v = Math.ceil((v + k) / 2);
        return v;
      };
      body = 'v = 0\nfor _ in range(x):\n    v += ' + k + '\n    v -= v // 2\nreturn v';
      break;
    case 14:
      task =
        'Flight check. Convert the three counts, cap each at ' + a * k + ' ' + units + ' and return the total.';
      inputs = [
        [a, 1, a + 1],
        [0, 0, 0],
        [2, 1, 0],
        [a + 1, a + 2, a + 3],
      ];
      calc = (x) => x.reduce((s, n) => s + Math.min(a, n) * k, 0);
      body = 'return sum(min(n * ' + k + ', ' + a * k + ') for n in x)';
      break;
  }
  const header = [...extras, 'def solve(x):'].join('\n') + '\n    ';
  const answer = inputs.map(calc);
  return {
    title,
    site,
    goal: fact + ' ' + task,
    inputs,
    answer,
    starter: header + 'return 0',
    solution: header + body.replaceAll('\n', '\n    '),
    runner:
      '\n\n_cases = ' +
      JSON.stringify(inputs) +
      '\nsamples = [solve(x) for x in _cases]\nassert _cases == ' +
      JSON.stringify(inputs) +
      ', "Keep the input intact"\nprint(samples)',
  };
}
export function correct(readings, answer) {
  return (
    Array.isArray(readings) &&
    readings.length === answer.length &&
    answer.every((n, i) => Number.isSafeInteger(readings[i]) && readings[i] === n)
  );
}
// Flight contributions are capacities, never names or solutions. One strong
// design per module is sufficient even for the smallest tutorial.
export function capacity(values) {
  return 1 + (Math.abs(values.reduce((s, n) => s + n, 0)) % 9);
}
export function combineModules(records, skip) {
  const levels = systems.map(() => 0);
  for (const [id, r] of Object.entries(records))
    if (id !== String(skip)) r.modules?.forEach((n, i) => (levels[i] = Math.max(levels[i], n)));
  return levels;
}
export function validModules(a) {
  return Array.isArray(a) && a.length === 14 && a.every((n) => Number.isInteger(n) && n >= 0 && n <= 9);
}
export function flightPlan(levels) {
  const missing = levels.flatMap((n, i) => (n ? [] : [i + 1]));
  const total = levels.reduce((s, n) => s + n, 0);
  return { missing, total, range: missing.length ? 0 : total * 50 + levels[3] * 25 + levels[11] * 10 };
}
// Each shift consumes the previous shift's result. Partial recovery makes
// subsequent targets harder. Different crews get different tests.
export function incident(phase, crew, seed, damage) {
  const k = 2 + ((seed + crew) % 5);
  const need = 4 + damage;
  const inputs = [0, k, need, k + need];
  const tasks = [
    [
      'Dust front · restore power',
      'Each working array provides ' + k + ' units. The grid draws 3. Return the surplus, never below zero.',
      (x) => Math.max(0, x * k - 3),
      'max(0, x * ' + k + ' - 3)',
    ],
    [
      'Frozen pipes · pump water',
      'Power loss raises the pump target to ' +
        need +
        '. Starting with x litres, how many ' +
        k +
        ' L cycles will reach it?',
      (x) => Math.max(0, Math.ceil((need - x) / k)),
      'max(0, (' + (need + k - 1) + ' - x) // ' + k + ')',
    ],
    [
      'Greenhouse · ration stores',
      'Water loss reserves ' +
        need +
        ' crates. Split what remains into complete packs of ' +
        k +
        '. Return zero if there is a shortage.',
      (x) => Math.max(0, Math.floor((x - need) / k)),
      'max(0, (x - ' + need + ') // ' + k + ')',
    ],
  ];
  const [site, goal, calc, body] = tasks[phase];
  return {
    site,
    goal,
    inputs,
    answer: inputs.map(calc),
    starter: 'def solve(x):\n    return 0',
    solution: 'def solve(x):\n    return ' + body,
    runner: '\nsamples = [solve(x) for x in ' + JSON.stringify(inputs) + ']\nprint(samples)',
  };
}

// Only a small vocabulary of algebraic operations ever crosses the socket.
// The receiver renders a brief and constructs its own tests from this data.
export const operations = [
  'add',
  'subtract',
  'multiply by',
  'take the remainder after division by',
  'take the smaller of the current value and',
];
export function blueprint(raw) {
  const tuple = raw?.parts;
  if (!Array.isArray(tuple) || tuple.length !== 5 || !tuple.every(Number.isInteger)) return null;
  const [op, k, op2, j, n] = tuple;
  if (op < 0 || op > 4 || op2 < 0 || op2 > 4 || k < 2 || k > 9 || j < 2 || j > 9 || n < 1 || n > 20)
    return null;
  const transform = (v, i, a) => [v + a, v - a, v * a, ((v % a) + a) % a, Math.min(v, a)][i];
  const format = (v, i, a) =>
    i === 4 ? 'min(' + v + ', ' + a + ')' : '(' + v + ' ' + ['+', '-', '*', '%'][i] + ' ' + a + ')';
  const inputs = [n, 0, n + 2, n + 7];
  const answer = inputs.map((x) => transform(transform(x, op, k), op2, j));
  if (new Set(answer).size < 2) return null;
  return {
    parts: [...tuple],
    site: 'Community challenge',
    goal:
      'Start with x. First ' +
      operations[op] +
      ' ' +
      k +
      ', then ' +
      operations[op2] +
      ' ' +
      j +
      '. Return the result.',
    inputs,
    answer,
    starter: 'def solve(x):\n    return 0',
    solution: 'def solve(x):\n    return ' + format(format('x', op, k), op2, j),
    runner: '\nsamples = [solve(x) for x in ' + JSON.stringify(inputs) + ']\nprint(samples)',
  };
}
