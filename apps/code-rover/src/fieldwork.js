const range = n => Array.from({ length: n }, (_, i) => i);
const close = (a, b) => Math.abs(a - b) < 1e-6;
const same = (a, b) => a.length === b.length && a.every((x, i) => close(x, b[i]));
const sum = xs => xs.reduce((a, b) => a + b, 0);
const round = n => Math.round(n * 100) / 100;
const limits = (xs, a, b) => xs.every(x => Number.isFinite(x) && x >= a && x <= b);
const labs = [
  ['Release the rover', 'Cover 24 m in 6 s at constant speed. Put one speed in samples.', 'speed = 2\nsamples = [speed]',
    'speed = 24 / 6\nsamples = [speed]', 'Try dividing distance by time.', 'Basalt'],
  ['Docking approach', 'Read the speed from text and coast for 5 s to the 30 m dock.', 'tag = "6"\nsamples = [int(tag) + 1]',
    'tag = "6"\nsamples = [int(tag)]', 'Read the numerical value without adding an offset.', 'Iron'],
  ['Solar station', 'Store at least 24 Wh across six hours. Never request more than the sun supplies. Minimise wasted energy.',
    'def charge(light):\n    return light // 2\nsun = [2, 4, 7, 7, 4, 2]\nsamples = [charge(s) for s in sun]',
    'def charge(light):\n    return light\nsun = [2, 4, 7, 7, 4, 2]\nsamples = [charge(s) for s in sun]',
    'Each reading is one hour at the given power in watts.', 'Quartz'],
  ['Crater maze', 'Reach the beacon at (4, 3). Start at (0, 0). East 0, south 1, west 2, north 3. Avoid the red cells.',
    'samples = []\nwhile len(samples) < 4:\n    samples.append(0)\nsamples += [1] * 3',
    'samples = []\nwhile len(samples) < 3:\n    samples.append(1)\nsamples += [0] * 4',
    'Try going south before heading east. A shorter path uses less energy.', 'Olivine'],
  ['Repair the route', 'Remove the duplicate 3 m reading. Send cumulative positions in order, from 0 to 11 m.',
    'route = [0, 3, 3, 8, 11]\nsamples = route[:]',
    'route = [0, 3, 3, 8, 11]\nsamples = route[:2] + route[3:]',
    'Take one slice before the duplicate and one after it.', 'Feldspar'],
  ['Radio convoy', 'Read the strings as distances in metres. Ignore the dropout. Report cumulative position after each valid leg.',
    'samples = []\nx = 0\nfor line in [" 2", "?", "4", " 3 "]:\n    if line.strip().isdigit():\n        x = int(line)\n        samples.append(x)',
    'samples = []\nx = 0\nfor line in [" 2", "?", "4", " 3 "]:\n    if line.strip().isdigit():\n        x += int(line)\n        samples.append(x)',
    'Add to the previous position before appending.', 'Silica'],
  ['Autopilot recovery', 'Decode the radio commands and reach (4, 3). East 0, south 1. Avoid the craters.',
    'directions = {"E": 1, "S": 0}\nsamples = [directions[c] for c in "SSSEEEE"]',
    'directions = {"E": 0, "S": 1}\nsamples = [directions[c] for c in "SSSEEEE"]',
    'Check the dictionary values against the compass.', 'Graphite'],
  ['Thermal camera', 'Calibrate all 12 pixels by subtracting 5 °C. Preserve row order. Find the hot region on the image.',
    'import numpy as np\nraw = np.array([[30,32,33,30],[31,66,70,34],[30,55,49,28]])\nsamples = (raw + 5).ravel()',
    'import numpy as np\nraw = np.array([[30,32,33,30],[31,66,70,34],[30,55,49,28]])\nsamples = (raw - 5).ravel()',
    'ravel() flattens the rows after the calibration.', 'Hematite'],
  ['Temperature desk', 'Mark each reading strictly above 40 °C as 1. Plot the raw readings against seconds with labelled axes.',
    'import numpy as np\nimport matplotlib.pyplot as plt\nt = np.array([22, 40, 43, 39, 50, 32])\nsamples = (t >= 40).astype(int)\nplt.plot(t)\nplt.xlabel("Time (s)")\nplt.ylabel("Temperature (°C)")\nplt.show()',
    'import numpy as np\nimport matplotlib.pyplot as plt\nt = np.array([22, 40, 43, 39, 50, 32])\nsamples = (t > 40).astype(int)\nplt.plot(t)\nplt.xlabel("Time (s)")\nplt.ylabel("Temperature (°C)")\nplt.show()',
    'Equality is within the operating limit. Keep the raw plot separate from the alarm mask.', 'Copper'],
  ['Check wheel slip', 'Report absolute percentage errors relative to each model prediction. Compare against the 15% limit.',
    'model = [10, 20, 30, 40, 50]\nactual = [9, 24, 30, 36, 35]\nsamples = [100 * abs(a-m) / a for a,m in zip(actual,model)]',
    'model = [10, 20, 30, 40, 50]\nactual = [9, 24, 30, 36, 35]\nsamples = [100 * abs(a-m) / m for a,m in zip(actual,model)]',
    'The denominator is the model. Which two intervals need investigation?', 'Nickel'],
  ['Stop at the beacon', 'Choose six 1 s accelerations in −2 to +2 m/s². Start and stop at rest, coast to 16 m without reversing.',
    'samples = [1, 1, 0, 0, -1, -1]',
    'samples = [2, 2, 0, 0, -2, -2]',
    'For each second distance increases by the mean of the initial and final speeds.', 'Titanium'],
  ['Sample fleet', 'Move the first rover 4 m and the other 7 m. Send both positions after each command, in A, B order.',
    'class Rover:\n    def __init__(self):\n        self.x = 0\n    def drive(self, d):\n        self.x += d\na = Rover()\nb = a\na.drive(4)\nsamples = [a.x, b.x]\nb.drive(7)\nsamples += [a.x, b.x]',
    'class Rover:\n    def __init__(self):\n        self.x = 0\n    def drive(self, d):\n        self.x += d\na = Rover()\nb = Rover()\na.drive(4)\nsamples = [a.x, b.x]\nb.drive(7)\nsamples += [a.x, b.x]',
    'Construct a separate object for each rover.', 'Cobalt'],
  ['Dust storm trials', 'Estimate reliability with 100 random trials. Recharge before a storm to survive at least 80 trials. Report a 0 or 1 per trial.',
    'from random import Random\nrng = Random(7)\nreserve = 2\nsamples = [int(reserve >= rng.uniform(0, 5)) for _ in range(100)]',
    'from random import Random\nrng = Random(7)\nreserve = 4.5\nsamples = [int(reserve >= rng.uniform(0, 5)) for _ in range(100)]',
    'Change reserve in the 0–5 range. Changing the seed gives a fresh sample.', 'Magnetite'],
  ['Mars rescue', 'Reach (4, 3) via the pod at (2, 2) with at most 9 moves. East 0, south 1, west 2, north 3.',
    'def route():\n    return [1, 1, 1] + [0] * 4\nsamples = route()',
    'def route():\n    return [1, 1, 0, 0, 1, 0, 0]\nsamples = route()',
    'The first two columns are open in row 2. Pick up the pod before heading to the base.', 'Mars ice'],
];
export const fieldwork = labs.map(([title, goal, starter, solution, hint, sample], i) =>
  ({ week: i + 1, title, goal, starter, solution, hint, sample }));

