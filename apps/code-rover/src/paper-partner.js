import { action, box, codeBlock, disclose, field, group, node, note, status } from './study-tools.js';
import { notebookQueue } from './learning-data.js';
import {unsolved} from './field-revision.js';
import { weakest } from './recall.js';
import { today } from './study-bank.js';

// Two approaches for each parameterised paper, including the fixed Pro paper.
export function secondAnswer(w, v) {
  const n = v + 3;
  const code = [
  `def cost(packs):\n    variable = packs * 8\n    return ${2 + v % 4} + variable`,
  'def decode(text):\n    raw = int(text)\n    return raw - 8',
  'def panels(area):\n    whole, leftover = divmod(area, 8)\n    return whole',
  'def drain(charge):\n    left = charge\n    while not left < 8:\n        left = left - 8\n    return left',
  'def tail(values):\n    return [x for i, x in enumerate(values) if i >= 8]',
  'def total(lines):\n    result = 0\n    for line in lines:\n        result += int(line.strip()) + 8\n    return result',
  'def credit(d, key):\n    if key not in d:\n        d[key] = 0\n    d[key] += 8',
  'def convert(a):\n    readings = np.take(a, 1, axis=1)\n    return np.divide(readings, 8)',
  'def hot(t):\n    mask = np.greater_equal(t, 8)\n    return t[mask]',
  'def error(actual):\n    difference = abs(8 - actual)\n    return difference * 100 / 8',
  'def velocity(a, b):\n    displacement = b - a\n    return displacement / 8',
  'class Probe:\n    def __init__(self):\n        self.x = 8\n    def step(self):\n        self.x = self.x + 1',
  'def hits(draws):\n    count = 0\n    for value in draws:\n        if value < 8 / 30:\n            count += 1\n    return count',
  'def remaining(costs):\n    used = 0\n    for value in costs:\n        if used + value > 8:\n            return 8 - used\n        used += value\n    return 8 - used',
  ][w-1];
  return (w === 8 || w === 9 ? 'import numpy as np\n' : '') + code.replace(/\b8\b/g,String(n));
}
export const otherSolutions = Array.from({length:14},(_,i)=>secondAnswer(i+1,5));

export function comparison(w, q, row) {
  const pair = node('div', '', 'rover-routes');
  pair.append(
    box(node('strong', 'Approach A'), codeBlock(q.code)),
    box(node('strong', 'Approach B'), codeBlock(otherSolutions[w - 1])),
  );
  const consent = node('input');
  consent.type = 'checkbox';
  consent.id = 'allowReview';
  const check = node('label', '', 'nd-check');
  check.append(consent, node('span', 'We agree to swap this paper or screen.'));
  const rubric = box();
  function prepare() {
    rubric.replaceChildren();
    rubric.hidden = !consent.checked;
    if (!consent.checked) return;
    const cells = q.marks.map((m, i) =>
      field(
        'criterion' + i,
        m,
        [
          ['', 'Decide'],
          [1, 'Met'],
          [0, 'Needs revision'],
        ],
        '',
        () => {
          result.textContent = '';
        },
      ),
    );
    const result = status('peerFeedback');
    rubric.append(
      ...cells,
      action('compareMarks', 'Compare with my self-mark', () => {
        const bits = cells.map((el) => el.querySelector('select').value);
        if (bits.includes('')) {
          result.textContent = 'Decide on each of the three criteria first.';
          return;
        }
        const diff = q.marks.filter((m, i) => Number(bits[i]) !== (((row.handScore || 0) >> i) & 1));
        result.textContent =
          (diff.length
            ? 'Discuss these differences · ' + diff.join(' ')
            : 'You agree on all three criteria.') +
          ' Test a boundary case together, then write one improvement.';
      }),
      result,
    );
  }
  consent.onchange = prepare;
  prepare();
  return box(
    pair,
    note('Find the line where the two approaches make the same decision. Try the boundary test in both.'),
    disclose(
      'Mark with a partner',
      note(
        'Swap only with permission. Use paper if you prefer to keep your screen private. No names, answers or peer marks are sent or saved. Untick to clear.',
      ),
      check,
      rubric,
    ),
  );
}

// Resolve repeated mistakes before filling remaining slots from spaced practice.
export function mockTopics(data, w, through, day = today()) {
  const rows = weakest(data, w, 14, day, through);
  const byWeek = new Map();
  for (const issue of notebookQueue(data)) {
    if (!issue.retried && issue.count >= 2 && !byWeek.has(issue.week)) byWeek.set(issue.week, issue);
  }
  return rows
    .map((r, i) => ({
      ...r,
      ...(byWeek.has(r.w)?{issue:byWeek.get(r.w).index}:{}),
      priority: byWeek.has(r.w) ? 100 + byWeek.get(r.w).count : unsolved(data,r.w)?90:-i,
      state: byWeek.has(r.w)
        ? byWeek.get(r.w).label + ' · repeated ' + byWeek.get(r.w).count + ' times'
        : unsolved(data,r.w)?'Engineering prediction to revisit':r.state,
    }))
    .sort((a, b) => b.priority - a.priority)
    .slice(0, 3);
}
