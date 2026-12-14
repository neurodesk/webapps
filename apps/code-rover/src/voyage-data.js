// The same branching radio log drives private practice, class decisions and the projector.
import { traceCard } from './study-bank.js';

export const story = [
  [
    'First light',
    'Mina',
    'The lander is safe, but the return ship is dark. Pip finds two cargo pods. Which do we tow first?',
    'Rescue the batteries',
    'Save the beacon',
    'Sun dial',
  ],
  [
    'A voice in the dust',
    'Omar',
    'An old radio repeats a string of digits. How will we relay it across the canyon?',
    'Bury a cable',
    'Send a drone',
    'Copper headphones',
  ],
  [
    'Wings of glass',
    'Mina',
    'We can power only one array until sunrise. Where should we put the panels?',
    'Shelter in the crater',
    'Climb the ridge',
    'Prism visor',
  ],
  [
    'Night shift',
    'Pip',
    'The wheels keep turning after sunset. How do we keep watch over the charger?',
    'Wake every hour',
    'Listen for a chime',
    'Night lamp',
  ],
  [
    'Two names, one map',
    'Omar',
    'Two rovers have edited the same map. How will the next crew record the trail?',
    'Copy each map',
    'Share a master map',
    'Trail flag',
  ],
  [
    'Echoes',
    'Mina',
    'The receiver recovered half a weather report. Which channel should we clean first?',
    'North station',
    'Orbiter',
    'Dish antenna',
  ],
  [
    'The missing call sign',
    'Pip',
    'A new call sign is missing from the log. Choose a search party.',
    'Send the crawler',
    'Launch a kite',
    'Compass',
  ],
  [
    'A grid of blue',
    'Omar',
    'We found ice below a field of blue pixels. Which way do we survey it?',
    'Scan the rows',
    'Follow the columns',
    'Ice skates',
  ],
  [
    'Red line',
    'Mina',
    'A valley sensor is right on the heat limit. How should we protect the fleet?',
    'Find shade',
    'Travel at dawn',
    'Thermal cloak',
  ],
  [
    'The wandering wheel',
    'Pip',
    'My odometer disagrees with the map. Pick a reference for the return journey.',
    'Calibrate on a ramp',
    'Measure a circuit',
    'Spare wheel',
  ],
  [
    'Against the clock',
    'Omar',
    'An opening in the clouds will last minutes. How should we move the supplies?',
    'One long convoy',
    'Short relay trips',
    'Speedometer',
  ],
  [
    'Twins',
    'Mina',
    'Two haulers have the same fuel readout. Which machine will lead us to the launch site?',
    'The original',
    'The prototype',
    'Twin thrusters',
  ],
  [
    'The last weather window',
    'Pip',
    'Our trial runs disagree about tomorrow’s dust storm. Pick a route to the return ship.',
    'Cross the plain',
    'Skirt the rim',
    'Storm goggles',
  ],
  [
    'The blue planet',
    'Crew',
    'The return ship is ready for its final checks. What should we bring home?',
    'The colony archive',
    'The field instruments',
    'Earth pin',
  ],
];

