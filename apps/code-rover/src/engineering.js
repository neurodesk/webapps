import { voxel } from './workshops.js';
import { same } from './voyage-data.js';
export const disciplines = [
  'Biomedical · Segment a scan',
  'Civil · Forecast a flood',
  'Electrical · Filter battery telemetry',
  'Mechanical · Control a vehicle',
  'Environmental · Track a plume',
  'Software · Test a data service',
];
export const streams = ['Normal shift', 'Missing data', 'Emergency limits'];
const dataCode = (rows) =>
  'rows = ' + JSON.stringify(rows).replaceAll('null', 'None').replaceAll('],[', '],\n        [');
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export function project(i, scenario = 0) {
  const missing = scenario === 1;
  const urgent = scenario === 2;
  function task(goal, why, columns, rows, prefix, bad, solution, expected, label) {
    const code = dataCode(rows) + '\n' + prefix + '\n';
    return {
      title: disciplines[i],
      goal,
      why,
      columns,
      rows,
      prefix: code,
      starter: bad,
      solution,
      expected,
      label,
    };
  }
  if (i === 0) {
    const cutoff = urgent ? 125 : 170;
    const rows = Array.from({ length: 8 }, (_, y) =>
      Array.from({ length: 12 }, (_, x) => (missing && x === 7 ? null : voxel(x + 6, y + 6, 4))),
    );
    return task(
      'Create a binary segmentation of an 8 × 12 crop of our synthetic MRI. Set each voxel at or above the cutoff to 1, otherwise 0. Flatten in row order. Missing samples are background.',
      'Use a two-dimensional Boolean mask and ravel it in C order. These are invented intensities for practice only.',
      rows[0].map((_, x) => 'x' + (x + 6)),
      rows,
      'cutoff = ' + cutoff,
      'samples = [0] * 96',
      'import numpy as np\nimage = np.array(rows, dtype=float)\nsamples = (image >= cutoff).astype(int).ravel().tolist()',
      rows.flat().map((n) => Number(n != null && n >= cutoff)),
      'Voxels in mask',
    );
  }
  if (i === 1) {
    const rows = [0, 1, 4, 12, 24, 18, 8, 2, 1, 0, 0, 0].map((r, t) => [
      t,
      missing && t === 4 ? null : r + (urgent && t === 5 ? 14 : 0),
      2 + (t % 3),
    ]);
    const outlet = urgent ? 4 : 6;
    let level = 7;
    const expected = rows.map(([, r, inflow]) => (level = Math.max(0, level + (r ?? 20) + inflow - outlet)));
    return task(
      'Predict the hourly basin level in millimetres. Add rainfall and upstream inflow, subtract outlet capacity, then clip at zero. Substitute 20 mm for missing rain. The overflow line is 40 mm.',
      'Carry the level forward from the prior hour. Inspect the first forecast beyond the line. This simplified model is for coding practice only.',
      ['hour', 'rain_mm', 'upstream_mm'],
      rows,
      'level = 7\noutlet = ' + outlet,
      'samples = [r or 0 for t,r,u in rows]',
      'samples = []\nfor hour, rain, upstream in rows:\n    if rain is None:\n        rain = 20\n    level = max(0, level + rain + upstream - outlet)\n    samples.append(level)',
      expected,
      'Water level · mm',
    );
  }
  if (i === 2) {
    const rows = [4160, 4114, 4102, 4950, 3990, 3920, 3810, 3750, 3690, 3600, 3520, 3480].map((v, t) => [
      t * 10,
      missing && [4, 7].includes(t) ? null : v - (urgent ? 220 : 0),
    ]);
    let estimate = 4100;
    const expected = rows.map(
      ([, v]) => (estimate = v == null || v > 4300 ? estimate : Math.floor((estimate + v) / 2)),
    );
    return task(
      'Reconstruct battery voltage in millivolts. Skip spikes above 4300 and missing data. For a valid reading use the floor of the mean of the estimate and the reading. Keep one estimate per row.',
      'This is a low-pass filter. A missing value should repeat the previous estimate. Compare the reconstructed signal with the noisy series.',
      ['seconds', 'voltage_mV'],
      rows,
      'estimate = 4100',
      'samples = [v or 0 for t,v in rows]',
      'samples = []\nfor t, v in rows:\n    if v is not None and v <= 4300:\n        estimate = (estimate + v) // 2\n    samples.append(estimate)',
      expected,
      'Filtered mV',
    );
  }
  if (i === 3) {
    const rows = [4, 6, 8, 8, 10, 10, 12, 9, 6, 4, 2, 0].map((v, t) => [
      t,
      v,
      missing && t === 6 ? null : t >= 3 && t <= 7 ? (urgent ? 2 : 1) : 0,
    ]);
    let speed = 0;
    const limit = urgent ? 2 : 3;
    const expected = rows.map(
      ([, target, drag]) => (speed = Math.max(0, speed + clamp(target - speed, -limit, limit) - (drag ?? 1))),
    );
    return task(
      'Drive a robot test vehicle. Each second add the target speed minus the current speed, limited to ±limit. Then subtract drag and keep speed non-negative. Substitute 1 for missing drag. Return the new speed at each step.',
      'Compare the track with its target. This toy controller models a bounded change, then a loss.',
      ['second', 'target_m_s', 'loss_m_s'],
      rows,
      'speed = 0\nlimit = ' + limit,
      'samples = [v for t,v,d in rows]',
      'samples = []\nfor t, target, drag in rows:\n    change = min(limit, max(-limit, target - speed))\n    speed = max(0, speed + change - (1 if drag is None else drag))\n    samples.append(speed)',
      expected,
      'Speed · m/s',
    );
  }
  if (i === 4) {
    const rows = [18, 21, 30, 43, 62, 52, 67, 43, 31, 29, 24, 18].map((v, t) => [
      t,
      missing && [3, 5].includes(t) ? null : v + (urgent && t >= 4 && t <= 7 ? 26 : 0),
      21 + Math.min(6, t),
    ]);
    const expected = rows.map((_, j) => {
      const series = rows
        .slice(Math.max(0, j - 2), j + 1)
        .map((a) => a[1])
        .filter((x) => x != null);
      return Math.floor(series.reduce((a, b) => a + b, 0) / series.length);
    });
    return task(
      'Follow a simulated particulate plume. Return the floor of the mean PM reading over this and the preceding two hours. Ignore missing readings. Use shorter windows at the start.',
      'Use the last three timestamps even if a reading is missing. The temperature column is a distractor. These are synthetic measurements.',
      ['hour', 'PM_ug_m3', 'temp_C'],
      rows,
      'window = 3',
      'samples = [r[1] or 0 for r in rows]',
      'samples = []\nfor i in range(len(rows)):\n    block = rows[max(0, i-window+1):i+1]\n    valid = [r[1] for r in block if r[1] is not None]\n    samples.append(sum(valid) // len(valid))',
      expected,
      'Three-hour mean',
    );
  }
  const rows = [
    [-1, 0],
    [0, 1],
    [1, 3],
    [3, 5],
    [5, 4],
    [5, 5],
    [6, 1],
    [8, 8],
    [9, 7],
    [10, 10],
    [11, 0],
    [1, 0],
  ].map(([a, b], i) => [i, missing && i === 5 ? null : a, b]);
  const max = urgent ? 6 : 10;
  const expected = rows.map(([, a, b]) => Number(a != null && a >= 0 && a <= max && b <= a));
  return task(
    'Write an automated test for a stock API. The buggy service accepts every request. Return 1 for a valid order and 0 to report a defect. Stock must exist and be in 0…capacity. The requested count must be non-negative and no larger than stock.',
    'Cover zero, equality, missing inventory and capacity. The returned decisions become your regression test results.',
    ['order', 'stock', 'requested'],
    rows,
    'capacity = ' + max + '\ndef service(stock, requested):\n    return True',
    'samples = [int(service(s, n)) for i,s,n in rows]',
    'def valid(stock, n):\n    return stock is not None and 0 <= n <= stock <= capacity\nsamples = [int(valid(s, n)) for i,s,n in rows]\nfor i, s, n in rows:\n    if valid(s,n) != service(s,n):\n        print("Mismatch", i)',
    expected,
    'Expected acceptance',
  );
}
export function projectReport(task, values) {
  const ok = same(values, task.expected);
  const error = task.expected.findIndex((n, i) => !same(values?.slice(i, i + 1), [n]));
  return {
    ok,
    text: ok
      ? 'All ' + values.length + ' values match the model.'
      : values?.length !== task.expected.length
      ? 'Return ' + task.expected.length + ' numbers in samples.'
      : 'Revisit output ' + (error + 1) + '. Check how you handle that row.',
  };
}
export const initialStores = [0, 24, 24, 3, 0, 0];
export const events = [
  'Clear skies · normal production.',
  'Dust storm · solar production halves.',
  'Irrigation leak · farms produce two fewer crates.',
  'Science festival · research earns double.',
  'Supply drop · start with six extra crates.',
];
export function forecast(turn) {
  return [0, 1, 2, 3, 4, 1, 3, 2, 4, 0, 2, 1, 3, 4][turn % 14];
}
export function simulateTown(initial, actions) {
  const [turn, stock, power, crew, science, shields] = initial;
  const weather = forecast(turn);
  const frames = [];
  const fail = (text) => ({ ok: false, text, frames });
  if (
    !Array.isArray(actions) ||
    actions.length !== 6 ||
    !actions.every((v) => Number.isInteger(v) && v >= 0 && v <= 4)
  )
    return fail('Provide exactly six decisions from 0 to 4.');
  let food = stock + (weather === 4 ? 6 : 0),
    energy = power,
    people = crew,
    points = science,
    shield = shields;
  for (const [i, a] of actions.entries()) {
    const hazard = shield > 0 ? 0 : weather;
    if (a === 0) food += hazard === 2 ? 10 : 12;
    if (a === 1) energy += hazard === 1 ? 6 : 12;
    if (a === 2) {
      if (people >= 10) return fail('Habitat capacity is ten.');
      people++;
      food -= 2;
    }
    if (a === 3) {
      points += (weather === 3 ? 2 : 1) * people;
      energy -= 2;
    }
    if (a === 4) {
      shield = 4;
      energy -= 1;
    }
    food -= Math.ceil(people / 3);
    energy -= Math.ceil(people / 4);
    if (shield > 0) shield--;
    if (food < 0 || energy < 0)
      return fail('Shortage during action ' + (i + 1) + '. Resupply earlier. Your settlement is unchanged.');
    food = Math.min(food, 60);
    energy = Math.min(energy, 60);
    frames.push({ food, energy, people, points, shield });
  }
  if (food < 4 || energy < 4) return fail('Keep at least four food and energy in reserve.');
  if (turn >= 10000 || points > 1000000)
    return fail('Colony complete. Save your results and start another settlement.');
  return {
    ok: true,
    frames,
    text: 'Shift ready · +' + (points - science) + ' science.',
    next: [turn + 1, food, energy, people, points, shield],
  };
}
export const matrixActions = ['Transpose', 'Row sums', 'Scale columns', 'Select a region', 'Apply a mask'];
export function matrixOf(values, i, factor) {
  const rows = [values.slice(0, 3), values.slice(3, 6), values.slice(6)];
  const expressions = [
    'a.T',
    'a.sum(axis=1)',
    'a * np.array([1, 2, ' + factor + '])',
    'a[0:2, 1:]',
    'np.where(a >= ' + factor + ', a, 0)',
  ];
  const expected = [
    Array.from({ length: 9 }, (_, j) => values[(j % 3) * 3 + Math.floor(j / 3)]),
    rows.map((r) => r.reduce((s, v) => s + v, 0)),
    values.map((v, j) => v * [1, 2, factor][j % 3]),
    [values[1], values[2], values[4], values[5]],
    values.map((x) => (x >= factor ? x : 0)),
  ][i];
  return {
    code:
      'import numpy as np\na = np.array(' +
      JSON.stringify(rows) +
      ')\nb = ' +
      expressions[i] +
      '\nprint(b)\nsamples = b.ravel().tolist()',
    expected,
    cols: [3, 1, 3, 2, 3][i],
  };
}
// Each frame corresponds to exactly one comparison, making runs comparable at the same clock rate.
export function sortRace(values) {
  const result = [];
  for (const kind of ['Bubble', 'Insertion', 'Selection']) {
    const a = values.slice(),
      frames = [],
      compare = (i, j) => {
        const order = a[i] > a[j];
        frames.push({ a: a.slice(), i, j, order });
        return order;
      };
    let swaps = 0;
    const swap = (i, j) => {
      [a[i], a[j]] = [a[j], a[i]];
      swaps++;
      frames.at(-1).a = a.slice();
    };
    if (kind === 'Bubble')
      for (let last = a.length - 1; last > 0; last--) {
        let moved = false;
        for (let j = 1; j <= last; j++)
          if (compare(j - 1, j)) {
            swap(j - 1, j);
            moved = true;
          }
        if (!moved) break;
      }
    if (kind === 'Insertion')
      for (let i = 1; i < a.length; i++) for (let j = i; j > 0 && compare(j - 1, j); j--) swap(j - 1, j);
    if (kind === 'Selection')
      for (let i = 0; i < a.length - 1; i++) {
        let best = i;
        for (let j = i + 1; j < a.length; j++) if (compare(best, j)) best = j;
        if (best !== i) swap(i, best);
      }
    result.push({ kind, frames, swaps, output: a });
  }
  return result;
}
export const robots = {
  starter:
    'class Rover:\n    def __init__(self, start, step):\n        self.x = start\n        self.step = step\n\n    def drive(self):\n        self.x += 1  # use each rover’s step\n\na = Rover(0, 2)\nb = Rover(24, -1)\nsamples = []\nfor tick in range(8):\n    a.drive()\n    b.drive()\n    samples.extend([a.x, b.x])',
  goal: 'Program two instances of Rover. On each tick A moves right by 2 and B moves left by 1. Meet at the transfer point x = 16 after eight ticks. Keep each robot’s state separate.',
};
export const robotTarget = Array.from({ length: 8 }, (_, i) => [2 * (i + 1), 23 - i]).flat();
