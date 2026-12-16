import { dispatch } from './voyage-data.js';

// Each dispatch has its own incident. Numbers depend on the crew's chosen route.
// The browser checks the output of a Python function against independent cases.
export function emergency(w, route = 1, prior = 0) {
  const k = 3 + route + (prior === 2 ? 2 : 0);
  const [site, goal, inputs, solve, body, head = ''] = [
    [
      'Blackout',
      'Each pod supplies ' + k + ' cells. The beacon draws two cells. Return the balance, even if negative.',
      [0, 1, 2, 4],
      (x) => x * k - 2,
      'return x*' + k + ' - 2',
    ],
    [
      'Flooded canyon',
      'Gauge readings are text. Return the signed difference in cm above the ' + k + ' cm alert line.',
      [' 08', '10', '0', ' 3 '],
      (x) => +x - k,
      'return int(x) - ' + k,
    ],
    [
      'Supply gap',
      'One truck holds ' +
        k +
        ' food crates. Return the number of trucks needed, including the last partial load.',
      [0, k, k + 1, 21],
      (x) => Math.ceil(x / k),
      'return (x + ' + (k - 1) + ') // ' + k,
    ],
    [
      'Pump failure',
      'Return the hours until a flooded sump is empty. The backup pump removes up to ' +
        k +
        ' L every hour. Try a while loop.',
      [1, 0, k, 31],
      (x) => Math.ceil(x / k),
      'hours = 0\nwhile x > 0:\n    hours += 1\n    x -= ' + k + '\nreturn hours',
    ],
    [
      'Short rations',
      'The last crate is reserved. Return the sum of the earlier weights plus ' + k + ' kg of dried food.',
      [[4, 2], [1], [0, 3, 2, 8], [1, 1, 1]],
      (x) => x.slice(0, -1).reduce((a, b) => a + b, k),
      'return sum(x[:-1]) + ' + k,
    ],
    [
      'Dust in the radio',
      'A comma-separated file row lists solar currents in A. Skip blank fields and count values at least ' +
        k +
        '.',
      ['', '9,,2', k + ',1,10', ',8,9,8'],
      (x) => x.split(',').filter((a) => +a >= k).length,
      'return sum(1 for v in x.split(",") if v and int(v) >= ' + k + ')',
    ],
    [
      'Supply manifest',
      'Return the spare battery count plus ' + k + ' deliveries. A missing "cells" key means zero.',
      [{ cells: 3 }, {}, { water: 5 }, { cells: 0 }],
      (x) => (x.cells || 0) + k,
      'return x.get("cells", 0) + ' + k,
    ],
    [
      'Rising water',
      'Each pair is [rain, runoff] in L. Return the total in column 1 times ' + k + ' catchments. Try NumPy.',
      [
        [
          [4, 2],
          [1, 5],
        ],
        [[5, 0]],
        [
          [2, 1],
          [8, 9],
        ],
        [[4, 4]],
      ],
      (x) => x.reduce((n, r) => n + r[1], 0) * k,
      'return int(np.array(x)[:, 1].sum()) * ' + k,
      'import numpy as np\n',
    ],
    [
      'Solar overload',
      'Count the panel currents strictly above ' + k + ' A. Use a Boolean mask.',
      [[k, 1, 9], [0], [8, 12, k], [k]],
      (x) => x.filter((n) => n > k).length,
      'return int((np.array(x) > ' + k + ').sum())',
      'import numpy as np\n',
    ],
    [
      'Grid drift',
      'Each pair is [forecast, actual] kW. Return the absolute error across ' + k + ' identical arrays.',
      [
        [1, 3],
        [7, 7],
        [12, 3],
        [5, 7],
      ],
      (x) => Math.abs(x[0] - x[1]) * k,
      'return abs(x[0] - x[1]) * ' + k,
    ],
    [
      'Convoy delay',
      'Fuel burns at ' + k + ' L per hour. Given [start, end] in hours since dawn, return fuel used.',
      [
        [1, 5],
        [3, 3],
        [0, 3],
        [6, 9],
      ],
      (x) => (x[1] - x[0]) * k,
      'return (x[1] - x[0]) * ' + k,
    ],
    [
      'Two haulers',
      'Both names point to the same tank. Fill via spare with ' + k + ' L and return main.litres.',
      [0, 3, 7, 11],
      (x) => x + k,
      'main = Tank(x)\nspare = main\nspare.litres += ' + k + '\nreturn main.litres',
      'class Tank:\n    def __init__(self, x):\n        self.litres = x\n\n',
    ],
    [
      'Storm surge',
      'Start with an empty drain. Add each inflow then pump up to ' + k + ' L. Return final water volume.',
      [[1, 15, 0], [8, 12], [0], [9, 0, 3, 20]],
      (x) => x.reduce((v, n) => Math.max(0, v + n - k), 0),
      'v = 0\nfor n in x:\n    v = max(0, v + n - ' + k + ')\nreturn v',
    ],
    [
      'Launch interlock',
      'Return how many power readings are safe before the first below ' +
        k +
        '. Count all if none fall below it.',
      [[8, k, 0], [1, 8], [9, 10], []],
      (x) => (x.findIndex((n) => n < k) < 0 ? x.length : x.findIndex((n) => n < k)),
      'for i, n in enumerate(x):\n    if n < ' + k + ':\n        return i\nreturn len(x)',
    ],
  ][w - 1];
  const prefix = head + 'def solve(x):\n    ';
  return {
    site,
    goal,
    inputs,
    answer: inputs.map(solve),
    starter: prefix + 'return 0',
    solution: prefix + body.replaceAll('\n', '\n    '),
    runner: '\nsamples = [solve(x) for x in ' + JSON.stringify(inputs) + ']\nprint(samples)',
    chapter: dispatch(w, prior),
  };
}
export function ending(data) {
  const completed = Array.from({ length: 14 }, (_, i) => data['odyssey-' + (i + 1)]).filter((r) => r?.solved);
  const n = completed.filter((r) => r.route === 1).length;
  return {
    count: completed.length,
    first: n,
    final:
      completed.length !== 14
        ? ''
        : n >= 10
        ? 'Keepers of Gale · The supply route becomes a permanent home under the crater rim.'
        : n <= 4
        ? 'Beyond the ridge · Your scouts map a new route and lead the next expedition.'
        : 'Two horizons · Half the crew builds a station while the return ship carries its discoveries home.',
  };
}
export function growth(data, w) {
  let wins = 0;
  for (let i = 1; i < w; i++) if (data['fauna-' + i]?.solved) wins++;
  return Math.min(3, Math.floor((wins + 2) / 4));
}
