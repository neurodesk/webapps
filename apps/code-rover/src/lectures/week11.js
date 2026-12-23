// Week 11 · Rates of change. See validate.js for the block format.
const a = {
  id: 'w11a',
  title: 'How fast is it changing?',
  summary: 'Turn a table of measurements into rates with np.diff and np.gradient, and see why noise makes a rate hard to measure.',
  blocks: [
    {
      type: 'slide',
      title: 'How fast is it changing?',
      text: [
        'A logger records position, temperature or volume. Often you need something it did not record: how quickly that quantity was changing.',
        'Today you will calculate rates from measurements and decide whether to trust them.',
      ],
      points: [
        'Calculate speed from position with `np.diff`',
        'Handle readings that are not evenly spaced in time',
        'Use `np.gradient` to get one rate for every reading',
        'Explain why small measurement errors can ruin a rate',
      ],
      notes: 'Ask the class to name a quantity that is logged and the rate they would want from it. Examples: tank volume and leak rate, temperature and heating rate. Write two of their answers on the board with units.',
    },
    {
      type: 'question',
      title: 'From last week: what is the slope?',
      prompt: 'You fit a line to distance in metres against time in seconds. The slope is 1.5. What does it tell you?',
      options: [
        'The distance was 1.5 m at time zero',
        'The distance grows by 1.5 m each second',
        'It takes 1.5 s to travel each metre',
      ],
      answer: 1,
      why: 'The slope has the units of the vertical axis divided by the horizontal axis: m/s. The first option describes the intercept. The third has the units upside down, s/m.',
      notes: 'Give 30 seconds, then ask for the units before the meaning. This question sets up the whole lecture: a slope is one rate for all the data, and today you calculate a separate rate for each part of it.',
    },
    {
      type: 'slide',
      title: 'A rate is a change divided by a time',
      text: [
        'A rover reports its position every 2 s. Take one reading away from the next to get the change. Divide by the time between them to get the speed.',
      ],
      table: [
        ['From', 'To', 'Change in position', 'Speed'],
        ['0 s', '2 s', '3 − 0 = 3 m', '3 / 2 = 1.5 m/s'],
        ['2 s', '4 s', '8 − 3 = 5 m', '5 / 2 = 2.5 m/s'],
        ['4 s', '6 s', '9 − 8 = 1 m', '1 / 2 = 0.5 m/s'],
      ],
      notes: 'Draw four points on a position-time graph and join them with straight lines. Each speed is the steepness of one line. Stress later minus earlier, so a positive answer means the position increased.',
    },
    {
      type: 'code',
      title: 'Differences with a loop',
      prompt: 'The loop subtracts each reading from the one after it. The readings are 2 s apart.',
      code: `position = [0, 3, 8, 9]   # m, one reading every 2 s
for i in range(1, len(position)):
    change = position[i] - position[i - 1]
    print(change, 'm')`,
      output: '3 m\n5 m\n1 m',
      tasks: [
        'Change the last reading from 9 to 8. What does the last change tell you about the rover?',
        'Put the 9 back. Print the speed in m/s instead of the change. You should see 1.5, 2.5 and 0.5.',
        'Start the range at 0 instead of 1. An extra wrong value appears first. Which two readings did Python subtract?',
      ],
      notes: 'Trace i = 1 on the board before they run it. In the third task position[-1] is the last item, so Python calculates 0 - 9 without any error. Listen for students who think an index of -1 must fail.',
    },
    {
      type: 'slide',
      title: 'The same thing with NumPy',
      text: [
        '`np.diff(x)` subtracts each item from the next one and returns all the changes in one array.',
        'The result is always one item shorter than the input. Four readings have three gaps between them.',
      ],
      code: 'x = np.array([0, 3, 8, 9])\nnp.diff(x)      # array([3, 5, 1])',
      notes: 'Draw four fence posts and count the three gaps. The missing item causes the most common error of this lecture, so say it twice: readings are posts, changes are gaps.',
    },
    {
      type: 'question',
      title: 'Predict the changes',
      prompt: 'A water level in cm is read four times. What does this print?',
      code: `import numpy as np
level = np.array([2, 5, 9, 9])
print(np.diff(level))`,
      options: ['[2 3 4 0]', '[3 4 0]', '[-3 -4 0]'],
      answer: 1,
      predict: true,
      why: 'The changes are 5 − 2, 9 − 5 and 9 − 9. The first option keeps the first reading as if it were a change. The third subtracts the later reading from the earlier one, so it says that a rising level is falling.',
      notes: 'Ask how many items the answer must have before anyone looks at the values. That alone removes one option. Then ask what the 0 means for the water: the level did not change in that interval.',
    },
    {
      type: 'code',
      title: 'Speed from position and time',
      prompt: 'The last gap is longer than the others. Dividing by `np.diff(t)` uses the correct time for each interval.',
      code: `import numpy as np
t = np.array([0, 2, 4, 7])    # s
x = np.array([0, 3, 8, 11])   # m
speed = np.diff(x) / np.diff(t)
print(speed)`,
      output: '[1.5 2.5 1. ]',
      tasks: [
        'Print `np.diff(x)` and `np.diff(t)` on their own lines. Check the last speed by hand.',
        'Print the highest speed. It should be 2.5.',
        'The clock was wrong and the last time was 5 s, not 7 s. Change it. The last speed becomes 3.0. Why is it higher?',
      ],
      notes: 'Point out that both differences have three items, so the division pairs them up item by item. For the third task, the distance is the same but it was covered in less time. NumPy prints 1. for 1.0.',
    },
    {
      type: 'question',
      title: 'Uneven readings',
      prompt: 'A tank volume in litres is read at 0, 2 and 3 minutes. The program prints the filling rates in L/min. What are they?',
      code: `import numpy as np
t = np.array([0, 2, 3])          # min
volume = np.array([10, 16, 19])  # L
print(np.diff(volume) / np.diff(t))`,
      options: ['[6 3]', '[0.33333333 0.33333333]', '[3. 3.]'],
      answer: 2,
      predict: true,
      why: 'The volume rises by 6 L in 2 min and then by 3 L in 1 min. Both rates are 3 L/min. The first option is the change in litres, not divided by time. The second divides time by volume, which gives min/L.',
      notes: 'Ask whether the tank filled faster in the first interval. Students who look only at the changes 6 and 3 will say yes. The rate was steady: only the gap between readings was different.',
    },
    {
      type: 'slide',
      title: 'Where does each rate belong?',
      text: [
        'A speed from `np.diff` is the average speed over an interval. It does not belong to the start or the end of the interval, so plot it at the middle.',
        '`t[:-1]` is every time except the last. `t[1:]` is every time except the first. Their average gives the middle of each interval.',
      ],
      code: 't = np.array([0, 2, 4, 6])\nmid = (t[:-1] + t[1:]) / 2     # array([1., 3., 5.])',
      notes: 'Write the two slices under each other on the board: 0 2 4 and 2 4 6. Add and halve down each column. Remind them that both slices have three items, the same as the speeds.',
    },
    {
      type: 'code',
      title: 'Find and fix the error',
      prompt: 'This program should plot speed against time. Run it and read the last line of the message.',
      code: `import numpy as np
import matplotlib.pyplot as plt
t = np.array([0, 2, 4, 6])   # s
x = np.array([0, 3, 8, 9])   # m
speed = np.diff(x) / np.diff(t)
print(len(t), len(speed))
plt.plot(t, speed)
plt.show()`,
      output: '4 3',
      error: 'ValueError',
      plot: true,
      tasks: [
        'Find the two shapes in the message. Which name in the program has each shape?',
        'Add `mid = (t[:-1] + t[1:]) / 2` and plot `speed` against `mid`. The line should have points at 1, 3 and 5 s.',
        'Label both axes with units.',
      ],
      notes: 'Give them a minute with the message before you help. It says that x and y must have the same first dimension and reports (4,) and (3,). Some students will repair it by deleting one time: this runs, but every speed is then plotted 1 s early or late.',
    },
    {
      type: 'slide',
      title: 'One rate for every reading',
      text: [
        '`np.gradient(x, t)` returns as many rates as there are readings. For each reading it uses the neighbours on both sides.',
        'The first and last readings have only one neighbour, so their rates are less accurate.',
      ],
      table: [
        ['Time (s)', 'Position (m)', 'Calculation', 'Gradient (m/s)'],
        ['0', '0', '(1 − 0) / 1', '1'],
        ['1', '1', '(4 − 0) / 2', '2'],
        ['2', '4', '(9 − 1) / 2', '4'],
        ['3', '9', '(9 − 4) / 1', '5'],
      ],
      notes: 'Cover the row for 2 s and ask the class to work it out: use the readings at 1 s and 3 s, which are 2 s apart. The order of the arguments matters: the measured quantity first, then time. This rule is for evenly spaced readings. NumPy adjusts it when the spacing varies.',
    },
    {
      type: 'question',
      title: 'Predict the gradient',
      prompt: 'What does this print?',
      code: `import numpy as np
t = np.array([0, 1, 2])   # s
x = np.array([0, 2, 8])   # m
print(np.gradient(x, t))`,
      options: ['[2. 4. 6.]', '[2. 6.]', '[2. 2. 6.]'],
      answer: 0,
      predict: true,
      why: 'The middle rate uses both neighbours: (8 − 0) / 2 is 4. The ends use one neighbour: 2 / 1 and 6 / 1. The second option is what `np.diff` gives. The third uses only the reading before for the middle rate.',
      notes: 'Allow a full minute because there are three small calculations. Ask how many rates there must be first. Then point out that 4 is the average of the two np.diff values, 2 and 6.',
    },
    {
      type: 'code',
      title: 'A car that brakes to a stop',
      prompt: 'The position of a braking car follows a formula. Its true speed starts at 20 m/s and falls steadily to 0 at 10 s.',
      code: `import numpy as np
import matplotlib.pyplot as plt
t = np.linspace(0, 10, 11)   # s
x = 20 * t - t ** 2          # m
speed = np.gradient(x, t)    # m/s
print('Speed at 5 s:', round(speed[5], 2), 'm/s')
plt.plot(t, speed)
plt.xlabel('Time (s)')
plt.ylabel('Speed (m/s)')
plt.show()`,
      output: 'Speed at 5 s: 10.0 m/s',
      plot: true,
      tasks: [
        'Print `speed[0]`. The true value is 20 m/s. How large is the error?',
        'Use 101 points instead of 11 and print `speed[0]` again, rounded to 2 places. It should be 19.9. Note that `speed[5]` is now the speed at 0.5 s.',
        'Go back to 11 points. Acceleration is the rate of change of speed. Print `np.gradient(speed, t)[5]`. It should be -2.0 m/s².',
      ],
      notes: 'The line bends slightly at both ends because the end values have one neighbour. Ask why the first value is 19 and not 20: it is the average speed over the first second. In the third task the minus sign means that the car is slowing down.',
    },
    {
      type: 'code',
      title: 'Check the units: a heater',
      prompt: 'A heater warms a tank and the temperature is logged every 10 s. The program runs without an error, but its answer is wrong.',
      code: `import numpy as np
t = np.array([0, 10, 20, 30])       # s
temp = np.array([20, 25, 30, 35])   # deg C
rate = np.gradient(temp)
print(rate, 'deg C per second')`,
      output: '[5. 5. 5. 5.] deg C per second',
      tasks: [
        'Use the first and last readings to estimate the heating rate by hand. Compare it with the output.',
        'Fix the `rate` line so that it uses the times. Every rate should be 0.5.',
        'Convert the rate to degrees per minute and change the printed unit. Every value should be 30.',
      ],
      notes: 'Without t, np.gradient assumes that readings are 1 apart, so it returns degrees per reading. Python cannot warn you, because it does not know the units. The hand estimate is 15 degrees in 30 s, or 0.5 degrees per second.',
    },
    {
      type: 'slide',
      title: 'Noise is made worse by a rate',
      text: [
        'Every sensor has a small random error, called noise. A rover is parked, but its position sensor is wrong by about 1 cm each time.',
        'Dividing a small error by a small time gives a large false speed.',
      ],
      table: [
        ['Time (s)', 'Reading (m)', 'Speed from the last reading'],
        ['0.0', '2.00', 'none yet'],
        ['0.1', '2.01', '0.01 / 0.1 = 0.1 m/s'],
        ['0.2', '1.99', '−0.02 / 0.1 = −0.2 m/s'],
      ],
      notes: 'Say clearly that the rover is not moving. A 1 cm error looks harmless in the position but gives a speed that looks real. Ask what the false speed would be if the readings were 10 s apart: 0.002 m/s at most.',
    },
    {
      type: 'question',
      title: 'Which spacing is worst?',
      prompt: 'Each position reading can be wrong by up to 1 cm. You divide the difference of two readings by the time between them. Which spacing can give the largest error in the speed?',
      options: ['Readings 0.1 s apart', 'Readings 1 s apart', 'Readings 10 s apart', 'The error is the same for all three'],
      answer: 0,
      why: 'The difference can be wrong by up to 2 cm whatever the spacing. Dividing 0.02 m by 0.1 s gives 0.2 m/s, but dividing it by 10 s gives 0.002 m/s. The last option forgets that the error is also divided by the time.',
      notes: 'Many students believe that more frequent readings are always better. Let two students argue it out. Then add the other side: readings 10 s apart miss anything that happens within those 10 s, so the choice is a compromise.',
    },
    {
      type: 'code',
      title: 'See the noise, then reduce it',
      prompt: 'A rover drives at exactly 1 m/s. The sensor errors are written into the program. `x[::10]` takes every tenth reading, so those readings are 1 s apart.',
      code: `import numpy as np
t = np.arange(0, 21) / 10    # s, every 0.1 s
error = np.array([0, 2, -1, 1, -2, 1, -1] * 3) / 100   # m
x = 1.0 * t + error          # m
fast = np.diff(x) / np.diff(t)
print(round(fast.min(), 2), 'to', round(fast.max(), 2), 'm/s')
slow = np.diff(x[::10]) / np.diff(t[::10])
print(slow.round(2), 'm/s')`,
      output: '0.7 to 1.3 m/s\n[1.01 0.98] m/s',
      tasks: [
        'Change `/ 100` to `/ 1000` for a better sensor. The fast range should shrink to 0.97 to 1.03 m/s.',
        'Put `/ 100` back. Use every fifth reading instead of every tenth. How many speeds do you get, and how far is the worst one from 1 m/s?',
        'Fit a line to all 21 readings and print the slope with `round(np.polyfit(t, x, 1)[0], 2)`. How close is it to 1?',
      ],
      notes: 'The list of seven errors is repeated three times to make 21 values. Speeds from neighbouring readings are wrong by up to 30 percent. The second task gives four speeds, and the worst, 0.94, is wrong by 0.06 m/s. The third task links back to last week: a fitted line uses every reading, so the errors largely cancel.',
    },
    {
      type: 'code',
      title: 'Put it together: find the leak',
      prompt: 'A tank normally supplies 4 L/h. A faster loss than 5 L/h means a leak. One reading was missed at 3 h. The program prints when each leaking interval started.',
      code: `import numpy as np
t = np.array([0, 1, 2, 4, 5, 6])                   # h
volume = np.array([500, 496, 492, 484, 470, 457])  # L
rate = np.diff(volume) / np.diff(t)                # L/h
print(rate)
leak = rate < -5
print('Leak from hour', t[:-1][leak])`,
      output: '[ -4.  -4.  -4. -14. -13.]\nLeak from hour [4 5]',
      tasks: [
        'Print the number of leaking intervals with `leak.sum()`. It should be 2.',
        'Print the fastest loss. Should you use `rate.min()` or `rate.max()`? The answer is -14.0 L/h.',
        'Remove `/ np.diff(t)` and run again. Hour 2 is now reported as a leak. Explain why this is a false alarm.',
      ],
      notes: 'Ask first why the rates are negative: the volume falls. The mask has five items, one for each interval, so it must filter t[:-1] and not t. In the third task 8 L were lost between 2 h and 4 h, which is the normal 4 L/h.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        'A rate is a change divided by the time it took, with units such as m/s or L/h',
        '`np.diff` returns one item fewer than the readings. Each rate belongs to an interval',
        '`np.gradient(x, t)` returns one rate for each reading. Always give it the times',
        'Noise divided by a short time gives a large error in the rate',
        'Estimate the rate by hand from the first and last readings',
      ],
      text: ['Next lecture: the reverse problem. You know the rate and need the total.'],
      notes: 'Ask one student to say in a sentence why np.diff of four readings gives three values. Then ask the class to guess how to get a distance back from a list of speeds. Leave that question open for next time.',
    },
  ],
};

