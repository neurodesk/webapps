import { diagnostic } from '../src/voyage-data.js';

// The second task changes the representation or control flow, not just
// constants. Keep this bank separate from the solo practice bank.
const applications = [
  [
    'distance = 18\nprint(distance - 2 ** 3 * 2)',
    2,
    32,
    'Evaluate the exponent first, then multiply before subtracting.',
  ],
  ['a = "7"\nprint(int(a + "0") - int(a))', 63, 0, 'Join text first, then convert both strings to numbers.'],
  [
    'x = 9\ndef turn(y):\n    return y - 2\nx = turn(turn(x))\nprint(x)',
    5,
    9,
    'Two returned values flow back into the outer assignment.',
  ],
  [
    'n = 8\ncount = 0\nwhile n > 2:\n    n //= 2\n    count += 1\nprint(count)',
    2,
    3,
    'The loop enters at eight and four. Two fails the test.',
  ],
  ['a = [8,4]\nb = a[:]\na.pop()\nprint(len(b))', 2, 1, 'The slice made a second outer list.'],
  [
    's = "  A B  "\nprint(len(s.strip().split()))',
    2,
    3,
    'Stripping leaves an internal space. Splitting produces two tokens.',
  ],
  [
    'd = {"x": 3}\nfor k in ["x","y","x"]:\n    d[k] = d.get(k, 0) + 1\nprint(sum(d.values()))',
    6,
    3,
    'The previous count is retained for x. The new key starts at zero.',
  ],
  [
    'import numpy as np\na = np.arange(12).reshape(3,4)\nprint(a[1:, ::2].sum())',
    28,
    36,
    'Rows 1 and 2 contribute 4, 6, 8 and 10.',
  ],
  [
    'import numpy as np\nt = np.array([4,7,8,9])\nprint(t[(t>=7) & (t<9)].sum())',
    15,
    24,
    'Both comparisons must be true. Seven is included and nine is excluded.',
  ],
  [
    'target = [10,20]\nseen = [8,25]\nprint(max(round(100*abs(a-b)/a) for a,b in zip(target,seen)))',
    25,
    20,
    'Compare relative deviations of 20 and 25 percent.',
  ],
  [
    'x = [0,6,14]\nt = [0,2,6]\nprint(min((x[i]-x[i-1])//(t[i]-t[i-1]) for i in [1,2]))',
    2,
    3,
    'Compute a rate for each time interval before comparing.',
  ],
  [
    'class Box:\n    def __init__(self):\n        self.n = 1\nbins = [Box()] * 3\nbins[0].n += 2\nprint(sum(b.n for b in bins))',
    9,
    5,
    'Repeating a list repeats references to the same instance.',
  ],
  [
    'wins = 0\nfor trial in [[2,3],[4,4],[5,1]]:\n    energy = 7\n    for loss in trial:\n        energy -= loss\n    wins += energy > 0\nprint(wins)',
    2,
    1,
    'Reset energy at the start of every trial. Two finish above zero.',
  ],
  [
    'n = 0\nfor x in [2,-1,4,0,8]:\n    if x < 0:\n        continue\n    if x == 0:\n        break\n    n += x\nprint(n)',
    6,
    14,
    'Skip the negative entry, then stop at zero.',
  ],
];
export function application(w, seed = 0) {
  const [code, answer, trap, why] = applications[w - 1];
  const options = [String(trap), String(Math.max(answer, trap) + 1)];
  const key = (w + seed) % 3;
  options.splice(key, 0, String(answer));
  return { code, key, options, why, trap: String(trap) };
}