export const operations = [
  ['council', 'Crew decision'],
  ['assembly', 'Build a rover'],
  ['duel', 'Algorithm showdown'],
  ['probe', 'Concept check'],
  ['again', 'Follow-up check'],
  ['later', 'Delayed check'],
  ['return', 'Return to Earth'],
];
export const titleFor = (id) => operations.find(([key]) => key === id)?.[1] || 'Student challenge';
export const validWeek = (w) => Number.isInteger(w) && w > 0 && w <= 14;
export const storyRoute = (routes, w) => routes?.[w - 2] || 0;
export function dispatch(w, prior) {
  const [title, speaker, question, a, b, reward] = story[w - 1];
  const echo =
    prior && w > 1
      ? 'Previous dispatch · ' +
        story[w - 2][prior + 2] +
        '. ' +
        (prior === 1 ? 'The supply pod adds two energy cells.' : 'The scout reveals a shortcut worth four cells.')
      : 'The expedition leaves Gale Crater with its standard supplies.';
  return { title, speaker, question, choices: [a, b], reward, echo };
}
export function signalCard(week, route = 0) {
  const version = 1 + ((week * 7 + route * 2) % 20);
  return traceCard(week, version);
}
export const systems = ['Energy', 'Drive', 'Navigation', 'Radio'];
export function component(week, route, part) {
  const n = week + 2 + route * 2;
  const rows = [
    [
      'Recover two cells from each pack and add one spare.',
      'packs = ' + n,
      'packs + 1',
      '2 * packs + 1',
      2 * n + 1,
    ],
    [
      'Report the cumulative wheel positions after each move.',
      'moves = [2, ' + n + ', 1]',
      'moves',
      '[sum(moves[:i+1]) for i in range(len(moves))]',
      [2, n + 2, n + 3],
    ],
    [
      'Choose the shortest positive detour. Zero marks a closed track.',
      'paths = [0, ' + n + ', ' + (n + 3) + ']',
      'min(paths)',
      'min(p for p in paths if p > 0)',
      n,
    ],
    [
      'Encode each of the three readings as its remainder after division by 4.',
      'data = [' + n + ', 8, 13]',
      'data',
      '[v % 4 for v in data]',
      [n % 4, 0, 1],
    ],
  ];
  const [goal, pre, bad, good, expected] = rows[part];
  const arr = Array.isArray(expected);
  const program = (s) => pre + '\nsamples = ' + (arr ? s : '[' + s + ']');
  return {
    title: systems[part],
    goal,
    starter: program(bad),
    solution: program(good),
    expected: arr ? expected : [expected],
  };
}
export function same(a, b) {
  return (
    Array.isArray(a) && a.length === b.length && a.every((v, i) => Number.isFinite(v) && Math.abs(v - b[i]) < 1e-7)
  );
}
// An uploaded policy is just four thresholds. Python and arbitrary code never reach the service.
export const showdown = {
  title: 'The last downlink',
  goal: 'Transmit the most science in 12 slots. Only six transmissions fit in each stream. Return four minimum values (0–10) for slots 1–3, 4–6, 7–9 and 10–12. A reading at least as valuable as its threshold is sent immediately while capacity remains. Three fresh streams decide the winner.',
  starter: 'def threshold(block):\n    return 1\n\nsamples = [threshold(i) for i in range(4)]',
  solution: 'def threshold(block):\n    return max(2, 7 - block)\n\nsamples = [threshold(i) for i in range(4)]',
};
export function evaluatePolicy(policy, seed) {
  if (
    !Array.isArray(policy) ||
    policy.length !== 4 ||
    !policy.every((v) => Number.isInteger(v) && v >= 0 && v <= 10)
  )
    return null;
  let x = seed >>> 0,
    score = 0;
  const trail = [];
  const waves = Array.from({ length: 3 }, () => {
    let remaining = 6;
    return Array.from({ length: 12 }, (_, i) => {
      x = (Math.imul(1664525, x) + 1013904223) >>> 0;
      const v = 1 + Math.floor((9 * x) / 4294967296);
      if (v >= policy[Math.floor(i / 3)] && remaining) {
        score += v;
        remaining--;
      }
      trail.push(score);
      return v;
    });
  });
  return { score, trail, waves };
}

