import { driveLap } from './festival.js';

// One deterministic track per teaching week for comparable personal replays.
export const trainingLimits = (w) =>
  Array.from({ length: 10 }, (_, j) => 2 + ((w * 3 + j * 7 + Math.floor(j / 3)) % 5));
export function replayOf(w, record) {
  if (!Array.isArray(record) || record.length !== 12 || record[0] !== 1) return null;
  return driveLap(trainingLimits(w), record.slice(1));
}
export function faster(w, existing, candidate) {
  return (replayOf(w, candidate)?.score ?? -1) > (replayOf(w, existing)?.score ?? -1) ? candidate : existing;
}
// A timing gate uses the same input on the device and in the room.
// Send the bounded reading and strategy, never students' source.
export function gate(w, limits) {
  const [a, b, c, d] = limits;
  const csv = limits.map((v, i) => [i + 1, v]);
  const fuel = [a, b, c, d, 0, a, b];
  const tasks = [
    [
      'Energy budget',
      'A lap uses a units and two b-unit boosts. Compute the total.',
      'reading = a + b',
      'reading = a + 2 * b',
      a + 2 * b,
      'Multiply the boost before adding the base.',
    ],
    [
      'Text sensors',
      'Read a and b from the two strings. Add them as numbers.',
      'reading = left + right',
      'reading = int(left) + int(right)',
      a + b,
      'Convert before adding.',
    ],
    [
      'Function return',
      'Repair boost so it returns twice its argument. Use it on a and b.',
      'def boost(v):\n    return v\nreading = boost(a) + boost(b)',
      'def boost(v):\n    return 2*v\nreading = boost(a) + boost(b)',
      2 * (a + b),
      'Change the return expression inside the function.',
    ],
    [
      'Stopping point',
      'Count the positive readings before the first zero.',
      'i = 0\nwhile i < len(pulses):\n    i += 1\nreading = i',
      'i = 0\nwhile i < len(pulses) and pulses[i] > 0:\n    i += 1\nreading = i',
      4,
      'Check that the current reading is positive before advancing.',
    ],
    [
      'Slicing',
      'Sum the first three limits, excluding the fourth.',
      'reading = sum(limits[:2])',
      'reading = sum(limits[:3])',
      a + b + c,
      'The stop index is excluded.',
    ],
    [
      'Log file',
      'Clean the text log and sum every numeric line. Skip empty lines.',
      'reading = 0\nfor line in log.splitlines():\n    if line.strip():\n        reading = int(line)',
      'reading = 0\nfor line in log.splitlines():\n    if line.strip():\n        reading += int(line)',
      a + b + c,
      'Keep the old total when another line arrives.',
    ],
    [
      'Missing bins',
      'Add all readings by sensor name and return the north total.',
      'totals = {}\nfor key, value in events:\n    totals[key] = value\nreading = totals["north"]',
      'totals = {}\nfor key, value in events:\n    totals[key] = totals.get(key,0) + value\nreading = totals["north"]',
      a + c,
      'A new key starts at zero. A second visit adds to its previous total.',
    ],
    [
      'Column telemetry',
      'Each row holds sector number and speed limit. Set column to the NumPy array of all ten speed limits. Sum it in reading.',
      'column = track[1, :]\nreading = int(column.sum())',
      'column = track[:, 1]\nreading = int(column.sum())',
      limits.reduce((s, v) => s + v, 0),
      'The first index controls rows. Which axis should use a colon?',
    ],
    [
      'Filtering',
      'Count all sectors at or below the first speed limit with a NumPy mask.',
      'reading = int((speeds < speeds[0]).sum())',
      'reading = int((speeds <= speeds[0]).sum())',
      limits.filter((x) => x <= a).length,
      'Remember the first sector itself.',
    ],
    [
      'Model error',
      'Predicted energy is a times ten. Actual is b units lower. Return absolute percentage error rounded to two decimals.',
      'reading = round((actual-model)/model*100, 2)',
      'reading = round(abs(actual-model)/model*100, 2)',
      Math.round((b * 1000) / a) / 100,
      'Absolute error has no sign. Divide by the prediction.',
    ],
    [
      'Average speed',
      'Distance grows from a to a + 3*b between times 2 and 5. Find the average rate.',
      'reading = (finish - start) / end_time',
      'reading = (finish-start) / (end_time-start_time)',
      b,
      'Use the elapsed time.',
    ],
    [
      'Robot instances',
      'Make spare a separate Rover with charge a. Changing spare must leave main unchanged.',
      'main = Rover(a)\nspare = main\nspare.charge += b\nreading = main.charge',
      'main = Rover(a)\nspare = Rover(a)\nspare.charge += b\nreading = main.charge',
      a,
      'A second name can point to the same object.',
    ],
    [
      'Battery simulation',
      'Start empty. Add each change in sequence. The battery cannot fall below zero.',
      'reading = max(0, sum(changes))',
      'reading = 0\nfor delta in changes:\n    reading = max(0,reading+delta)',
      b + c,
      'Clamp after each update, including the first.',
    ],
    [
      'Safe corridor',
      'Sum only positive readings up to the first zero. Ignore any later recovery.',
      'reading = sum(pulses)',
      'reading = 0\nfor speed in pulses:\n    if speed == 0:\n        break\n    reading += speed',
      a + b + c + d,
      'Stop reading as soon as a zero arrives.',
    ],
  ];
  const [title, goal, starter, solution, answer, hint] = tasks[w - 1];
  const setup = [
    'a, b = ' + a + ', ' + b,
    'left, right = "' + a + '", "' + b + '"',
    'a, b = ' + a + ', ' + b,
    'pulses = ' + JSON.stringify(fuel),
    'limits = ' + JSON.stringify(limits),
    'log = ' + JSON.stringify(' ' + a + '\n' + b + '\n\n' + c + ' '),
    'events = [("north", ' + a + '), ("west", ' + b + '), ("north", ' + c + ')]',
    'import numpy as np\ntrack = np.array(' + JSON.stringify(csv) + ')',
    'import numpy as np\nspeeds = np.array(' + JSON.stringify(limits) + ')',
    'model, actual = ' + 10 * a + ', ' + (10 * a - b),
    'start, finish = ' + a + ', ' + (a + 3 * b) + '\nstart_time, end_time = 2, 5',
    'class Rover:\n    def __init__(self, charge):\n        self.charge = charge\na, b = ' + a + ', ' + b,
    'changes = ' + JSON.stringify([-a, b, c]),
    'pulses = ' + JSON.stringify(fuel),
  ][w - 1];
  return { week: w, title, goal, setup, starter, solution, answer, hint, limits };
}
export function gateProgram(q, code, policy = '') {
  const sensors = [0, 1].map((i) =>
    gate(
      q.week,
      q.limits.map((v, j) => 2 + ((v - 1 + i + j * (1 + i)) % 5)),
    ),
  );
  if (q.week === 4) {
    sensors[0].setup = 'pulses = [3, 0, 1]';
    sensors[0].answer = 1;
    sensors[1].setup = 'pulses = [5, 4, 2, 0, 6, 3]';
    sensors[1].answer = 3;
  }
  const cases = [...sensors, q].map((task) => {
    const check =
      task.week === 8
        ? '\nif not isinstance(column,np.ndarray) or column.shape!=(10,) or not np.array_equal(column,' +
          JSON.stringify(task.limits) +
          '):\n    raise ValueError("Select all ten speeds from the second column.")'
        : '';
    return (
      task.setup + '\n' + code + check + '\n_checks.append(abs(float(reading)-' + task.answer + ') < 0.000001)'
    );
  });
  return (
    '_checks = []\n' +
    cases.join('\n') +
    '\n_gate = float(reading) if all(_checks) else -1\nlimits = ' +
    JSON.stringify(q.limits) +
    '\n' +
    policy +
    '\nsamples = [_gate]' +
    (policy ? ' + list(samples)' : '')
  );
}
export const verified = (q, v) => Number.isFinite(v) && Math.abs(q.answer - v) < 1e-6;
