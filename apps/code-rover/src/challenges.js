// The pieces form a short dependency chain. Alternative orders are accepted
// when the assembled program runs and prints the requested result.
const programs = [
  ['Power the winch', 'Three packs hold 8 units each. Lifting the antenna costs 5 units.', '19',
    'packs = 3\nenergy = packs * 8\nleft = energy - 5\nprint(left)'],
  ['Read the counter', 'Convert a sensor message to an integer before adding the spare cells.', '24',
    'message = "17"\ncount = int(message)\nspares = count + 7\nprint(spares)'],
  ['Fold the panels', 'Define a conversion before using it. Return twice the input.', '18',
    'def panels(rows):\n    n = 2 * rows\n    return n\nprint(panels(9))'],
  ['Cross the ridge', 'Take three strides of length 4. Keep the update inside the loop.', '12',
    'x = 0\nfor step in range(3):\n    x += 4\nprint(x)'],
  ['Rescue the map', 'Take a slice, change its last element and show both routes.', '[2, 6, 8] [6, 9]',
    'path = [2, 6, 8]\ncopy = path[1:]\ncopy[-1] = 9\nprint(path, copy)'],
  ['Catch a signal', 'Extract the last radio word. Remove spaces and convert it to upper case.', 'READY',
    'radio = "wait, ready "\nwords = radio.split(",")\nlast = words[-1].strip()\nprint(last.upper())'],
  ['Inventory check', 'Add one sample to the current inventory and report the new count.', '4',
    'bag = {"ice": 3}\nn = bag.get("ice", 0)\nbag["ice"] = n + 1\nprint(bag["ice"])'],
  ['Isolate the sensor', 'Select column 1 from a NumPy array and add its readings.', '17',
    'import numpy as np\ndata = np.array([[3, 8], [2, 9]])\nvalues = data[:, 1]\nprint(values.sum())'],
  ['Heat shield', 'Filter out all temperatures below 40 and print the remaining values as a list.', '[40, 51]',
    'import numpy as np\nt = np.array([32, 40, 51])\nmask = t >= 40\nhot = t[mask]\nprint(hot.tolist())'],
  ['Estimate drift', 'Report the absolute percentage error relative to the model.', '20.0',
    'model = 30\ngap = abs(24 - model)\nerror = 100 * gap / model\nprint(error)'],
  ['Two timestamps', 'Find mean speed for a 20 m traverse between the timestamps.', '5.0',
    't = [3, 7]\ndt = t[1] - t[0]\nspeed = 20 / dt\nprint(speed)'],
  ['Assemble a motor', 'Create an instance with a stored speed, then read it back.', '8',
    'class Motor:\n    def __init__(self, speed):\n        self.speed = speed\nm = Motor(8)\nprint(m.speed)'],
  ['Beat the storm', 'A grip trial succeeds when the draw is below 0.6. Count the successes.', '2',
    'draws = [0.4, 0.8, 0.1]\nmoves = [r < 0.6 for r in draws]\ntotal = sum(moves)\nprint(total)'],
  ['Land the capsule', 'Double the cost of each leg before subtracting the total from 30.', '12',
    'legs = [2, 4, 3]\ncosts = [2 * leg for leg in legs]\nleft = 30 - sum(costs)\nprint(left)'],
];

export const puzzles = programs.map(([title, goal, output, code], i) => ({
  week: i + 1, title, goal, output, lines: code.split('\n'),
}));

export function shuffle(lines, random = Math.random) {
  const next = lines.map((_, i) => i);
  for (let i = next.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [next[i], next[j]] = [next[j], next[i]];
  }
  if (next.every((n, i) => i === n)) next.push(next.shift());
  return next;
}

