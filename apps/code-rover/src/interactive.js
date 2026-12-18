// Append to this list. The positions are stable indices in semester exports.
export const lectureGames = [
  ['matrixLive', 'Human NumPy'],
  ['stockBots', 'Mars Stock Exchange'],
  ['pitchLeague', 'Rover Football League'],
  ['factoryLine', 'Python Factory'],
  ['detectiveLab', 'Code Detective'],
  ['earthLift', 'Escape from Earth'],
];
export const lectureRounds = {
  matrixLive: ['Slice the solar array', 'Select hot panels', 'Broadcast the calibration'],
  stockBots: ['Supply shock', 'Dust front', 'Recovery'],
  pitchLeague: ['Opening fixtures', 'Cross-over fixtures', 'Final fixtures'],
  factoryLine: ['Assemble', 'Calibrate', 'Reverse the polarity'],
  detectiveLab: ['Find the dropout', 'Locate the drift', 'Repair the telemetry'],
  earthLift: ['Ground checks · W1–5', 'Life support · W6–9', 'Ignition · W10–14'],
};
export const inLecture = (kind) => Object.hasOwn(lectureRounds, kind);
const drill = {
  matrixLive: [
    ['print(2 + 1)', 3, 'Indices start at zero. Column index 2 is the third column.'],
    ['print(8 - 6)', 2, 'Only readings above the threshold pass a strict greater-than mask.'],
    ['print(7 + 2)', 9, 'A column offset applies to every row. Add it to the original reading.'],
  ],
  stockBots: [
    ['print(12 - 9)', 3, 'Buy one at 9 and sell at 12. Check the sign of the cash flow.'],
    [
      'print(3 * 8)',
      24,
      'Keep stock within 0–3 after each order. Count the remaining stock at the final price.',
    ],
    ['print(12 + 3 * 4)', 24, 'Final value includes cash and inventory.'],
  ],
  pitchLeague: [
    [
      'print(2 * 3 * 2)',
      12,
      'Select a role first, then a ball position. Each of the three zones needs a choice for both.',
    ],
    ['print(100 - 75)', 25, 'Mirror the pitch before choosing a zone for the other side.'],
    ['print(3 * 2 + 1)', 7, 'Each zone has two choices in a role block. The striker starts at offset six.'],
  ],
  factoryLine: [
    ['print((2 + 1) * 3)', 9, 'Send the output of the first station into the next one.'],
    ['print((2 + 3) % 6)', 5, 'Test how your station wraps at six.'],
    ['print(5 - (1 + 2))', 2, 'Reflection comes after addition here. Swapping the order changes the result.'],
  ],
  detectiveLab: [
    ['print(14 + 3)', 17, 'Look for a missing reading one time interval after 14.'],
    ['print(18 - (12 + 3))', 3, 'Compare the observed and expected values at the same time.'],
    [
      'print(4 + 2 * 5)',
      14,
      'Start at time zero. Compare each reading to the original baseline plus step × time.',
    ],
  ],
  earthLift: [
    ['print(2 * 4 + 3)', 11, 'Trace the order of operations before launch.'],
    ['print(4 + 6 + 8)', 18, 'Check which readings contribute to life support.'],
    ['print((20 - 8) / 2)', '6.0', 'Divide the change by the elapsed time. Python prints a float.'],
  ],
};
// Questions use different inputs from the live round and can be tried offline.
const worked = {
  matrixLive: [
    ['import numpy as np\na = np.array([[2, 6], [7, 3]])\nprint(a[:, 1].sum())', 9],
    ['import numpy as np\na = np.array([4, 5, 6])\nprint(a[a > 5].sum())', 6],
    ['import numpy as np\na = np.array([[1, 4], [2, 6]])\nb = a + np.array([7, 2])\nprint(b[1, 0])', 9],
  ],
  stockBots: [
    ['cash = 30\nfor price, order in [(8, 1), (12, -1)]:\n    cash -= price * order\nprint(cash)', 34],
    ['stock = 1\nfor order in [1, 1, 1, -1]:\n    stock = min(3, max(0, stock + order))\nprint(stock)', 2],
    ['cash, stock = 15, 2\nprice = 8\nprint(cash + stock * price)', 31],
  ],
  pitchLeague: [
    ['moves = [[2, 1], [0, 1]]\nprint(moves[1][0])', 0],
    ['def zone(x, right):\n    return x if right else 100 - x\nprint(zone(71, False))', 29],
    ['role, zone, behind = 1, 2, True\nprint(role * 6 + zone * 2 + int(behind))', 11],
  ],
  factoryLine: [
    ['def cut(x):\n    return x * 2\ndef feed(x):\n    return x + 1\nprint(cut(feed(2)))', 6],
    ['def turn(x):\n    return (x + 3) % 6\nprint(turn(4))', 1],
    ['def reflect(x):\n    return 5 - x\nprint(reflect((4 + 3) % 6))', 4],
  ],
  detectiveLab: [
    ['values = [3, 6, 0, 12]\nprint(values[1] + 3)', 9],
    ['raw = [3, 6, 10, 12]\nprint(raw[2] - (3 + 3 * 2))', 1],
    ['for i, x in enumerate([4, 6, 6, 10]):\n    if x != 4 + 2 * i:\n        print(i)', 2],
  ],
  earthLift: [
    ['def fuel(n):\n    return n * 2 + 3\nprint(fuel(5))', 13],
    ['import numpy as np\na = np.array([2, 4, 6])\nprint(a[a >= 4].sum())', 10],
    ['q = 9\nfor cost in [2, 8, 1]:\n    if cost > q:\n        break\n    q -= cost\nprint(q)', 7],
  ],
};
export function lectureExercise(kind, i, w = 1) {
  const [code, answer] =
    w >= { matrixLive: 8, stockBots: 6, pitchLeague: 5, factoryLine: 3, detectiveLab: 6, earthLift: 14 }[kind]
      ? worked[kind][i]
      : drill[kind][i];
  const why =
    kind === 'earthLift' && w === 14 && i === 2
      ? 'Stop at the first cost that exceeds the remaining charge.'
      : drill[kind][i][2];
  return {
    code,
    answer: String(answer),
    why,
    follow: 'Change one input. Predict the new reading before running the cell.',
  };
}

