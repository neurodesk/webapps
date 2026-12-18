// Published contracts. Each broken version differs from the reference on at
// least one small non-negative input. Only the browser evaluates student tests.
const contracts = [
  [
    'Each panel supplies 3 units and the station uses 2. Return net supply.',
    '3*x-2',
    '3*(x-2)',
    '3*x+2',
    '3*x',
  ],
  ['Return the number of complete trays of four cells.', 'x//4', 'x/4', 'x%4', '(x+1)//4'],
  ['Double the payload, then add one shared bracket.', 'x*2+1', '2*(x+1)', '2*x', 'x+1'],
  ['Return 1 when pressure is at least 5, otherwise 0.', 'int(x>=5)', 'int(x>5)', 'int(x<=5)', 'int(x==5)'],
  [
    'Return the reading at zero-based index x modulo 3 in [2, 5, 7].',
    '[2,5,7][x%3]',
    '[2,5,7][x%3-1]',
    '[2,5,7][x%2]',
    '[7,5,2][x%3]',
  ],
  [
    'Sum the integers from 1 through x.',
    'sum(range(1,x+1))',
    'sum(range(x))',
    'sum(range(2,x+1))',
    'sum(range(x+2))',
  ],
  [
    'Read key x in {1:4, 3:6}, defaulting to zero.',
    '{1:4,3:6}.get(x,0)',
    '{1:4,3:6}.get(x,1)',
    '{1:4}.get(x,0)',
    '{3:6}.get(x,0)',
  ],
  [
    'Sum the second column of [[x, 4], [3, x+1]].',
    'int(a[:,1].sum())',
    'int(a[1,:].sum())',
    'int(a[:,0].sum())',
    'int(a[0,:].sum())',
  ],
  [
    'Count readings strictly above x in [2, 5, 5, 9].',
    'int((a>x).sum())',
    'int((a>=x).sum())',
    'int((a<x).sum())',
    'int((a>x).any())',
  ],
  [
    'Absolute percentage error relative to a model value of 10.',
    'abs(x-10)*10',
    '(x-10)*10',
    'abs(x-10)',
    'abs(x+10)*10',
  ],
  [
    'Signed displacement from position 4 to x over two seconds, divided by time.',
    '(x-4)/2',
    'x-4/2',
    '(4-x)/2',
    '(x-4)//2',
  ],
  [
    'Two tanks start with x each. Add three to one and return their combined level.',
    '2*x+3',
    '2*(x+3)',
    'x+3',
    '2*x',
  ],
  [
    'Drain three from x without going below zero, then add two.',
    'max(0,x-3)+2',
    'max(0,x-3+2)',
    'x-1',
    'max(0,x-3)',
  ],
  ['Total readings before the first zero in [2, x, 0, 4].', '2+x', '6+x', 'x', '2'],
];
export function testContract(w) {
  const [task, ...expr] = contracts[w - 1];
  return {
    task,
    expr,
    setup:
      w === 8
        ? 'import numpy as np\n    a=np.array([[x,4],[3,x+1]])'
        : w === 9
          ? 'import numpy as np\n    a=np.array([2,5,5,9])'
          : 'pass',
  };
}
export function testRunner(w, tests) {
  const { expr, setup } = testContract(w);
  // Rerun the identical suite with each implementation, in a fresh namespace.
  return (
    expr
      .map(
        (code, i) =>
          'def _version' +
          i +
          '(x):\n    if type(x) is not int or not 0 <= x <= 12: raise ValueError("Use whole inputs from 0 to 12")\n    ' +
          setup +
          '\n    return ' +
          code,
      )
      .join('\n') +
    '\n_suite = compile(' +
    JSON.stringify(tests) +
    ', "<your tests>", "exec")\nsamples = []\nfor _candidate in [_version0, _version1, _version2, _version3]:\n    try:\n        exec(_suite, {"measure":_candidate})\n    except AssertionError:\n        samples.append(1)\n    else:\n        samples.append(0)\n'
  );
}
export function exportSchedule(values) {
  // Map the peak magnitude in each successive three-record block onto a 0–4 dial.
  const peak = Math.max(...values.map(Math.abs));
  return Array.from({ length: 8 }, (_, i) =>
    peak ? Math.round((4 * Math.max(...values.slice(i * 3, i * 3 + 3).map(Math.abs))) / peak) : 0,
  );
}
export function difference(t, values) {
  const i = t.ref.findIndex((v, j) => Math.abs(v - values[j]) > 1e-5);
  if (i < 0) return null;
  return { i, row: t.rows[i], before: t.ref[i - 1] ?? 0, expected: t.ref[i], got: values[i] };
}