const b = {
  id: 'w11b',
  title: 'Adding up a rate',
  summary: 'Recover a total from a rate with a running sum, Euler steps and trapezoids, and choose a step size you can defend.',
  blocks: [
    {
      type: 'slide',
      title: 'Adding up a rate',
      text: [
        'Last lecture went from position to speed. Today goes the other way: from speed to distance, from flow to volume, from power to energy.',
      ],
      points: [
        'Accumulate a total from a rate, with a loop and with `np.cumsum`',
        'Predict the future of a system with Euler steps',
        'Calculate the area under a graph with trapezoids',
        'Explain how the step size changes the answer',
      ],
      notes: 'Remind the class of the question left open last time: how do you get distance from speeds? Take one or two answers now. Do not correct them yet.',
    },
    {
      type: 'question',
      title: 'From last lecture: how many changes?',
      prompt: 'What does this print?',
      code: `import numpy as np
x = np.array([3, 5, 4, 8, 8])
print(len(np.diff(x)))`,
      options: ['5', '3', '4'],
      answer: 2,
      predict: true,
      why: 'Five readings have four gaps between them. A change of 0, such as 8 − 8, still counts as a change in the array, so the answer is not 3. The answer 5 counts the readings.',
      notes: 'Give 20 seconds. If 5 is popular, draw the fence posts and gaps again. If 3 is popular, write out the array of changes: 2, -1, 4, 0.',
    },
    {
      type: 'slide',
      title: 'Amount = rate × time, added up',
      text: [
        'A pump runs at a different rate each minute. Work out the volume for each minute, then keep a running total.',
      ],
      table: [
        ['Minute', 'Flow (L/min)', 'Volume this minute (L)', 'Total so far (L)'],
        ['1', '10', '10 × 1 = 10', '10'],
        ['2', '12', '12 × 1 = 12', '22'],
        ['3', '8', '8 × 1 = 8', '30'],
      ],
      notes: 'Say the units aloud: litres per minute times minutes gives litres. Draw the flow as three bars, each 1 min wide. The area of each bar is a volume. This picture returns later in the lecture.',
    },
    {
      type: 'code',
      title: 'A running total',
      prompt: 'This is the accumulator pattern from Week 4. Each flow lasts for `dt` minutes.',
      code: `flow = [10, 12, 8, 0, 5]   # L/min
dt = 1                     # min
total = 0                  # L
for rate in flow:
    total = total + rate * dt
    print(total)`,
      output: '10\n22\n30\n30\n35',
      tasks: [
        'The tank already holds 100 L. Change one line. The last total should be 135.',
        'Start from 0 again. Each flow now lasts 2 minutes. Change one line. The last total should be 70.',
        'Set `dt` back to 1 and change the flow of 0 to -5, which means water leaves. Predict all five totals before you run it.',
      ],
      notes: 'Ask why 30 appears twice: the pump was off, so nothing was added. In the first task the starting amount belongs before the loop. The third task gives 10, 22, 30, 25, 30: a total can go down when the rate is negative.',
    },
    {
      type: 'slide',
      title: 'np.cumsum keeps the running total',
      text: [
        '`np.cumsum` returns every running total. `np.sum` returns only the last one.',
        '`np.diff` undoes `np.cumsum`: the differences between the totals are the amounts you added.',
      ],
      code: `amounts = np.array([10, 12, 8])
np.cumsum(amounts)             # array([10, 22, 30])
np.diff(np.cumsum(amounts))    # array([12,  8])`,
      notes: 'The name is short for cumulative sum. Point out that the first amount, 10, is missing from the last line, because np.diff always loses one item. Compare the running totals with the table two slides ago.',
    },
    {
      type: 'question',
      title: 'Predict the running total',
      prompt: 'A lift moves up and down. The array holds the floors moved each time. What does this print?',
      code: `import numpy as np
moves = np.array([2, 3, -1, 1])
print(np.cumsum(moves))`,
      options: ['[2 5 6 7]', '[2 5 4 5]', '5'],
      answer: 1,
      predict: true,
      why: 'The totals are 2, then 2 + 3 = 5, then 5 − 1 = 4, then 4 + 1 = 5. The first option ignores the minus sign. The third is only the final total, which is what `np.sum` would give.',
      notes: 'Have them write the four totals on paper before voting. Then ask what the array means: the floor of the lift after each move, if it started at floor 0.',
    },
    {
      type: 'code',
      title: 'Position from speed',
      prompt: 'Each speed is held for 2 s. Multiply by the time first, then add up.',
      code: `import numpy as np
dt = 2                                  # s
speed = np.array([1.0, 1.5, 2.0, 0.5])  # m/s
position = np.cumsum(speed * dt)        # m
print(position)`,
      output: '[ 2.  5.  9. 10.]',
      tasks: [
        'The rover started 4 m from base. Change the `position` line. The last value should be 14.',
        'Remove the 4 again. Print `np.diff(position) / dt`. Which of the original speeds is missing?',
        'Change `dt` to 0.5. Predict the last position before you run it.',
      ],
      notes: 'Ask at what times these positions apply: at the end of each interval, so 2, 4, 6 and 8 s. The third task gives 2.5 m, one quarter of 10 m. In the second task the first speed, 1.0, is missing.',
    },
    {
      type: 'code',
      title: 'Find the wrong answer',
      prompt: 'A trolley logs its speed every 0.5 s. This program runs, but the distance is wrong. Use the units to find the mistake.',
      code: `import numpy as np
dt = 0.5                                # s
speed = np.array([3.0, 3.0, 3.0, 3.0])  # m/s
distance = np.cumsum(speed)
print('Distance:', distance[-1], 'm')`,
      output: 'Distance: 12.0 m',
      tasks: [
        'For how many seconds does the trolley move? Work out the distance by hand.',
        'Fix the `distance` line so that the program prints 6.0 m.',
        'Add `assert distance[-1] == 6.0` as the last line. Then put the mistake back and check that the test fails.',
      ],
      notes: 'Four intervals of 0.5 s are 2 s, and 3 m/s for 2 s is 6 m. Adding speeds gives a number in m/s, not metres. Listen for students who see that dt is defined and never used: that is a good clue in any program.',
    },
    {
      type: 'slide',
      title: 'When the rate depends on the value',
      text: [
        'A hot motor cools quickly at first and slowly later. Its cooling rate depends on its temperature, which keeps changing. You cannot list the rates in advance.',
        'An Euler step solves this. Work out the rate now, assume that it stays the same for a short time `dt`, take the step, then repeat.',
      ],
      code: `rate = -k * (temp - room)    # deg C per min
temp = temp + rate * dt      # deg C`,
      notes: 'Say it as new value equals old value plus rate times time step. Euler is pronounced "oiler". Work one step on the board: 80 degrees in a 20 degree room with k = 0.1 per minute gives a rate of -6 degrees per minute, so after 1 minute it is 74 degrees.',
    },
    {
      type: 'question',
      title: 'Two Euler steps',
      prompt: 'A tank drains faster when it is fuller. The level is in metres and each step is 1 minute. What does this print?',
      code: `level = 8
for step in range(2):
    rate = -0.5 * level
    level = level + rate * 1
print(level)`,
      options: ['0.0', '2.0', '4.0'],
      answer: 1,
      predict: true,
      why: 'In the first step the rate is −4, so the level becomes 4.0. The rate is then calculated again: −2, so the level becomes 2.0. The answer 0.0 uses the first rate twice. The answer 4.0 stops after one step.',
      notes: 'Ask for a table with columns step, rate and level. If 0.0 is popular, point at the rate line and ask whether it is inside the loop. Calculating the rate again at every step is the central idea of the method.',
    },
    {
      type: 'code',
      title: 'A cooling motor',
      prompt: 'A motor at 80 °C is switched off in a 20 °C room. Each step is one minute.',
      code: `temp = 80.0    # deg C
room = 20.0    # deg C
k = 0.1        # per minute
dt = 1         # min
for step in range(5):
    rate = -k * (temp - room)
    temp = temp + rate * dt
    print(step + 1, round(temp, 2))`,
      output: '1 74.0\n2 68.6\n3 63.74\n4 59.37\n5 55.43',
      tasks: [
        'Run 30 steps. What temperature is the motor getting close to?',
        'Start at 5 °C with 5 steps. The motor should warm up to 11.14 °C. Which part of the `rate` line changes sign?',
        'Start at 80 again. Replace the `for` loop with a `while` loop that stops when the motor is below 40 °C. Count the steps yourself, starting from `step = 0`. It should take 11 minutes.',
      ],
      notes: 'Ask why the drops get smaller: 6.0, then 5.4, then 4.86. The model never goes below room temperature, which is a good sanity check. For the third task they need their own counter, as in Week 4: start step at 0 and add 1 in the loop.',
    },
    {
      type: 'slide',
      title: 'The step size changes the answer',
      text: [
        'Euler keeps the rate fixed during each step, but the true rate changes all the time. The longer the step, the larger the error.',
        'For the motor, mathematics gives an exact answer at 10 minutes: 42.07 °C.',
      ],
      table: [
        ['Step `dt`', 'Number of steps', 'Euler answer', 'Error'],
        ['5 min', '2', '35.00 °C', '7.07 °C'],
        ['1 min', '10', '40.92 °C', '1.15 °C'],
        ['0.1 min', '100', '41.96 °C', '0.11 °C'],
      ],
      notes: 'Sketch the true curve, then draw two long straight steps below it. Each step follows the slope at its start, so it falls too far. Ask what happens to the error when the step is ten times smaller: from 1 to 0.1 min, it is about ten times smaller too.',
    },
    {
      type: 'code',
      title: 'Test the step size yourself',
      prompt: 'The model is now a function, so you can call it with several step sizes and compare the results at 10 minutes.',
      code: `def cool(dt, minutes):
    temp = 80.0
    for step in range(round(minutes / dt)):
        temp = temp - 0.1 * (temp - 20) * dt
    return temp

for dt in [5, 1, 0.1]:
    print(dt, round(cool(dt, 10), 2))`,
      output: '5 35.0\n1 40.92\n0.1 41.96',
      tasks: [
        'Add 0.01 to the list. How close does it come to 42.07?',
        'Print the error beside each answer: 42.07 minus the Euler answer, rounded to 2 places.',
        'Print `cool(25, 100)`. The result is 323.75 °C for a motor that is cooling. What went wrong in the first step?',
      ],
      notes: 'In practice there is no exact answer to compare with. Halve the step, and if the answer hardly changes, the step is small enough. In the third task the first step subtracts 150 degrees and lands at -70, and each later step overshoots further.',
    },
    {
      type: 'question',
      title: 'What does a smaller step cost?',
      prompt: 'You halve the step size of an Euler simulation that already works well. The total simulated time stays the same. What should you expect?',
      options: [
        'About half the error, for twice as many steps',
        'The exact answer, for twice as many steps',
        'About twice the error, because there are twice as many steps',
      ],
      answer: 0,
      why: 'Each step is shorter, so the fixed rate is a better approximation, but you need twice as many steps to cover the time. No step size gives the exact answer here. More steps do not add more error overall, because the error in each step shrinks faster than the number of steps grows.',
      notes: 'Let students use the table from the slide as evidence. Listen for "more steps means more mistakes". Point at the numbers: 100 steps gave a smaller error than 10.',
    },
    {
      type: 'slide',
      title: 'Area with trapezoids',
      text: [
        'A logger records the speed at instants, not a constant speed for each interval. Between two readings, use the average of the two.',
        'On a graph this is a trapezoid: a shape with a flat base, a sloping top and two upright sides.',
      ],
      code: 'area = (left + right) / 2 * width',
      table: [
        ['Interval', 'Speeds at the ends (m/s)', 'Average (m/s)', 'Distance (m)'],
        ['0 to 2 s', '0 and 3', '1.5', '1.5 × 2 = 3'],
        ['2 to 4 s', '3 and 5', '4', '4 × 2 = 8'],
      ],
      notes: 'Draw the speed-time graph and shade the two trapezoids. The total distance is 11 m. Compare with the bars from the start of the lecture: a sloping top follows the data better than a flat one.',
    },
    {
      type: 'question',
      title: 'Predict the area',
      prompt: 'Speed is read every 2 s. What distance does this print?',
      code: `speed = [0, 4, 6]   # m/s
dt = 2              # s
area = 0            # m
for i in range(2):
    area = area + (speed[i] + speed[i + 1]) / 2 * dt
print(area)`,
      options: ['14.0', '20.0', '28.0', '8.0'],
      answer: 0,
      predict: true,
      why: 'The averages are 2 and 5 m/s, each for 2 s: 4 + 10 = 14 m. The answer 20.0 multiplies all three readings by 2 s, although there are only two intervals. The answer 28.0 forgets to halve. The answer 8.0 uses only the speed at the start of each interval.',
      notes: 'Ask for the two averages first, then the units. After the reveal, check the answer: the speed is between 0 and 6 m/s for 4 s, so the distance must be between 0 and 24 m. That rules out 28.0.',
    },
    {
      type: 'code',
      title: 'Trapezoids with arrays',
      prompt: '`speed[:-1]` holds the left end of each interval and `speed[1:]` holds the right end. The true distance for this trip is 10.67 m.',
      code: `import numpy as np
t = np.array([0, 1, 2, 3, 4])   # s
speed = 4 * t - t ** 2          # m/s
area = (speed[:-1] + speed[1:]) / 2 * np.diff(t)
print(area)
print(area.sum(), 'm')`,
      output: '[1.5 3.5 3.5 1.5]\n10.0 m',
      tasks: [
        'NumPy has this built in. Print `np.trapezoid(speed, t)` and check that it matches.',
        'Replace the `t` line with `t = np.linspace(0, 4, 41)`. Print the sum rounded to 2 places. How close is it to 10.67?',
        'Go back to five readings. Print the distance travelled by the end of each interval. The values are 1.5, 5.0, 8.5 and 10.0.',
      ],
      notes: 'The speeds are 0, 3, 4, 3, 0. The straight tops lie under the curve, so the result is a little low, and more readings give 10.66. The third task needs np.cumsum(area), which joins both halves of the lecture.',
    },
    {
      type: 'code',
      title: 'Put it together: a solar battery',
      prompt: 'A battery starts with 200 Wh. The solar power changes during the day and the equipment uses 50 W all the time. The readings are not evenly spaced.',
      code: `import numpy as np
t = np.array([0, 1, 2, 4, 5])          # h
solar = np.array([0, 60, 120, 80, 0])  # W
load = 50                              # W
net = solar - load                     # W
energy = (net[:-1] + net[1:]) / 2 * np.diff(t)   # Wh
charge = 200 + np.cumsum(energy)       # Wh
print(charge)`,
      output: '[180. 220. 320. 310.]',
      tasks: [
        'Print the lowest of these charges. It should be 180.0 Wh. At what time does it happen?',
        'The battery can hold only 300 Wh. Use a Boolean mask to print the reading times when the calculated charge is above 300. The answer is hours 4 and 5.',
        'Find the largest whole-number load for which the battery finishes with at least 200 Wh. Then check it: how much energy do the panels supply over the 5 hours?',
      ],
      notes: 'Check the units together: W times h is Wh. The four charges belong to 1, 2, 4 and 5 h, so the mask must filter t[1:]. The answer to the third task is 72 W, because the panels supply 360 Wh and 360 Wh over 5 h is 72 W.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        'Rate × time gives an amount. Add up the amounts to get a total',
        '`np.cumsum` gives every running total. Multiply by the time step first',
        'An Euler step is new = old + rate × `dt`, with the rate calculated again each step',
        'A trapezoid uses the average of the two ends of an interval',
        'Halve the step size. If the answer hardly changes, you can trust it more',
      ],
      text: ['Next week: classes and objects, a way to keep data and the functions that use it together.'],
      notes: 'Return to the opening question and ask the class to answer it now: how do you get distance from speeds? Accept either a running sum or an area under the graph, and ask for the units.',
    },
  ],
};

export default { week: 11, topic: 'Rates of change', lectures: [a, b] };
