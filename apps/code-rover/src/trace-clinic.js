import { requires } from './mission-control.js';
import { topic, today } from './study-bank.js';
import { weakest } from './recall.js';
import { notebookQueue, drill } from './learning-data.js';
// Each row provides the executable model, the three hand-trace checkpoints,
// and a diagnostic for one common wrong calculation. No student code here.
export function traceProblem(w, seed) {
  const x = (w === 4 ? 1 : 5) + (seed % (w === 4 ? 7 : 47)),
    y = 2 + (Math.floor(seed / 47) % 4);
  const rate = x + 2,
    delta = (10 * y) / x;
  const rounded = delta % 1 === 0.5 ? Math.round(delta / 2) * 2 : Math.round(delta);
  const z = x + y;
  const rows = [
    [
      'a = x\nb = a * y\nresult = b + 2',
      [x, x * y, x * y + 2],
      x * (y + 2),
      'Add two once after multiplying x batches by y.',
      'units',
      'packing two spare bolts',
    ],
    [
      'a = str(x) + str(y)\nb = int(a)\nresult = b + 1',
      [10 * x + y, 10 * x + y, 10 * x + y + 1],
      z + 1,
      'Join the two strings first, then convert the joined digits to an integer.',
      'label number',
      'numbering a new cargo label',
    ],
    [
      'def boost(a):\n    return a + y\na = x\nb = boost(a)\nresult = a + b',
      [x, z, x + z],
      2 * z,
      'The function returns a new value. The caller still holds the original a.',
      'total charge',
      'combining an original and a boosted pack',
    ],
    [
      'a = x\nb = a - y\nif b >= 0:\n    result = b + 1\nelse:\n    result = 0',
      [x, x - y, Math.max(0, x - y + 1)],
      x - y,
      'Check the boundary before choosing the branch. Zero satisfies >= 0.',
      'spares',
      'checking whether a service kit can be released',
    ],
    [
      'cells = [x, y]\nspare = cells\na = cells[0]\nspare[0] += y\nb = cells[0]\nresult = b - a',
      [x, z, y],
      0,
      'Both names refer to the same list. The old number in a stays fixed.',
      'change',
      'updating a shared parts inventory',
    ],
    [
      'a = x\nb = 0\nfor i in range(y):\n    b += a + i\nresult = b - a',
      [x, x * y + (y * (y - 1)) / 2, x * (y - 1) + (y * (y - 1)) / 2],
      x * y + (y * (y + 1)) / 2,
      'The last value from range(y) is y − 1. Add the y terms once each.',
      'distance',
      'adding increasing trial distances and dropping the first',
    ],
    [
      'store = {"red": x}\na = store.get("blue", y)\nstore["red"] += a\nb = store["red"]\nresult = b + a',
      [y, z, z + y],
      x,
      'A missing key returns the fallback value. It does not use zero automatically.',
      'stock',
      'using reserve stock when the second bin is missing',
    ],
    [
      'import numpy as np\nm = np.array([[x, y], [1, x]])\na = int(m[0, 1])\nb = int(m[:, 1].sum())\nresult = b - a',
      [y, z, x],
      x + 1 - y,
      'The colon keeps both rows. The 1 selects the second column, not the first.',
      'load',
      'reading one sensor column across two trials',
    ],
    [
      'import numpy as np\nv = np.array([x, y, x + 1])\na = int(v[0])\nb = int(v[v >= a].sum())\nresult = b - a',
      [x, 2 * x + 1 + (y === x ? y : 0), x + 1 + (y === x ? y : 0)],
      1,
      'A mask with >= includes the threshold itself and each duplicate.',
      'reading',
      'selecting readings at or above the baseline',
    ],
    [
      'a = 10 * x\nb = a - y\nresult = round(100 * abs(b - a) / a)',
      [10 * x, 10 * x - y, rounded],
      -rounded,
      'Use the absolute difference and divide by the model a. Round only at the end.',
      'percentage error',
      'comparing a meter reading with its model',
    ],
    [
      'a = x\nb = a + (x + 2) * y\nresult = (b - a) // y',
      [x, x + rate * y, rate],
      Math.floor((x + rate * y) / y),
      'Divide change in position by elapsed time. Here the quotient is exact.',
      'speed',
      'finding the speed from two positions rather than the origin',
    ],
    [
      'class Cart:\n    def __init__(self, n):\n        self.fuel = n\nleft = Cart(x)\nright = Cart(y)\na = left.fuel\nleft.fuel += y\nb = right.fuel\nresult = left.fuel + b',
      [x, y, x + 2 * y],
      2 * z,
      'Two constructors make two instances. Only the left cart received extra fuel.',
      'fuel',
      'auditing two independent carts',
    ],
    [
      'a = x\nb = max(0, a - (x + y))\nresult = b + y',
      [x, 0, y],
      0,
      'Limit the tank to zero before the next delivery. A deficit is not stored.',
      'water',
      'refilling an emptied tank',
    ],
    [
      'a = x\nb = 0\nfor n in [x, x+1, y-1, x]:\n    if n < y:\n        break\n    b += n\nresult = b - a',
      [x, 2 * x + 1, x + 1],
      2 * x + 1,
      'The first low reading stops the loop. Later recovery is never added.',
      'reserve',
      'checking a safety cutoff before restart',
    ],
  ];
  const [body, values, trap, why, unit, application] = rows[w - 1];
  const header = 'x = ' + x + '\ny = ' + y + '\n';
  const brief = [
    'Pack x batches of y units. Add two spares.',
    'Join the digits of x then y, convert to an integer and add one.',
    'Write a function adding y to x. Combine the return value and the original x.',
    'Subtract y from x. Add one if that difference is nonnegative, otherwise return zero.',
    'Alias the list [x,y]. Increase its first item by y through the alias. Find the change to the original first item.',
    'Add x+i for i from 0 to y−1 inclusive. Drop the first term from the total.',
    'Add the missing blue count to the red stock x, then add the same blue count once more. Use y as the default.',
    'Use NumPy to total the second column of [[x,y],[1,x]], then subtract its first entry.',
    'Use NumPy to sum readings at least x in [x,y,x+1]. Subtract x once.',
    'Model 10x, reading 10x−y. Find the absolute percentage error relative to the model, rounded with Python round.',
    'Two positions are x and x + (x + 2)y metres, y seconds apart. Compute average speed.',
    'Construct two carts with fuel x and y. Add y to the left cart only. Report total fuel.',
    'Start with x litres. Drain x+y without going below zero, then add y litres.',
    'Sum [x,x+1,y−1,x] until the first reading below y. Subtract the starting x.',
  ][w - 1];
  return { brief, x, y, body, code: header + body, values, trap, why, unit, application, header, w, seed };
}
export function replay(q, answers) {
  const at = q.values.findIndex((v, i) => answers[i] !== v);
  const hit = at === 2 && q.trap !== q.values[2] && answers[2] === q.trap;
  return {
    at,
    hit,
    text:
      at < 0
        ? 'All three checkpoints match.'
        : 'First difference at ' +
          ['a', 'b', 'result'][at] +
          '. You wrote ' +
          answers[at] +
          ' and Python gives ' +
          q.values[at] +
          '. ' +
          (hit ? 'Your result also fits a common shortcut. Check this step. ' : '') +
          q.why,
  };
}
export function scoringProgram(w, seed, source) {
  // Execute only on a deliberate click in a disposable notebook worker.
  const probes = [seed, seed + 149, seed + 311].map((s) => {
    const q = traceProblem(w, s);
    return [q.x, q.y, q.values[2]];
  });
  return (
    (w === 8 || w === 9 ? 'import numpy as np\n' : '') +
    'source = ' +
    JSON.stringify(source) +
    '\n' +
    'try:\n    program = compile(source, "<practice>", "exec")\nexcept SyntaxError as error:\n    print(error)\n    samples = [0,0]\nelse:\n    correct = True\n    for _x, _y, _expected in ' +
    JSON.stringify(probes) +
    ':\n        env = dict(x=_x, y=_y)\n        try:\n            exec(program, env)\n            correct = correct and bool(env.get("result") == _expected)\n        except Exception as error:\n            print(type(error).__name__, str(error)[:150])\n            correct = False\n    samples = [1, int(correct)]'
  );
}
export const marks = (p) => p[2] + p[3] + p[4] + 2 * p[5];
export function rescuePlan(data, w, day = today()) {
  const pool = weakest(data, w, 14, day, w).map((r) => r.w);
  const ranked = pool.sort(
    (a, b) => Number(!!data['lens-' + b]?.mistake) - Number(!!data['lens-' + a]?.mistake),
  );
  const [a, b = a, c = b] = ranked;
  return [day, 0, a, requires[a - 1], b, a, c, b, a];
}
export function evidenceWeeks(data, w) {
  const weeks = Array.from({ length: 14 }, (_, i) => i + 1).filter((n) => data['lens-' + n]?.faults);
  return [...new Set([...weeks, ...notebookQueue(data).map((r) => r.week), w])];
}
export function mistakePages(data, w) {
  const r = data['lens-' + w],
    pages = [];
  if (r?.mistake) {
    const [s, j, v] = r.mistake,
      q = traceProblem(w, s);
    pages.push(
      [
        'text',
        'Review the first difference in ' +
          ['a', 'b', 'result'][j] +
          '. My prediction was ' +
          v +
          '. ' +
          q.why,
      ],
      ['code', q.code + '\nprint(a, b, result)'],
    );
  }
  for (const item of notebookQueue(data)
    .filter((r) => r.week === w)
    .slice(0, 3)) {
    const q = drill(item.index, w, item.count);
    pages.push(['text', item.label + ' · predict this example before running. ' + q.why], ['code', q.code]);
  }
  return pages;
}
export function lesson(w, seed, style) {
  const q = traceProblem(w, seed);
  return [
    q.values.map((v, i) => ['a', 'b', 'result'][i] + ' = ' + v).join('  →  '),
    w === 12
      ? 'The initial fuel is a = ' +
        q.x +
        '. After adding ' +
        q.y +
        ', left.fuel = ' +
        (q.x + q.y) +
        '. The right cart keeps b = ' +
        q.y +
        '. So left.fuel + b = ' +
        q.values[2] +
        '. ' +
        q.why
      : 'For x = ' +
        q.x +
        ' and y = ' +
        q.y +
        ', substitute a = ' +
        q.values[0] +
        ' and b = ' +
        q.values[1] +
        ' into ' +
        q.body
          .split('\n')
          .filter((line) => line.trim().startsWith('result ='))
          .map((v) => v.trim().slice(9))
          .join(' or ') +
        '. The result is ' +
        q.values[2] +
        '. ' +
        q.why,
    'Imagine ' + q.application + '. Track ' + q.unit + ' at each change. ' + q.why,
  ][style];
}
export function rescuePaper(data, w, seed, key) {
  const weeks = weakest(data, w, 3, today(), w).map((r) => r.w);
  return [
    'ENGG1001 · ' + (key ? 'Tutor key' : 'Practice paper') + ' · version ' + seed,
    'Unofficial practice. No grades are predicted.',
    ...weeks.flatMap((n, i) => {
      const q = traceProblem(n, seed + i * 17);
      return [
        'Week ' + n + ' · ' + topic(n),
        q.code,
        'Write the final values of a, b and result. For strings write the digits without quotes.',
        key ? q.values.join(' / ') + '\n' + q.why : 'a ______   b ______   result ______',
        q.brief,
        'Cover the model. Explain the rule and rewrite it for new x and y. Mark reasoning /2, structure /1, syntax /1 and correct output /2.',
        key ? q.body : '\n__________________________________\n'.repeat(2),
      ];
    }),
  ].join('\n\n');
}