// Wrong options test a specific, explainable misunderstanding. Only the private aggregate
// names that possibility. A student's reasoning cannot be inferred from a single click.
export function diagnostic(week, variant = 0) {
  const n = variant + 4,
    k = n + 1;
  const bank = [
    [
      'print(' + n + ' + 2 * 3)',
      n + 6,
      (n + 2) * 3,
      'Operation order',
      'Underline the product before adding.',
      'Draw two groups of three, then add the loose cells.',
    ],
    [
      'print("' + n + '" + "2")',
      10 * n + 2,
      n + 2,
      'Text versus numbers',
      'Keep both strings in quotes as you join them.',
      'Compare "4" + "2" with int("4") + 2.',
    ],
    [
      'x = ' + n + '\ndef move(x):\n    return x + 2\nmove(x)\nprint(x)',
      n,
      n + 2,
      'Local names',
      'The caller does not assign the returned value.',
      'Draw a separate box for the function parameter.',
    ],
    [
      'print(len(range(1, ' + k + ')))',
      n,
      k,
      'Exclusive stop',
      'List the first and last values before counting.',
      'Walk along a number line and stop before the end marker.',
    ],
    [
      'a = [' + n + ']\nb = a\nb[0] += 1\nprint(a[0])',
      n + 1,
      n,
      'Aliases',
      'Both names point at one list.',
      'Draw two arrows to one box, then try a slice copy.',
    ],
    [
      'print(len(" ' + n + ' ".strip()))',
      1,
      3,
      'Whitespace',
      'Strip removes spaces at both ends.',
      'Circle the characters inside the quotes before and after strip.',
    ],
    [
      'd = {"a": ' + n + '}\nprint(d.get("b", 2))',
      2,
      n,
      'Missing keys',
      'The key b is absent, so get uses its fallback.',
      'Make a two-column table of keys and values.',
    ],
    [
      'import numpy as np\na = np.array([[1, ' + n + '], [2, 3]])\nprint(a[:, 1].sum())',
      n + 3,
      5,
      'Rows and columns',
      'The colon takes every row and index 1 selects column two.',
      'Shade just the selected column, then sum it.',
    ],
    [
      'print(sum(t > ' + n + ' for t in [' + n + ', ' + k + ', ' + (k + 1) + ']))',
      2,
      3,
      'Excluding equality',
      'A reading on the threshold does not exceed it.',
      'Mark below, equal and above separately. Compare > to >=.',
    ],
    [
      'print(abs(' + n + ' - ' + 2 * n + ') / ' + n + ' * 100)',
      100,
      50,
      'Reference value',
      'The first measurement is the denominator.',
      'Write the reference in the denominator before substituting.',
    ],
    [
      'print((' + n + ' * 3 - ' + n + ') / (3 - 1))',
      n,
      2 * n,
      'Change per interval',
      'Divide displacement by elapsed time.',
      'Draw a slope triangle with time on the horizontal axis.',
    ],
    [
      'class Cart:\n    def __init__(self):\n        self.x = ' +
        n +
        '\na, b = Cart(), Cart()\na.x += 2\nprint(b.x)',
      n,
      n + 2,
      'Independent instances',
      'Two constructor calls create two objects.',
      'Give each Cart a fuel card. Update one card only.',
    ],
    [
      'charge = ' + n * 4 + '\nfor loss in [1, 2, 3]:\n    charge -= loss\nprint(charge)',
      n * 4 - 6,
      n * 4 - 3,
      'State over time',
      'Each step starts with the previous result.',
      'Fill a before and after table for all three losses.',
    ],
    [
      'x = ' + n + '\nfor cost in [1, 20, 2]:\n    if cost > x:\n        break\n    x -= cost\nprint(x)',
      n - 1,
      n - 3,
      'Break versus continue',
      'Break ends the loop immediately.',
      'Cross out every remaining line of the timeline after the stop.',
    ],
  ];
  const [code, answer, trap, idea, why, activity] = bank[week - 1];
  const key = (week + variant) % 3;
  const options = [];
  options[key] = answer;
  options[(key + 1) % 3] = trap;
  options[(key + 2) % 3] = Math.max(answer, trap) + 2;
  // These two questions use true division. Even an integral result prints as a float.
  const rendered = week === 10 || week === 11 ? options.map((v) => v.toFixed(1)) : options.map(String);
  return { code, options: rendered, key, trap: (key + 1) % 3, idea, why, activity };
}
export const checkLevel = { probe: 0, again: 1, later: 2 };
export function stationCard(w, route = 0) {
  return traceCard(w, 12 + ((w + route * 2) % 9));
}
