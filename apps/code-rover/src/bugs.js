import { missions } from './missions.js';

// One marked faulty line and two working lines to inspect in each starter.
// Two behavioural probes let a different correct repair pass.
const faults = [
  {
    title: 'The missing cargo', goal: 'We loaded three crates of 4 kg and a 2 kg toolbox. Get the payload to 14 kg.',
    code: 'crates = 3 * 4\ntools = 2\n~payload = crates - tools\nprint(payload)',
    fix: 'payload = crates + tools', inspect: [1, 2, 3],
    checks: [['Keep the 12 kg of crates and 2 kg of tools', 'crates == 12 and tools == 2'], ['Report 14 kg total', 'payload == 14']],
    clue: 'Does loading the toolbox increase or decrease the payload?',
    why: 'The toolbox travels with the crates, so its mass must be added.',
  },
  {
    title: 'A very long battery', goal: 'Two sensors send digits as text. Add their readings to get the number 15.',
    code: 'left = "12"\nright = "3"\n~total = left + right\nprint(total)',
    fix: 'total = int(left) + int(right)', inspect: [1, 3, 4],
    checks: [['Return a whole number', 'type(total) is int'], ['Add the readings to make 15', 'total == 15']],
    clue: 'What does + do when both inputs are strings?',
    why: 'Adding strings joins their characters. Convert each reading before adding.',
  },
  {
    title: 'The silent converter', goal: 'Make metres(cm) return a distance in metres for the navigation system.',
    code: 'def metres(cm):\n    distance = cm / 100\n~    print(distance)\n\nprint(metres(350))',
    fix: '    return distance', inspect: [2, 3, 5],
    checks: [['Convert 350 cm to 3.5 m', 'metres(350) == 3.5'], ['Convert 25 cm to 0.25 m', 'metres(25) == 0.25']],
    clue: 'The caller needs a value it can use in another calculation.',
    why: 'Printing shows the value. Returning it makes it available to the caller.',
  },
  {
    title: 'One last jump', goal: 'The rover spends 3 units per jump. Use every complete group of 3, including an exact fit.',
    code: 'def jumps(power):\n    n = 0\n~    while power > 3:\n        power -= 3\n        n += 1\n    return n\n\nprint(jumps(9))',
    fix: '    while power >= 3:', inspect: [3, 4, 5],
    checks: [['Jump three times on 9 units', 'jumps(9) == 3'], ['Stop with less than 3 left', 'jumps(8) == 2 and jumps(2) == 0']],
    clue: 'Step through the test when exactly 3 units remain.',
    why: 'An inclusive comparison lets the last affordable jump go ahead.',
  },
  {
    title: 'The phantom detour', goal: 'Change the first stop on the backup route. Keep the original route intact.',
    code: 'route = [2, 5, 8]\n~backup = route\nbackup[0] = 9\nprint(route, backup)',
    fix: 'backup = route[:]', inspect: [1, 2, 3],
    checks: [['Preserve the original route', 'route == [2, 5, 8]'], ['Give the backup its own stops', 'backup == [9, 5, 8] and backup is not route']],
    clue: 'Use Visualise. Do both names point to the same #?',
    why: 'Assignment creates another name for the same list. A slice copies this list of numbers.',
  },
  {
    title: 'Lost signals', goal: 'Count every OK message, ignoring letter case and surrounding spaces.',
    code: 'def signals(log):\n    n = 0\n    for line in log:\n~        if line.strip() == "OK":\n            n += 1\n    return n\n\nprint(signals([" OK ", "ok", "ERR"]))',
    fix: '        if line.strip().upper() == "OK":', inspect: [3, 4, 5],
    checks: [['Accept three spellings', 'signals([" OK ", "ok", " Ok "]) == 3'], ['Reject noise and punctuation', 'signals(["okay", "OK!", "no"]) == 0']],
    clue: 'Stripping whitespace preserves letter case.',
    why: 'Normalising case and trimming both ends makes exact comparisons reliable.',
  },
  {
    title: 'A vanishing sample', goal: 'Count how many times each rock type occurs, including its first sighting.',
    code: 'def tally(rocks):\n    counts = {}\n    for rock in rocks:\n~        counts[rock] = counts.get(rock, 1) + 1\n    return counts\n\nprint(tally("ABA"))',
    fix: '        counts[rock] = counts.get(rock, 0) + 1', inspect: [2, 3, 4],
    checks: [['Count ABA as two A and one B', 'tally("ABA") == {"A": 2, "B": 1}'], ['Handle one or zero samples', 'tally("C") == {"C": 1} and tally("") == {}']],
    clue: 'What should the count be just before the first sample arrives?',
    why: 'An unseen key starts at zero. The increment includes the first reading.',
  },
  {
    title: 'A sideways sensor', goal: 'Extract the second column of the NumPy table as a one-dimensional array.',
    code: 'import numpy as np\n\ndef sensor(table):\n~    return table[1, :]\n\ndata = np.array([[1, 7], [2, 8], [3, 9]])\nprint(sensor(data))',
    fix: '    return table[:, 1]', inspect: [4, 6, 7],
    checks: [['Extract 7, 8, 9', 'np.array_equal(sensor(data), [7, 8, 9])'], ['Handle a one-row table', 'np.array_equal(sensor(np.array([[5, 4, 3]])), [4])']],
    clue: 'The row selector comes before the column selector.',
    why: 'Use all rows in axis zero and column index one in axis one.',
  },
  {
    title: 'The silent alarm', goal: 'Flag every temperature at or above 40 °C. Keep the data in its original order.',
    code: 'import numpy as np\n\ndef alarms(t):\n~    mask = t > 40\n    return t[mask]\n\nprint(alarms(np.array([42, 40, 36])))',
    fix: '    mask = t >= 40', inspect: [4, 5, 7],
    checks: [['Include the threshold', 'np.array_equal(alarms(np.array([42, 40, 36])), [42, 40])'], ['Preserve repeated readings', 'np.array_equal(alarms(np.array([40, 39, 40])), [40, 40])']],
    clue: 'What happens to a reading of exactly 40?',
    why: 'The inclusive threshold catches every 40 as well as hotter readings.',
  },
  {
    title: 'Negative drift', goal: 'Report the absolute percentage difference relative to the predicted distance.',
    code: 'def drift(predicted, actual):\n~    gap = actual - predicted\n    fraction = gap / predicted\n    return 100 * fraction\n\nprint(drift(50, 45))',
    fix: '    gap = abs(actual - predicted)', inspect: [2, 3, 4],
    checks: [['Report 10% for a short drive', 'abs(drift(50, 45) - 10) < 1e-8'], ['Compare high and low readings', 'abs(drift(20, 25) - 25) < 1e-8 and abs(drift(20, 15) - 25) < 1e-8']],
    clue: 'Should a measurement below the prediction give a negative magnitude?',
    why: 'An absolute difference describes the size of the miss in either direction.',
  },
  {
    title: 'Clock drift', goal: 'Find the mean speed between two distance readings. The first timestamp may be nonzero.',
    code: 'def speed(t0, t1, d0, d1):\n    distance = d1 - d0\n~    elapsed = t1\n    return distance / elapsed\n\nprint(speed(2, 5, 4, 16))',
    fix: '    elapsed = t1 - t0', inspect: [2, 3, 4],
    checks: [['Measure a 3 s interval', 'speed(2, 5, 4, 16) == 4'], ['Check a different starting time', 'speed(12, 14, 7, 17) == 5']],
    clue: 'The last timestamp is a clock reading. How long did the drive take?',
    why: 'Subtract the starting time to get the duration of the interval.',
  },
  {
    title: 'The forgetful rover', goal: 'Keep the starting position and accumulate every move on the same rover.',
    code: 'class Rover:\n    def __init__(self, x):\n        self.x = x\n    def move(self, step):\n~        self.x = step\n\nr = Rover(3)\nr.move(4)\nprint(r.x)',
    fix: '        self.x += step', inspect: [3, 5, 8],
    checks: [['Reach position 7', 'r.x == 7'], ['Accumulate a return trip', '(lambda v: (v.move(5), v.move(-2), v.x)[2])(Rover(4)) == 7']],
    clue: 'Trace self.x just before and after the move.',
    why: 'Each step changes the stored position. Replacing the position loses earlier moves.',
  },
  {
    title: 'A slippery landing', goal: 'Count a step only if its draw is strictly below the grip probability.',
    code: 'def steps(draws, grip):\n    moved = 0\n    for draw in draws:\n~        if draw <= grip:\n            moved += 1\n    return moved\n\nprint(steps([0.2, 0.5, 0.8], 0.5))',
    fix: '        if draw < grip:', inspect: [3, 4, 5],
    checks: [['Exclude an exact tie', 'steps([0.2, 0.5, 0.8], 0.5) == 1'], ['Check zero and full grip', 'steps([0.0, 0.5], 0) == 0 and steps([0.0, 0.5], 1) == 2']],
    clue: 'Test a draw equal to the grip threshold.',
    why: 'The strict comparison excludes equality, including a zero draw at zero grip.',
  },
  {
    title: 'No skipping stops', goal: 'Follow the route in order. Stop when the next leg costs too much.',
    code: 'def left(charge, costs):\n    for cost in costs:\n        if cost > charge:\n~            continue\n        charge -= cost\n    return charge\n\nprint(left(6, [4, 3, 1]))',
    fix: '            break', inspect: [3, 4, 5],
    checks: [['Stop before the 3-unit leg', 'left(6, [4, 3, 1]) == 2'], ['Allow exact fits', 'left(4, [4, 1]) == 0 and left(3, [4, 2]) == 3']],
    clue: 'Should execution move to the next loop iteration or leave the loop?',
    why: 'A break exits the loop. A continue skips the unaffordable leg and tries another.',
  },
];

