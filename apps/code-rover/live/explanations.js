// Counterbalance the two items independently of which explanation a student receives.
// Keep answers and both teaching notes in the Worker until the round is closed.
const explanations = [
  [
    'Multiplication has higher precedence than addition. Evaluate the product first.',
    'Draw three trays with two samples each. Count those samples before adding the loose ones.',
  ],
  [
    'The + operator concatenates two strings in order. Digits between quotes are characters.',
    'Put two printed labels next to each other. Read the combined label from left to right.',
  ],
  [
    'A parameter is local to the function. Ignoring the return value leaves the caller’s integer unchanged.',
    'Write a number on a page. Give someone a copy to alter and discard. Read the original page.',
  ],
  [
    'range includes its start and excludes its stop. For a positive unit step, count from the start to one before the stop.',
    'Put a marker on the first floor tile and a barrier at the stop. Count the tiles you can stand on before the barrier.',
  ],
  [
    'Assignment to a second name does not copy a list. An update through either name changes the same element.',
    'Give two operators the same clipboard. One changes the first entry. The other reads that entry from the clipboard.',
  ],
  [
    'strip() removes leading and trailing whitespace. len counts all remaining characters, including internal spaces.',
    'Cut blank margins off both ends of a printed label. Count every remaining position, including any gap between letters.',
  ],
  [
    'For a missing key, dict.get(key, default) returns the default and leaves the dictionary unchanged.',
    'Look up a missing part in a price list. Use the stated fallback price without adding a new row.',
  ],
  [
    'In a[:, 1], the colon selects all rows and index 1 selects the second column. Sum only that column.',
    'Draw the table on paper. Cover the left column, then add the two numbers still visible on the right.',
  ],
  [
    'A strict greater-than test excludes equality. Summing the Boolean results counts each true comparison once.',
    'Line up the measurements against a height marker. Only those extending above the mark get a counter. Count the counters.',
  ],
  [
    'Absolute percentage error is the absolute difference divided by the reference value, multiplied by 100. Python / returns a float.',
    'Mark the reference length as one full ruler. Express the gap between the two marks in ruler lengths and convert it to a percentage.',
  ],
  [
    'For mean signed velocity, subtract the initial position from the final position, then divide by elapsed time. True division returns a float.',
    'Draw two position readings on a time axis. Split the signed distance between them into equal shares, one for each elapsed second.',
  ],
  [
    'Each call to the constructor creates an independent instance. Assigning an attribute of one leaves the other unchanged.',
    'Fill two separate fuel tanks equally. Add fuel only to the first, then inspect the second gauge.',
  ],
  [
    'The loop updates the same variable on every iteration. Apply every loss exactly once before reading its final value.',
    'Start with a pile of counters. Remove the listed quantities in order, without refilling the pile between turns.',
  ],
  [
    'break exits the whole loop immediately. The current subtraction and all later iterations are skipped.',
    'Spend coins on a queue of purchases. Stop shopping at the first unaffordable item, even if something cheaper comes later.',
  ],
];
export function comparisonQuestion({ week, seed }, stage) {
  const second = (stage + (seed % 2)) % 2;
  const n = 4 + (Math.floor(seed / 2) % 3) + second * 3;
  const word = second ? 'A B' : 'C';
  const measurements = second ? [n + 2, n, n + 1, n + 3] : [n, n + 1, n - 1, n];
  const sample = second ? 14 : 10;
  const [code, answer, trap, other] = [
    ['print(' + n + ' + 2 * 3)', n + 6, (n + 2) * 3, n + 5],
    ['print("' + n + '" + "2")', n * 10 + 2, n + 2, n * 2],
    ['x = ' + n + '\ndef move(x):\n    return x + 2\nmove(x)\nprint(x)', n, n + 2, 2],
    ['print(len(range(2, ' + n + ')))', n - 2, n - 1, n],
    ['a = [' + n + ']\nb = a\nb[0] += 1\nprint(a[0])', n + 1, n, n + 2],
    ['print(len("  ' + word + ' ".strip()))', word.length, word.length + 3, word.length + 1],
    ['d = {"a": 2}\nprint(d.get("b", ' + n + '))', n, 2, 0],
    ['import numpy as np\na = np.array([[1, ' + n + '], [2, 3]])\nprint(a[:, 1].sum())', n + 3, 3, n + 1],
    [
      'print(sum(t > ' + n + ' for t in ' + JSON.stringify(measurements) + '))',
      second ? 3 : 1,
      second ? 4 : 3,
      2,
    ],
    [
      'reference = 8\nprint(abs(reference - ' + sample + ') / reference * 100)',
      second ? 75 : 25,
      second ? 6 : 2,
      second ? 25 : 75,
    ],
    ['print((' + 3 * n + ' - ' + n + ') / (3 - 1))', n, 2 * n, n + 1],
    [
      'class Cart:\n    def __init__(self):\n        self.fuel = ' +
        n +
        '\na, b = Cart(), Cart()\na.fuel += 2\nprint(b.fuel)',
      n,
      n + 2,
      2,
    ],
    [
      'charge = ' + n * 4 + '\nfor loss in [1, 2, 3]:\n    charge -= loss\nprint(charge)',
      n * 4 - 6,
      n * 4 - 3,
      n * 4,
    ],
    [
      'x = ' + n + '\nfor cost in [1, 20, 2]:\n    if cost > x:\n        break\n    x -= cost\nprint(x)',
      n - 1,
      n - 3,
      n,
    ],
  ][week - 1];
  const key = Math.floor(seed / (stage ? 18 : 6)) % 3;
  const options = [];
  [answer, trap, other].forEach((v, i) => {
    options[(key + i) % 3] = [10, 11].includes(week) ? v.toFixed(1) : String(v);
  });
  return { code, options, key, explanations: explanations[week - 1] };
}
