// Synthetic engineering briefs. Both implementations and the faulty suggestion
// are run against every example in the shipped interpreter by curriculum.mjs.
const briefs = [
  [
    'Beacon power',
    'Return three units per beacon plus two for the radio, even with zero beacons.',
    '0, 1, 4, 9',
    [2, 5, 14, 29],
    'return 3*x + 2',
    'return 2 + x + x + x',
    'return 3*(x+2)',
    'The radio is a fixed cost. Multiplication applies only to the beacons.',
  ],
  [
    'Read the dial',
    'Convert the decimal text to an integer, then subtract three. Spaces and leading zeroes are allowed.',
    '"10", " 05 ", "0", "-4"',
    [7, 2, -3, -7],
    'return int(x) - 3',
    'value = int(x.strip())\nreturn value - 3',
    'return abs(int(x) - 3)',
    'Offsets can be negative. Taking an absolute value loses the direction.',
  ],
  [
    'Crate packing',
    'Return the number of full crates of four that can be filled from x non-negative samples.',
    '12, 7, 0, 3',
    [3, 1, 0, 0],
    'return x // 4',
    'full, spare = divmod(x, 4)\nreturn full',
    'return round(x / 4)',
    'Rounding up invents samples. A partial crate stays behind.',
  ],
  [
    'Charge cycles',
    'Return the cycles required to reach at least 15 units from x. Each cycle adds four units.',
    '3, 15, 14, 18',
    [3, 0, 1, 0],
    'cycles = 0\nwhile x < 15:\n    x += 4\n    cycles += 1\nreturn cycles',
    'return max(0, (18-x)//4)',
    'return max(0,(15-x)//4)',
    'A part cycle still takes one whole step. Start by checking the target.',
  ],
  [
    'Keep the original',
    'Return the sum of all but the first list element. Leave the input unchanged.',
    '[9,1,2], [], [8], [1,-1,3]',
    [3, 0, 0, 2],
    'return sum(x[1:])',
    'total = 0\nfor v in x[1:]:\n    total += v\nreturn total',
    'if x:\n    x.pop(0)\nreturn sum(x)',
    'A correct result can conceal a change to the caller’s list. A slice makes a fresh list.',
  ],
  [
    'Clean sensor lines',
    'Sum the integer readings in a list of strings. Ignore blank lines and surrounding spaces.',
    '["4","2"], [" "," 5 "], [], ["-2","2",""]',
    [6, 5, 0, 0],
    'return sum(int(v) for v in x if v.strip())',
    'total = 0\nfor v in x:\n    if v.strip():\n        total += int(v)\nreturn total',
    'return sum(int(v) for v in x if v.isdigit())',
    'Spaces and minus signs fail the digit test. Strip each line before testing for empty text.',
  ],
  [
    'Backup oxygen',
    'Return the oxygen reading from key "air". Use 12 only if the key is absent.',
    '{"air":8}, {}, {"air":0}, {"spare":1}',
    [8, 12, 0, 12],
    'return x.get("air",12)',
    'if "air" in x:\n    return x["air"]\nreturn 12',
    'return x.get("air") or 12',
    'A present zero and a missing reading mean different things.',
  ],
  [
    'Column totals',
    'For a two-column NumPy array return the sum of the second column. Use NumPy indexing.',
    'np.array([[1,2],[3,5]]), np.array([[4,6]]), np.array([[0,-2],[7,0],[1,4]]), np.array([[8,0],[1,0]])',
    [7, 6, 2, 0],
    'return int(x[:,1].sum())',
    'return int(np.sum(x,axis=0)[1])',
    'return int(x[:1,:].sum())',
    'The first index chooses rows. A colon keeps every row as the column index selects one sensor.',
  ],
  [
    'Temperature limits',
    'Count readings in the closed interval from 2 to 6 in a NumPy vector.',
    'np.array([3,8]), np.array([2,6]), np.array([]), np.array([1,3,3,7])',
    [1, 2, 0, 2],
    'return int(((x>=2) & (x<=6)).sum())',
    'return int(np.count_nonzero(np.logical_and(x>=2,x<=6)))',
    'return int(((x>2) & (x<6)).sum())',
    'A closed interval includes both endpoints. Count repeated values separately.',
  ],
  [
    'Model check',
    'Return the absolute percentage error from a fixed reference of 20. A reading of 19 is off by 5 percent.',
    '19, 22, 20, 0',
    [5, 10, 0, 100],
    'return abs(x-20)/20*100',
    'return 5*abs(20-x)',
    'return (20-x)*5',
    'Check values above and below the reference. The sign of the difference does not affect magnitude.',
  ],
  [
    'Average speed',
    'Given a list of (time, position) pairs in increasing time order, return overall displacement divided by elapsed time. Return zero for one point.',
    '[(0,0),(2,8)], [(3,6),(4,12),(6,15)], [(2,1)], [(1,8),(4,2)]',
    [4, 3, 0, -2],
    'if len(x)==1:\n    return 0\nreturn (x[-1][1]-x[0][1])/(x[-1][0]-x[0][0])',
    'a,b = x[0], x[-1]\nreturn (b[1]-a[1])/(b[0]-a[0]) if b[0]>a[0] else 0',
    'return x[-1][1]/x[-1][0]',
    'Measure changes from the first observation. A nonzero starting point matters.',
  ],
  [
    'Two probes',
    'Create two independent Probe instances, move the first by x, and return the sum of both positions. Each starts at 2.',
    '0, 1, 5, -2',
    [4, 5, 9, 2],
    'a,b = Probe(),Probe()\na.move(x)\nreturn a.position+b.position',
    'fleet = [Probe() for i in range(2)]\nfleet[0].move(x)\nreturn sum(p.position for p in fleet)',
    'a = b = Probe()\na.move(x)\nreturn a.position+b.position',
    'Two names for a single object move together. Construct a second probe.',
  ],
  [
    'Snag probability',
    'Count trials in which at least one delay exceeds three. Each inner list represents one trial.',
    '[[1,4],[2]], [[4,5],[]], [[3],[0,1]], []',
    [1, 1, 0, 0],
    'return sum(any(t>3 for t in run) for run in x)',
    'hits=0\nfor run in x:\n    for t in run:\n        if t>3:\n            hits+=1\n            break\nreturn hits',
    'return sum(t>3 for run in x for t in run)',
    'A trial contributes at most once, regardless of how many delays cross the limit.',
  ],
  [
    'Home before dark',
    'Starting with 10 units, pay each cost in order. Stop at the first unaffordable leg. Return the remaining units.',
    '[1,2], [8,5,1], [10], []',
    [7, 2, 0, 10],
    'fuel=10\nfor cost in x:\n    if cost>fuel:\n        break\n    fuel-=cost\nreturn fuel',
    'paid=0\nfor cost in x:\n    if paid+cost<=10:\n        paid+=cost\n    else:\n        break\nreturn 10-paid',
    'fuel=10\nfor cost in x:\n    if cost<=fuel:\n        fuel-=cost\nreturn fuel',
    'Skipping a blocked leg lets the rover travel out of sequence. Stop the loop instead.',
  ],
];
export const structures = [
  'Radio tower',
  'Weather mast',
  'Cargo port',
  'Power grid',
  'Archive',
  'Signal station',
  'Oxygen plant',
  'Observatory',
  'Greenhouse',
  'Workshop',
  'Skyrail',
  'Rover hangar',
  'Storm shelter',
  'Launch pad',
];
export const directions = [
  'Can a beacon use power before deployment?',
  'What type comes from a keyboard?',
  'Where should spare parts go?',
  'Does the loop run when the target is met?',
  'Which list belongs to the caller?',
  'Which lines should count as empty?',
  'Can a real reading be zero?',
  'Which axis disappears?',
  'Are readings on the limit safe?',
  'Which number belongs in the denominator?',
  'Why use elapsed time?',
  'How many objects were built?',
  'What counts as one successful trial?',
  'What stops this trip?',
];
const suggestions = [
  'return x*3 + (2 if x else 0)',
  'return int(x.strip()[-1]) - 3',
  'return (x + 3)//4',
  'steps = 0\nwhile x <= 15:\n    x += 4\n    steps += 1\nreturn steps',
  'return sum(x[:-1])',
  'return sum(int(v.strip()) for v in x if v.strip().isdigit())',
  'return x.get("air",0)',
  'return int(x[:,0].sum())',
  'return int(((x>2)&(x<=6)).sum())',
  'return abs(x-20)',
  'return (x[-1][1]-x[0][1])/len(x) if len(x)>1 else 0',
  'a,b=Probe(),Probe()\na.move(x)\nb.move(x)\nreturn a.position+b.position',
  'return sum(any(t>=3 for t in run) for run in x)',
  'return max(0,10-sum(x))',
];
export function brief(w, ai = false) {
  const [title, goal, args, answers, first, second, fault, why] = briefs[w - 1];
  const prefix =
    w === 8 || w === 9
      ? 'import numpy as np\n'
      : w === 12
      ? 'class Probe:\n    def __init__(self):\n        self.position = 2\n    def move(self, distance):\n        self.position += distance\n\n'
      : '';
  const wrap = (body) => 'def solve(x):\n    ' + body.replaceAll('\n', '\n    ');
  const tests = 'inputs = [' + args + ']';
  const runner = '\n' + tests + '\nsamples = [solve(v) for v in inputs]\nprint(samples)';
  const numbers = w === 8 || w === 9 ? '(int, float, np.integer, np.floating)' : '(int, float)';
  const cases = answers.map(
    (v, i) =>
      'isinstance(samples[' +
      i +
      '], ' +
      numbers +
      ') and not isinstance(samples[' +
      i +
      '], bool) and abs(samples[' +
      i +
      '] - ' +
      v +
      ') < 1e-7',
  );
  if (w === 5) cases.push('inputs == [' + args + ']');
  return {
    title,
    goal,
    args,
    answers,
    why,
    prefix,
    runner,
    tests,
    cases,
    starter: wrap('pass'),
    solutions: [wrap(first), wrap(second)],
    fault: wrap(ai ? suggestions[w - 1] : fault),
    objective: directions[w - 1],
  };
}
export function accepts(w, values) {
  const { answers } = brief(w);
  return (
    Array.isArray(values) &&
    values.length === 4 &&
    values.every((n, i) => Number.isFinite(n) && Math.abs(n - answers[i]) < 1e-7)
  );
}
export const checks = [
  [
    'What will count as evidence that a function works?',
    ['One successful call', 'The example, boundaries and side effects', 'A long explanation from an assistant'],
    1,
  ],
  [
    'What should you share with a coding assistant for practice?',
    ['A small invented example', 'A classmate’s draft', 'A private assessment file'],
    0,
  ],
  [
    'If the assessment instructions are unclear about AI, what comes first?',
    [
      'Ask a chatbot to set the rules',
      'Submit generated code with no review',
      'Check the task instructions and ask the teaching team',
    ],
    2,
  ],
  [
    'What is a useful way to ask for help while learning?',
    [
      'Request a hint and try the next step yourself',
      'Copy a complete answer',
      'Ask for a program that bypasses the tests',
    ],
    0,
  ],
];
