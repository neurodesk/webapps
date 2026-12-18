// The practical stream follows the timetable, including weeks where it trails
// the lecture. A plan's week is the content week used for live checks.
import { timetable } from './weekly.js';
import { traceCard } from './study-bank.js';
export const sessions = ['Tuesday lecture', 'Friday lecture', 'Applied class', 'Practical'];
// Analogy, diagram, small worked example, its exact stdout, transfer question.
export const interventions = [
  [
    'An early computer was a calculator that could follow a stored list of instructions.',
    'input 3 → double → 6 → add 1 → 7',
    'print(3 * 2 + 1)',
    '7',
    'Where would brackets make this print 9?',
  ],
  [
    'Think of a name as a removable label. Moving the label leaves the old number intact.',
    'a → 2 ← b    then    a → 3, b → 2',
    'a = 2\nb = a\na = 3\nprint(b)',
    '2',
    'Which name changed? What does b refer to now?',
  ],
  [
    'A function is a test rig. The value sent in gets a local name and the returned value leaves the rig.',
    '4 → double(x) → 8',
    'def double(x):\n    return x * 2\nprint(double(4))',
    '8',
    'What would the caller see if the function only printed x * 2?',
  ],
  [
    'A drawbridge opens only while the clearance test is true. Check the exact boundary.',
    '3 > 3 → False → wait',
    'height = 3\nif height > 3:\n    print("go")\nelse:\n    print("wait")',
    'wait',
    'What changes with >= at exactly 3?',
  ],
  [
    'Two keys can open the same locker. Changing its contents is visible through both keys.',
    'a ─┐\n   ├→ [3] → [8]\nb ─┘',
    'a = [3]\nb = a\nb[0] = 8\nprint(a[0])',
    '8',
    'Try b = a.copy(). What stays at 3?',
  ],
  [
    'Carry a running count down a row of meters. Initialise the counter before the first meter.',
    '0 → +2 → 2 → +4 → 6',
    'total = 0\nfor x in [2, 4]:\n    total += x\nprint(total)',
    '6',
    'What if total = 0 moved inside the loop?',
  ],
  [
    'A register has named slots. A missing key can give you a spare reading without adding a slot.',
    'air → 7    water → missing → 0',
    's = {"air": 7}\nprint(s.get("water", 0))',
    '0',
    'How many keys are in s after this lookup?',
  ],
  [
    'A solar farm is a rectangle of panels. Point to every row first, then the second column.',
    '[2  4] → 4\n[3  8] → 8',
    'import numpy as np\na = np.array([[2, 4], [3, 8]])\nprint(a[:, 1].tolist())',
    '[4, 8]',
    'Predict a[1, :] before swapping the indices.',
  ],
  [
    'A stencil covers the readings you do not want. The mask has one position per reading.',
    '[1  3  5] → [F F T] → [5]',
    'import numpy as np\nx = np.array([1, 3, 5])\nprint(x[x > 3].tolist())',
    '[5]',
    'How does >= change the middle position?',
  ],
  [
    'Use the model as the length of the ruler when reporting error relative to a model.',
    'model 20, actual 18 → gap 2 → 2/20 → 10%',
    'print(abs(18 - 20) / 20 * 100)',
    '10.0',
    'Would a reading of 22 give a different absolute percentage?',
  ],
  [
    'Speed between two markers depends on the time between them. Pair the same two observations.',
    '2 m → 8 m in 3 s → 6/3',
    'print((8 - 2) / 3)',
    '2.0',
    'If the second observation occurs one second later, what changes?',
  ],
  [
    'A blueprint describes many rovers. Each built rover has its own battery.',
    'a.charge 4 → 3    b.charge 4 → 4',
    'class Rover:\n    def __init__(self):\n        self.charge = 4\na = Rover()\nb = Rover()\na.charge -= 1\nprint(b.charge)',
    '4',
    'What if b = a replaces the second constructor call?',
  ],
  [
    'A tank cannot lend tomorrow’s water. Enforce the lower bound after every time step.',
    '1 → drain 3 → 0 → add 2 → 2',
    'level = 1\nfor flow in [-3, 2]:\n    level = max(0, level + flow)\nprint(level)',
    '2',
    'What if you clamp only after the loop?',
  ],
  [
    'A rover following a fixed route must stop at the first unaffordable sector.',
    '5 → pay 2 → 3 → cannot pay 4 → stop',
    'q = 5\nfor cost in [2, 4, 1]:\n    if cost > q:\n        break\n    q -= cost\nprint(q)',
    '3',
    'What would continue do instead of break?',
  ],
];

