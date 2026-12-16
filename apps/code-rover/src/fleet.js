import { relayTask } from './relay.js';
import { diagnostic } from './voyage-data.js';

export const activities = [
  ['signal', 'Split signal · partner mission'],
  ['orbit', 'Python Battle Royale'],
  ['blocks', 'Build Mars together'],
  ['shortest', 'Code Golf'],
  ['rescue', 'Semester rescue'],
  ['gallery', 'Solution gallery'],
  ['detective', 'Misconception detective'],
  ['pulse', 'Weekly feedback'],
];
export const fleet = (kind) => activities.some(([id]) => kind === id);
export const stages = { signal: 2, orbit: 3, gallery: 2 };
export const continuing = (e) => e.stage + 1 < (stages[e.kind] || 1);
export const names = ['Habitat', 'Greenhouse', 'Solar tower', 'Reservoir'];
export const pulseLabels = ['Clarity', 'Pace feels right', 'Confidence'];
export const metrics = ['Readability', 'Creativity'];
export const galleryLimit = 5;
export const visibleExcerpt = (code) => typeof code === 'string' && !/[\p{Cf}\u034f\u2028\u2029]/u.test(code);
export const bits = (n) => n.toString(2).replaceAll('0', '').length;
export const pair = (id) => Math.ceil(id / 2);
export const navigator = (e, id) => id % 2 !== e.stage;
export const crewNames = ['Helix', 'Photon', 'Zenith', 'Kepler'];
export const crewIndex = (id) => (id - 1) % 4;
export const task = (e, w = e.week) =>
  relayTask({ week: w, stage: 1, seed: (e.seed + e.stage * 7 + w * 5) >>> 0 });
// Only the category number is selected. Student source and exception text stay local.
export function mystery(e) {
  const cases = [
    [
      'total = 0\nfor n in [2, 5]:\n    total += n\nprint(total)',
      '7',
      '2 then 7',
      '5',
      'The print statement is outside the loop, so it runs once.',
    ],
    [
      'x = 2\ndef change(x):\n    x = 10\nchange(x)\nprint(x)',
      '2',
      '10',
      'None',
      'The parameter is local to change. The outside name is still bound to 2.',
    ],
    [
      'print("12" + "3")',
      '123',
      '15',
      'TypeError',
      'Adding strings joins them without converting them to numbers.',
    ],
    [
      'levels = [1, 4, 9]\nprint(levels[1:2])',
      '[4]',
      '[4, 9]',
      '4',
      'The start is included, the end is excluded, and the slice is a list.',
    ],
    [
      'fuel = 3\nwhile fuel > 0:\n    fuel -= 2\nprint(fuel)',
      '-1',
      '0',
      '1',
      'Each update moves towards the stopping condition. The test runs before the body.',
    ],
    ['print(7 // 2 + 1)', '4', '4.5', '3.5', 'Integer floor division happens before the addition.'],
    [
      'class Cell:\n    def __init__(self):\n        self.n = 1\na = Cell()\nb = a\nb.n = 4\nprint(a.n)',
      '4',
      '1',
      'AttributeError',
      'Two names refer to one object. Both see its changed attribute.',
    ],
    [
      'import numpy as np\na = np.array([[1,2],[3,4]])\nprint(a[:,0].sum())',
      '4',
      '3',
      '6',
      'Select every row but only column zero. The selected values are 1 and 3.',
    ],
  ];
  const row = cases[e.focus];
  if (!row) return diagnostic(e.week, e.seed % 3);
  const [code, answer, trap, other, why] = row,
    key = e.seed % 3,
    options = [trap, other];
  options.splice(key, 0, answer);
  return { code, options, key, why };
}
export const multiplier = (e) => 2 + ((e.week + e.stage) % 4);

export function cityGoal(e) {
  const cap = 10 + (e.seed % 7);
  return {
    cap,
    valid: (a) =>
      Array.isArray(a) &&
      a.length === 4 &&
      a.every((v) => Number.isInteger(v) && v >= 1 && v <= 8) &&
      a[2] >= a[0] &&
      a.reduce((a, b) => a + b, 0) === cap,
    solution: 'samples = [2, 2, 4, budget - 8]',
  };
}

export function golf(e) {
  const a = 2 + (e.seed % 7),
    b = 2 + (e.week % 5);
  const quadratic = e.week >= 5;
  const values = Array.from({ length: 13 }, (_, x) => a * (quadratic ? x * x : x) + b);
  return {
    values,
    rule: 'Return ' + a + ' times ' + (quadratic ? 'the square of x' : 'x') + ' plus ' + b + '.',
    solution: a + (quadratic ? '*x*x+' : '*x+') + b,
  };
}

// A deliberately small integer expression language. The Worker never runs submissions.
// Whitespace costs nothing. Arithmetic nodes cost more than parentheses or literal digits.
export function golfResult(e, expr) {
  if (typeof expr !== 'string' || expr.length > 72 || !/^[ x0-9()+*-]+$/.test(expr)) return null;
  const tokens = expr.match(/[1-9][0-9]*|0|[x()+*-]/g) || [];
  let i = 0,
    operators = 0;
  function atom() {
    const t = tokens[i++];
    if (t === 'x') return (x) => x;
    if (t === '(') {
      const sub = sum();
      if (tokens[i++] !== ')') throw Error();
      return sub;
    }
    if (!/^\d{1,3}$/.test(t)) throw Error();
    const value = BigInt(t);
    return () => value;
  }
  function product() {
    let f = atom();
    while (tokens[i] === '*') {
      i++;
      operators++;
      const left = f,
        right = atom();
      f = (x) => left(x) * right(x);
    }
    return f;
  }
  function sum() {
    let f = product();
    while (['+', '-'].includes(tokens[i])) {
      const sign = tokens[i++] === '+' ? BigInt(1) : BigInt(-1);
      operators++;
      const left = f,
        right = product();
      f = (x) => left(x) + sign * right(x);
    }
    return f;
  }
  try {
    const fn = sum();
    if (i !== tokens.length || !golf(e).values.every((y, x) => fn(BigInt(x)) === BigInt(y))) return null;
    return { operators, length: tokens.join('').length, score: operators * 100 + tokens.join('').length };
  } catch {
    return null;
  }
}

// Re-applied by the projector. No private radio data, moderation queue or open ballots.
export function fleetView(e) {
  switch (e.kind) {
    case 'signal':
      return { links: e.links || 0 };
    case 'gallery':
      return {
        space: e.space,
        items:
          e.stage === 1
            ? e.items.map(({ n, code, counts }) => ({
                n,
                code,
                ...(e.closed && e.entries >= 3 ? { counts: [...counts] } : {}),
              }))
            : [],
      };
    case 'blocks':
      return { seed: e.seed, blocks: e.blocks.map((a) => [...a]) };
    case 'rescue':
      return { seed: e.seed, systems: e.systems, ...(e.closed?{backups:(e.backups??e.completed??0)&~e.systems}:{}) };
    case 'detective': {
      const { code, options, key, why } = e.question || mystery(e);
      return {
        question: {
          code,
          options,
          ...(e.closed ? { key, why, targeted: e.question?.targeted ?? e.focus != null } : {}),
        },
        ...(e.closed && e.entries >= 3 ? { totals: [...e.totals] } : {}),
      };
    }
    case 'orbit':
      return { seed: e.seed, ...(e.closed ? { scores: [...e.scores] } : {}) };
    case 'shortest':
      return {
        seed: e.seed,
        ...(e.closed
          ? { leaders: e.leaders.map(({ name, operators, length }) => ({ name, operators, length })) }
          : {}),
      };
    default:
      return {};
  }
}
