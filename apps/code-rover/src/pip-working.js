// Numeric observations of the mission contract. Never infer an author's algorithm
// from a variable name or use a missing optional intermediate as evidence of error.
export function intermediate(w, stdin) {
  const series = (name, row) => row.map((v, i) => [name + '[' + i + ']', v]);
  const line = stdin.split('\n')[0].trim();
  const n = Number(line);
  switch (w) {
    case 2:
      return /^[+-]?\d+$/.test(line) && Number.isSafeInteger(n) && Math.abs(n) < 999900
        ? [['int(reading)', n]]
        : [];
    case 3:
      return [['area(2, 3)', 6]];
    case 4:
      return [0, 1, 2, 3, 4].map((x) => ['drive(' + x + ')', 2 * Math.floor(x / 2)]);
    case 5:
      return series('samples', [3, 8, 5, 2]);
    case 6:
      return [
        ['count_ok(__import__("io").StringIO("ERR"))', 0],
        ['count_ok(__import__("io").StringIO("OK"))', 1],
      ];
    case 7:
      return [['tally(["A","B"])["A"]', 1]];
    case 8:
      return [
        [0, 100],
        [1, 250],
        [2, 400],
      ].map(([i, v]) => ['data[' + i + ', 1]', v]);
    case 9:
      return series('temp', [30, 40, 43, 39, 47]);
    case 10:
      return [...series('predicted', [5, 10, 20]), ...series('measured', [4, 10, 22])];
    case 11:
      return [...series('t', [0, 2, 4, 6]), ...series('x', [0, 4, 10, 18])];
    case 12:
      return [['Rover(10).x', 10]];
    case 13:
      return [['trip(0, 0.6, Random(4))', 0]];
    case 14:
      return [
        ['len(route([2], 1))', 0],
        ['len(route([2], 2))', 1],
      ];
    default:
      return [];
  }
}
export function explainCalculation(w, i, value) {
  const rule = [
    'Multiply four metres per second by three seconds. The stored distance should be 12.',
    'Read text, convert it to a whole number and then take eight units away.',
    'Area uses multiplication. For example, 2 × 3 gives 6, and 4 × 5 gives 20.',
    'Each completed move spends two units. A final single unit cannot fund another move.',
    'Leave the source unchanged. Read from the end and take three values on a separate list.',
    'Strip whitespace, normalise the case, then compare the whole line with OK.',
    'Read the existing count or zero and add one for each visit, including repeats.',
    'Select column 1 across all rows. Dividing 100, 250 and 400 by 100 gives 1, 2.5 and 4 metres.',
    'Only 43 and 47 exceed 40. Plot seconds horizontally and degrees Celsius vertically.',
    'Use the absolute gap and divide by the prediction. The first gap is 1, so 100 × 1 / 5 gives 20.',
    'Position changes of 4, 6 and 8 over two seconds give speeds of 2, 3 and 4. Only 4 exceeds 3.',
    'Update the instance that received the call. Moving the first rover by 3 takes 1 to 4 and leaves its neighbour at 5.',
    'Start at zero on each trip. Draw once per step from the supplied generator. Count draws below the grip.',
    'Spend charge in order. Stop before the first cost that exceeds what remains. Exact payment is allowed.',
  ];
  if (w === 5 && i === 1)
    return 'Two names for the same list share every edit. Make a new list before changing the order.';
  if (w === 9 && i >= 2)
    return 'Read the units on the axis label. The horizontal axis measures seconds and the vertical one measures degrees Celsius.';
  if (w === 10 && i === 3) return 'Keep the index of the largest error. The largest value is 20 at index 0.';
  if (w === 11 && value?.expr?.startsWith('t['))
    return 'Include both endpoints. Three intervals from 0 to 6 each span two seconds.';
  return rule[w - 1];
}
export function targeted(w, index, seed) {
  const a = 2 + (seed % 7),
    b = a + 3;
  const q = (code, answer, cue, why) => ({ code, answer, cue, why });
  if (w === 5 && index <= 1)
    return q(
      'a = [' + a + ']\nb = a.copy()\nb[0] = ' + b + '\nprint(a[0])',
      a,
      'Check which list b refers to.',
      'Only the copy receives the new number.',
    );
  if (w === 8 && index <= 1)
    return q(
      'import numpy as np\na = np.array([[0, ' + b + '], [1, ' + a + ']])\nprint(a[:, 1][0])',
      b,
      'Take the second column first.',
      'The first entry of column 1 is ' + b + '.',
    );
  if (w === 10 && index === 3)
    return q(
      'import numpy as np\nprint(np.argmax([' + a + ', ' + b + ', 0]))',
      1,
      'Return an index.',
      'The largest reading is second, at index 1.',
    );
  if (w === 11 && index < 4)
    return q(
      'import numpy as np\nt = np.linspace(0, ' + 3 * a + ', 4)\nprint(int(t[1]))',
      a,
      'Count intervals between points.',
      'Three intervals divide the endpoint by three.',
    );
  if (w === 14)
    return q(
      'charge = ' +
        a +
        '\npaid = 0\nfor cost in [' +
        a +
        ', ' +
        b +
        ']:\n    if cost > charge:\n        break\n    charge -= cost\n    paid += 1\nprint(paid)',
      1,
      'Can you afford the exact charge?',
      'The first cost is affordable. The second exceeds the remaining charge.',
    );
}
// Link to an observed transition. A different implementation may never bind
// the same name. In that case keep the checkpoint link as the fallback.
export function traceChange(steps, expression, line) {
  const name = /^([a-zA-Z_]\w*)(?:[.[]|$)/.exec(expression)?.[1];
  const probe = steps.findIndex((s) => s.event === 'line' && s.line === line);
  if (probe < 0) return -1;
  if (name) {
    let found = -1,
      last;
    for (let i = 0; i <= probe; i++) {
      const v = steps[i].names.find(([k]) => k === name)?.[1];
      if (v !== undefined && v !== last) found = i;
      last = v;
    }
    if (found >= 0) return found;
  }
  return steps.findIndex((s, i) => i > probe && s.event === 'return' && s.stack.length > 1);
}