export const rocks = [[2, 0], [1, 1], [3, 1], [3, 2]];
function maze(w, values) {
  const path = [[0, 0]];
  let error, pod = false;
  for (const move of values) {
    if (!Number.isInteger(move) || move < 0 || move > 3) { error = 'Use integer directions 0–3.'; break; }
    const [x, y] = path.at(-1);
    const next = [x + [1, 0, -1, 0][move], y + [0, 1, 0, -1][move]];
    if (!limits(next, 0, 4) || next[1] > 3 || rocks.some(r => same(r, next))) {
      error = 'Blocked at move ' + path.length + '.';
      break;
    }
    path.push(next);
    if (same(next, [2, 2])) pod = true;
  }
  const ok = !error && same(path.at(-1), [4, 3]) && (w !== 14 || (pod && values.length <= 9));
  return { kind: 'maze', path, values, ok, score: Math.max(0, 100 - values.length),
    message: (error || 'Position (' + path.at(-1).join(', ') + ').') + ' ' + (path.length === 2 ? '1 move.' : (path.length - 1) + ' moves.') +
      (w === 14 ? pod ? ' Pod rescued.' : ' Pod still waiting.' : '') };
}

export function simulate(w, values, plot = false) {
  if (!Array.isArray(values) || !values.length || values.length > 120 || !limits(values, -1e6, 1e6)) {
    throw new Error('Define samples as a sequence of 1–120 finite numbers in range ±1,000,000.');
  }
  const track = (path, target, ok, message, extra = {}) =>
    ({ kind: 'track', path, target, values, ok, message, ...extra });
  const instrument = (ok, message, extra = {}) => ({ kind: 'chart', values, ok, message, ...extra });
  if (w === 1 || w === 2) {
    const duration = w === 1 ? 6 : 5;
    const d = values[0] * duration;
    const target = w === 1 ? 24 : 30;
    return track(range(duration + 1).map(t => t * values[0]), target, values.length === 1 && close(d, target),
      round(d) + ' m after ' + duration + ' s · Target ' + target + ' m');
  }
  if (w === 3) {
    const total = sum(values);
    const valid = values.length === 6 && values.every((v, i) => v >= 0 && v <= [2, 4, 7, 7, 4, 2][i]);
    return instrument(valid && total >= 24, valid ? round(total) + ' Wh stored · ' + round(26 - total) + ' Wh unused' : 'Check the six hourly limits.',
      { score: Math.max(0, Math.round(total * 10)), unit: 'W', reference: [2, 4, 7, 7, 4, 2] });
  }
  if ([4, 7, 14].includes(w)) return maze(w, values);
  if (w === 5 || w === 6) {
    const goal = w === 5 ? [0, 3, 8, 11] : [2, 6, 9];
    return track([0, ...values], goal.at(-1), same(values, goal), 'Positions (m) · ' + values.map(round).join(', '));
  }
  if (w === 8) {
    return instrument(same(values, [25, 27, 28, 25, 26, 61, 65, 29, 25, 50, 44, 23]),
      'Peak ' + round(Math.max(...values)) + ' °C · ' + values.filter(x => x > 40).length + ' pixels above 40 °C', { kind: 'heat' });
  }
  if (w === 9) return instrument(Boolean(plot) && same(values, [0, 0, 1, 0, 1, 0]),
    plot ? 'Alarms · ' + round(sum(values)) + ' · Check axis labels and units by eye.' : 'Include a visible plot using plt.show().',
    { unit: 'alarm' });
  if (w === 10) return instrument(same(values, [10, 20, 0, 10, 30]),
    'Peak error ' + round(Math.max(...values)) + '% · ' + values.filter(v => v > 15).length + ' above 15%', { unit: '%', reference: values.map(() => 15) });
  if (w === 11) {
    let speed = 0, valid = values.length === 6 && limits(values, -2, 2);
    const path = [0];
    for (const a of values) {
      path.push(path.at(-1) + speed + a / 2);
      speed += a;
      if (speed < -1e-6) valid = false;
    }
    return track(path, 16, valid && close(path.at(-1), 16) && close(speed, 0),
      round(path.at(-1)) + ' m · ' + round(speed) + ' m/s at finish' + (valid ? '' : ' · Check bounds and direction.'));
  }
  if (w === 12) return track([0, values[0], values[2] ?? 0], 7, same(values, [4, 0, 4, 7]),
    'Final positions (m) · A ' + round(values[2] ?? 0) + ' · B ' + round(values[3] ?? 0), { second: [0, values[1] ?? 0, values[3] ?? 0] });
  const valid = values.length === 100 && values.every(x => x === 0 || x === 1);
  return instrument(valid && sum(values) >= 80, valid ? sum(values) + ' / 100 trials survived' : 'Use exactly 100 binary trials.',
    { kind: 'trials', score: sum(values) });
}
