export const advanced = [
  {
    title: 'Unpack the telemetry', topic: 'NumPy and CSV', site: 'Relay Plain',
    goal: 'Read time and distance from CSV. Select all distances and convert centimetres to metres.',
    idea: 'For a 2D array, a[:, 1] selects every row of the second column. Indices start at zero.',
    starter: `import numpy as np
from io import StringIO

csv = StringIO("0,100\\n1,250\\n2,400")
data = np.loadtxt(csv, delimiter=",")
metres = data[1, :] / 100
print(metres)`,
    solution: `import numpy as np
from io import StringIO

csv = StringIO("0,100\\n1,250\\n2,400")
data = np.loadtxt(csv, delimiter=",")
metres = data[:, 1] / 100
print(metres)`,
    imports: ['numpy'],
    checks: [['Keep the 3 × 2 table', 'np.array_equal(data, [[0,100],[1,250],[2,400]])'], ['Produce one distance per row', 'metres.shape == (3,)'], ['Convert to 1, 2.5 and 4 m', 'np.allclose(metres, [1, 2.5, 4])']],
    predict: ['Which shape does data[1, :] have?', ['(2,)', '(3,)', '(3, 2)'], 0, 'Row 1 has two entries, the time and the distance. A single row is one-dimensional.'],
    hints: ['Print data first. Where do you see 100, 250 and 400?', 'Move : to the row position and 1 to the column position. Divide the whole slice by 100.'],
    why: 'One slice extracts a vector. Dividing that vector by 100 changes the units of every element in one operation.',
    pair: 'How would you keep just the last two distance readings?',
    paper: ['Write a slice for all but the first row of the first column in a 2D array a.', 'a[1:, 0] skips row zero and selects column zero.'],
  },
  {
    title: 'Spot the heat spike', topic: 'Filtering and plotting', site: 'Thermal Flats',
    goal: 'Count readings above 40 °C. Plot all temperatures against seconds and label both axes.',
    idea: 'A comparison on an array produces a mask. True counts as one when you sum the mask.',
    starter: `import numpy as np
import matplotlib.pyplot as plt

t = np.arange(5)
temp = np.array([30, 40, 43, 39, 47])
hot = (temp >= 40).sum()
print(hot)
fig, ax = plt.subplots(figsize=(5, 2.5))
ax.plot(t, temp, "o-")
ax.set(xlabel="Time (s)", ylabel="")
plt.show()`,
    solution: `import numpy as np
import matplotlib.pyplot as plt

t = np.arange(5)
temp = np.array([30, 40, 43, 39, 47])
hot = (temp > 40).sum()
print(hot)
fig, ax = plt.subplots(figsize=(5, 2.5))
ax.plot(t, temp, "o-")
ax.set(xlabel="Time (s)", ylabel="Temperature (°C)")
plt.show()`,
    imports: ['numpy', 'matplotlib'],
    checks: [['Exclude exactly 40 °C', 'hot == 2'], ['Plot all five points in order', 'any(np.array_equal(line.get_xdata(), range(5)) and np.array_equal(line.get_ydata(), [30,40,43,39,47]) for line in ax.lines)'], ['Include seconds and Celsius on the axes', '"s" in ax.get_xlabel().lower() and "c" in ax.get_ylabel().lower()']],
    predict: ['How many values in [40, 43, 47] exceed 40?', ['1', '3', '2'], 2, 'The strict comparison > excludes the boundary value of 40.'],
    hints: ['Look at the reading equal to the limit. Does it count?', 'Use > in the mask. Label the vertical axis Temperature (°C).'],
    why: 'The mask locates breaches at 2 s and 4 s. Showing the full trace preserves their context.',
    pair: 'Which measurement would you check first, and what else would you want to know?',
    paper: ['For [4, 7, 7, 9], write the Boolean mask for readings at least 7.', '[False, True, True, True]. A sum of the mask gives 3.'],
  },
  {
    title: 'Catch the slipping wheel', topic: 'Models and measurements', site: 'Drift Canyon',
    goal: 'Find the largest absolute percentage error relative to the predicted distance.',
    idea: 'Subtract the prediction, take the magnitude, then divide by the prediction to compare scales.',
    starter: `import numpy as np

predicted = np.array([5., 10., 20.])
measured = np.array([4., 10., 22.])
errors = 100 * (measured - predicted) / predicted
worst = np.argmax(errors)
print(errors, worst)`,
    solution: `import numpy as np

predicted = np.array([5., 10., 20.])
measured = np.array([4., 10., 22.])
errors = 100 * np.abs(measured - predicted) / predicted
worst = np.argmax(errors)
print(errors, worst)`,
    imports: ['numpy'],
    checks: [['Get percentage magnitudes of 20, 0 and 10', 'np.allclose(errors, [20,0,10])'], ['Identify index 0', 'worst == 0']],
    predict: ['Which is larger as a percentage?', ['1 m out of 5 m', '2 m out of 20 m', 'Equal'], 0, 'The first is 20% while the second is 10%.'],
    hints: ['Check the sign of the first error. Could it hide a large miss?', 'Wrap measured - predicted in np.abs before dividing.'],
    why: 'Signed errors capture direction. Absolute percentage errors compare relative size, so the 5 m trial is the worst fit.',
    pair: 'What would happen to the percentage calculation if a prediction were zero?',
    paper: ['A model predicts 8 m and the rover travels 6 m. Show the absolute percentage error.', '|6 − 8| / 8 × 100 = 25%. The model overestimates travel.'],
  },
  {
    title: 'Trace the acceleration', topic: 'Rates of change', site: 'Delta Rise',
    goal: 'Use successive samples to estimate speed on each interval. Flag speeds above 3 m/s.',
    idea: 'An interval has two ends. Divide the change in distance by the elapsed time for that interval.',
    starter: `import numpy as np

t = np.linspace(0, 6, 4)
x = np.array([0., 4., 10., 18.])
speed = np.diff(x)
alerts = t[1:][speed > 3]
print(speed, alerts)`,
    solution: `import numpy as np

t = np.linspace(0, 6, 4)
x = np.array([0., 4., 10., 18.])
speed = np.diff(x) / np.diff(t)
alerts = t[1:][speed > 3]
print(speed, alerts)`,
    imports: ['numpy'],
    checks: [['Use four times from 0 to 6 s', 'np.array_equal(t, [0,2,4,6])'], ['Calculate speeds of 2, 3 and 4 m/s', 'np.allclose(speed, [2,3,4])'], ['Flag the interval ending at 6 s', 'np.array_equal(alerts, [6])']],
    predict: ['How many intervals connect four readings?', ['4', '3', '5'], 1, 'Each interval needs a pair of neighbours. The first reading has no predecessor.'],
    hints: ['np.diff(x) gives metres. What must you divide by to get metres per second?', 'Divide np.diff(x) by np.diff(t). Label each interval with its end time.'],
    why: 'The last 8 m took 2 s. Only that interval exceeds 3 m/s, so the alert belongs at its end, 6 s.',
    pair: 'Can an average speed tell you exactly when the rover first exceeded the limit?',
    paper: ['Over times [0, 1, 3] s the positions are [0, 4, 8] m. Find both average speeds.', '4/1 = 4 m/s, then 4/2 = 2 m/s. Equal distances can take different times.'],
  },
  {
    title: 'Build a rover fleet', topic: 'Classes and objects', site: 'Twin Peaks',
    goal: 'Give each Rover its own position. Make move add distance to that rover only.',
    idea: 'self names the object receiving the method call. Attributes on self survive after the call.',
    starter: `class Rover:
    def __init__(self, x):
        self.x = x

    def move(self, metres):
        x = metres

a, b = Rover(1), Rover(5)
a.move(3)
print(a.x, b.x)`,
    solution: `class Rover:
    def __init__(self, x):
        self.x = x

    def move(self, metres):
        self.x += metres

a, b = Rover(1), Rover(5)
a.move(3)
print(a.x, b.x)`,
    checks: [['Move a to 4 and leave b at 5', 'a.x == 4 and b.x == 5'], ['Accumulate two moves on a new rover', '(lambda r: (r.move(3), r.move(2), r.x)[2])(Rover(10)) == 15']],
    predict: ['What does the starter print?', ['4 5', '3 5', '1 5'], 2, 'The temporary name x disappears when move returns. The position on self is unchanged.'],
    hints: ['Which name in the constructor stores the position on the object?', 'Use self.x += metres so repeated moves build on the previous position.'],
    why: 'The constructor creates a separate position for each instance. Updating a through self leaves b alone.',
    pair: 'Write a __str__ method that includes the rover’s current position.',
    paper: ['With the fixed class, trace a = Rover(2), b = a, b.move(5). Give a.x.', '7. The two names refer to one instance, so the move is visible through a.'],
  },
  {
    title: 'Weather the dust storm', topic: 'Simulation and chance', site: 'Storm Front',
    goal: 'Simulate a trip. Count a 1 m step only when the random draw is below the grip probability.',
    idea: 'A seeded generator repeats a sequence. Test the extremes before interpreting the average.',
    starter: `from random import Random

def trip(steps, grip, rng):
    x = 0
    for _ in range(steps):
        if rng.random() > grip:
            x += 1
    return x

rng = Random(7)
runs = [trip(10, 0.8, rng) for _ in range(100)]
print(sum(runs) / len(runs))`,
    solution: `from random import Random

def trip(steps, grip, rng):
    x = 0
    for _ in range(steps):
        if rng.random() < grip:
            x += 1
    return x

rng = Random(7)
runs = [trip(10, 0.8, rng) for _ in range(100)]
print(sum(runs) / len(runs))`,
    checks: [['Zero grip gives no movement', 'trip(8, 0, Random(2)) == 0'], ['Full grip gives one metre per step', 'trip(8, 1, Random(2)) == 8'], ['Use the supplied draws in order', 'trip(12, 0.6, Random(4)) == sum(x < 0.6 for x in (lambda g: [g.random() for _ in range(12)])(Random(4)))'], ['Average 100 trials near 8 m', 'len(runs) == 100 and 7 < sum(runs)/100 < 9']],
    predict: ['At full grip, how far should 10 steps go?', ['10 m', '0 m', '5 m'], 0, 'Every draw lies in [0, 1), so grip 1 should accept every step.'],
    hints: ['Test grip 0 and 1. What does the current comparison do?', 'Use rng.random() < grip. Keep one generator outside the repeated trials.'],
    why: 'Each step updates the current position. Averaging independent trials estimates an expected distance of 10 × 0.8 = 8 m.',
    pair: 'Why would resetting the seed inside each trip make the experiment less useful?',
    paper: ['For draws [0.2, 0.8, 0.5] at grip 0.5, trace x starting at zero. Use a strict comparison.', '1, 1, 1. Only the first draw is below 0.5.'],
  },
  {
    title: 'Make it back to base', topic: 'Revision challenge', site: 'Home Base',
    goal: 'Return the longest affordable prefix of a route. Stop at the first unaffordable leg.',
    idea: 'Track the remaining charge after every leg. Test an empty route and an exact fit.',
    starter: `def route(costs, charge):
    visited = []
    for cost in costs:
        if cost > charge:
            continue
        visited.append(cost)
        charge -= cost
    return visited

print(route([2, 5, 1], 4))`,
    solution: `def route(costs, charge):
    visited = []
    for cost in costs:
        if cost > charge:
            break
        visited.append(cost)
        charge -= cost
    return visited

print(route([2, 5, 1], 4))`,
    checks: [['Stop at the blocked leg', 'route([2,5,1],4) == [2]'], ['Accept an exact fit', 'route([2,3],5) == [2,3]'], ['Handle empty or impossible routes', 'route([],5) == [] and route([5,1],1) == []']],
    predict: ['Which statement ends the whole loop?', ['continue', 'break', 'pass'], 1, 'continue moves to the next iteration. break exits the loop.'],
    hints: ['Draw the route. Can you reach the last leg without crossing the middle one?', 'Exit the loop at the first blocked leg with break.'],
    why: 'An affordable prefix must start at the first leg with no gaps. Stopping immediately guarantees that property.',
    pair: 'Write another test that distinguishes break from continue. Explain it before running.',
    paper: ['Write a function that returns the number of affordable legs, in order. Trace [3, 4, 1] at charge 5.', 'def count(costs, charge):\n    n = 0\n    for cost in costs:\n        if cost > charge:\n            break\n        charge -= cost\n        n += 1\n    return n\n\nOnly one leg fits. The remaining 2 units cannot pay for leg two.'],
  },
];
