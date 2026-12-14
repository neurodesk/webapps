import { today, topic, traceCard, writing, revision } from './study-bank.js';
import { diagnostic } from './voyage-data.js';

export const names = Array.from({ length: 14 }, (_, i) => [i + 1, 'Week ' + (i + 1) + ' · ' + topic(i + 1)]);
export const confidence = ['Guessing', 'Somewhat sure', 'Very sure'];
const gaps = [1, 2, 4, 7, 14, 28];
// Only the first committed prediction for each topic on a calendar day advances spacing.
// Evidence holds the date, interval index, outcome, confidence and three separate counts.
export function recordAttempt(data, w, correct, certainty, day = today()) {
  const row = (data['cadet-' + w] ??= {});
  const [last, stage, , , days, misreads, tries] = row.evidence || [0, 0, 0, 0, 0, 0, 0];
  if (last >= day) return false;
  const pass = Number(!!correct);
  const level = !pass ? 0 : certainty === 0 ? 1 : Math.min(5, stage + 1);
  row.evidence = [
    day,
    level,
    pass,
    certainty,
    days + pass,
    misreads + Number(!correct && certainty === 2),
    tries + 1,
  ];
  return true;
}
export function readinessRows(data, day = today()) {
  return names.map(([w]) => {
    const row = data['cadet-' + w] || {},
      e = row.evidence;
    const [last, level, hit, certainty, days, over, tries] = e || [0, 0, 0, 0, 0, 0, 0];
    const due = last + gaps[level];
    const mismatch = !!last && !hit && certainty === 2;
    const state = !last
      ? 'No independent trace yet'
      : mismatch
      ? 'Confident miss · revisit'
      : !hit
      ? 'Review the last trace'
      : due <= day
      ? 'Due for recall'
      : days < 2
      ? 'First independent pass'
      : certainty === 0
      ? 'Correct · check again'
      : 'Recalled on separate days';
    return {
      w,
      last,
      due,
      level,
      hit,
      certainty,
      days,
      over,
      tries,
      mismatch,
      state,
      syntax: row.guide,
      logic: row.handScore,
    };
  });
}
export function nextWeek(data, preferred) {
  if (Number.isInteger(preferred) && preferred > 0 && preferred <= 14) return preferred;
  return names.find(([w]) => !data['week-' + w]?.solved)?.[0] || 14;
}
export function weakest(data, w, limit = 3, day = today(), through = 14) {
  const recent = revision(data, w, day);
  const weight = (r) => {
    const mission = data['week-' + r.w] || {};
    const done = mission.solved || r.last || mission.code || r.w === w || data['log-' + r.w]?.decoded;
    return (
      (r.last === day ? -500 : 0) +
      (r.mismatch ? 160 : 0) +
      (r.last && !r.hit ? 70 : 0) +
      (r.last && r.due <= day ? 75 : 0) +
      (r.last && r.due > day ? -140 : 0) +
      (done ? 46 : 0) +
      (r.w === w ? 22 : 0) +
      (r.logic != null && r.logic < 2 ? 25 : 0) +
      Math.min(30, mission.errors || 0) +
      (recent.some((x) => x.w === r.w) ? 8 : 0) -
      Math.abs(w - r.w)
    );
  };
  return readinessRows(data, day)
    .filter((r) => r.w <= through)
    .sort((a, b) => weight(b) - weight(a) || a.w - b.w)
    .slice(0, limit);
}
export function paperQuestion(w, v) {
  return { w, v, trace: traceCard(w, v), task: writing(w, v) };
}
export function markingExample(w, v) {
  const { task } = paperQuestion(w, v);
  const n = v + 3;
  const examples = [
    ['return packs * ' + n, 6, 'Include the fixed charge even for zero packs.'],
    ['return float(text) - ' + n, 5, 'The subtraction works but float does not produce the requested integer.'],
    ['return area / ' + n, 6, 'A fractional panel is not a whole panel.'],
    [
      'while charge > ' + n + ':\n        charge -= ' + n + '\n    return charge',
      6,
      'Check charge equal to the cost. This loop exits one step early.',
    ],
    ['return values[' + (n - 1) + ':]', 5, 'The slice is fresh but starts one item early.'],
    [
      'return sum(int(s.strip()) for s in lines) + ' + n,
      6,
      'The correction is needed per reading. Empty input should give zero.',
    ],
    ['d[key] = d[key] + ' + n, 5, 'Existing keys work. An absent key raises KeyError.'],
    ['return a[1, :] / ' + n, 5, 'This scales a vector, but the slice selects a row.'],
    ['return t[t > ' + n + ']', 5, 'The mask selects from t, but values equal to the threshold are lost.'],
    [
      'return 100 * (actual - ' + n + ') / ' + n,
      5,
      'It divides by the right reference but does not take the magnitude.',
    ],
    ['return (a - b) / ' + n, 5, 'Elapsed time is right. Reverse the displacement.'],
    [
      'def __init__(self):\n        self.x = ' + n + '\n    def step(self):\n        x = self.x + 1',
      6,
      'The constructor works. The step method updates a temporary name.',
    ],
    [
      'return sum(x <= ' + n + '/30 for x in draws)',
      5,
      'The count handles empty input but includes the threshold.',
    ],
    [
      'charge = ' +
        n +
        '\n    for cost in costs:\n        if cost > charge:\n            continue\n        charge -= cost\n    return charge',
      6,
      'The check protects the budget but continue still pays later costs.',
    ],
  ];
  const [body, mask, why] = examples[w - 1];
  if (v % 3 === 0)
    return {
      task,
      code: task.code.replace(':\n', '\n'),
      mask: 3,
      why: 'The missing colon costs the syntax point. Credit both correct logic steps in pseudocode.',
    };
  if (v % 3 === 2)
    return {
      task,
      code: task.code,
      mask: 7,
      why: 'All three criteria are met. Different correct approaches can earn the same credit.',
    };
  return { task, code: task.code.split('\n')[0] + '\n    ' + body, mask, why };
}
export const corrections = [
  'Write 2 × 3 on one card and the remaining term on another. Combine them only after multiplying.',
  'Join the labels “4” and “2” to get “42”. Convert them to integers first if you want 6.',
  'Draw two boxes named x. Calling a function fills a new box. Only an assignment in the caller replaces its value.',
  'Stand on the first tile. The stop tile is fenced off. Count the tiles you can stand on.',
  'Draw two arrows to one shopping list. Changing a line through either arrow changes the same sheet.',
  'Write the accumulator once above the loop. Cross out its old value only after you use it on the next pass.',
  'Give each dictionary key a drawer. A default supplies a starting value for a missing drawer. Updating the dictionary needs an assignment.',
  'Lay the array on graph paper. In a[:, 1], trace all rows down the second column. Now reverse the two indices.',
  'Make a list of yes or no flags directly under the readings. Keep one item for every yes, including ties only if equality is allowed.',
  'Imagine the reference as one full ruler. Measure the gap in ruler lengths, then multiply by 100. True division prints a float.',
  'Use two marks on a time axis. The slope is the change in position divided by the gap between times. A negative slope is allowed.',
  'Give each robot its own charge card. self selects the current card. Creating a second robot starts a new card.',
  'Lay out a row for each trial. Keep the starting state, change and ending state in three columns. Copy the last column down one row.',
  'Draw a route through the list. A break cuts the route short, while continue skips only one stop.',
];
export function explain(w, focus) {
  const q = diagnostic(w);
  return focus === 'concrete'
    ? corrections[w - 1]
    : focus === 'check'
    ? q.activity + ' Ask a partner to change one input and predict the difference.'
    : q.why + ' ' + corrections[w - 1];
}
export function atHome(data, w) {
  const issues = readinessRows(data);
  return issues.find((r) => r.w === w)?.mismatch
    ? explain(w, 'concrete')
    : diagnostic(w).idea + ' · ' + diagnostic(w).why;
}