export const hunts = faults.map((bug, i) => {
  const mission = missions[i];
  const lines = bug.code.split('\n');
  const line = lines.findIndex(s => s.startsWith('~'));
  lines[line] = lines[line].slice(1);
  const starter = lines.join('\n');
  lines[line] = bug.fix;
  const marked = 'Line ' + (line + 1);
  return {
    id: 'bug-' + mission.week, hunt: true, week: mission.week, topic: mission.topic,
    site: 'Bug Hunt', title: bug.title, goal: bug.goal, idea: bug.clue,
    imports: starter.includes('import numpy') ? ['numpy'] : [],
    starter, solution: lines.join('\n'), checks: bug.checks,
    predict: ['Which line in the starter causes the fault?', bug.inspect.map(n => 'Line ' + n),
      bug.inspect.indexOf(line + 1), marked + ' · ' + bug.why],
    hints: [bug.clue, 'Inspect ' + marked.toLowerCase() + ' in the original cell.'],
    why: bug.why, pair: 'One partner identifies the fault. The other invents a test that exposes it.',
    paper: [bug.goal + '\n\n' + starter, marked + ' · ' + bug.fix.trim() + '\n' + bug.why],
  };
});

export function activity(week, hunt) {
  return (hunt ? hunts : missions)[week - 1];
}
