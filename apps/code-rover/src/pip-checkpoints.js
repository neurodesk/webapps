// Ordered observable behaviours. Comparing output prefixes also supports
// correct solutions whose names and control flow differ from the worked code.
export function checkpoints(w, stdin = '42') {
  const line = stdin.split('\n')[0].trim();
  const battery = /^[+-]?\d+$/.test(line) ? Number(line) : NaN;
  const series = (name, a) => a.map((v, i) => [name + '[' + i + ']', v]);
  const rows = [
    [['distance', 12]],
    [
      ['isinstance(reading, str)', 1],
      ...(Number.isSafeInteger(battery) && Math.abs(battery) < 999900 ? [['remaining', battery - 8]] : []),
      ['type(remaining) is int', 1],
    ],
    [
      ['panel', 6],
      ['area(4, 5)', 20],
      ['area(0.5, 8)', 4],
    ],
    [0, 1, 2, 3, 4, 5, 6, 9].map((n) => ['drive(' + n + ')', n - (n % 2)]),
    [
      ['samples == [3, 8, 5, 2]', 1],
      ['latest is not samples', 1],
      ['len(latest)', 3],
      ...series('latest', [2, 5, 8]),
    ],
    [
      ['count_ok(__import__("io").StringIO(""))', 0],
      ['count_ok(__import__("io").StringIO(" ok "))', 1],
      ['count_ok(__import__("io").StringIO("ERR\\nOK"))', 1],
      ['count_ok(__import__("io").StringIO("NOT OK\\n\\nOk  "))', 1],
    ],
    [
      ['len(tally([]))', 0],
      ['tally(["A"])["A"]', 1],
      ['tally(["A","B"])["B"]', 1],
      ['tally(["A","B","A"])["A"]', 2],
      ['tally(["x","x","x"])["x"]', 3],
    ],
    [
      ['__import__("numpy").array_equal(data, [[0,100],[1,250],[2,400]])', 1],
      ['metres.shape == (3,)', 1],
      ...series('metres', [1, 2.5, 4]),
    ],
    [
      ['hot', 2],
      [
        'any(__import__("numpy").array_equal(line.get_xdata(),range(5)) and __import__("numpy").array_equal(line.get_ydata(),[30,40,43,39,47]) for line in ax.lines)',
        1,
      ],
      ['"s" in ax.get_xlabel().lower()', 1],
      ['"c" in ax.get_ylabel().lower()', 1],
    ],
    [...series('errors', [20, 0, 10]), ['worst', 0]],
    [...series('t', [0, 2, 4, 6]), ...series('speed', [2, 3, 4]), ['len(alerts)', 1], ['alerts[0]', 6]],
    [
      ['a.x', 4],
      ['b.x', 5],
      ['(lambda r: (r.move(3), r.x)[1])(Rover(10))', 13],
      ['(lambda r: (r.move(3), r.move(2), r.x)[2])(Rover(10))', 15],
    ],
    [
      ['trip(8, 0, Random(2))', 0],
      ['trip(8, 1, Random(2))', 8],
      ...[1, 2, 3, 4, 5, 6, 6, 6, 6, 7, 8, 9].map((n, i) => ['trip(' + (i + 1) + ', 0.6, Random(4))', n]),
      ['len(runs)', 100],
      ['7 < sum(runs)/100 < 9', 1],
    ],
    [
      ['len(route([], 5))', 0],
      ['route([2], 4) == [2]', 1],
      ['route([2,5], 4) == [2]', 1],
      ['route([2,5,1], 4) == [2]', 1],
      ['route([2,3], 5) == [2,3]', 1],
      ['len(route([5,1], 1))', 0],
    ],
  ];
  return rows[w - 1];
}
export function comparisonProgram(source, rows) {
  const calls = rows.map(([expr]) => '_pip_read(lambda: (' + expr + '))');
  return (
    source +
    '\n\n' +
    [
      'def _pip_read(get_value):',
      '    try:',
      '        value = get_value()',
      '        if isinstance(value, (str, bytes)): return [0, 0]',
      '        n = float(value)',
      '        if -1000000 <= n <= 1000000: return [1, n]',
      '    except Exception:',
      '        pass',
      '    return [0, 0]',
      'samples = [n for pair in [' + calls.join(', ') + '] for n in pair]',
    ].join('\n')
  );
}
export function comparison(rows, values) {
  if (!Array.isArray(values) || values.length !== rows.length * 2 || !values.every(Number.isFinite))
    return null;
  return rows.map(([expr, expected], i) => {
    const value = values[i * 2] === 1 ? values[i * 2 + 1] : null;
    const correct = value !== null && Math.abs(value - expected) <= 1e-8 + 1e-5 * Math.abs(expected);
    return { expr, value, expected, correct };
  });
}

