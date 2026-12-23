// Week 8 · NumPy and CSV. See validate.js for the block format.
const a = {
  id: 'w08a',
  title: 'Calculate with whole arrays',
  summary: 'Create NumPy arrays, calculate with every element at once and summarise measurements in one line.',
  blocks: [
    {
      type: 'slide',
      title: 'Calculate with whole arrays',
      text: [
        'A sensor that records ten times each second produces 36 000 readings in an hour. Engineers rarely calculate with one number at a time.',
        'Today you will meet NumPy, the Python library for calculating with many numbers at once.',
      ],
      points: [
        'Create an array from a list',
        'Calculate with every element in one line',
        'Make evenly spaced values with `arange` and `linspace`',
        'Summarise measurements with `mean`, `max` and `sum`',
      ],
      notes: 'Say that NumPy is what engineers and scientists use every day, and that most of the remaining weeks use it. The first run of a NumPy cell takes longer, because the browser has to load the library.',
    },
    {
      type: 'question',
      title: 'From last week: reading a test',
      prompt: 'A shelf is safe for loads up to and including 500 N. What happens when this runs?',
      code: `def safe(load):
    return load <= 500

assert safe(500)
assert safe(501)
print('passed')`,
      options: ['passed', 'AssertionError', 'False'],
      answer: 1,
      predict: true,
      why: 'The first test passes, because 500 is allowed. For 501 the function correctly returns `False`, so the second `assert` stops the program. The function is right and the test is wrong. It should be `assert not safe(501)`.',
      notes: 'The twist is that the test contains the mistake. Ask what the test should say before revealing the explanation. An assert never prints False: it stops the program.',
    },
    {
      type: 'question',
      title: 'Double every value?',
      prompt: 'Three voltages are stored in an ordinary list. What does this print?',
      code: `volts = [1, 2, 3]
print(volts * 2)`,
      options: ['[2, 4, 6]', 'TypeError', '[1, 2, 3, 1, 2, 3]'],
      answer: 2,
      predict: true,
      why: 'Multiplying a list repeats it, in the same way that `\'ab\' * 2` gives `\'abab\'`. A list can hold anything, so Python does not treat it as a set of numbers. To double each value you need a loop, or an array.',
      notes: 'Most of the room will want [2, 4, 6], and that is a reasonable wish. Use it as the reason for the next slide: we need a type that behaves like numbers and not like a container.',
    },
    {
      type: 'slide',
      title: 'An array calculates with every element',
      text: [
        'NumPy is a library, like `math`, so you import it first. `as np` gives it a short name, and everyone uses the same one.',
        '`np.array(...)` turns a list of numbers into an array. A calculation with an array is applied to each element. No loop is needed.',
      ],
      code: `import numpy as np

volts = np.array([1, 2, 3])
print(volts * 2)      # [2 4 6]`,
      notes: 'Point out that the list goes inside the round brackets, so there are two kinds of bracket. np.array(1, 2, 3) is the common mistake. An array prints with spaces and no commas, which tells you at a glance what you have.',
    },
    {
      type: 'code',
      title: 'Your first array',
      prompt: 'Run it and compare the output with the list in the last question.',
      code: `import numpy as np

volts = np.array([1, 2, 3])
print(volts)
print(volts * 2)`,
      output: '[1 2 3]\n[2 4 6]',
      tasks: [
        'Print `volts + 10`. Each element should go up by 10: `[11 12 13]`.',
        'Print the square of each voltage, `[1 4 9]`, without a loop.',
        'Delete the lines you added, then change the third line to `volts = [1, 2, 3]`. What do the two original prints show now?',
      ],
      notes: 'Wait for the library to load on slower devices. The square is volts ** 2. The third task returns to the repeated list, so students see that only the type changed and the calculation line stayed the same. If the extra prints stay in, a list plus 10 raises a TypeError.',
    },
    {
      type: 'slide',
      title: 'List or array?',
      table: [
        ['Property', 'List', 'Array'],
        ['Holds', 'anything, even mixed types', 'values of one type, usually numbers'],
        ['`x * 2`', 'repeats the list', 'doubles each element'],
        ['`x + y`', 'joins the lists', 'adds element by element'],
        ['Size', 'grows with `append`', 'fixed when you create it'],
        ['Read with `x[0]`, `x[1:3]`, `len(x)`', 'works', 'works the same way'],
      ],
      text: ['Use a list to collect things. Use an array to calculate with numbers.'],
      notes: 'A good working pattern is to collect readings in a list and convert it with np.array when the calculation starts. If one number in an array is a float, all of them become floats. The last row is reassuring: indexing and slicing from Week 5 still apply.',
    },
    {
      type: 'question',
      title: 'Add two arrays',
      prompt: 'What does this print?',
      code: `import numpy as np

first = np.array([1, 2])
second = np.array([10, 20])
print(first + second)`,
      options: ['[ 1  2 10 20]', '33', '[11 22]'],
      answer: 2,
      predict: true,
      why: 'Arrays add element by element: 1 + 10 and 2 + 20. Joining them end to end is what lists do. Choosing 33 adds everything together, which needs `sum`.',
      notes: 'Write the two arrays under each other on the board and draw vertical lines between the pairs. Ask what the same code would print with lists: [1, 2, 10, 20].',
    },
    {
      type: 'code',
      title: 'Voltage times current',
      prompt: 'A battery was measured at three loads. Power is voltage times current. Each voltage is multiplied by the current in the same position.',
      code: `import numpy as np

volts = np.array([12.0, 11.5, 11.0])   # V
amps = np.array([2.0, 4.0, 5.0])       # A
print(volts * amps)                    # W`,
      output: '[24. 46. 55.]',
      tasks: [
        'The voltmeter reads 0.5 V too high. Print the corrected voltages: `[11.5 11.  10.5]`.',
        'Print the resistance, volts divided by amps. The first value should be 6 ohms.',
        'Add a fourth voltage, 10.5, but no fourth current. Read the error, then add a current of 6.0 to fix it.',
      ],
      notes: 'NumPy prints 24. for the float 24.0 to save space. In the third task the message says that the shapes (4,) and (3,) cannot be combined. That is useful protection, because a missing reading would otherwise shift every pair.',
    },
    {
      type: 'slide',
      title: 'Evenly spaced values',
      text: ['Times, positions and test loads are often evenly spaced. NumPy has two ways to make them. Ask yourself what you know: the step, or the number of points.'],
      table: [
        ['You know', 'You write', 'You get'],
        ['the step', '`np.arange(0, 10, 2)`', '`[0 2 4 6 8]`'],
        ['the number of points', '`np.linspace(0, 10, 5)`', '`[ 0.   2.5  5.   7.5 10. ]`'],
      ],
      points: [
        '`arange(start, stop, step)` leaves out the stop value, like `range`',
        '`linspace(start, stop, number)` includes both ends',
      ],
      notes: 'The third argument means something different in each: a step in arange and a count in linspace. That is the most common mistake with them. With a decimal step, prefer linspace, because float rounding can add an extra point to arange.',
    },
    {
      type: 'question',
      title: 'Where does it stop?',
      prompt: 'What does this print?',
      code: `import numpy as np

print(np.arange(0, 6, 2))`,
      options: ['[0 2 4]', '[0 2 4 6]', '[0 3 6]'],
      answer: 0,
      predict: true,
      why: '`arange` starts at 0 and goes up in steps of 2, but it leaves out the stop value 6, just as `range` does. Choosing `[0 2 4 6]` includes the stop value. Choosing `[0 3 6]` splits the distance into 2 steps instead of using steps of size 2.',
      notes: 'Ask for the matching range from Week 6: range(0, 6, 2). Then ask what stop value would include 6. Any value above 6 and up to 8 works, and 7 is the simple choice.',
    },
    {
      type: 'code',
      title: 'Height of a thrown ball',
      prompt: 'A ball is thrown upwards at 20 m/s. One line works out its height in metres at every time, using 10 m/s² for gravity.',
      code: `import numpy as np

t = np.linspace(0, 4, 5)         # s
height = 20 * t - 5 * t ** 2     # m
print(t)
print(height)`,
      output: '[0. 1. 2. 3. 4.]\n[ 0. 15. 20. 15.  0.]',
      tasks: [
        'Change 5 points to 9. What is the time between points now?',
        'Use `np.arange(0, 5, 1)` for `t`. The heights should be the same as at the start, without decimal points.',
        'Now use `np.arange(0, 4, 1)`. Which moment of the flight is missing?',
      ],
      notes: 'The formula is written as it would be for one time, and NumPy applies it to all of them. Nine points give 0.5 s, because there are eight gaps. In the third task the landing at 4 s is lost, since arange leaves out the stop value.',
    },
    {
      type: 'question',
      title: 'Count the points',
      prompt: 'You need a time every 0.5 s from 0 s to 2 s, with both ends included. Which line gives that?',
      options: ['`np.linspace(0, 2, 4)`', '`np.arange(0, 2, 0.5)`', '`np.linspace(0, 2, 5)`'],
      answer: 2,
      why: 'The times are 0, 0.5, 1, 1.5 and 2: five points with four gaps between them. Asking `linspace` for 4 points counts the gaps instead and gives a step of about 0.67. The `arange` line has the right step but leaves out 2.',
      notes: 'Draw a fence with four panels and count the posts: five. The number of points is always one more than the number of gaps. Ask for the number of points needed for steps of 0.1 s from 0 to 2. The answer is 21.',
    },
    {
      type: 'slide',
      title: 'Summarise an array',
      text: [
        'An array has methods that reduce all its elements to one number. You call them with a dot, like `append` on a list.',
        'The result has the same unit as the readings.',
      ],
      table: [
        ['For `flow = np.array([3.0, 4.0, 5.0, 4.0])`', 'Meaning', 'Result'],
        ['`flow.sum()`', 'total', '16.0'],
        ['`flow.mean()`', 'mean', '4.0'],
        ['`flow.max()`', 'largest', '5.0'],
        ['`flow.min()`', 'smallest', '3.0'],
      ],
      notes: 'The brackets are needed even though they are empty. Without them nothing is calculated, and Python prints a description of the method. Students will also see np.mean(flow) in other material: it gives the same result.',
    },
    {
      type: 'code',
      title: 'Summarise a flow sensor',
      prompt: 'Four flow readings were taken from a pipe, in L/min. The program prints the mean and the largest.',
      code: `import numpy as np

flow = np.array([3.0, 4.0, 5.0, 4.0])   # L/min
print('mean', flow.mean())
print('largest', flow.max())`,
      output: 'mean 4.0\nlargest 5.0',
      tasks: [
        'Print the range, which is the largest minus the smallest. It should be 2.0.',
        'Print how far each reading is from the mean: `[-1.  0.  1.  0.]`.',
        'Change 5.0 to 50.0, as if a decimal point was missed. What is the mean now, and does it describe the flow?',
      ],
      notes: 'The second task is one short expression, flow - flow.mean(), and it returns in the weeks on models. In the third task the mean becomes 15.25, which is far above three of the four readings. One bad value can control a mean, so look at the largest and smallest too.',
    },
    {
      type: 'question',
      title: 'An array minus one number',
      prompt: 'What does this print?',
      code: `import numpy as np

x = np.array([2, 4, 6])
print(x - x.mean())`,
      options: ['0.0', '[-2.  0.  2.]', 'ValueError'],
      answer: 1,
      predict: true,
      why: 'The mean is the single number 4.0. NumPy subtracts it from every element, which gives −2, 0 and 2. The result is still an array of three values. A single number fits an array of any size, so there is no error. Choosing 0.0 gives the mean of the differences.',
      notes: 'The differences always add up to zero, which is where the answer 0.0 comes from, and it deserves credit as an observation. Those who choose ValueError remember the size mismatch from the battery cell. Explain that a single number is always allowed.',
    },
    {
      type: 'slide',
      title: 'Use NumPy functions with arrays',
      text: [
        'The functions in `math` accept one number. The NumPy versions accept an array and return one result for each element.',
        'With arrays, use the `np` version every time.',
      ],
      table: [
        ['For one number', 'For an array'],
        ['`math.sqrt(9)`', '`np.sqrt(x)`'],
        ['`math.sin(0.5)`', '`np.sin(x)`'],
        ['`math.pi`', '`np.pi`'],
        ['`round(2.345, 1)`', '`np.round(x, 1)`'],
      ],
      notes: 'The names are almost the same, which is helpful but also the source of the next error. Angles are in radians in both libraries. np.pi is simply the same number, so you do not need to import math as well.',
    },
    {
      type: 'code',
      title: 'Find and fix the error',
      prompt: 'The time to fall from height h is the square root of 2h/g. This program should print one time for each height. Read the message, then fix it.',
      code: `import math
import numpy as np

height = np.array([5.0, 20.0, 45.0])   # m
g = 10                                 # m/s^2, rounded
print(2 * height / g)
print(math.sqrt(2 * height / g))       # s`,
      output: '[1. 4. 9.]',
      error: 'TypeError',
      tasks: [
        'Use the NumPy square root. The times should be `[1. 2. 3.]` seconds.',
        'Change g to 9.81 and round the times to 2 decimals with `np.round`. You should see `[1.01 2.02 3.03]`.',
        'Four times the height takes how many times as long? Use the first two times.',
      ],
      notes: 'The first print works, so the array arithmetic is fine and the fault must be in the last line. The message says that the array cannot be converted to a single number. Four times the height takes twice as long, a result worth stating in words.',
    },
    {
      type: 'code',
      title: 'Put it together: stress in a cable',
      prompt: 'A cable is tested with five loads. Stress is force divided by area, and N/mm² is the same as MPa. The cable fails at about 250 MPa. Does this output look right?',
      code: `import numpy as np

load = np.linspace(0, 20, 5)     # kN
area = 50                        # mm^2
stress = load / area             # MPa
print(stress)
print('largest', stress.max(), 'MPa')`,
      output: '[0.  0.1 0.2 0.3 0.4]\nlargest 0.4 MPa',
      tasks: [
        'Work out the stress for 20 kN by hand. How many newtons is 20 kN?',
        'Fix the unit error in the program. The largest stress should be 400.0 MPa.',
        'Change the area to 100 mm². Is the largest stress now below 250 MPa?',
      ],
      notes: 'Nothing fails, but kN divided by mm² is not MPa. 20 kN is 20 000 N, and dividing by 50 mm² gives 400 MPa. The printed 0.4 would lead someone to approve a cable that breaks. With 100 mm² the largest stress is 200 MPa, which is below the limit.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        'Start with `import numpy as np`, then make an array with `np.array([...])`',
        'Arithmetic on arrays works on every element, without a loop',
        '`arange` needs a step and leaves out the stop. `linspace` needs a count and includes both ends',
        '`mean`, `max`, `min` and `sum` reduce an array to one number',
        'NumPy does not know your units, so check them by hand',
      ],
      text: ['Next lecture: tables of measurements with rows and columns, and how to load them from a CSV file.'],
      notes: 'Ask the class to say in one sentence when they would still use a list. Collecting values one at a time, or storing text, are both good answers.',
    },
  ],
};

