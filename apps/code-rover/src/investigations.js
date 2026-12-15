import { diagnostic } from './voyage-data.js';
import { notebookQueue, pitfalls } from './learning-data.js';
import { weakest } from './recall.js';
import { today } from './study-bank.js';

// Each case has a surprising observation, a discriminating experiment and
// rival explanations. The live games use separate cases.
const cases = [
  [
    'The missing fuel',
    'print(19 // 5 * 5)',
    '15',
    'print(19 % 5)',
    '4',
    'Whole packs leave four units unused.',
    'Multiplication happens before floor division.',
    'Floor division rounds to the nearest integer.',
    'Try marking complete packs of five.',
  ],
  [
    'The runaway label',
    'tag = "03"\nprint(2 * tag)',
    '0303',
    'tag = "03"\nprint(2 * int(tag))',
    '6',
    'Multiplying text repeats the whole string.',
    'Python adds three to itself.',
    'The leading zero changes the number base.',
    'What type is tag?',
  ],
  [
    'The silent transmitter',
    'def send(n):\n    n += 5\nprint(send(2))',
    'None',
    'def send(n):\n    return n + 5\nprint(send(2))',
    '7',
    'The function ends without returning a value.',
    'The local number resets to zero.',
    'The call never enters the function.',
    'Which line sends a result back?',
  ],
  [
    'The skipped sample',
    'i = 1\nwhile i < 6:\n    i += 2\nprint(i)',
    '7',
    'print(list(range(1, 7, 2)))',
    '[1, 3, 5]',
    'The condition is checked before each addition.',
    'The loop stops exactly at six.',
    'The increment runs once after the loop ends.',
    'Write down the last value that enters the loop.',
  ],
  [
    'The phantom edit',
    'logs = [[2]]\nb = logs.copy()\nb[0].append(9)\nprint(logs)',
    '[[2, 9]]',
    'a = [[2]]\nb = a.copy()\nprint(a is b, a[0] is b[0])',
    'False True',
    'A shallow copy still shares the inner list.',
    'Both outer lists are the same object.',
    'A copy duplicates every nested object.',
    'Compare the identities at each depth.',
  ],
  [
    'The vanishing rows',
    'from io import StringIO\nf = StringIO("a\\nb\\n")\nlist(f)\nprint(len(f.readlines()))',
    '0',
    'from io import StringIO\nf = StringIO("a\\nb\\n")\nlist(f)\nf.seek(0)\nprint(len(f.readlines()))',
    '2',
    'The first read left the cursor at the end.',
    'list deletes the file contents.',
    'readlines skips single letters.',
    'Try rewinding the stream.',
  ],
  [
    'The absent key',
    'd = {"red": 2}\nd.get("blue", 3)\nprint(len(d))',
    '1',
    'd = {}\nprint(d.get("blue", 3), d)',
    '3 {}',
    'get returns a default without inserting a key.',
    'get inserts a new key with value three.',
    'len sums the values in the dictionary.',
    'Print the dictionary itself.',
  ],
  [
    'The rotated sensor',
    'import numpy as np\nm = np.array([[2,4,6],[1,3,5]])\nprint(m.sum(axis=0).tolist())',
    '[3, 7, 11]',
    'import numpy as np\nm = np.array([[2,4,6],[1,3,5]])\nprint(m.sum(axis=1).tolist())',
    '[12, 9]',
    'Reducing axis zero combines rows within each column.',
    'Axis zero takes the first row only.',
    'Reducing axis zero produces one total per row.',
    'Count how many columns survive.',
  ],
  [
    'The stubborn reading',
    'import numpy as np\nt = np.array([2,4,7])\nt[t > 3][0] = 0\nprint(t.tolist())',
    '[2, 4, 7]',
    'import numpy as np\nt = np.array([2,4,7])\nt[t > 3] = 0\nprint(t.tolist())',
    '[2, 0, 0]',
    'The chained assignment edits a temporary selection.',
    'No reading satisfies the mask.',
    'NumPy arrays cannot be changed.',
    'Compare assigning through a mask with editing the selected result.',
  ],
  [
    'The lopsided error',
    'def miss(ref, obs):\n    return 100 * abs(obs-ref) / ref\nprint(miss(20,30), miss(30,20) > 40)',
    '50.0 False',
    'print(10 / 20 > 10 / 30)',
    'True',
    'The absolute gap stays fixed but the reference changes.',
    'abs always makes both percentages equal.',
    'Division discards all fractional digits.',
    'Which measurement is in the denominator?',
  ],
  [
    'The misleading average',
    'speed = [2, 8]\nprint(sum(speed)/len(speed))',
    '5.0',
    'print((2*3 + 8*1) / 4)',
    '3.5',
    'A simple mean gives both readings equal weight.',
    'The first calculation weights by travel time.',
    'The first calculation adds the distances.',
    'Try three hours at the first speed and one at the second.',
  ],
  [
    'The shared manifest',
    'class Ship:\n    cargo = []\na,b = Ship(),Ship()\na.cargo.append(3)\nprint(b.cargo)',
    '[3]',
    'class Ship:\n    def __init__(self):\n        self.cargo = []\na,b = Ship(),Ship()\na.cargo.append(3)\nprint(b.cargo)',
    '[]',
    'Both instances find the same class list.',
    'The constructor copied the first ship.',
    'Every list in Python shares its contents.',
    'Find where the list is created.',
  ],
  [
    'The repeating storm',
    'import random\nprint(len({random.Random(4).random() for _ in range(5)}))',
    '1',
    'import random\nr = random.Random(4)\nprint(len({r.random() for _ in range(5)}))',
    '5',
    'Creating a generator each time restarts the same sequence.',
    'A fixed seed always produces one constant value.',
    'A set keeps all repeated values.',
    'Move generator construction outside the trial loop.',
  ],
  [
    'The abandoned parcel',
    'bag = []\nfor mass in [2,9,3]:\n    if mass > 5:\n        break\n    bag.append(mass)\nprint(bag)',
    '[2]',
    'print([x for x in [2,9,3] if x <= 5])',
    '[2, 3]',
    'The first heavy parcel ends the entire loop.',
    'break skips only the heavy parcel.',
    'append replaces every earlier item.',
    'Does the third parcel reach the test?',
  ],
];
export function investigation(w, seed = 0) {
  const [title, code, answer, experiment, evidence, why, a, b, hint] = cases[w - 1];
  const key = (w + seed) % 3,
    options = [];
  options[key] = why;
  options[(key + 1) % 3] = a;
  options[(key + 2) % 3] = b;
  return { title, code, answer, experiment, evidence, why, options, key, hint };
}

export function revisionRoute(data, w, day = today()) {
  const cycle = Math.floor((day + 3) / 7);
  const row = (data['casebook-' + w] ??= {});
  if (row.weekly?.[0] === cycle) {
    return row.weekly.slice(2).map((encoded) => {
      const week = Math.floor(encoded / 10),
        index = encoded % 10;
      const count = data['log-' + week]?.['issue' + index];
      return { week, index, count, label: count ? pitfalls[index] : diagnostic(week).idea };
    });
  }
  const issues = notebookQueue(data).filter((r) => r.week <= w && !r.retried);
  const route = [];
  for (const issue of [
    ...issues,
    ...weakest(data, w, 14, day, w).map((r) => ({ week: r.w, label: diagnostic(r.w).idea, index: 9 })),
  ]) {
    if (!route.some((r) => r.week === issue.week)) route.push(issue);
    if (route.length === 3) break;
  }
  // [local calendar week, completed stops, one topic/error pair per stop]
  row.weekly = [cycle, 0, ...route.map((r) => r.week * 10 + r.index)];
  return route;
}
