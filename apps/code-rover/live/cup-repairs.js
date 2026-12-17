// Each stage has one faulty expression, a repair and two plausible distractors.
// Keep all challenge variants in the Worker. The public follow-up uses other inputs.
const cards = [
  [
    ['print(n @ 3)', '+', '*', '-', '//', (n) => n * 3],
    ['print(@)', 'n + 2 * 3', '(n + 2) * 3', 'n * 3 + 2', 'n + 6', (n) => (n + 2) * 3],
    ['print(n @ 2)', '*', '**', '+', '-', (n) => n * n],
  ],
  [
    ['tag = str(n)\nprint(@)', 'tag + "1"', 'int(tag) + 1', 'tag * 2', 'int(tag) - 1', (n) => n + 1],
    ['x = n\nx = x + 2\nprint(@)', 'n', 'x', 'x - 2', 'n * 2', (n) => n + 2],
    ['a = str(n)\nprint(@)', 'int(a) + 2', 'a + "2"', '"2" + a', 'a * 2', (n) => String(n) + '2'],
  ],
  [
    [
      'def twice(x):\n    @\nprint(twice(n))',
      'x * 2',
      'return x * 2',
      'return x + 2',
      'return x',
      (n) => 2 * n,
    ],
    [
      'def gain(x, k):\n    return x - k\nprint(@)',
      'gain(3, n)',
      'gain(n, 3)',
      'gain(n, n)',
      'gain(n, -3)',
      (n) => n - 3,
    ],
    [
      'def step(x):\n    x += 1\n    return x\nv = n\nstep(v)\nprint(@)',
      'v',
      'step(v)',
      'v - 1',
      'step(step(v))',
      (n) => n + 1,
    ],
  ],
  [
    ['if n @ n:\n    print(1)\nelse:\n    print(0)', '>', '>=', '<', '!=', () => 1],
    ['x = n\nwhile x @:\n    x -= 1\nprint(x)', '> 2', '>= 2', '> 3', '>= 4', () => 1],
    ['x = n\ns = 0\nwhile x > 0:\n    s += @\n    x -= 1\nprint(s)', 'x', '1', 'n', '2', (n) => n],
  ],
  [
    ['a = [3, n, 4, 5]\nprint(a[@])', '0', '1', '-1', '2', (n) => n],
    ['a = [2, n, 3, 4]\nprint(sum(a[@]))', '1:2', '1:3', ':2', '1:', (n) => n + 3],
    ['a = [n]\nalias = a\nb = @\nb.append(2)\nprint(len(a))', 'a', 'a[:]', '[a][0]', 'alias', () => 1],
  ],
  [
    [
      's = 0\nfor x in range(1, @):\n    s += x\nprint(s)',
      'n',
      'n + 1',
      'n - 1',
      'n + 2',
      (n) => (n * (n + 1)) / 2,
    ],
    [
      'line = " " + str(n) + " "\nprint(len(@))',
      'line',
      'line.strip()',
      'line.rstrip()',
      'line.lstrip()',
      (n) => String(n).length,
    ],
    [
      'rows = ["2", str(n)]\ns = 0\nfor line in rows:\n    s @ int(line)\nprint(s)',
      '=',
      '+=',
      '-=',
      '*=',
      (n) => n + 2,
    ],
  ],
  [
    ['m = {"a": n, "b": 2}\nprint(@)', 'len(m)', 'm["a"]', 'm["b"]', 'sum(m.values())', (n) => n],
    ['m = {"a": n}\nprint(m.get(@))', '"b"', '"b", 0', '"a", 0', '"b", 1', () => 0],
    ['d = {"a": 2}\nd["a"] @ n\nprint(d["a"])', '=', '+=', '*=', '-=', (n) => n + 2],
  ],
  [
    ['a = np.array([[1, n], [2, 3]])\nprint(int(a[@].sum()))', '1, :', ':, 1', ':, 0', '0, :', (n) => n + 3],
    ['a = np.array([n, 2])\nprint(int((a @ 2).sum()))', '+', '*', '-', '//', (n) => n * 2 + 4],
    [
      'a = np.array([[n, 2], [1, 5]])\nprint(int(@))',
      'a.sum(axis=1)[0]',
      'a.sum(axis=0)[0]',
      'a.sum()',
      'a[0,0]',
      (n) => n + 1,
    ],
  ],
  [
    ['a = np.array([1, n, n+1])\nprint(int(a[a @ n].sum()))', '>', '>=', '<', '==', (n) => 2 * n + 1],
    [
      't = np.array([0, 1, 2])\ny = np.array([n, 1, 8])\nprint(int(t[@]))',
      '0',
      'y.argmin()',
      '-1',
      't.argmax()',
      () => 1,
    ],
    [
      'x = np.array([1, 3, 4])\ny = np.array([2, n, 4])\nprint(int(y[@].sum()))',
      'x > 3',
      'x >= 3',
      'x == 3',
      'x < 3',
      (n) => n + 4,
    ],
  ],
  [
    [
      'model = 2*n\nactual = n\nprint(@)',
      'actual - model',
      'abs(actual - model)',
      'model + actual',
      'model - 2*actual',
      (n) => n,
    ],
    [
      '# Percentage error relative to the model\nactual = n\nmodel = 2*n\nprint(round(100*abs(actual-model)/@))',
      'actual',
      'model',
      '100',
      '(model + actual)',
      () => 50,
    ],
    [
      'readings = [n, n+3, n+6]\nprint(@)',
      'sum(readings)',
      'sum(readings) / 3',
      'max(readings)',
      'min(readings)',
      (n) => (n + 3).toFixed(1),
    ],
  ],
  [
    ['x0, x1 = 2, n\nprint(@)', 'x0 - x1', 'x1 - x0', 'x1 + x0', 'x1', (n) => n - 2],
    ['dt = 2\ndx = n*2\nprint(dx @ dt)', '*', '/', '+', '-', (n) => n.toFixed(1)],
    [
      't = [0, 1, 3]\nx = [1, 2, 2*n+2]\nprint((x[2] - x[1]) / @)',
      't[2]',
      '(t[2] - t[1])',
      't[1]',
      '(t[2] + t[1])',
      (n) => n.toFixed(1),
    ],
  ],
  [
    [
      'class Bot:\n    def __init__(self, k):\n        self.x = @\nprint(Bot(n).x)',
      '0',
      'k',
      'k + 1',
      '-k',
      (n) => n,
    ],
    [
      'class Bot:\n    def move(self):\n        self.x @ 2\nb = Bot()\nb.x = n\nb.move()\nprint(b.x)',
      '=',
      '+=',
      '*=',
      '-=',
      (n) => n + 2,
    ],
    [
      'class Bot:\n    pass\na = Bot()\na.x = n\nalias = a\nb = @\nb.x = 1\nprint(a.x)',
      'a',
      'Bot()',
      '[a][0]',
      'alias',
      (n) => n,
    ],
  ],
  [
    ['draws = [1, n, n+1]\nprint(sum(x @ n for x in draws))', '<', '<=', '==', '>', () => 2],
    ['hits = n\ntrials = 4*n\nprint(100 * hits @ trials)', '*', '//', '+', '-', () => 25],
    [
      'trials = [0, 1, 1, 0, 1] * n\nprint(100 * sum(trials) // @)',
      '100',
      'len(trials)',
      'sum(trials)',
      '10',
      () => 60,
    ],
  ],
  [
    [
      'a = [n, 2]\nalias = a\nb = @\nb[0] = 0\nprint(sum(a))',
      'a',
      'a.copy()',
      '[a][0]',
      'alias',
      (n) => n + 2,
    ],
    ['a = [n, 3, 2]\nprint(sum(a[@]))', ':', ':-1', '1:', '1:-1', (n) => n + 3],
    [
      'def count(a):\n    hits = 0\n    for x in a:\n        if x % 2 == 0:\n            hits @ 1\n    return hits\nprint(count([1, 2, 2*n]))',
      '=',
      '+=',
      '-=',
      '*=',
      () => 2,
    ],
  ],
];
export const cupInputs = [6, 7, 9, 10, 11, 12];
export function cupRepair(week, stage, roll) {
  const n = cupInputs[roll % cupInputs.length];
  const [body, broken, fix, second, third, goal] = cards[week - 1][stage];
  const before =
    (body.includes('np.') ? 'import numpy as np\n' : '') +
    (/\bn\b/.test([body, broken, fix, second, third].join(' ')) ? 'n = ' + n + '\n' : '');
  const program = (part) => before + body.replace('@', part);
  const offset = Math.floor(roll / 13) % 3;
  const choices = [fix, second, third];
  const keys = choices.slice(offset).concat(choices.slice(0, offset));
  const target = String(goal(n));
  const line = (before + body.split('@')[0]).split('\n').length;
  return {
    solution: (3 - offset) % 3,
    program,
    target,
    question: {
      title:
        (week === 10 && stage === 1 ? 'Repair the denominator “' : 'Repair “') +
        broken +
        '” on line ' +
        line +
        ' so this prints ' +
        target +
        '. Change only that fragment.',
      code: program(broken),
      choices: keys,
    },
  };
}