const b = {
  id: 'w08b',
  title: 'Tables of measurements',
  summary: 'Work with rows and columns in a 2-D array, load a table from CSV text and calculate statistics for each column.',
  blocks: [
    {
      type: 'slide',
      title: 'Tables of measurements',
      text: [
        'Most engineering data arrives as a table: one row for each moment and one column for each quantity that was measured.',
        'Today you will store a table in a NumPy array, load one from CSV text and summarise each column.',
      ],
      points: [
        'Read the `shape` of a 2-D array',
        'Select one value, one row or one column',
        'Calculate along rows or columns with `axis`',
        'Load CSV text and deal with a missing value',
      ],
      notes: 'Ask who has exported data from a phone app, a spreadsheet or a lab instrument. It was almost certainly a CSV file. By the end of today they can load it into Python.',
    },
    {
      type: 'question',
      title: 'From last lecture: evenly spaced points',
      prompt: 'What does this print?',
      code: `import numpy as np

print(np.linspace(0, 6, 3))`,
      options: ['[0. 3. 6.]', '[0. 2. 4.]', '[0. 3.]'],
      answer: 0,
      predict: true,
      why: 'The 3 is the number of points, and both ends are included: 0, 3 and 6. Choosing `[0. 2. 4.]` divides 6 into 3 steps and leaves out the end. Choosing `[0. 3.]` treats 3 as the step and leaves out the stop value, as `arange` does.',
      notes: 'A quick check with 30 seconds of silent thinking. If the vote is split, draw the line from 0 to 6 and place three posts on it, one at each end.',
    },
    {
      type: 'slide',
      title: 'A table is a 2-D array',
      text: [
        'Give `np.array` a list of lists. Each inner list becomes one row, and all rows must have the same length.',
        '`shape` tells you the size: first the number of rows, then the number of columns. It has no brackets after it, because it is a stored fact and not a calculation.',
      ],
      code: `data = np.array([[20, 5],
                 [22, 6],
                 [27, 7]])
print(data.shape)      # (3, 2)`,
      table: [
        ['Row', 'Temperature (°C)', 'Flow (L/min)'],
        ['0, first reading', '20', '5'],
        ['1, second reading', '22', '6'],
        ['2, third reading', '27', '7'],
      ],
      notes: 'Say "rows, then columns" several times. The same order is used for shape and for indexing. The array holds only numbers, so the headings and units stay in the programmer\'s notes or in comments.',
    },
    {
      type: 'code',
      title: 'Make a table and check its shape',
      prompt: 'Each row is one reading. The columns are temperature in °C and flow in L/min.',
      code: `import numpy as np

data = np.array([[20, 5], [22, 6], [27, 7]])
print(data)
print(data.shape)`,
      output: '[[20  5]\n [22  6]\n [27  7]]\n(3, 2)',
      tasks: [
        'Add a fourth reading, 30 °C and 9 L/min. The shape should become `(4, 2)`.',
        'Add a pressure value to every row, so that there are three columns. The shape should be `(4, 3)`.',
        'Predict `len(data)`, then print it. Does it count rows, columns or all values?',
      ],
      notes: 'Checking the shape is the first thing to do with any new data. len gives the number of rows, so here it prints 4. If one row is shorter than the others, NumPy raises a ValueError, which some students will meet in the second task.',
    },
    {
      type: 'question',
      title: 'Read the shape',
      prompt: 'What does this print?',
      code: `import numpy as np

table = np.array([[1, 2, 3], [4, 5, 6]])
print(table.shape)`,
      options: ['(3, 2)', '6', '(2, 3)'],
      answer: 2,
      predict: true,
      why: 'There are two inner lists, so there are 2 rows. Each has three numbers, so there are 3 columns. Rows come first: `(2, 3)`. Choosing `(3, 2)` reverses the order. Choosing 6 counts all the values.',
      notes: 'Ask students to write the array as a table on paper before they vote. Many who choose (3, 2) can see the table correctly and have only the order wrong.',
    },
    {
      type: 'slide',
      title: 'Select from a table',
      text: ['Write the row first, then a comma, then the column. Both count from 0. A colon on its own means "all of them".'],
      table: [
        ['You write', 'You get', 'For the table `[[20, 5], [22, 6], [27, 7]]`'],
        ['`data[2, 0]`', 'one value', '`27`'],
        ['`data[0]`', 'one row', '`[20 5]`, one reading'],
        ['`data[:, 1]`', 'one column', '`[5 6 7]`, every flow'],
        ['`data[1:, 0]`', 'part of a column', '`[22 27]`'],
      ],
      notes: 'Read data[:, 1] aloud as "all rows, column 1". Draw the table and shade the selected cells for each line. The colon is the slice from Week 5 with both ends left out.',
    },
    {
      type: 'code',
      title: 'One value, one row, one column',
      prompt: 'Predict each line before you run it. Column 0 is temperature in °C and column 1 is flow in L/min.',
      code: `import numpy as np

data = np.array([[20, 5], [22, 6], [27, 7]])
print(data[2, 0])
print(data[0])
print(data[:, 1])`,
      output: '27\n[20  5]\n[5 6 7]',
      tasks: [
        'Print the flow of the second reading. The answer is 6.',
        'Print the whole temperature column: `[20 22 27]`.',
        'Print the mean temperature by adding `.mean()` to that column. It should be 23.0.',
      ],
      notes: 'The second reading is row 1, because counting starts at 0. Suggest naming a column as soon as it is selected, for example temp = data[:, 0]. The name records what the number 0 meant.',
    },
    {
      type: 'question',
      title: 'Row or column?',
      prompt: 'What does this print?',
      code: `import numpy as np

data = np.array([[1, 2], [3, 4], [5, 6]])
print(data[:, 0])`,
      options: ['[1 2]', '[1 3 5]', '[2 4 6]'],
      answer: 1,
      predict: true,
      why: 'The colon takes all rows, and 0 takes the first column: 1, 3 and 5. Choosing `[1 2]` takes row 0, which is `data[0]`. Choosing `[2 4 6]` counts columns from 1 instead of 0.',
      notes: 'Have students cover the part after the comma and say what the first part selects, then the other way round. The column prints sideways, because NumPy prints any single line of values across the page.',
    },
    {
      type: 'slide',
      title: 'Which direction? The axis',
      text: [
        '`data.sum()` adds every value in the table. To get one result for each column or each row, name the axis.',
        '`axis=0` moves down the rows and gives one result for each column. `axis=1` moves across the columns and gives one result for each row.',
      ],
      table: [
        ['Litres pumped', 'Pump 0', 'Pump 1', 'Pump 2', '`sum(axis=1)`'],
        ['Day 0', '10', '20', '30', '60'],
        ['Day 1', '40', '50', '60', '150'],
        ['`sum(axis=0)`', '50', '70', '90', 'all: 210'],
      ],
      notes: 'Draw a downward arrow labelled axis 0 and an arrow to the right labelled axis 1. The axis that you name is the one that disappears: a (2, 3) table summed along axis 0 leaves 3 values. The words axis= label the argument, so that a reader can see what the 0 means.',
    },
    {
      type: 'code',
      title: 'Totals for each pump and each day',
      prompt: 'Rows are days, columns are pumps and every value is in litres. Match each output to an arrow in the table.',
      code: `import numpy as np

litres = np.array([[10, 20, 30], [40, 50, 60]])
print(litres.sum(axis=0))
print(litres.sum(axis=1))`,
      output: '[50 70 90]\n[ 60 150]',
      tasks: [
        'Print the total for all pumps on both days. It should be 210.',
        'Print the largest volume pumped on each day: `[30 60]`.',
        'Add a third day, `[70, 80, 90]`. Predict how many numbers each line prints, then run it.',
      ],
      notes: 'The first line has one total for each pump and the second has one total for each day. For the second task use max(axis=1). With a third day both lines print three numbers, so the count no longer tells them apart. That is why you should know the axis and not guess from the output.',
    },
    {
      type: 'question',
      title: 'Mean along an axis',
      prompt: 'What does this print?',
      code: `import numpy as np

loads = np.array([[2, 4], [6, 8]])
print(loads.mean(axis=0))`,
      options: ['[4. 6.]', '[3. 7.]', '5.0'],
      answer: 0,
      predict: true,
      why: '`axis=0` moves down the rows, so each column gives one mean: (2 + 6) / 2 is 4 and (4 + 8) / 2 is 6. Choosing `[3. 7.]` takes the mean of each row, which is `axis=1`. Choosing 5.0 is the mean of the whole table.',
      notes: 'The usual thought is that axis 0 means rows, so the answer must be one result per row. Correct it with the arrow: axis 0 is the direction of travel, down through the rows. Let students redo the vote if the split is large.',
    },
    {
      type: 'slide',
      title: 'CSV: a table saved as text',
      text: [
        'CSV stands for comma-separated values. Each line of text is one row, and commas separate the columns.',
        'The first line is usually a header with names and units. It is text, so it cannot go into an array of numbers.',
      ],
      code: `time_s,temp_C,flow_Lmin
0,20.0,5.0
10,22.0,6.0
20,27.0,7.0`,
      notes: 'This is not Python: it is what the file looks like in a text editor. In Week 6 they would have used a loop, strip, split and float to read it. Ask someone to list those steps, then show that NumPy does them in one line.',
    },
    {
      type: 'slide',
      title: 'Load a CSV in one line',
      text: [
        '`np.loadtxt` reads the lines, splits them and turns the text into floats. You tell it which character separates the columns and how many header lines to skip.',
        'In these cells the CSV text is written in the program. `io.StringIO(text)` makes that text behave like an open file. With a real file, give the file name instead.',
      ],
      code: `np.loadtxt(io.StringIO(text), delimiter=',', skiprows=1)

np.loadtxt('pump.csv', delimiter=',', skiprows=1)`,
      points: [
        '`delimiter=\',\'` means that commas separate the columns',
        '`skiprows=1` ignores the header line',
      ],
      notes: 'Say that io.StringIO is only a stand-in that lets the class run everything without a file. Do not spend time on how it works. The two arguments with names are the part to remember.',
    },
    {
      type: 'code',
      title: 'Load the pump log',
      prompt: 'Triple quotes hold text that runs over several lines. The columns are time in s, temperature in °C and flow in L/min.',
      code: `import io
import numpy as np

text = """time_s,temp_C,flow_Lmin
0,20.0,5.0
10,22.0,6.0
20,27.0,7.0"""
data = np.loadtxt(io.StringIO(text), delimiter=',', skiprows=1)
print(data.shape)
print(data[:, 1])`,
      output: '(3, 3)\n[20. 22. 27.]',
      tasks: [
        'Add the line `30,31.0,8.0` to the text. The shape should become `(4, 3)`.',
        'Print the flow column. It should end with 8.',
        'Print the mean temperature of the four readings. It should be 25.0 °C.',
      ],
      notes: 'The new line must go before the closing triple quotes. Always print the shape first after loading: three readings and three columns is what the text shows. The header is not a row of the array.',
    },
    {
      type: 'code',
      title: 'Find and fix the loading error',
      prompt: 'This log of a cooling tank does not load. Run it and read the last line of the message. Which word could not be converted?',
      code: `import io
import numpy as np

text = """time_s,temp_C
0,80.0
60,74.0
120,71.0"""
print('loading')
data = np.loadtxt(io.StringIO(text), delimiter=',')
print(data[:, 1])`,
      output: 'loading',
      error: 'ValueError',
      tasks: [
        'Add the missing argument so that the header is ignored. You should see `[80. 74. 71.]`.',
        'Change `skiprows=1` to `skiprows=2`. There is no error. What has been lost?',
        'Go back to `skiprows=1` and print how far the temperature fell from first to last: 9.0 °C.',
      ],
      notes: 'The message names the string time_s, which comes from the header. The second task is worth discussing: the first measurement disappears without any warning, and checking the shape would reveal it. The fall is data[0, 1] - data[2, 1].',
    },
    {
      type: 'question',
      title: 'Which line answers the question?',
      prompt: 'The array `data` has one row for each reading. Column 0 is time in s, column 1 is temperature in °C and column 2 is flow in L/min. Which line gives the mean temperature?',
      options: ['`data[1].mean()`', '`data[:, 1].mean()`', '`data.mean(axis=1)`'],
      answer: 1,
      why: '`data[:, 1]` is every row of column 1, which is all the temperatures. `data[1]` is a single reading, so its mean mixes seconds, degrees and litres per minute. `axis=1` does the same mixing for every row. The units show that both are meaningless.',
      notes: 'Ask for the unit of each wrong answer. There is none, because adding seconds to degrees makes no sense. This is the units check from Week 1 used on a table.',
    },
    {
      type: 'slide',
      title: 'When a value is missing',
      text: [
        'Sensors drop out, and the CSV then has an empty place between two commas. `np.loadtxt` stops with an error.',
        '`np.genfromtxt` accepts the gap and stores `nan`, which means "not a number". It uses `skip_header=1` where `loadtxt` uses `skiprows=1`.',
      ],
      code: `time_s,temp_C
0,20.0
10,
20,28.0`,
      table: [
        ['Function', 'What it does with the gap'],
        ['`np.loadtxt`', 'raises a `ValueError`'],
        ['`np.genfromtxt`', 'stores `nan`'],
      ],
      notes: 'Ask what the program should store for the reading at 10 s. Some will say 0. Point out that 0 °C is a real temperature and would pull the mean down. nan is honest: we do not know.',
    },
    {
      type: 'question',
      title: 'The mean of an unknown value',
      prompt: '`np.nan` is how you write a missing value yourself. What does this print?',
      code: `import numpy as np

temps = np.array([2.0, np.nan, 4.0])
print(temps.mean())`,
      options: ['3.0', '2.0', 'nan'],
      answer: 2,
      predict: true,
      why: 'If one value is unknown, the sum is unknown, so the mean is `nan` too. NumPy does not leave the value out unless you ask. Choosing 3.0 assumes that it is skipped. Choosing 2.0 assumes that it counts as 0.',
      notes: 'Present this as a safety feature: the result tells you that data is missing instead of hiding it. The next cell shows how to say that you want the missing values left out.',
    },
    {
      type: 'code',
      title: 'Load a log with a gap',
      prompt: 'The reading at 10 s is missing. Run it, then use `np.nanmean`, which finds the mean of the values that are present.',
      code: `import io
import numpy as np

text = """time_s,temp_C
0,20.0
10,
20,28.0"""
data = np.genfromtxt(io.StringIO(text),
                     delimiter=',', skip_header=1)
temp = data[:, 1]
print(temp)
print(temp.mean())`,
      output: '[20. nan 28.]\nnan',
      tasks: [
        'Replace `temp.mean()` with `np.nanmean(temp)`. The mean should be 24.0.',
        'Print the largest temperature that is present, using `np.nanmax`. It should be 28.0.',
        'Write `n/a` in the gap, after the comma. Does the result change?',
      ],
      notes: 'The third task gives the same result, because genfromtxt stores nan for any text that it cannot convert. That is convenient, and it also hides spelling mistakes in the data. Remind the class to report how many values were missing.',
    },
    {
      type: 'code',
      title: 'Put it together: a heat exchanger',
      prompt: 'Water enters a heat exchanger at the inlet temperature and leaves at the outlet temperature, in °C. The program should print the temperature rise for each hour and the mean rise.',
      code: `import io
import numpy as np

text = """hour,inlet_C,outlet_C
0,18.0,30.0
1,19.0,35.0
2,20.0,40.0"""
data = np.loadtxt(io.StringIO(text), delimiter=',', skiprows=1)
rise = data[2] - data[1]
print(rise)
print('mean rise', round(rise.mean(), 2))`,
      output: '[1. 1. 5.]\nmean rise 2.33',
      tasks: [
        'Work out the rise at hour 0 by hand from the text. Does the first output agree?',
        'Fix the `rise` line so that it uses columns. You should see `[12. 16. 20.]` and a mean rise of 16.0.',
        'Print the mean of each column with `axis=0`. Use two of those means to check the 16.0.',
      ],
      notes: 'The code subtracts row 1 from row 2, which is one hour from the next, and the table has as many rows as columns, so nothing fails. The fix is data[:, 2] - data[:, 1]. The column means are 1, 19 and 35, and 35 minus 19 is 16, which confirms the answer in a second way.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        '`shape` gives rows first, then columns. Check it straight after loading',
        '`data[row, column]` selects a value, and `data[:, 1]` selects a whole column',
        '`axis=0` gives one result for each column. `axis=1` gives one for each row',
        '`np.loadtxt` needs the delimiter and the number of header lines to skip',
        'Missing values become `nan` with `np.genfromtxt`. `np.nanmean` leaves them out',
      ],
      text: ['Next lecture: how to pick out only the readings that matter, such as every temperature above a limit.'],
      notes: 'Suggest that students look for a CSV export in an app or lab they already use and say what its rows and columns would be. Take one question before closing.',
    },
  ],
};

export default { week: 8, topic: 'NumPy and CSV', lectures: [a, b] };
