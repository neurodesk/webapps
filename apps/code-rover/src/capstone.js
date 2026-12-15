// Only the checked numbers cross a week boundary. Earlier drafts, including
// imported ones, never become executable input to a later stage.
export const stages = [
  [
    'Read the satellite feed',
    'Extract the light column from CSV telemetry in time order. Return a list of integers. The first row is a header.',
    'read_light(csv)',
    'Split into lines, skip the header and convert the second field.',
    'return [int(row.split(",")[1]) for row in csv.splitlines()[1:]]',
  ],
  [
    'Isolate a faulty sensor',
    'A NumPy vector holds readings. Return a vector of readings from 0 through 100 inclusive. Keep duplicates and order.',
    'clean(a)',
    'Combine parenthesised comparisons with &. Use the result as an index.',
    'return a[(a >= 0) & (a <= 100)]',
  ],
  [
    'Build the solar array',
    'Return the whole kWh collected. Each reading contributes its percentage of the panel rating for one hour. Round the total down once.',
    'harvest(light, rating)',
    'Sum the percentages before dividing by 100.',
    'return sum(light) * rating // 100',
  ],
  [
    'Keep the crew breathing',
    'The habitat starts with 20 oxygen units. Every kWh adds two. Return the number of whole hours the tank lasts at the supplied hourly draw.',
    'hours(energy, draw)',
    'Divide the total supply by units used per hour.',
    'return (20 + 2 * energy) // draw',
  ],
  [
    'Deploy the rover fleet',
    'Give each Rover its own air supply in hours. travel(cost) subtracts the cost without going below zero and returns the new supply.',
    'Rover',
    'Keep hours on self. A second instance must remain independent.',
    'class Rover:\n    def __init__(self, hours):\n        self.air = hours\n    def travel(self, cost):\n        self.air = max(0, self.air - cost)\n        return self.air',
  ],
  [
    'Weather the dust storms',
    'Each seeded storm trial adds a delay in hours. Return how many trials leave enough time for the better supplied rover to make a 7-hour return trip.',
    'survival(fleet, delays)',
    'Each trial starts fresh. Compare the larger reserve against 7 plus the delay.',
    'return sum(max(fleet) >= 7 + d for d in delays)',
  ],
  [
    'Launch the rescue',
    'Choose the fastest safe route. Return its zero-based index, or −1 to shelter. A route must fit the air supply. Below 75% simulated survival only covered routes are safe. Ties favour the first.',
    'rescue(hours, wins, trials, routes)',
    'Each route is (hours, covered). Compare 4 × wins with 3 × trials. Keep the index of the fastest valid route.',
    'best = -1\nfor i, (cost, covered) in enumerate(routes):\n    if cost <= hours and (covered or 4*wins >= 3*trials):\n        if best == -1 or cost < routes[best][0]:\n            best = i\nreturn best',
  ],
];
export const routes = [
  [9, 1],
  [6, 0],
  [8, 1],
  [12, 0],
];
export const routeNames = ['Crater tunnel', 'Open plain', 'Lava tube', 'Ridge'];
export const readings = [75, 0, 125, 50, -1, 100, 65, 80];
const csv = (a) => ['hour,light', ...a.map((n, i) => i + ',' + n)].join('\n');
const clean = (a) => a.filter((n) => n >= 0 && n <= 100);
export function delays(seed) {
  return Array.from({ length: 40 }, () => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return seed >>> 28;
  });
}
const sum = (a) => a.reduce((s, x) => s + x, 0);
const match = (a, b) => Array.isArray(a) && a.length === b.length && b.every((v, i) => a[i] === v);
export function chain(data) {
  const panels = data['base-10']?.route ?? 1;
  const rating = [3, 9, 12][panels];
  const trials = delays(data['base-13']?.scenario || 42);
  const outputs = [],
    own = [];
  function link(reference) {
    const saved = data['base-' + (8 + outputs.length)]?.samples;
    const valid = match(saved, reference);
    own.push(valid);
    const row = valid ? saved : reference;
    outputs.push(row);
    return row;
  }
  const raw = link(readings);
  const filtered = link(clean(raw));
  const [power] = link([Math.floor((sum(filtered) * rating) / 100)]);
  const [hours] = link([Math.floor((20 + 2 * power) / 4)]);
  const fleet = link([Math.max(0, hours - 3), Math.max(0, hours - 5)]);
  const air = Math.max(...fleet);
  const [wins] = link([trials.filter((t) => air >= t + 7).length]);
  const route = routes.reduce(
    (best, [cost, covered], i) =>
      cost <= air && (covered || wins * 4 >= trials.length * 3) && (best < 0 || cost < routes[best][0])
        ? i
        : best,
    -1,
  );
  link([route]);
  return { rating, trials, outputs, own, air, route };
}

export function projectTask(data, week) {
  const model = chain(data);
  const i = week - 8,
    { outputs: o, rating, trials, air } = model;
  const [name, prompt, fn, hint, body] = stages[i];
  const prefix = week === 9 ? 'import numpy as np\n' : '';
  const shell =
    week === 12
      ? 'class Rover:\n    def __init__(self, hours):\n        pass\n    def travel(self, cost):\n        pass'
      : 'def ' + fn + ':\n    pass';
  const solution =
    prefix +
    (week === 12
      ? body
      : shell.replace(
          '    pass',
          body
            .split('\n')
            .map((s) => '    ' + s)
            .join('\n'),
        ));
  const literal = JSON.stringify;
  const calls = [
    'read_light(' + literal(csv(readings)) + ')',
    'clean(np.array(' + literal(o[0]) + '))',
    '[harvest(' + literal(o[1]) + ', ' + rating + ')]',
    '[hours(' + o[2][0] + ', 4)]',
    '[Rover(' + o[3][0] + ').travel(n) for n in (3, 5)]',
    '[survival(' + literal(o[4]) + ', ' + literal(trials) + ')]',
    '[rescue(' + air + ', ' + o[5][0] + ', 40, ' + literal(routes) + ')]',
  ];
  const tests = [
    'type(samples) is list and all(type(v) is int for v in samples) and list(read_light("hour,light\\n0,-5\\n1,80\\n")) == [-5,80] and list(read_light("hour,light")) == []',
    'isinstance(clean(np.array([0])), np.ndarray) and np.array_equal(clean(np.array([0,101,4,-1,100,4])), [0,4,100,4])',
    'harvest([25,25,50], 3)==3 and harvest([50], 3)==1',
    'hours(0,3)==6 and hours(12,5)==8',
    '(lambda a,b: [a.travel(2),a.travel(1),b.travel(1),a.travel(9)] == [3,2,4,0])(Rover(5),Rover(5))',
    'survival([3,9],[2,3,0])==2 and survival([6,4],[0])==0',
    'rescue(9,3,4,[(8,1),(4,0),(4,1)])==1 and rescue(7,2,4,[(2,0),(6,1)])==1 and rescue(2,1,1,[(3,1)])==-1',
  ];
  const suffix = '\nsamples = ' + calls[i] + '\nprint(samples)';
  return {
    name,
    prompt,
    hint,
    starter: prefix + shell,
    solution,
    suffix,
    test: tests[i],
    model,
    correct: (a) => match(a, o[i]),
  };
}