// Keep cases distinct from the downloadable study sheets and solo investigations.
// The two distractors describe plausible alternative interpretations.
const explanations = [
  [
    'print(17 // 5 * 2)',
    '6',
    'The integer quotient is three before multiplication.',
    'Multiplication combines five and two first.',
    'Division keeps the fractional part.',
  ],
  [
    'part = "03"\nprint(int(part * 2))',
    '303',
    'Repetition produces 0303 as text before conversion.',
    'Python doubles the integer three.',
    'Integer conversion preserves the leading zero.',
  ],
  [
    'def bump(x):\n    x += 4\n    return x\nn = 2\nbump(n)\nprint(n)',
    '2',
    'The return value was discarded. The outer integer is unchanged.',
    'The call replaces the outer integer.',
    'Returning a value automatically prints it.',
  ],
  [
    'charge = 10\nwhile charge >= 4:\n    charge -= 3\nprint(charge)',
    '1',
    'Equality at four allows one final iteration.',
    'The loop stops as soon as it reaches four.',
    'The test is applied to the next charge before subtracting.',
  ],
  [
    'v = [1,2,3]\nx = v[:]\nx.pop()\nprint(len(v))',
    '3',
    'The slice creates a different list.',
    'Both names refer to a single list.',
    'The slice removes values from the original.',
  ],
  [
    'rows = [" 8 ", "", "4"]\nprint(sum(int(r) for r in rows if r.strip()))',
    '12',
    'The condition filters empty text before conversion.',
    'The empty string is converted to zero.',
    'Spaces prevent the first value being converted.',
  ],
  [
    'd = {"x": 4}\ny = d.get("y", 6)\nprint(y + len(d))',
    '7',
    'A default returned by get does not insert a key.',
    'The missing key is inserted into the dictionary.',
    'The default replaces the existing value of x.',
  ],
  [
    'import numpy as np\na = np.array([[1,3,5],[6,4,1]])\nprint(a.sum(axis=0).tolist())',
    '[7, 7, 6]',
    'Reducing axis zero combines rows, leaving one total per column.',
    'Each row collapses to its own total.',
    'Both axes collapse into one number.',
  ],
  [
    'import numpy as np\na = np.array([3,5,9])\nb = a[a > 4]\nb[0] = 7\nprint(a.sum())',
    '17',
    'Boolean indexing created a copy before the assignment.',
    'All indexing returns a view into a.',
    'The assignment updates every matching entry in a.',
  ],
  [
    'a = [5,9,10]\nprint(sum(abs(x-8) for x in a))',
    '6',
    'Absolute value is applied to each difference before summing.',
    'Signed errors cancel before the absolute value is taken.',
    'The expression divides the total by three.',
  ],
  [
    't = [0,1,4]\nx = [1,7,13]\nprint((x[-1]-x[0]) // (t[-1]-t[0]))',
    '3',
    'The calculation uses total displacement over total time.',
    'The two interval speeds have equal weight.',
    'Only the last interval contributes.',
  ],
  [
    'class Tank:\n    fuel = 4\na = Tank()\nb = Tank()\na.fuel += 1\nprint(b.fuel)',
    '4',
    'Assignment creates a separate attribute on a.',
    'All instances share the new value.',
    'Reading b.fuel increments it again.',
  ],
  [
    'delays = [3,0,3,5]\nprint(sum(d <= 3 for d in delays))',
    '3',
    'Each qualifying trial counts once, including both threes.',
    'Only distinct delay values count.',
    'Delays equal to the threshold are excluded.',
  ],
  [
    'air = 7\nfor trip in [2,6,1]:\n    if trip > air:\n        break\n    air -= trip\nprint(air)',
    '5',
    'The unaffordable trip ends the loop before the final trip.',
    'The loop skips the unaffordable trip and continues.',
    'The second trip consumes air before the comparison.',
  ],
];
export function questionFor(e, stage = e.stage) {
  if (e.kind !== 'reasons') return stage ? application(e.week, e.seed) : diagnostic(e.week, e.seed % 3);
  const [code, answer, why, ...options] = explanations[e.week - 1];
  const key = (e.week + e.seed) % 3;
  options.splice(key, 0, why);
  return { code, answer, key, why, options };
}