// A different representation for each live prompt. Use fresh inputs for practice.
const cues = {
  matrixLive: [
    [
      'Walk down one aisle in a warehouse. Visit every shelf without changing aisles.',
      '[2 6] → 6\n[7 3] → 3',
    ],
    [
      'Treat the comparison as a stencil. It covers every reading that fails the test.',
      '4  5  6  >  5\nF  F  T',
    ],
    [
      'Think of a calibration strip over the columns. Reuse the strip on each row.',
      ' 1   4   +   7  2\n 2   6   +   7  2',
    ],
  ],
  stockBots: [
    [
      'A purchase takes money out of your wallet. A sale brings money back in.',
      'cash 30 → buy at 8 → sell at 12',
    ],
    [
      'Picture three parking bays. A new car cannot enter when all three are full.',
      '1 → buy → buy → buy → sell',
    ],
    [
      'Count the cash in your wallet and the value of the goods left on your shelf.',
      'cash + units × closing price',
    ],
  ],
  pitchLeague: [
    ['Choose a page in the playbook for the role before you find the move.', 'role → row → ball position'],
    ['Imagine the pitch from the viewpoint of a keeper at the other end.', '0 ← 71 → 100'],
    [
      'Walk along a bookshelf. Each role takes six slots and a zone takes two.',
      'role × 6 + zone × 2 + behind',
    ],
  ],
  factoryLine: [
    [
      'One station places a part on a conveyor and the next station takes it as input.',
      'input → feed → cut → result',
    ],
    ['A six-position dial wraps back to zero after five.', '4 → 5 → 0 → 1'],
    ['A mirror at the end of a belt reflects the last value it receives.', 'add → wrap → reflect'],
  ],
  detectiveLab: [
    [
      'Leave a gap in a regular row of fence posts. Use the spacing to recover the missing post.',
      '3   6   ?   12',
    ],
    [
      'Plot the ideal track alongside the measured track and compare at the same time.',
      'expected 3 6  9 12\nobserved 3 6 10 12',
    ],
    [
      'Look for a clock hand that stood still for a tick. Count ticks from zero.',
      'time 0 1 2  3\nraw  4 6 6 10',
    ],
  ],
  earthLift: [
    ['Trace a test rig by labelling what goes in and what comes out.', 'packs → double → add spare cells'],
    ['Sort samples through a sieve before adding the retained readings.', '2  4  6 → keep ≥ 4 → total'],
    ['Treat break like a stop sign that ends the journey immediately.', '9 → spend 2 → next cost 8'],
  ],
};
export function lectureAid(kind, stage, week) {
  const [analogy, diagram] = cues[kind][stage],
    { code, answer, why } = lectureExercise(kind, stage, week);
  return [analogy, diagram, code, answer, why + ' Try one changed input.'];
}
export const legWeeks = [
  [1, 2, 3, 4, 5],
  [6, 7, 8, 9],
  [10, 11, 12, 13, 14],
];
export const stations = ['Feed', 'Cut', 'Coat', 'Inspect'];
export function stationRule(role, stage) {
  const amount = stage + 1;
  return [
    '(x + ' + amount + ') % 6',
    '5 - x',
    '(x * ' + (stage + 2) + ') % 6',
    '(x + ' + (4 - stage) + ') % 6',
  ][role];
}
export function stationBrief(role, stage) {
  return [
    'Add ' + (stage + 1) + ', then take the remainder after division by six.',
    'Subtract your input from five.',
    'Multiply by ' + (stage + 2) + ', then take the remainder after division by six.',
    'Add ' + (4 - stage) + ', then take the remainder after division by six.',
  ][role];
}
export function stationTable(role, stage) {
  return Array.from(
    { length: 6 },
    (_, x) => [(x + stage + 1) % 6, 5 - x, (x * (stage + 2)) % 6, (x + 4 - stage) % 6][role],
  );
}
export function pipeline(tables) {
  return Array.from({ length: 6 }, (_, x) => tables.reduce((path, t) => [...path, t[path.at(-1)]], [x]));
}

