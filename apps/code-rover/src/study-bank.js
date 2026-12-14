import { missions } from './missions.js';

// The practical's number and teaching week are different. Indices 15 and 16
// cover file processing and graph reading separately from their weekly topics.
export const quizzes = [
  [2, 'Arithmetic and input', 1, 2], [3, 'Types and immutable data', 2, 2],
  [4, 'Functions and scope', 3, 3], [6, 'Selection and while loops', 4, 4],
  [7, 'Lists, loops and strings', 5, 6], [8, 'Files and dictionaries', 15, 7],
  [9, 'Intro to arrays', 8, 8], [10, 'Arrays revisited', 8, 9],
  [11, 'Graphs', 16, 16], [12, 'Data analysis', 10, 11],
];

export const versions = 20;
export const topic = w => missions[w - 1]?.topic || (w === 15 ? 'File input' : 'Reading a graph');
export const weeks = w => w === 15 ? 6 : w === 16 ? 9 : w;

// Multiple variations of each reasoning task. Each explanation accompanies
// one executable line. These same small examples also drive the live slides.
export function traceCard(w, version = 1) {
  const n = version + 3;
  const k = 2 + version % 4;
  const offset = version % 3;
  const example = (answer, ...steps) => ({
    w, version, answer: String(answer), steps, code: steps.map(s => s[0]).join('\n'),
  });
  switch (w) {
    case 1: return example(n * k + 1,
      [`packs = ${n}`, 'Give the number of packs a name.'],
      [`charge = packs * ${k} + 1`, `Each pack contributes ${k} units. Multiply first, then add the spare unit.`],
      ['print(charge)', 'Display the total once.']);
    case 2: return example(Number(String(n) + k) - 1,
      [`label = "${n}"`, 'Quotes make this a piece of text, just like the result of input().'],
      [`tag = label + "${k}"`, 'Adding two strings joins their characters. The original label stays unchanged.'],
      ['print(int(tag) - 1)', 'Convert the whole tag to a number before subtracting one.']);
    case 3: return example(n + 2 * k,
      [`x = ${n}`, 'Bind a name in the outer scope.'],
      ['def bump(x):', 'Define a function with its own local x. The body waits until a call.'],
      [`    return x + ${k}`, 'Send the value back to the caller. The outer x stays unchanged.'],
      [`print(x + bump(${k}))`, 'Evaluate the call, then add the outer value and display the sum.']);
    case 4: return example(Math.ceil(n / k),
      [`left = ${n}`, 'Set the initial amount.'],
      ['turns = 0', 'Start the counter at zero.'],
      ['while left > 0:', 'Check the condition before each pass. Stop at zero or below.'],
      [`    left -= ${k}`, 'Reduce the amount so the loop can finish.'],
      ['    turns += 1', 'Include this pass in the count.'],
      ['print(turns)', 'The dedent puts this line outside the loop.']);
    case 5: return example(n + k,
      [`log = [${n}, ${k}]`, 'Build a list. Its first item has index zero.'],
      ['copy = log[:]', 'Slicing creates another list of the same numbers.'],
      ['alias = log', 'This second name refers to the original list.'],
      ['alias[0] = 0', 'Only the original list changes.'],
      ['print(sum(copy))', 'Add the values in the snapshot.']);
    case 6: return example(n + k,
      [`rows = [" ${n} ", "${k}", "bad"]`, 'These are strings, including a missing reading.'],
      ['total = 0', 'Make an accumulator before the loop.'],
      ['for row in rows:', 'Visit each reading in turn.'],
      ['    if row.strip().isdigit():', 'Remove surrounding spaces and keep non-negative integer strings.'],
      ['        total += int(row)', 'Only valid readings reach this conversion.'],
      ['print(total)', 'Display the sum after all rows.']);
    case 7: return example(n + k,
      [`counts = {"A": ${n}}`, 'Store a count under the key A.'],
      ['for key in ["B", "A"]:', 'Visit a missing key and an existing one.'],
      [`    counts[key] = counts.get(key, 0) + ${k}`, 'Read the current count, or zero for a new key, before updating it.'],
      ['print(counts["A"])', 'Look up just the requested key.']);
    case 8: return example((n + k) * k,
      ['import numpy as np', 'Use np as the short name for NumPy.'],
      [`a = np.array([[1, ${n}], [2, ${k}]])`, 'Two rows with two measurements each.'],
      [`b = a[:, 1] * ${k}`, 'Take the second column from every row and scale each element.'],
      ['print(int(b.sum()))', 'Reduce the resulting array to one total.']);
    case 9: return example(2 * n + k,
      ['import numpy as np', 'Load the array operations.'],
      [`t = np.array([${n - 1}, ${n}, ${n + k}])`, 'The middle reading lies exactly on the limit.'],
      [`hot = t[t >= ${n}]`, 'A Boolean mask with >= keeps equality as well.'],
      ['print(int(hot.sum()))', 'Sum the selected values. Summing the mask would count them.']);
    case 10: return example(n * 5,
      [`predicted = ${20 * k}`, 'The model supplies the reference distance.'],
      [`measured = ${20 * k + n * k}`, 'The sensor reports the observed distance.'],
      ['gap = abs(predicted - measured)', 'Take the magnitude to avoid cancelling opposite errors.'],
      ['print(round(100 * gap / predicted))', 'Divide by the prediction and express the result as a percentage.']);
    case 11: return example(n,
      [`time = [1, ${1 + k}]`, 'Use timestamps in seconds.'],
      [`x = [${k}, ${k + n * k}]`, 'Use positions in metres at the same times.'],
      ['dt = time[1] - time[0]', 'Calculate elapsed time from both readings.'],
      ['print(round((x[1] - x[0]) / dt))', 'Divide displacement by elapsed time for average velocity.']);
    case 12: return example(n + k,
      ['class Cart:', 'Describe a new kind of object.'],
      ['    def __init__(self, x):', 'The constructor receives the new object and an initial value.'],
      ['        self.x = x', 'Store the value on that specific object.'],
      [`a = Cart(${n})`, 'Create an instance.'],
      ['b = a', 'Both names now refer to the same instance.'],
      [`b.x += ${k}`, 'Update its position through the second name.'],
      ['print(a.x)', 'The first name sees the updated position too.']);
    case 13: return example(n * k - (offset < 2 ? offset : 0),
      [`x = ${n} * ${k}`, 'Initialise the battery in energy units.'],
      [`for draw in [${offset}, 2, 5]:`, 'Replay these three fixed samples to make the trial reproducible.'],
      ['    if draw < 2:', 'Only samples below the threshold consume energy.'],
      ['        x -= draw', 'Carry the new state into the next step.'],
      ['print(x)', 'Display the remaining energy.']);
    case 14: return example(n - k,
      [`energy = ${n}`, 'Start with a finite energy budget.'],
      [`for cost in [${k}, ${n + 1}, 1]:`, 'Travel in order.'],
      ['    if cost > energy:', 'Check feasibility before spending anything.'],
      ['        break', 'Stop the entire loop at the first unaffordable leg.'],
      ['    energy -= cost', 'Pay only for completed legs.'],
      ['print(energy)', 'Report the remaining charge.']);
    case 15: return example(k,
      ['from io import StringIO', 'Use a file held in memory.'],
      [`f = StringIO("id,value\\nA,${n}\\nB,${k}\\n")`, 'Each newline ends a row of CSV data.'],
      ['next(f)', 'Skip the header. The cursor moves forward.'],
      ['rows = f.readlines()', 'Read the remaining lines.'],
      ['print(rows[-1].strip().split(",")[1])', 'Select the last row, trim it and read the second field.']);
    case 16: return example(n + k,
      [`time = [0, 1, ${k}]`, 'These x coordinates represent seconds.'],
      [`temp = [${n}, ${n - 1}, ${n + k}]`, 'The y coordinates are temperatures in °C.'],
      [`i = time.index(${k})`, 'Find the position of the given x value, even with irregular spacing.'],
      ['print(temp[i])', 'Read the paired y coordinate at that index.']);
    default: throw new RangeError('Unknown study topic');
  }
}

