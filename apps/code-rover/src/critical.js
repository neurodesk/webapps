import { node, action, box, group, status, note, codeBlock, field } from './study-tools.js';

// Original model-style suggestions. The reasoning check is separate from
// executing the student's repair on new inputs.
export const reviews = [
  [
    'Invented method',
    'Return the average of a non-empty list of numbers.',
    'return x.average()',
    'return sum(x) / len(x)',
    ['The divisor must be a float', 'A built-in list has no average method', 'The result must be rounded'],
    1,
    'A list exposes count and index. Check the interface before relying on a plausible method.',
    'total = 0\n    for reading in x:\n        total += reading\n    return total / len(x)',
    ['solve([3, 5]) == 4', 'solve([2, 3, 6, 7]) == 4.5', 'solve([-5, 9]) == 2'],
  ],
  [
    'Broken assumption',
    'Count all zero readings, including repeats.',
    'return int(0 in x)',
    'return x.count(0)',
    [
      'Zero is not a number',
      'Membership only tells you whether a zero exists',
      'Sets always keep repeated values',
    ],
    1,
    'Try comparing a sample with one zero and a sample with two.',
    'return sum(1 for v in x if v == 0)',
    ['solve([0, 0, 3]) == 2', 'solve([]) == 0', 'solve([1, 0]) == 1'],
  ],
  [
    'Aliasing',
    'Return a new sorted list and preserve the original list.',
    'y = x\n    y.sort()\n    return y',
    'return sorted(x)',
    [
      'Two names share the same mutable object',
      'The list has to be reversed first',
      'Sort creates a copy automatically',
    ],
    0,
    'Use Visualise to compare the reference numbers before and after the sort.',
    'y = x[:]\n    y.sort()\n    return y',
    [
      'solve([2, 1]) == [1, 2]',
      '(lambda a: solve(a) is not a and a == [4, 2])([4, 2])',
      'solve([3, 1, 3]) == [1, 3, 3]',
    ],
  ],
  [
    'Empty input',
    'Return the maximum reading, or None for no readings.',
    'return max(x) if any(x) else None',
    'return max(x) if x else None',
    [
      'The maximum is always positive',
      'None is the same as zero',
      'A nonempty list of zeros fails the truth test',
    ],
    2,
    'Compare any([0]) with bool([0]). The contract asks about the container.',
    'return max(x, default=None)',
    ['solve([]) is None', 'solve([0, 0]) == 0', 'solve([-2, -4]) == -2'],
  ],
  [
    'Off by one',
    'Count all pairs of neighbouring values that increase.',
    'return sum(x[i] < x[i+1] for i in range(len(x)))',
    'return sum(x[i] < x[i+1] for i in range(len(x)-1))',
    ['The first pair is counted twice', 'The final read goes past the end', 'range only works on strings'],
    1,
    'A sequence of n items has n − 1 overlapping adjacent pairs.',
    'return sum(a < b for a, b in zip(x, x[1:]))',
    ['solve([2, 2, 3]) == 1', 'solve([5]) == 0', 'solve([7, 4, 5, 8]) == 2'],
  ],
  [
    'Algorithm choice',
    'Return the number of distinct labels in a list of strings.',
    'return len([v for v in x if x.count(v) == 1])',
    'return len(set(x))',
    ['The suggestion drops repeated labels entirely', 'Strings cannot be compared', 'len ignores empty strings'],
    0,
    'Compare distinct labels with labels occurring exactly once. Repeated full scans also do unnecessary work.',
    'seen = {}\n    for label in x:\n        seen[label] = True\n    return len(seen)',
    ['solve(["a", "a", "b"]) == 2', 'solve([]) == 0', 'solve(["","a",""]) == 2'],
  ],
];
export const definition = (body) => 'def solve(x):\n    ' + body;
export function auditLesson(panel, player, execute, stop) {
  let index = 0;
  function show() {
    stop();
    const [title, goal, bad, , reasons, correct, why, alternative, checks] = reviews[index];
    const id = 'audit-' + index;
    const input = node('textarea', '', 'rover-notes');
    input.id = 'auditCode';
    input.spellcheck = false;
    input.rows = 7;
    input.value = definition(bad);
    input.setAttribute('aria-label', 'Repair the suggested function');
    let selected = -1;
    const reason = field(
      'reasonChoice',
      'Explain what goes wrong',
      [[-1, 'Choose an explanation'], ...reasons.map((v, i) => [i, v])],
      selected,
      (v) => {
        selected = Number(v);
      },
    );
    const report = status('auditReport');
    const comparison = node('div', '', 'rover-stack');
    const submit = action('auditRun', 'Check reasoning and repair', async () => {
      if (selected !== correct) {
        report.textContent =
          selected < 0
            ? 'Explain the defect before running your repair.'
            : 'Try a counterexample and reconsider that explanation.';
        return;
      }
      submit.disabled = true;
      report.textContent = 'Checking with Python…';
      const result = await execute({ checks: checks.map((q) => ['Behaviour', q]) }, input.value, report);
      submit.disabled = false;
      if (!result) return;
      const miss = result.checks.indexOf(false);
      if (miss !== -1) {
        report.textContent = 'Reasoning accepted. Repair the case ' + checks[miss] + '.';
        return;
      }
      player.data[id] = true;
      player.save();
      report.textContent = '✓ Reviewed and repaired · ' + why;
      comparison.replaceChildren(
        box(
          node('strong', 'Your algorithm'),
          codeBlock(input.value),
          node('strong', 'A human-written alternative'),
          codeBlock(definition(alternative)),
          node('span', 'Which approach is easier to check? Compare the work done for a list of 1,000 items.'),
          action('nextAudit', 'Next review →', () => {
            index = (index + 1) % reviews.length;
            show();
          }),
        ),
      );
    });
    input.oninput = () => {
      stop();
      comparison.replaceChildren();
      report.textContent = '';
    };
    panel.replaceChildren(
      field(
        'auditChoice',
        'Review case',
        reviews.map(([name], i) => [i, (player.data['audit-' + i] ? '✓ ' : '') + name]),
        index,
        (v) => {
          index = Number(v);
          show();
        },
      ),
      node('strong', title, 'rover-title'),
      node('p', goal),
      note('A simulated AI suggestion. Diagnose the error, then write your own repair. Both parts are required.'),
      box(node('strong', 'Suggested code'), codeBlock(definition(bad)), reason, input, group(submit), report),
      comparison,
    );
  }
  show();
}