// Bands 0..2 × direction × inventory. Order by Python's False, True.
export function exchange(tables, news) {
  let price = 10;
  const series = [price],
    cash = tables.map(() => 30),
    stock = tables.map(() => 0);
  for (const change of news) {
    const index = 4 * (price < 9 ? 0 : price > 11 ? 2 : 1) + 2 * Number(price > series.at(-2));
    let demand = 0;
    tables.forEach((t, k) => {
      const order = t[index + Number(stock[k] > 0)];
      if ((order === -1 && !stock[k]) || (order === 1 && (stock[k] === 3 || cash[k] < price))) return;
      stock[k] += order;
      cash[k] -= price * order;
      demand += order;
    });
    price = Math.max(4, Math.min(18, price + change + Math.trunc(demand / 3)));
    series.push(price);
  }
  return { series, wealth: cash.map((v, i) => v + price * stock[i]) };
}
export const checkMarket = [-3, -1, 2, 3, 2, -1, -3, -2, 1, 4, 2, -1];
export function legalEntry(kind, a) {
  if (!Array.isArray(a)) return false;
  const [n, min, max] = {
    stockBots: [12, -1, 1],
    pitchLeague: [12, 0, 4],
    factoryLine: [6, 0, 5],
    detectiveLab: [2, 0, 200],
  }[kind] ?? [1, 0, 9999];
  return a.length === n && a.every((x) => Number.isInteger(x) && x >= min && x <= max);
}

export function matrixProgram([width, column, threshold, offset, extent], stage) {
  const expression = ['a[:, ' + column + ']', 'a > ' + threshold, 'a + np.arange(' + width + ') + ' + offset][
    stage
  ];
  return (
    'import numpy as np\nrows = ' +
    Math.ceil(extent / width) +
    '\na = np.arange(rows * ' +
    width +
    ').reshape(rows, ' +
    width +
    ') % 10\n' +
    expression
  );
}

// New seats append rows without changing earlier panel coordinates or the public prompt.
export function includePanel(e, seat) {
  if (e.kind !== 'matrixLive' || e.closed || !seat || seat <= e.prompt.demand[4]) return e;
  const demand = e.prompt.demand.slice();
  demand[4] = seat;
  return { ...e, prompt: { ...e.prompt, demand, code: matrixProgram(demand, e.stage) } };
}

export const eventIndex = (kind) => lectureGames.findIndex(([id]) => kind === id);
export function validStandings(rows) {
  return (
    Array.isArray(rows) &&
    rows.length <= 84 &&
    rows.every(
      (r) =>
        Array.isArray(r) &&
        r.length === 6 &&
        r.every(
          (x, i) => Number.isInteger(x) && x >= (i === 0 ? 1 : 0) && x <= [14, 5, 300, 300, 300, 300][i],
        ),
    ) &&
    new Set(rows.map(([w, g]) => w * 6 + g)).size === rows.length
  );
}
// Per-crew best for each distinct week and game. Replays and repeated imports are idempotent.
export function championship(records, week, game) {
  const best = new Map();
  for (const { raceTable = [] } of Object.values(records))
    for (const [w, g, ...v] of raceTable) {
      const key = w * 6 + g;
      best.set(
        key,
        v.map((n, i) => Math.max(n, best.get(key)?.[i] ?? 0)),
      );
    }
  const tally = [0, 0, 0, 0],
    event = week * 6 + game;
  for (const [k, v] of best) if (k !== event) v.forEach((n, i) => (tally[i] += n));
  return [...tally, ...(best.get(event) ?? [0, 0, 0, 0])];
}

// The projector applies this allowlist again. Never spread a server campaign.
export function lectureView(e) {
  const r = e.playback;
  return {
    ...(r
      ? { playback: { stage: r.stage, values: r.values?.slice(), frames: r.frames?.slice(), text: r.text } }
      : {}),
    ...(e.closed && e.totals ? { totals: e.totals.slice() } : {}),
  };
}