// Each writing prompt is worth 3 practice marks. The separate criteria
// support handwritten answers and equivalent solutions.
export function writing(w, version) {
  const n = version + 3;
  const k = 2 + version % 4;
  const item = (prompt, code, logic, boundary) => ({
    prompt, code, marks: [w === 12 ? 'Declare the class and constructor using Python syntax.' : 'Define the requested function with the right parameters.', logic, boundary],
  });
  switch (w) {
    case 1: return item(`Write cost(packs) for ${n} units per pack and ${k} fixed units.`,
      `def cost(packs):\n    return packs * ${n} + ${k}`, 'Multiply the pack count by the unit price.', 'Include the fixed charge exactly once and return the total.');
    case 2: return item(`Write decode(text) to convert a decimal integer string to an integer and subtract ${n}.`,
      `def decode(text):\n    return int(text) - ${n}`, 'Convert the string to an integer.', 'Return the corrected value, including for negative results.');
    case 3: return item(`Write panels(area) to return the number of whole ${n} m² panels that fit by area alone.`,
      `def panels(area):\n    return area // ${n}`, 'Divide the area by panel size.', 'Discard the fractional part and return the count.');
    case 4: return item(`Write drain(charge) using a while loop. Spend ${n} per step until less than ${n} remains. Return the remainder.`,
      `def drain(charge):\n    while charge >= ${n}:\n        charge -= ${n}\n    return charge`, 'Reduce the charge on every pass.', 'Handle equality and return outside the loop.');
    case 5: return item(`Write tail(values) to return a new list without the first ${n} items. Preserve the original.`,
      `def tail(values):\n    return values[${n}:]`, 'Start at the correct zero-based index.', 'Return a fresh list and handle short inputs.');
    case 6: return item(`Write total(lines) for integer strings with spaces. Add ${n} to each reading and return the sum.`,
      `def total(lines):\n    return sum(int(s.strip()) + ${n} for s in lines)`, 'Convert each stripped string.', 'Apply the correction per reading and return zero for no lines.');
    case 7: return item(`Write credit(d, key) to add ${n} to the count for key, starting at zero if missing. Update d in place.`,
      `def credit(d, key):\n    d[key] = d.get(key, 0) + ${n}`, 'Default absent keys to zero.', 'Preserve prior counts and update the correct entry.');
    case 8: return item(`Write convert(a) to return the second column of a 2-D NumPy array divided by ${n}.`,
      `def convert(a):\n    return a[:, 1] / ${n}`, 'Select the column from all rows.', 'Return a vector with each element scaled.');
    case 9: return item(`Write hot(t) for a NumPy array. Return values at or above ${n} °C.`,
      `def hot(t):\n    return t[t >= ${n}]`, 'Build an inclusive Boolean mask.', 'Index into the original values with the mask.');
    case 10: return item(`Write error(actual) to return absolute percentage error against a prediction of ${n} m.`,
      `def error(actual):\n    return 100 * abs(actual - ${n}) / ${n}`, 'Take the magnitude of the difference.', 'Scale by the reference and 100.');
    case 11: return item(`Write velocity(a, b) for positions in metres taken ${n} seconds apart. Return m/s.`,
      `def velocity(a, b):\n    return (b - a) / ${n}`, 'Subtract in chronological order.', 'Divide by elapsed seconds and return a signed value.');
    case 12: return item(`Write a class Probe with initial self.x = ${n} and a step(self) method that adds one to self.x.`,
      `class Probe:\n    def __init__(self):\n        self.x = ${n}\n    def step(self):\n        self.x += 1`, 'Initialise an instance variable in the constructor.', 'Define step and update that instance.');
    case 13: return item(`Write hits(draws) to count how many random fractions are strictly below ${n}/30.`,
      `def hits(draws):\n    return sum(x < ${n}/30 for x in draws)`, 'Count using a strict threshold.', 'Return the count including zero for an empty input.');
    case 14: return item(`Write remaining(costs) starting with ${n} charge. Pay in order and stop at the first unaffordable leg. Return unused charge.`,
      `def remaining(costs):\n    charge = ${n}\n    for cost in costs:\n        if cost > charge:\n            break\n        charge -= cost\n    return charge`, 'Check the budget before subtraction.', 'Stop on the first excess and return the remaining amount.');
    default: throw new RangeError('Unknown paper topic');
  }
}