const friday = [
  'print(2 + 3 * 4)',
  'word = "sun"\nother = word\nword = word + "!"\nprint(other)',
  'x = 5\ndef boost(x):\n    x = x + 1\n    return x\nprint(boost(x), x)',
  'power = 7\nwhile power >= 3:\n    power -= 3\nprint(power)',
  '',
  'lines = [" 5\\n", " 7\\n"]\ntotal = 0\nfor line in lines:\n    total += int(line.strip())\nprint(total)',
  'def lookup(log, key):\n    return log.get(key, 0)\nassert lookup({}, "air") == 0\nprint(lookup({"air": 8}, "air"))',
  'import numpy as np\nvolts = np.array([[0, 3], [1, 6], [2, 9]])\nprint(volts[:, 1].mean())',
  'import numpy as np\nimport matplotlib.pyplot as plt\nt = np.arange(4)\nprint("Time:", t.tolist(), "Distance:", (t ** 2).tolist())\nplt.plot(t, t ** 2, marker="o")\nplt.xlabel("Time (s)")\nplt.ylabel("Distance (m)")\nplt.show()',
  'model = [4, 8, 12]\nactual = [5, 7, 15]\nprint([a - m for a, m in zip(actual, model)])',
  'position = 2\nfor speed in [3, 4, 2]:\n    position += speed * 2\nprint(position)',
  'class Cart:\n    def __init__(self):\n        self.x = 0\n    def move(self):\n        self.x += 2\na = Cart()\na.move()\nprint(a.x)',
  'import random\nrng = random.Random(7)\nprint([rng.choice([-1, 1]) for _ in range(5)])',
  'def reach(costs, q):\n    for cost in costs:\n        if cost > q:\n            break\n        q -= cost\n    return q\nprint(reach([3, 5, 2], 6))',
];
const games = [
  'human',
  'human',
  'worldCup',
  'human',
  'worldCup',
  'factoryLine',
  'detectiveLab',
  'matrixLive',
  'matrixLive',
  'detectiveLab',
  'stockBots',
  'pitchLeague',
  'stockBots',
  'earthLift',
];
export function sessionPlan(taught, slot) {
  if (taught === 5 && slot === 1) return null;
  const t = timetable(taught);
  const week = [taught, taught, t.appliedWeek, t.practiceWeek][slot];
  const name = [t.first, t.second, t.applied, t.practical][slot];
  const title =
    'W' +
    taught +
    ' · ' +
    sessions[slot] +
    ' · ' +
    name +
    (slot === 3 && t.quiz >= 0 ? ' · Quiz ' + (t.quiz + 1) + ' practice' : '');
  const task = [
    'Predict on your own, then trace with a partner. Change one number and explain its effect.',
    'Test the engineering example. Which assumption makes the result change?',
    'Work in pairs. One explains the steps and the other tests a boundary. Swap roles before the retry.',
    'Write your plan on paper first. Check the transcription against two inputs and show a tutor where they differ.',
  ][slot];
  const steps = [
    ['brief', 'opinion', 'check', 'demo', 'explain', 'retry', games[week - 1], 'paper', 'exit'],
    ['brief', 'demo', 'check', 'vote', 'retry', week === 8 ? 'matrixLive' : games[week - 1], 'pulse', 'exit'],
    ['brief', 'check', 'demo', 'vote', 'retry', 'paper', 'exit'],
    ['brief', 'paper', 'demo', 'vote', 'retry', 'pulse', 'exit'],
  ][slot];
  const content = {
    brief: title + '\n' + task,
    opinion: ['Where should we spend time?', 'Read the code', 'Write a solution', 'Check a mistake'],
    demo: [interventions[week - 1][2], friday[week - 1], traceCard(week, 8).code, traceCard(week, 9).code][
      slot
    ],
  };
  return {
    title,
    task,
    plan: { week, steps, when: '', discipline: 0, pages: steps.map((id) => content[id] ?? null) },
  };
}
