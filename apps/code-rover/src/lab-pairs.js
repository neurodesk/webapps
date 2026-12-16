// [question, scaffold, A, B, output A, output B, conceptual prompt, explanation]
// Both programs run in the local Python kernel. No source goes to the room.
const pairs = [
  [
    'Which operation is done first?',
    'rate = 3\nminutes = 4\nprint(?)',
    '2 + rate * minutes',
    '(2 + rate) * minutes',
    14,
    20,
    'Circle the expression evaluated first.',
    'Parentheses change what gets multiplied. A fixed fee is different from an extra rate.',
  ],
  [
    'When does the reading become a number?',
    'a = "4"\nb = "2"\nprint(?)',
    'int(a + b)',
    'int(a) + int(b)',
    42,
    6,
    'What types reach the plus sign?',
    'Adding two strings joins them. Conversion before addition changes what + does.',
  ],
  [
    'Where does the result go?',
    'x = 3\ndef bump(x):\n    return x + 4\n?\nprint(x)',
    'bump(x)',
    'x = bump(x)',
    3,
    7,
    'Track x in the caller and the function separately.',
    'Returning a number sends it back. Only the assignment updates x in the caller.',
  ],
  [
    'Is there power for one more step?',
    'charge = 6\nsteps = 0\nwhile charge ? 2:\n    charge -= 2\n    steps += 1\nprint(steps)',
    '>',
    '>=',
    2,
    3,
    'Test the loop when charge equals two.',
    'Including the boundary allows one last step and leaves zero charge.',
  ],
  [
    'Which name points to the original?',
    'log = [6, 4]\ncopy = ?\ncopy[0] = 1\nprint(sum(log))',
    'log',
    'log[:]',
    5,
    10,
    'Look at the object numbers before the edit.',
    'A slice allocates a separate list. Assignment alone gives an object another name.',
  ],
  [
    'Which readings are accepted?',
    'rows = [" 8 ", "x", "2"]\ns = 0\nfor raw in rows:\n    if raw?.isdigit():\n        s += int(raw)\nprint(s)',
    '',
    '.strip()',
    2,
    10,
    'Test each character in the first field.',
    'Whitespace makes isdigit false. Strip it before deciding which readings to convert.',
  ],
  [
    'How many samples have we seen?',
    'counts = {}\nfor k in ["A","B","A"]:\n    counts[k] = counts.get(k, ?) + 1\nprint(counts["A"])',
    '0',
    '1',
    2,
    3,
    'Does the default apply on the second visit?',
    'The default is the count before the first visit. Starting at one creates a phantom reading.',
  ],
  [
    'Did you select a station or a time?',
    'import numpy as np\na = np.array([[1, 8], [2, 3]])\ns = a[?]\nprint(int(s.sum()))',
    ':, 1',
    '1, :',
    11,
    5,
    'Draw a grid with times down the page and stations across it.',
    'The first index selects rows. A colon keeps that entire axis.',
  ],
  [
    'Is the trigger inclusive?',
    'import numpy as np\nt = np.array([4,5,8])\nhot = t[t ? 5]\nprint(int(hot.sum()))',
    '>',
    '>=',
    8,
    13,
    'Try a value exactly at the trigger.',
    'A mask that includes equality keeps the reading of five as well.',
  ],
  [
    'Can a percentage error be negative here?',
    'expected = 8\nobserved = 6\ngap = ?\nprint(round(100 * gap / expected))',
    'observed - expected',
    'abs(observed - expected)',
    -25,
    25,
    'Is the question asking for direction or size?',
    'Signed error distinguishes a shortfall. Absolute error measures the size of the gap.',
  ],
  [
    'Does a clock reading give a duration?',
    't = [2, 6]\nx = [1, 13]\ndt = ?\nprint(round((x[1]-x[0])/dt))',
    't[1]',
    't[1]-t[0]',
    2,
    3,
    'Shift both times forward by one. Should velocity change?',
    'Elapsed time is the difference between timestamps, independent of the origin.',
  ],
  [
    'How many carts exist?',
    'class Cart:\n    def __init__(self):\n        self.x = 2\na = Cart()\nb = ?\nb.x += 3\nprint(a.x)',
    'a',
    'Cart()',
    5,
    2,
    'Count constructor calls and compare object numbers.',
    'Two names can reach the same cart. A constructor call creates a distinct cart.',
  ],
  [
    'What happens when demand comes first?',
    'water = 1\nfor change in [-4,5]:\n    water = ?\nprint(max(0, water))',
    'water + change',
    'max(0, water + change)',
    2,
    5,
    'Can an empty tank owe water to the next step?',
    'A physical tank cannot go below zero. Applying the limit after each step changes what can accumulate.',
  ],
  [
    'Can the rover skip an unaffordable leg?',
    'left = 6\nfor cost in [2,8,1]:\n    if cost > left:\n        ?\n    left -= cost\nprint(left)',
    'break',
    'continue',
    4,
    3,
    'Follow execution after the expensive second leg.',
    'Break exits the loop. Continue skips just that iteration and tries the third leg.',
  ],
];
export function twin(w) {
  const [question, template, a, b, first, second, prompt, why] = pairs[w - 1];
  return {
    question,
    programs: [a, b].map((code) => template.replace('?', code)),
    answers: [first, second].map(String),
    prompt,
    why,
  };
}
export function calibrate(record, confidence, right) {
  if (record.review) return;
  // A single value keeps the first reply and its certainty together across tabs.
  record.review = confidence + (right ? 0 : 3);
}
export function profile(data) {
  return Array.from({ length: 14 }, (_, i) => ({ week: i + 1, r: data['book-' + (i + 1)] }))
    .filter((x) => x.r?.review >= 1 && x.r.review <= 6)
    .map(({ week, r }) => ({ week, confidence: ((r.review - 1) % 3) + 1, correct: r.review <= 3 }));
}
export function difference(a, b) {
  if (!a || !b) return 'One trace has ended.';
  const changed = [];
  for (const scope of ['names', 'local']) {
    const left = new Map(a[scope]),
      right = new Map(b[scope]);
    for (const name of new Set([...left.keys(), ...right.keys()]))
      if (left.get(name) !== right.get(name)) changed.push((scope === 'local' ? 'local ' : '') + name);
  }
  if (a.output !== b.output) changed.push('printed output');
  if (a.line !== b.line || a.event !== b.event) changed.push('control flow');
  return changed.length ? 'Different · ' + changed.join(', ') : 'Same visible state';
}