// A new, runnable problem with the same operation as this week's mission.
// No student's source or answer is interpolated into the Python.
export function repairExample(w, seed) {
  const x = (seed % 8) + 2,
    y = x + 2;
  const [code, answer, cue, why] = [
    [
      'print(' + x + ' * ' + y + ')',
      x * y,
      'Distance is speed times time.',
      x + ' groups of ' + y + ' make ' + x * y + '.',
    ],
    [
      'reading = "' + (x + 10) + '"\nprint(int(reading) - 8)',
      x + 2,
      'Which value is text?',
      'Convert ' + (x + 10) + ' to a number before subtracting 8.',
    ],
    [
      'def panel(a, b):\n    return a * b\nprint(panel(' + x + ', ' + y + '))',
      x * y,
      'Label the arguments a and b.',
      'The return value is ' + x + ' × ' + y + '.',
    ],
    [
      'energy = ' +
        (2 * x + 1) +
        '\nmetres = 0\nwhile energy >= 2:\n    energy -= 2\n    metres += 2\nprint(metres)',
      2 * x,
      'The loop spends two units each time.',
      x + ' complete steps leave one unit unused.',
    ],
    [
      'a = [0, ' + x + ', ' + y + ', 18]\nb = a[-3:]\nb.reverse()\nprint(b[2])',
      x,
      'Mark the last three elements first.',
      'After reversal the copy is [18, ' + y + ', ' + x + '].',
    ],
    [
      'log = [" ok ", "ERROR", "OK", "Not OK"] * ' +
        x +
        '\ncount = 0\nfor line in log:\n    if line.strip().upper() == "OK":\n        count += 1\nprint(count)',
      2 * x,
      'Compare the whole cleaned string.',
      'Each block has two matches. "Not OK" is still different.',
    ],
    [
      'counts = {}\nfor key in ["A", "B", "A"] * ' +
        x +
        ':\n    counts[key] = counts.get(key, 0) + 1\nprint(counts["A"])',
      2 * x,
      'Which key changes in each iteration?',
      'A starts at zero and increases twice per block.',
    ],
    [
      'import numpy as np\na = np.array([[2, 900], [0, ' + x + '00]])\nm = a[:, 1] / 100\nprint(int(m[1]))',
      x,
      'The colon takes all rows.',
      'Column 1 contains centimetres. Divide the second reading by 100.',
    ],
    [
      'import numpy as np\nt = np.array([39, 40, 42] * ' + x + ')\nprint((t > 40).sum())',
      x,
      'Does 40 pass a strict threshold?',
      'Only 42 passes once per block.',
    ],
    [
      'import numpy as np\nmodel = np.array([100, 200])\nseen = np.array([' +
        (100 - x) +
        ', 202])\nerrors = 100 * np.abs(seen - model) / model\nprint(int(errors.max()))',
      x,
      'Divide by the model value for each pair.',
      'The two relative errors are ' + x + '% and 1%.',
    ],
    [
      'import numpy as np\nt = np.array([0, 2, 5])\nx = np.array([0, 2, ' +
        (2 + 3 * x) +
        '])\nv = np.diff(x) / np.diff(t)\nprint(int(v[1]))',
      x,
      'Match each distance change to its time interval.',
      'The last interval covers ' + 3 * x + ' units in 3 seconds.',
    ],
    [
      'class Cart:\n    def __init__(self, x):\n        self.x = x\na, b = Cart(1), Cart(' +
        x +
        ')\na.x += 4\nprint(b.x)',
      x,
      'Draw one box per object.',
      'a changes its own position. b keeps its starting value.',
    ],
    [
      'hits = 0\nfor draw in [0.2, 0.6, 0.7] * ' +
        x +
        ':\n    if draw < 0.6:\n        hits += 1\nprint(hits)',
      x,
      'Mark draws strictly below the probability.',
      'Only 0.2 counts in each block of fixed draws.',
    ],
    [
      'charge = ' +
        y +
        '\nfor cost in [2, ' +
        (x + 1) +
        ', 1]:\n    if cost > charge:\n        break\n    charge -= cost\nprint(charge)',
      x,
      'A break stops the whole loop.',
      'Pay 2, then stop at the unaffordable cost. The last 1 is never charged.',
    ],
  ][w - 1];
  return { code, answer, cue, why };
}
