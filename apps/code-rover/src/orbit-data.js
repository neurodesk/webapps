// Small, deterministic inputs. Only a bounded numerical record leaves Python.
// The Worker and browser apply the same scoring rules to that record.
export const chapters = [
  ['First contact', 'Landing pad', 'The landing computer needs a constant descent speed. Cross 84 m in 12 s.'],
  ['A tank for tomorrow', 'Fuel silo', 'Allow 3.5 litres per km for an 18 km survey. Keep 12 litres in reserve.'],
  [
    'Catch the sunrise',
    'Solar array',
    'The first sunrise is short. A 6 kW array runs for 5 hours at 80% efficiency.',
  ],
  ['Into the night', 'Battery bank', 'Charge in 6-unit steps until the batteries reach at least 35.'],
  ['A trail of flags', 'Pathfinder', 'Survey the canyon. Track the cumulative distance after each leg.'],
  ['The missing beacon', 'Relay dish', 'Decode the route. Keep the distances of eastbound signals only.'],
  ['Static on channel 4', 'Weather mast', 'The mast repeats a station. Keep the last reading for each station.'],
  ['Through the ice', 'Ice drill', 'Find buried ice. Keep the indices of readings strictly below zero.'],
  ['Lights on the ridge', 'Observatory', 'Build a sparkline of changes between consecutive light readings.'],
  ['Hairline fracture', 'Workshop', 'A motor is drifting. Measure the absolute difference from each prediction.'],
  [
    'Two minutes to spare',
    'Transit hub',
    'Integrate the rover speeds for successive 2-second intervals. Start at zero.',
  ],
  [
    'An extra pair of wheels',
    'Fleet hangar',
    'Each hauler has independent fuel. Drive the first twice and the second once.',
  ],
  [
    'Red sky warning',
    'Shield tower',
    'Test all dust scenarios. Each consumes its intensity in charge units. Count trials ending with at least 2.',
  ],
  [
    'One last transmission',
    'Habitat',
    'The storm cuts the uplink. Keep a running charge balance, capped at 12. Transmit every balance.',
  ],
];
const chapterCode = [
  [
    'distance = 84\nseconds = 12',
    'distance + seconds',
    'distance / seconds',
    [7],
    'What are the units of metres per second?',
  ],
  [
    'rate = 3.5\nkm = 18\nreserve = 12',
    'km * rate',
    'km * rate + reserve',
    [75],
    'Keep the reserve separate from travel fuel.',
  ],
  [
    'def harvest(kw, hours, efficiency):\n    return kw * hours * FACTOR',
    'harvest(6, 5, 0.8)',
    'harvest(6, 5, 0.8)',
    [24],
    'Multiply by the fraction of energy retained.',
  ],
  [
    'charge = 5\nwhile charge < LIMIT:\n    charge += 6',
    'charge',
    'charge',
    [35],
    'Check the last condition at 29 and again at 35.',
  ],
  [
    'legs = [4, 2, 7, 3]\ntotal = 0',
    'legs',
    '[sum(legs[:i + 1]) for i in range(len(legs))]',
    [4, 6, 13, 16],
    'Use a running total or sum a growing slice.',
  ],
  [
    'signals = ["E3", "N2", "E5", "E1"]',
    '[len(s) for s in signals]',
    '[int(s[1:]) for s in signals if s[0] == "E"]',
    [3, 5, 1],
    'Read the first character before converting the rest.',
  ],
  [
    'readings = [("A", 4), ("B", 7), ("A", 6)]\nstation = {}',
    '[v for k, v in readings]',
    '[dict(readings)[k] for k in ("A", "B")]',
    [6, 7],
    'Use A then B. Reassigning a key replaces its value.',
  ],
  [
    'import numpy as np\ntemp = np.array([2, -3, 0, -1, -7, 1])',
    'temp[temp < 0]',
    'np.flatnonzero(temp < 0)',
    [1, 3, 4],
    'Return positions, starting at index zero. Try flatnonzero.',
  ],
  [
    'import numpy as np\nlight = np.array([3, 7, 8, 6, 11, 14])',
    'light[1:]',
    'np.diff(light)',
    [4, 1, -2, 5, 3],
    'Each point is the next reading minus the previous one.',
  ],
  [
    'model = [12, 14, 17, 22]\nactual = [11, 16, 17, 18]',
    '[a - p for a, p in zip(actual, model)]',
    '[abs(a - p) for a, p in zip(actual, model)]',
    [1, 2, 0, 4],
    'Use abs to keep deviations positive or zero.',
  ],
  [
    'speed = [2, 4, 5, 3, 1]',
    '[2 * v for v in speed]',
    '[2 * sum(speed[:i + 1]) for i in range(len(speed))]',
    [4, 12, 22, 28, 30],
    'Each movement adds to the previous position.',
  ],
  [
    'class Hauler:\n    def __init__(self):\n        self.fuel = 12\n    def drive(self):\n        self.fuel -= 3\n\na = Hauler()\nb = SECOND\na.drive()\nb.drive()\na.drive()',
    '[a.fuel, b.fuel]',
    '[a.fuel, b.fuel]',
    [6, 9],
    'A second name may refer to the same object. Construct a new hauler.',
  ],
  [
    'dust = [1, 4, 6, 3, 8, 2, 5, 3]\nstart = 6',
    'len(dust)',
    'sum(start - d >= 2 for d in dust)',
    [5],
    'One outcome per intensity. Exactly 2 units is a success.',
  ],
  [
    'charge = 8\nlog = []\nfor change in [5, -4, 2, -3, 9, -6]:\n    charge = BALANCE\n    log.append(charge)',
    'log',
    'log',
    [12, 8, 10, 7, 12, 6],
    'A surplus at one time cannot be saved beyond capacity. Use min after every change.',
  ],
];
function task(title, goal, starter, solution, expected, hint) {
  return { title, goal, starter, solution, hint, expected };
}
export function chapter(week) {
  const [title, , goal] = chapters[week - 1];
  const [setup, first, answer, expected, hint] = chapterCode[week - 1];
  function program(done) {
    const header = setup
      .replace('FACTOR', done ? 'efficiency' : '1')
      .replace('LIMIT', done ? '35' : '29')
      .replace('SECOND', done ? 'Hauler()' : 'a')
      .replace('BALANCE', done ? 'min(12, charge + change)' : 'charge + change');
    const expression = done ? answer : first;
    return header + '\nsamples = ' + (expected.length === 1 ? '[' + expression + ']' : expression);
  }
  return task(
    title,
    goal + (week === 7 ? ' Report A then B.' : ''),
    program(false),
    program(true),
    expected,
    hint,
  );
}
export const fields = ['Biomedical', 'Civil', 'Electrical', 'Mechanical', 'Environmental', 'Software'];
// All datasets and limits are invented for the programming exercise.
const projects = [
  [
    'Synthetic scan',
    'Measure the mean intensity of each row in this simulated MRI slice. Flag rows with a mean of at least 5.',
    'scan = [[2, 1, 3], [6, 8, 4], [3, 5, 7], [2, 4, 6]]',
    '[sum(row) / len(row) for row in scan]',
    5,
    'Rows have three pixels. Divide each sum by the pixel count.',
  ],
  [
    'Bridge traffic',
    'For each minute sum the toy axle loads on the crossing. Flag totals of 10 or more.',
    'traffic = [[3, 4], [4, 3, 5], [8, 2], [5], [3, 2]]',
    '[sum(loads) for loads in traffic]',
    10,
    'One inner list represents a minute. Add its entries.',
  ],
  [
    'Solar dispatch',
    'Supply the shortfall after solar generation. Grid draw cannot be negative. Flag draws of at least 4.',
    'load = [6, 8, 4, 10, 9]\nsolar = [7, 4, 3, 3, 8]',
    '[max(0, d - s) for d, s in zip(load, solar)]',
    4,
    'Pair demand and generation at the same time. Clamp surplus to zero.',
  ],
  [
    'Brake test',
    'Update speed after each one-second acceleration, starting at zero. Flag speeds of at least 6.',
    'accel = [2, 4, 2, -3, -4]',
    '[sum(accel[:i + 1]) for i in range(len(accel))]',
    6,
    'Integrate one time step at a time.',
  ],
  [
    'Flood gauge',
    'Convert millimetres to centimetres. Flag water depths of at least 20 cm.',
    'depth = [95, 145, 200, 275, 110]',
    '[mm / 10 for mm in depth]',
    20,
    'Ten millimetres make one centimetre.',
  ],
  [
    'Navigation budget',
    'Find the grid distance from each position to (4, 3), moving only horizontally or vertically. Flag distances of at least 5.',
    'points = [(0, 0), (4, 0), (6, 6), (3, 2), (4, 3)]',
    '[abs(x - 4) + abs(y - 3) for x, y in points]',
    5,
    'Horizontal and vertical distances are both non-negative.',
  ],
];
export function project(index) {
  const [title, goal, setup, expression, threshold, hint] = projects[index];
  const body = setup + '\nthreshold = ' + threshold + '\n';
  const tail = '\nsamples = values + [sum(v >= threshold for v in values)]';
  const expected = [
    [2, 6, 5, 4, 2],
    [7, 12, 10, 5, 5, 2],
    [0, 4, 1, 7, 1, 2],
    [2, 6, 8, 5, 1, 2],
    [9.5, 14.5, 20, 27.5, 11, 2],
    [7, 3, 5, 2, 0, 2],
  ][index];
  return task(
    title,
    goal + ' Return all values, then the number flagged. Synthetic teaching data only.',
    body + 'values = [0]' + tail,
    body + 'values = ' + expression + tail,
    expected,
    hint,
  );
}
export function escapeLock(week, index, seed = 1001) {
  const n = week + 3 + ((seed - 1) % 100);
  return [
    task(
      '01 · Airlock',
      'The code is the remainder when the cycle count is divided by 7.',
      'cycles = ' + n * 9 + '\nsamples = [cycles // 7]',
      'cycles = ' + n * 9 + '\nsamples = [cycles % 7]',
      [(n * 9) % 7],
      'Which Python operator returns a remainder?',
    ),
    task(
      '02 · Restore power',
      'Send every second reading, starting with the second. Only the selected readings unlock the relay.',
      'cells = [1, ' + n + ', 9, 3, 7, 6]\nsamples = cells[::2]',
      'cells = [1, ' + n + ', 9, 3, 7, 6]\nsamples = cells[1::2]',
      [n, 3, 6],
      'Slice indices start at zero.',
    ),
    task(
      '03 · Departure',
      'The beacon needs the sum of all odd numbers from 1 up to and including the limit.',
      'limit = ' + n + '\nsamples = [sum(range(limit))]',
      'limit = ' + n + '\nsamples = [sum(range(1, limit + 1, 2))]',
      [Math.ceil(n / 2) ** 2],
      'Check the exclusive endpoint and a step of two.',
    ),
  ][index];
}

