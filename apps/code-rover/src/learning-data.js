import { classify, errorKinds } from './inference.js';
import { diagnostic } from './voyage-data.js';
export const pitfalls = [...errorKinds, 'Prediction'];
export function noteMistake(player, w, problem) {
  if (!w || w > 14) return;
  const key = 'issue' + (problem === null ? 9 : classify(problem)),
    row = (player.data['log-' + w] ??= {});
  row[key] = Math.min(999, (row[key] || 0) + 1);
  player.save();
}
export function notebookQueue(data) {
  const list = [];
  for (let week = 1; week <= 14; week++) {
    const row = data['log-' + week];
    pitfalls.forEach((label, index) => {
      const count = row?.['issue' + index];
      if (count) list.push({ week, index, label, count, retried: row['retry' + index] === count });
    });
  }
  return list.sort((a, b) => Number(a.retried) - Number(b.retried) || b.count - a.count || b.week - a.week);
}
export function drill(index, w, v) {
  const n = (v % 17) + 3;
  // Keep early retries inside the concepts introduced so far.
  if(w<[4,3,2,5,4,1,12,8][index]){
    const code=['x = '+n+'\nx = x + 2\nprint(x)','power = '+n+'\nboost = power + 1\nprint(power)','print('+n+' + 3)','a = '+n+'\nb = 4\nprint(b)','x = '+n+'\nx = x - 1\nprint(x)','','left = '+n+'\nright = left + 2\nprint(left)','x = '+n+'\nprint(x + 2)'][index];
    return {code,answer:String([n+2,n,n+3,4,n-1,0,n,n+2][index]),why:['Line up the two assignments.','Which name does print read?','Use two numbers for addition.','Read the second value.','Trace one decrease.','','A new name does not change the old value.','Add two to the reading.'][index]};
  }
  const rows = [
    [
      'if True:\n    power = ' + n + '\n    power += 1\nprint(power)',
      'Which additions run within the block? Align statements that belong together.',
      n + 1,
    ],
    [
      'x = ' + n + '\ndef step(x):\n    return x + 2\nstep(x)\nprint(x)',
      'A parameter name belongs to its function. What was assigned back to x outside it?',
      n,
    ],
    ['print(int("' + n + '") + 1)', 'Convert the string before adding. Quotes around digits make text.', n + 1],
    ['a = [' + n + ', 2, 4]\nprint(a[-1])', 'A negative index starts at the right. −1 is the last item.', 4],
    [
      'x = ' + n + '\nwhile x > 1:\n    x -= 1\nprint(x)',
      'Write the quantity that changes and the first value that makes the condition false.',
      1,
    ],
    ['print(' + n + ' // 2)', 'Floor division counts complete pairs.', Math.floor(n / 2)],
    [
      'class Sensor:\n    pass\ns = Sensor()\ns.x = ' + n + '\ns.x += 2\nprint(s.x)',
      'The dot reaches an attribute on that instance.',
      n + 2,
    ],
    [
      'import numpy as np\nm = np.array([[' + n + ',1],[2,3]])\nprint(m.sum(axis=0)[0])',
      'Axis 0 collapses rows. Read the first column downwards.',
      n + 2,
    ],
  ];
  if (!rows[index]) {
    const d = diagnostic(w, v % 3);
    return { code: d.code, answer: d.options[d.key], why: d.why, exact: true };
  }
  const [code, why, answer] = rows[index];
  return { code, why, answer: String(answer) };
}
// The same small instruction model produces both the view and runnable Python.
export function arrangement(kind, a, b, copy, pos) {
  const xyz = [a, 3, 6],
    changed = [...xyz];
  changed[pos] = b;
  const cell = kind === 'number',
    obj = kind === 'object',
    arr = kind === 'array';
  const prefix = obj ? 'from types import SimpleNamespace\n' : arr ? 'import numpy as np\n' : '';
  const expr = cell
    ? a
    : obj
    ? 'SimpleNamespace(charge=' + a + ')'
    : (arr ? 'np.array(' : '') + '[' + xyz.join(', ') + ']' + (arr ? ')' : '');
  const target = cell ? '' : obj ? '.charge' : '[' + pos + ']';
  const bound = !cell && !copy;
  const binding = copy && !cell ? (obj ? 'SimpleNamespace(charge=a.charge)' : 'a.copy()') : 'a';
  const show = (x) => (obj ? 'SimpleNamespace(charge=' + x + ')' : cell ? String(x) : '[' + x.join(', ') + ']');
  return {
    code:
      prefix +
      'a = ' +
      expr +
      '\nb = ' +
      binding +
      '\nb' +
      target +
      ' = ' +
      b +
      '\nprint(a' +
      target +
      ', b' +
      target +
      ')',
    left: show(cell || obj ? (bound ? b : a) : bound ? changed : xyz),
    right: show(cell || obj ? b : changed),
    bound,
    values: [cell ? a : bound ? b : obj ? a : xyz[pos], b],
  };
}
export function writtenExample(w, v) {
  const n = v + 3;
  const [call, expected] = [
    ['cost(2)', 2 * n + 2 + (v % 4)],
    ['decode("35")', 35 - n],
    ['panels(' + (3 * n + 1) + ')', 3],
    ['drain(' + 2 * n + ')', 0],
    ['tail(list(range(' + (n + 1) + ')))', [n]],
    ['total([" 2 ", "3"])', 5 + n * 2],
    ['(lambda d: (credit(d,1), d[1])[1])({1:3})', 3 + n],
    ['convert(__import__("numpy").array([[1,' + n + ']])).tolist()', [1]],
    ['hot(__import__("numpy").array([0,' + n + '])).tolist()', [n]],
    ['error(0)', 100],
    ['velocity(0,' + n + ')', 1],
    ['(lambda p: (p.step(), p.x)[1])(Probe())', n + 1],
    ['hits([0,1])', 1],
    ['remaining([2,100,1])', n - 2],
  ][w - 1];
  return { call, expected, check: call + ' == ' + JSON.stringify(expected) };
}