export function quiz(number, version) {
  const [, , a, b] = quizzes[number - 1];
  const n = version + 3, m = 2 + version % 4;
  const term = (w, code, answer, why) => ({ w, version, code, answer: String(answer), steps: [[code, why]] });
  const array = (w, expr, answer, why) => term(w,
    `import numpy as np\na = np.array([[${n}, 2], [3, ${m}], [4, 1]])\nprint(${expr})`, answer, why);
  const branch = (w, code, answer, why) => term(w, `x = ${n}\n${code}`, answer, why);
  const series = () => [
    branch(1, `print((x + 2) * ${m})`, (n+2)*m, 'Evaluate the parentheses first.'),
    branch(1, `print(x % ${m})`, n%m, 'The remainder stays after removing complete groups.'),
    term(2, `text = "${n}"  # keyboard input\nprint(int(text) + 1)`, n+1, 'Convert the input before adding.'),
  ];
  const extra = {
    1: series,
    2: () => [
      term(2, `tag = "R${n}"\nprint(tag[-1])`, n%10, 'Index −1 selects the last character.'),
      branch(2, 'y = x\nx += 5\nprint(y)', n, 'Rebinding x leaves the old integer bound to y.'),
      term(2, `print(int(${n}.9))`, n, 'Converting a positive float to int truncates towards zero.'),
    ],
    3: () => [
      branch(3, 'def twice(a):\n    return a * 2\nprint(twice(twice(x)))', 4*n, 'The inner call doubles x. The outer call doubles the result.'),
      branch(3, 'def f(x):\n    x = 1\nf(x)\nprint(x)', n, 'The assignment affects the local parameter only.'),
      branch(3, 'def f(y):\n    return y + 1\nprint(f(x) - x)', 1, 'Return hands back the value, then subtraction cancels the original input.'),
    ],
    4: () => [
      branch(4, 'if x % 2 == 0:\n    x //= 2\nelse:\n    x += 1\nprint(x)', n%2 ? n+1 : n/2, 'The parity test chooses exactly one branch.'),
      branch(4, 'while x > 2:\n    x -= 2\nprint(x)', n%2 || 2, 'Stop at 1 or 2. The strict comparison excludes 2.'),
      branch(4, 'print(int(x >= 8 and x < 15))', Number(n>=8 && n<15), 'Both bounds must hold for True to convert to 1.'),
    ],
    5: () => [
      branch(5, 'v = [x, x+1, x+2]\nprint(sum(v[1:]))', 2*n+3, 'The slice excludes the first element.'),
      branch(6, 'print(sum(range(1, x)))', n*(n-1)/2, 'The range stops before x.'),
      term(6, `line = " id, ${n} "\nprint(int(line.split(",")[1]))`, n, 'Split at the comma and convert the second field.'),
    ],
    6: () => [
      term(15, `from io import StringIO\nf = StringIO("${n}\\n${m}\\n")\nprint(sum(int(s) for s in f))`, n+m, 'Each line holds one integer.'),
      term(7, `d = {"x": ${n}}\nprint(d.get("y", ${m}))`, m, 'The missing key selects the fallback.'),
      term(7, `d = {"x": ${n}}\nd["x"] = 5\nprint(len(d))`, 1, 'Overwriting an existing entry leaves the number of keys unchanged.'),
    ],
    7: () => [
      array(8, 'a.shape[0]', 3, 'The first dimension is the number of rows.'),
      array(8, 'a[0, 0] + a[1, 1]', n+m, 'Access the first and second diagonal entries.'),
      array(8, 'a[:, 1].sum()', m+3, 'Add all three entries in the second column.'),
    ],
    8: () => [
      array(8, '(a * 2).max()', 2*Math.max(n,m,4), 'Scale the largest entry by two.'),
      array(9, '(a > 3).sum()', 2+Number(m>3), 'True contributes one. The reading 3 is excluded.'),
      array(9, 'a[a >= 4].sum()', n+4+(m>=4?m:0), 'Sum the selected values, including equality.'),
    ],
    9: () => [
      term(16, `t = [0,1,${m}]\ny = [${n},${n-1},${n+m}]\nprint(t[y.index(min(y))])`, 1, 'Read the time coordinate at the minimum.'),
      term(16, `y = [${n},${n-1},${n+m}]\nprint(max(y)-min(y))`, m+1, 'Subtract the lowest temperature from the peak.'),
      term(16, `t = [0,1,${m}]\ny = [${n},${n-1},${n+m}]\nprint(y[1]-y[0])`, -1, 'The first segment slopes down by one degree.'),
    ],
    10: () => [
      branch(10, 'predicted = x * 3\nactual = x * 2\nprint(predicted - actual)', n, 'A positive difference means the model is high.'),
      branch(11, 'print(sum([x-1, x, x+1]) // 3)', n, 'The deviations from the centre cancel.'),
      branch(11, 'print(max([x, 18, 12]) - min([x, 18, 12]))', Math.max(n,18)-Math.min(n,12), 'The range spans the extremes.'),
    ],
  };
  const first = traceCard(a, version);
  const second = a === b ? term(b, `def read(x):\n    return x + ${m}\nprint(read(${n}))`, n+m, 'Substitute the input and add the offset.')
    : traceCard(b, 1 + (version + 2) % versions);
  if (number === 2) Object.assign(second, term(2, `print("${n}" + "0")`, 10*n, 'Both operands are strings, so + concatenates them.'));
  if (number === 4) Object.assign(second, branch(4, 'if x < 10:\n    x += 2\nprint(x)', n < 10 ? n+2 : n, 'When the condition fails, x keeps its value.'));
  if (number === 7) Object.assign(second, array(8, 'a[0, :].sum()', n+2, 'The first row has two values.'));
  if (number === 9) Object.assign(second, term(16, `y = [${n},${n-1},${n+m}]\nprint(y[-1] - y[0])`, m, 'Read the net change from the endpoints.'));
  return [first, second, ...extra[number]()];
}

// Count local calendar dates, including 23- and 25-hour days.
export function today(date = new Date()) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
}

export function revision(data, current, day = today()) {
  const ranked = missions.map(({ week: w, id }) => {
    const row = data[id] || {};
    const gap = (row.errors || 0) + 2 * (row.review || 0) + (row.misread && !row.predicted ? 2 : 0)
      + (row.needsReview ? 2 : 0) + (row.solved ? 0 : 1);
    const due = row.due && row.due <= day;
    const weight = due ? 100 + Math.min(30, day - row.due) : row.due > day && row.gap > 0 ? -40 : 0;
    return { w, gap: gap + weight, reason: due ? 'Due for spaced recall' : row.diagnosis || (row.review ? 'Recent quiz' : row.misread ? 'Prediction' : 'Practice') };
  }).sort((a, b) => b.gap - a.gap || Math.abs(a.w - current) - Math.abs(b.w - current));
  return ranked.slice(0, 3);
}
