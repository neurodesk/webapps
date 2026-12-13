import { advanced } from './advanced.js';

// Each week has a short, runnable mistake, a transfer question and two hints.
// Keep checks behavioural so students can explore more than one solution.
const lessons = [
  {
    title: 'Reach the beacon', topic: 'Arithmetic', site: 'Gale Crater',
    goal: 'Drive 4 metres per second for 3 seconds. Fix the operator to reach the 12 m beacon.',
    idea: 'Python evaluates the right side of = first. The name on the left stores the result.',
    starter: `# How far will the rover travel?
distance = 4 + 3
print(distance)`,
    solution: `distance = 4 * 3
print(distance)`,
    checks: [['Use a number for distance', 'isinstance(distance, (int, float))'], ['Reach exactly 12 m', 'distance == 12']],
    position: 'distance', target: 12,
    predict: ['What will print(4 + 3) display?', ['12', '7', '43'], 1, 'The plus sign adds two numbers. It gives 7, which leaves the rover 5 m short.'],
    hints: ['Draw three jumps of four metres. Which operation repeats a jump?', 'Python uses * for multiplication. Keep both numbers and change the + sign.'],
    why: 'Each second adds another 4 m. Multiplying 4 m/s by 3 s gives 12 m. The seconds cancel.',
    pair: 'If the speed halves, how long will the same trip take?',
    paper: ['Trace 2 + 3 * 4. Add brackets to make the result 20.', 'Multiplication runs first, giving 14. (2 + 3) * 4 gives 20.'],
  },
  {
    title: 'Decode the battery', topic: 'Variables and types', site: 'Solar Ridge',
    goal: 'Enter a whole number. Convert the reading from text and subtract 8 units of charge.',
    idea: 'Quotes mark text. int converts digits to a whole number before you do arithmetic.',
    stdin: '42',
    starter: `reading = input("Battery charge? ")
remaining = reading + "8"
print(remaining)`,
    solution: `reading = input("Battery charge? ")
remaining = int(reading) - 8
print(remaining)`,
    checks: [['Keep the original text reading', 'type(reading) is str'], ['Subtract 8 and store an integer', 'type(remaining) is int and remaining == int(reading) - 8']],
    predict: ['What is "4" + "2"?', ['6', '"42"', 'Error'], 1, 'Both operands are text, so + joins the characters.'],
    hints: ['Which variable is text? Try print(type(reading)).', 'Use int(reading) and subtract a number without quotes.'],
    why: 'int creates a new value. The original string stays intact for the flight log.',
    pair: 'What happens if the sensor sends "42.5"? Try a different conversion.',
    paper: ['Trace s = "5", n = int(s), then s = "9". What is n + 1?', '6. Changing s later does not change the integer already bound to n.'],
  },
  {
    title: 'Pack the solar panels', topic: 'Functions and scope', site: 'Array Camp',
    goal: 'Make area(width, height) return a rectangle’s area so the caller can use it twice.',
    idea: 'A parameter is a local name. return sends a value to the caller. print only displays it.',
    starter: `def area(width, height):
    print(width * height)

panel = area(2, 3)
print(panel)`,
    solution: `def area(width, height):
    return width * height

panel = area(2, 3)
print(panel)`,
    checks: [['Store 6 in panel', 'panel == 6'], ['A 4 × 5 panel returns 20', 'area(4, 5) == 20'], ['Handle a fractional width', 'area(0.5, 8) == 4']],
    predict: ['What does a function return without return?', ['0', 'None', 'Its last print'], 1, 'Printing inside a function does not set its return value.'],
    hints: ['The starter prints two lines. Which one comes from the caller?', 'Replace print inside the function with return. Leave the final print in place.'],
    why: 'The caller stores the returned product in panel. Each call gets fresh width and height values.',
    pair: 'Use the returned value to find the area of two identical panels.',
    paper: ['Write a function twice(n) that returns twice its input. Trace twice(twice(3)).', 'def twice(n):\n    return 2 * n\n\nThe inner call returns 6. The outer one returns 12.'],
  },
  {
    title: 'Clear the crater', topic: 'If and while', site: 'Vera Rubin Ridge',
    goal: 'Move 2 m at a time while at least 2 energy units remain. Never borrow energy.',
    idea: 'A while loop checks its condition before each step. Update the value it tests.',
    starter: `def drive(energy):
    metres = 0
    while energy > 0:
        metres += 2
        energy -= 2
    return metres

print(drive(5))`,
    solution: `def drive(energy):
    metres = 0
    while energy >= 2:
        metres += 2
        energy -= 2
    return metres

print(drive(5))`,
    checks: [['Zero or one unit means stop', 'drive(0) == drive(1) == 0'], ['Spend the last complete pair', 'drive(2) == 2 and drive(6) == 6'], ['Five units allow only 4 m', 'drive(5) == 4 and drive(9) == 8']],
    predict: ['With energy = 1, is energy > 0 true?', ['True', 'False', 'Only once'], 0, 'One is positive, but it cannot pay for a two-unit move.'],
    hints: ['Trace 5 → 3 → 1. Should another move start at 1?', 'Test energy >= 2 so exactly 2 still buys a move.'],
    why: 'A guard checks the cost before moving. Subtracting two each time eventually makes the guard false.',
    pair: 'Add an if statement to report whether any charge is left after the trip.',
    paper: ['Trace x = 7 followed by while x >= 3: x -= 3. Give each value of x.', '7 → 4 → 1. The test at 1 is false, so the loop stops.'],
  },
  {
    title: 'Protect the sample log', topic: 'Lists and slicing', site: 'Clay Basin',
    goal: 'Keep the original sample list intact. Reverse the last three readings in a new list.',
    idea: 'Assignment can give one list two names. A slice makes a new list.',
    starter: `samples = [3, 8, 5, 2]
latest = samples
latest.reverse()
print(latest)`,
    solution: `samples = [3, 8, 5, 2]
latest = samples[-3:]
latest.reverse()
print(latest)`,
    checks: [['Preserve the source log', 'samples == [3, 8, 5, 2]'], ['Return a separate list, newest first', 'latest == [2, 5, 8] and latest is not samples']],
    predict: ['What does [3, 8, 5, 2][-1] give?', ['3', '2', '5'], 1, 'Negative indices count backwards from the end, starting at −1.'],
    hints: ['Print samples at the end. Did reversing latest change it?', 'Use samples[-3:] for an independent slice of the last three values.'],
    why: 'reverse mutates its list in place. Copying the relevant range first protects the original order.',
    pair: 'Find a way to get the same result with a single slice.',
    paper: ['Trace a = [1, 2], b = a, b.append(3). Give a and explain why.', 'a is [1, 2, 3]. Both names refer to the same list. Use b = a[:] for a copy.'],
  },
  {
    title: 'Filter the radio log', topic: 'For loops and file I/O', site: 'Echo Valley',
    goal: 'Read the log one line at a time. Clean spaces and case, then count every OK message.',
    idea: 'A file yields a line per iteration, often with a newline. strip removes outer whitespace.',
    starter: `from io import StringIO

def count_ok(log):
    count = 0
    for line in log:
        if line == "OK":
            count += 1
    return count

print(count_ok(StringIO(" ok\\nERR\\nOK\\n")))`,
    solution: `from io import StringIO

def count_ok(log):
    count = 0
    for line in log:
        if line.strip().upper() == "OK":
            count += 1
    return count

print(count_ok(StringIO(" ok\\nERR\\nOK\\n")))`,
    checks: [['Count both messages in the sample', 'count_ok(StringIO(" ok\\nERR\\nOK\\n")) == 2'], ['Ignore blank and partial matches', 'count_ok(StringIO("NOT OK\\n\\nOk  ")) == 1'], ['Handle an empty file', 'count_ok(StringIO("")) == 0']],
    predict: ['What is " ok ".strip()?', ['"OK"', '" ok"', '"ok"'], 2, 'strip removes whitespace on both ends. It leaves the letters unchanged.'],
    hints: ['Use print(repr(line)) to see hidden whitespace. StringIO acts like an open file.', 'Compare line.strip().upper() with "OK".'],
    why: 'Each cleaned line is compared in full, so NOT OK never counts as a success.',
    pair: 'Why would testing whether "OK" is in the line give a false positive?',
    paper: ['Write a loop that counts non-empty lines in a file named log. Ignore whitespace-only lines.', 'n = 0\nfor line in log:\n    if line.strip():\n        n += 1'],
  },
  {
    title: 'Debug the autopilot', topic: 'Dictionaries and testing', site: 'Signal Pass',
    goal: 'A suggested fix lost repeat readings. Count every sensor ID, including new ones.',
    idea: 'A dictionary maps a key to a value. get(key, 0) starts an unseen counter at zero.',
    starter: `def tally(ids):
    counts = {}
    for key in ids:
        counts[key] = 1
    return counts

print(tally(["A", "B", "A"]))`,
    solution: `def tally(ids):
    counts = {}
    for key in ids:
        counts[key] = counts.get(key, 0) + 1
    return counts

print(tally(["A", "B", "A"]))`,
    checks: [['An empty stream gives {}', 'tally([]) == {}'], ['Repeated IDs accumulate', 'tally(["A","B","A"]) == {"A":2, "B":1}'], ['Handle unfamiliar keys', 'tally(["x","x","x"]) == {"x":3}']],
    predict: ['Which test exposes the bug?', ['[]', '["A"]', '["A", "A"]'], 2, 'Only the third test needs a counter larger than one.'],
    hints: ['Inspect the old value before replacing it.', 'Use counts.get(key, 0) + 1 as the new count.'],
    why: 'Each assignment now builds on the previous count. A repeated input separates a real counter from a plausible-looking answer.',
    pair: 'How would you test an AI suggestion? Check your course rules before using AI.',
    paper: ['Write an assertion that catches the original mistake with the shortest failing input.', 'assert tally(["a", "a"]) == {"a": 2}\nA single occurrence cannot expose the overwrite.'],
  },
];

export const missions = lessons.concat(advanced).map((lesson, i) => ({ ...lesson, week: i + 1, id: 'week-' + (i + 1) }));