// One original paper-style question per teaching week. Only literal output
// predictions are marked automatically. Function answers run on explicit request.
export const questions = [
  {
    prompt: 'Write the single line printed by Python.',
    code: 'packs = 17\nprint(packs // 5, packs % 5)',
    answer: '3 2', why: 'Three groups of five use 15 packs. Two packs remain.',
  },
  {
    prompt: 'What is printed? Watch the order of conversion and addition.',
    code: 'a = "4"\nb = "2"\nprint(int(a + b) - 5)',
    answer: '37', why: 'The strings join to form "42". Conversion happens before subtraction.',
  },
  {
    prompt: 'Write minutes(seconds). Return the number of complete minutes in a non-negative whole number of seconds.',
    answer: 'def minutes(seconds):\n    return seconds // 60',
    why: 'Integer division discards the partial minute. Return the value to the caller.',
    checks: ['minutes(59) == 0', 'minutes(60) == 1', 'minutes(151) == 2'],
  },
  {
    prompt: 'Trace the loop. What two numbers are printed?',
    code: 'n = 13\njumps = 0\nwhile n >= 4:\n    n -= 4\n    jumps += 1\nprint(jumps, n)',
    answer: '3 1', why: 'The remaining power goes 13 → 9 → 5 → 1. The fourth test fails.',
  },
  {
    prompt: 'Trace the slice and the alias. Write exactly what print displays.',
    code: 'a = [4, 7, 1]\nb = a\nc = a[:]\nb[1] = 8\nprint(a[1], c[1])',
    answer: '8 7', why: 'b and a refer to one list. c holds a separate copy of its original contents.',
  },
  {
    prompt: 'Write count_ok(lines). Count lines equal to "OK" after stripping surrounding whitespace. Keep the comparison case-sensitive.',
    answer: 'def count_ok(lines):\n    n = 0\n    for line in lines:\n        if line.strip() == "OK":\n            n += 1\n    return n',
    why: 'Strip each line, compare for equality, then return once outside the loop.',
    checks: ['count_ok([]) == 0', 'count_ok([" OK ", "ok", "OK!"]) == 1', 'count_ok(["OK\\n", "OK"]) == 2'],
  },
  {
    prompt: 'Trace the dictionary updates. What is printed?',
    code: 'counts = {}\nfor rock in "ABACA":\n    counts[rock] = counts.get(rock, 0) + 1\nprint(counts["A"], len(counts))',
    answer: '3 3', why: 'A occurs three times. The three different keys are A, B and C.',
  },
  {
    prompt: 'What is the sum of the selected elements?',
    code: 'import numpy as np\na = np.array([[1, 3, 5], [2, 4, 6]])\nprint(a[:, 1:].sum())',
    answer: '18', why: 'Both rows contribute columns 1 and 2, giving 3 + 5 + 4 + 6.',
  },
  {
    prompt: 'Write clipped(t). Return a NumPy array containing all readings from 10 through 20 inclusive, in order. t is a one-dimensional NumPy array.',
    answer: 'def clipped(t):\n    return t[(t >= 10) & (t <= 20)]',
    why: 'Each comparison yields a Boolean array. Parentheses give & two masks to combine.',
    setup: 'import numpy as np',
    checks: ['isinstance(clipped(np.array([8, 11])), np.ndarray)', 'np.array_equal(clipped(np.array([20, 9, 10, 21])), [20, 10])', 'np.array_equal(clipped(np.array([5, 8])), [])'],
  },
  {
    prompt: 'Write relative(model, actual) to return absolute error as a percentage of a positive model value.',
    answer: 'def relative(model, actual):\n    return 100 * abs(actual - model) / model',
    why: 'Use the magnitude of the difference and divide by the predicted value.',
    checks: ['abs(relative(10, 8) - 20) < 1e-8', 'abs(relative(50, 55) - 10) < 1e-8', 'relative(3, 3) == 0'],
  },
  {
    prompt: 'What does this finite difference print, including the decimal point?',
    code: 'time = [2, 4, 7]\nx = [5, 11, 23]\nprint((x[2] - x[0]) / (time[2] - time[0]))',
    answer: '3.6', why: 'The difference in distance is 18 m. The time interval is 5 s.',
  },
  {
    prompt: 'Complete the move method by writing the entire class below. Each call adds dx to that instance’s current x.',
    code: 'class Cart:\n    def __init__(self, x):\n        self.x = x\n    def move(self, dx):\n        ...',
    answer: 'class Cart:\n    def __init__(self, x):\n        self.x = x\n    def move(self, dx):\n        self.x += dx',
    why: 'The instance attribute stores position between calls. Each cart keeps its own value.',
    checks: ['Cart(7).x == 7', '(lambda c: (c.move(3), c.move(-1), c.x)[2])(Cart(5)) == 7', '(lambda a, b: (a.move(4), b.x)[1])(Cart(3), Cart(1)) == 1'],
  },
  {
    prompt: 'How many trials succeed? Write the single number printed.',
    code: 'draws = [0.2, 0.4, 0.7, 0.1]\nprint(sum(r < 0.4 for r in draws))',
    answer: '2', why: 'Only 0.2 and 0.1 are strictly below the threshold. The tie is excluded.',
  },
  {
    prompt: 'Write legs(charge, costs) to return how many legs can be completed in order. Stop at the first unaffordable cost. All inputs are positive whole numbers.',
    answer: 'def legs(charge, costs):\n    n = 0\n    for cost in costs:\n        if cost > charge:\n            break\n        charge -= cost\n        n += 1\n    return n',
    why: 'Check affordability before deducting. Stop immediately when a leg would exceed the remaining charge.',
    checks: ['legs(7, [4, 4, 1]) == 1', 'legs(4, [2, 2, 2]) == 2', 'legs(3, []) == 0'],
  },
];

export const papers = [
  ['Launch · Weeks 1–4', [1, 2, 3, 4]], ['Exploration · Weeks 5–7', [5, 6, 7]],
  ['Measurements · Weeks 8–11', [8, 9, 10, 11]], ['Return · Weeks 12–14', [12, 13, 14]],
  ['Mixed paper · All 14 weeks', questions.map((_, i) => i + 1)],
];

export function examJob(q) {
  return { imports: q.setup ? ['numpy'] : [], setup: q.setup, checks: q.checks.map(expr => [expr, expr]) };
}