function random(seed) {
  let state = seed;
  return (max) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * max);
  };
}
export function crisis(seed) {
  const roll = random(seed);
  const loss = Array.from({ length: 8 }, () => 2 + roll(6));
  const solar = Array.from({ length: 8 }, () => roll(7));
  const incident = roll(3);
  if (incident === 0) solar.splice(3, 3, 0, 0, 0);
  if (incident === 1) loss.splice(2, 2, 9, 11);
  if (incident === 2) solar[4] = -1;
  const setup =
    'demand = [' +
    loss.join(', ') +
    ']\nsolar = [' +
    solar.join(', ') +
    ']\nreserve = 12\nsamples = []\nfor need, supply in zip(demand, solar):\n';
  let reserve = 12;
  const expected = solar.map((v, i) => {
    reserve = Math.max(0, Math.min(18, reserve + Math.max(0, v) - loss[i]));
    return reserve;
  });
  return task(
    ['Eclipse', 'Heater surge', 'Broken sensor'][incident],
    'Recalculate the reserve after each hour. Subtract demand, add solar and keep the result between 0 and 18. A negative sensor value means no solar.',
    setup + '    reserve += supply\n    samples.append(reserve)',
    setup + '    reserve = max(0, min(18, reserve + max(0, supply) - need))\n    samples.append(reserve)',
    expected,
    'Use the previous balance and clamp both the sensor and the updated reserve.',
  );
}
export const modes = [
  ['colony', 'Build the colony'],
  ['race', 'Rover racing'],
  ['golf', 'Energy golf'],
  ['escape', 'Escape the station'],
  ['storm', 'Disaster simulator'],
  ['project', 'Engineering projects'],
  ['vault', 'Signal vault'],
];
export function tracks(seed) {
  const roll = random(seed);
  return Array.from({ length: 3 }, () => Array.from({ length: 8 }, () => 1 + roll(4)));
}
export function raceTask(golf) {
  return task(
    golf ? 'Energy golf' : 'Red dune rally',
    'Write drive(limit, i) for three unseen eight-sector tracks. Return an integer speed from 1 to limit (1–4). ' +
      (golf
        ? 'Finish each track in 66 ticks or less. Minimise total energy.'
        : 'Finish each track in at most 84 ticks and 58 energy. Minimise total time.') +
      ' A sector takes 12 / speed ticks and costs speed² energy. You can inspect the entire track.',
    'def drive(limit, i):\n    return 1',
    golf
      ? 'def drive(limit, i):\n    return min(2, limit[i])'
      : 'def drive(limit, i):\n    return min(2, limit[i])',
    [],
    'Try a speed of two where allowed. Then spend any spare energy on selected sectors. A track with many slow sectors needs careful planning.',
  );
}
// At most three 1-speed sectors ensures the example strategy always meets 66 ticks.
export function courses(seed) {
  return tracks(seed).map((track) => {
    let slow = 0;
    return track.map((v) => (v === 1 && ++slow > 3 ? 2 : v));
  });
}
export function raceProgram(source, seed) {
  return (
    source +
    '\n\nsamples = [drive(list(track), i) for track in ' +
    JSON.stringify(courses(seed)) +
    ' for i in range(8)]'
  );
}
export function evaluate(mode, week, seed, variant, samples) {
  if (!Array.isArray(samples) || samples.length > 120 || !samples.length || !samples.every(Number.isFinite))
    return { ok: false, message: 'Supply a nonempty numeric list named samples.' };
  if (mode === 'race' || mode === 'golf') {
    if (samples.length !== 24) return { ok: false, message: 'Return one speed per sector.' };
    const splits = courses(seed).map((track, j) => {
      const speeds = samples.slice(8 * j, 8 * (j + 1));
      const error = speeds.findIndex((v, i) => !Number.isInteger(v) || v < 1 || v > track[i]);
      const ticks = speeds.reduce((n, speed) => n + 12 / speed, 0);
      const energy = speeds.reduce((n, speed) => n + speed ** 2, 0);
      return { ticks, energy, error };
    });
    const golf = mode === 'golf';
    const bad = splits.findIndex((t) => t.error >= 0 || (golf ? t.ticks > 66 : t.energy > 58 || t.ticks > 84));
    if (bad >= 0) {
      const { error, ticks, energy } = splits[bad];
      return {
        ok: false,
        message:
          'Track ' +
          (bad + 1) +
          ' · ' +
          (error >= 0
            ? 'Check the speed at sector ' + (error + 1)
            : golf
            ? ticks + ' ticks exceeds 66.'
            : energy > 58
            ? energy + ' energy exceeds 58.'
            : ticks + ' ticks exceeds 84.'),
      };
    }
    const cost = splits.reduce((n, t) => n + (golf ? t.energy : t.ticks), 0);
    return {
      ok: true,
      splits,
      cost,
      score: 500 - cost,
      message: cost + (golf ? ' energy' : ' ticks') + ' · lower is better',
    };
  }
  const expected = assignment(mode, week, seed, variant)?.expected;
  if (!expected) return { ok: false };
  const correct = samples.length === expected.length && expected.every((n, i) => Math.abs(n - samples[i]) < 1e-6);
  const wrong = expected.findIndex((n, i) => !(Math.abs(n - samples[i]) < 1e-6));
  return {
    ok: correct,
    score: correct ? 100 : 0,
    message: correct
      ? 'System online'
      : samples.length !== expected.length
      ? 'Send ' + expected.length + ' value(s). You returned ' + samples.length + '.'
      : 'Recheck sample ' + (wrong + 1) + ' and the step before it.',
  };
}
export function assignment(mode, week, seed, variant = 0) {
  if (mode === 'colony') return chapter(week);
  if (mode === 'race' || mode === 'golf') return raceTask(mode === 'golf');
  if (mode === 'project') return project(variant);
  if (mode === 'storm') return crisis(seed);
  if (mode === 'escape') return escapeLock(week, variant, seed);
  if (mode === 'vault')
    return task(
      'Hidden transmission',
      'Find the shortest repeating unit of this signal. Return its three digits.',
      'signal = [3, 1, 4] * 8\nsamples = signal[:2]',
      'signal = [3, 1, 4] * 8\nsamples = signal[:3]',
      [3, 1, 4],
      'Look for the next occurrence of the first digit.',
    );
}
