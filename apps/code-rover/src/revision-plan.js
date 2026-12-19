import {recallNeed} from './retention.js';
import { revisionLevel, unsolved } from './field-revision.js';
import { reviewList } from './after-class.js';
import { today } from './study-bank.js';

const inRange = (v, a, b) => Number.isSafeInteger(v) && v >= a && v <= b;
export const validSchedule = (s) =>
  Array.isArray(s) &&
  [7, 14, 28].includes(s.length - 4) &&
  inRange(s[0], 0, 1000000) &&
  inRange(s[1], 1, 14) &&
  inRange(s[2], 0, 65535) &&
  inRange(s[3], 0, 2 ** (s.length - 4) - 1) &&
  s.slice(4).every((w) => inRange(w, 1, s[1]));
export function mergeSchedule(a, b, baseline) {
  if (!a || a[0] < b[0]) return b.slice();
  if (a[0] > b[0]) return a;
  const same = a.every((x, i) => i === 3 || x === b[i]) && a.length === b.length;
  if (same) return a.map((x, i) => (i === 3 ? x | b[3] : x));
  return JSON.stringify(a) === JSON.stringify(baseline) ? b.slice() : a;
}
export function createSchedule(data, week, days, seed, day = today()) {
  const rank = Array.from({ length: week }, (_, i) => i + 1).map((w) => {
    const last = data['lens-' + w];
    const due = reviewList(data, day).some((x) => x.w === w && !x.outcome && x.due <= 0);
    const priority =
      1 +
      recallNeed(data,w,day)+
      (last?.papers?.[0]?4-last.papers[0][1]:0)+
      revisionLevel(data, w) +
      Number(unsolved(data, w)) * 3 +
      Number(due) * 3 +
      Number(!last?.practice?.length) +
      Number(!!data['academy-' + w]?.needsReview) * 2;
    return { w, priority, count: 0 };
  });
  const tasks = [];
  for (let i = 0; i < days; i++) {
    const next = rank
      .filter((r) => week === 1 || tasks.at(-1) !== r.w)
      .sort((a, b) => b.priority / (1 + b.count) - a.priority / (1 + a.count) || b.w - a.w)[0];
    tasks.push(next.w);
    next.count++;
  }
  return [day, week, seed, 0, ...tasks];
}

// A new input is attached to an actual released hour when one is available.
// The training sheet retains no room, seat, bid or individual response.
export function networkQuestion(w, seed, context) {
  const [, , water = 4, sun = 6, cars = 3] = context || [];
  const x = water + 1 + (seed % 9),
    y = sun + 1 + (Math.floor(seed / 9) % 5),
    z = cars + 1 + (Math.floor(seed / 45) % 4);
  const capacity = x + z;
  const rows = [
    [
      'Power budget',
      x + ' panels give ' + y + ' units each. Reserve ' + z + ' units. What remains?',
      x * y - z,
      x + ' * ' + y + ' - ' + z,
      'Multiply before subtracting the single reserve.',
    ],
    [
      'Packing',
      x + ' permits go into packs of three. How many loose permits?',
      x % 3,
      x + ' % 3',
      'The remainder counts unpacked permits.',
    ],
    [
      'Flow function',
      'supply(a, b) returns twice a plus b. Evaluate supply(' + x + ', ' + y + ').',
      2 * x + y,
      '2 * ' + x + ' + ' + y,
      'Bind both arguments in order.',
    ],
    [
      'Overflow',
      'An alarm returns 1 only above ' + y + ' mm. The new reading is ' + x + '. Return 0 or 1.',
      Number(x > y),
      'int(' + x + ' > ' + y + ')',
      'Equality is outside the alarm condition.',
    ],
    [
      'Dispatch queue',
      'Read index 1 of [' + x + ', ' + z + ', ' + y + '].',
      z,
      '[' + x + ', ' + z + ', ' + y + '][1]',
      'The first index is zero.',
    ],
    [
      'Total solar supply',
      'Supply rises from 1 to ' + y + ' units inclusive. Total?',
      (y * (y + 1)) / 2,
      'sum(range(1, ' + (y + 1) + '))',
      'Stop just after the last required value.',
    ],
    [
      'Missing sensor',
      'A register holds only key "east". The west fallback is ' +
        z +
        '. What does get("west", ' +
        z +
        ') return?',
      z,
      '{"east": ' + x + '}.get("west", ' + z + ')',
      'Missing keys use the supplied default.',
    ],
    [
      'Sensor array',
      'Array rows are [' + x + ', ' + y + '] and [' + z + ', ' + (x + 1) + ']. Sum column index 1.',
      y + x + 1,
      'a[:, 1].sum() = ' + y + ' + ' + (x + 1),
      'Select both rows and just the second column.',
    ],
    [
      'High water',
      'Count readings strictly above ' + x + ' in [' + x + ', ' + (x + 1) + ', ' + z + '].',
      1 + Number(z > x),
      'sum(v > ' + x + ' for v in [' + x + ', ' + (x + 1) + ', ' + z + '])',
      'Equality contributes zero to a strict mask.',
    ],
    [
      'Sensor calibration',
      'Model = 10 mm. Observed = ' + x + ' mm. Absolute percentage error relative to model?',
      Math.abs(x - 10) * 10,
      '100 * abs(' + x + ' - 10) / 10',
      'Divide by the model and use the magnitude.',
    ],
    [
      'Vehicle motion',
      'A truck moves from ' + x + ' m to ' + (x - 2 * y) + ' m in two seconds. Signed mean velocity in m/s?',
      -y,
      '(' + (x - 2 * y) + ' - ' + x + ') / 2',
      'Use final position minus initial, including the sign.',
    ],
    [
      'Shared state',
      'A tank holds ' +
        x +
        ' L. A second name refers to that same tank and adds ' +
        z +
        ' L. Original tank volume?',
      x + z,
      x + ' + ' + z,
      'The two names identify one tank.',
    ],
    [
      'Battery storage',
      'Charge starts at ' + x + '. Add ' + y + ' and cap at ' + capacity + '. Then draw 1. Charge left?',
      Math.min(x + y, capacity) - 1,
      'min(' + capacity + ', ' + x + ' + ' + y + ') - 1',
      'Clamp after charging, before the next draw.',
    ],
    [
      'Fail-safe shutdown',
      'Sum pump deliveries before the first zero in [' + x + ', ' + y + ', 0, ' + z + '].',
      x + y,
      x + ' + ' + y,
      'Stop on the first zero even if the next reading recovers.',
    ],
  ];
  const [title, question, answer, working, why] = rows[w - 1];
  return { title, question, answer, working, why };
}
