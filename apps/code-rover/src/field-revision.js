import { notebookQueue } from './learning-data.js';
import { reviewList } from './after-class.js';

// [attempt id, variant, first outcome (0 open, 1 miss, 2 hit), help, repaired, first integer].
const valid = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
export function validAttempts(list) {
  return (
    Array.isArray(list) &&
    list.length <= 10 &&
    list.every(
      (row) =>
        Array.isArray(row) &&
        row.length === 6 &&
        valid(row[0], 1, Number.MAX_SAFE_INTEGER) &&
        valid(row[1], 0, 65535) &&
        valid(row[2], 0, 2) &&
        valid(row[3], 0, 2) &&
        valid(row[4], 0, 1) &&
        valid(row[5], -1000000, 1000000) &&
        (!row[4] || row[2] === 1),
    ) &&
    new Set(list.map((r) => r[0])).size === list.length
  );
}
export function combineAttempts(a = [], b = []) {
  const rows = new Map();
  for (const r of [...a, ...b]) {
    const old = rows.get(r[0]);
    if (!old) {
      rows.set(r[0], r.slice());
      continue;
    }
    if (old[1] !== r[1]) continue;
    if (!old[2] || r[2] === 1) {
      old[2] = r[2];
      old[5] = r[5];
    }
    old[3] = Math.max(old[3], r[3]);
    old[4] |= r[4];
  }
  return [...rows.values()].sort((a, b) => b[0] - a[0]).slice(0, 10);
}
export function revisionLevel(data, w) {
  const tried = (data['lens-' + w]?.practice || []).filter((r) => r[2]);
  const first = tried[0],
    second = tried[1];
  if (first?.[2] === 1) return first[4] ? 1 : 2;
  if (first) return first[3] || !second || second[2] !== 2 || second[3] ? 1 : 0;
  const mistakes = notebookQueue(data).some((x) => x.week === w && !x.retried);
  const pending = reviewList(data).some((r) => r.w === w && r.rank <= 1);
  return pending || mistakes || data['academy-' + w]?.needsReview ? 2 : 1;
}
export function unsolved(data, w) {
  const r = data['lens-' + w]?.practice?.find((r) => r[2]);
  return !!r && r[2] === 1 && !r[4];
}
export function application(w, v) {
  const a = 4 + (v % 9),
    b = 2 + (Math.floor(v / 9) % 4),
    c = 1 + (Math.floor(v / 36) % 3);
  const rows = [
    [
      'Wind station',
      a + ' turbines each deliver ' + b + ' kW for ' + c + ' h. One shared pump uses 2 kWh. Net kWh?',
      a * b * c - 2,
      'Energy equals power times hours.',
      'Subtract the shared use once, after combining all turbines.',
      a + ' * ' + b + ' * ' + c + ' - 2',
    ],
    [
      'Rail ticket counter',
      'The reader supplies "' + a + '" as text. Convert to an integer and add ' + b + ' passengers. Result?',
      a + b,
      'Decide whether the operation joins text or adds counts.',
      'Apply int before adding the second group.',
      'int("' + a + '") + ' + b,
    ],
    [
      'Bridge test',
      'def stress(load):\n    return load * ' + b + '\n\nWhat is stress(' + a + ') + ' + c + '?',
      a * b + c,
      'Find the return value before evaluating the caller.',
      'The final addition happens once outside the function.',
      a + ' * ' + b + ' + ' + c,
    ],
    [
      'Fill valve',
      'A valve adds ' +
        b +
        ' L until the tank reaches at least ' +
        (a * b + c) +
        ' L. From ' +
        c +
        ' L, how many additions?',
      a,
      'Test the condition before each addition.',
      'The final full tank stops the loop without another fill.',
      '(' + (a * b + c) + ' - ' + c + ') // ' + b,
    ],
    [
      'Timetable',
      'route = [' + a + ', ' + b + ']\nold = route[:]\nroute[0] += ' + c + '\nWhat is old[0]?',
      a,
      'A slice makes another outer list.',
      'The original is updated after copying.',
      String(a),
    ],
    [
      'Flow log',
      'Strip each line in [" ' + a + ' ", "", "' + b + '"]. Skip blanks. Total numeric flow?',
      a + b,
      'Check for an empty string before converting.',
      'Convert the two remaining strings and add them.',
      a + ' + ' + b,
    ],
    [
      'Depot',
      'stock = {"C": ' + a + '}\nWhat is stock.get("B", ' + b + ') * ' + c + '?',
      b * c,
      'Check whether the requested key exists.',
      'Use the fallback value for B.',
      b + ' * ' + c,
    ],
    [
      'Traffic counters',
      'Rows at two times are [[' +
        a +
        ', ' +
        b +
        '], [' +
        c +
        ', ' +
        (a + 1) +
        ']]. What is the sum of column index 1?',
      b + a + 1,
      'Rows are times, columns are locations.',
      'Read the second value from each row.',
      b + ' + ' + (a + 1),
    ],
    [
      'Flood warning',
      'Heights are [' +
        a +
        ', ' +
        (a + b) +
        ', ' +
        (a - c) +
        ', ' +
        (a + c) +
        ']. Sum only readings strictly above ' +
        a +
        '.',
      2 * a + b + c,
      'Equality does not pass a strict mask.',
      'Add only the second and fourth readings.',
      a + b + ' + ' + (a + c),
    ],
    [
      'Model audit',
      'Predicted inflow is ' +
        a * 10 +
        ' L/s. Actual inflow is ' +
        a * (10 - c) +
        ' L/s. Absolute percentage difference relative to prediction?',
      c * 10,
      'The denominator is the prediction.',
      'Use absolute difference divided by prediction, times 100.',
      'round(abs(' + a * (10 - c) + ' - ' + a * 10 + ') / ' + a * 10 + ' * 100)',
    ],
    [
      'Bicycle brake',
      'Velocity drops from ' +
        (a + b * c) +
        ' to ' +
        a +
        ' m/s in ' +
        b +
        ' s. Signed mean acceleration in m/s²?',
      -c,
      'Subtract initial velocity from final velocity.',
      'Braking makes this acceleration negative.',
      '(' + a + ' - ' + (a + b * c) + ') // ' + b,
    ],
    [
      'Pump instances',
      'Two separate Pump objects each have ' +
        a +
        ' cycles. An alias to the second runs ' +
        b +
        ' cycles. What is the sum across both pumps?',
      2 * a + b,
      'An extra name does not create another pump.',
      'Only the second count rises.',
      a + ' + ' + a + ' + ' + b,
    ],
    [
      'Battery',
      'A battery starts at ' +
        a +
        ' Wh. Each step adds ' +
        (b + c) +
        ' Wh, consumes ' +
        b +
        ' Wh, then caps at ' +
        (a + 2 * c) +
        ' Wh. After three steps?',
      a + 2 * c,
      'Bound the state at every time step.',
      'Each step adds ' + c + ' Wh until capacity.',
      'min(' + (a + 2 * c) + ', ' + a + ' + 3 * ' + c + ')',
    ],
    [
      'Factory interlock',
      'Process [' + a + ', ' + b + ', 0, ' + (a + c) + '] until the first zero. Total units processed?',
      a + b,
      'The zero is a stop signal.',
      'The last value is never reached.',
      a + ' + ' + b,
    ],
  ];
  const [name, prompt, answer, hint, why, expression] = rows[w - 1];
  return { name, prompt, answer, hint, why, expression };
}
