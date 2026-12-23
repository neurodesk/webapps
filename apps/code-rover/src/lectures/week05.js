// Week 5 · Lists and slicing. See validate.js for the block format.
const a = {
  id: 'w05a',
  title: 'Many values under one name',
  summary: 'Store a set of measurements in a list, read and change single items, and see what happens when two names share one list.',
  blocks: [
    {
      type: 'slide',
      title: 'Many values under one name',
      text: [
        'A sensor does not give you one number. It gives you hundreds. You cannot invent a new name for each one.',
        'Today you will keep many values in one list and work with them by position.',
      ],
      points: [
        'Create a list and find its length',
        'Read one item with an index, from either end',
        'Change, add and remove items',
        'Explain what happens when two names refer to one list',
      ],
      notes: 'Ask how they would store 24 hourly temperatures with what they know now. Someone will suggest t1, t2, t3 and so on. Ask how they would then find the average, and let the difficulty motivate the list.',
    },
    {
      type: 'question',
      title: 'From last week: trace the loop',
      prompt: 'A tank level starts at 10 cm. What does this print?',
      code: `level = 10
count = 0
while level > 4:
    level = level - 2
    count = count + 1
print(count)`,
      options: ['2', '3', '4'],
      answer: 1,
      predict: true,
      why: 'The level goes 10, 8, 6, 4. That is three passes, because `4 > 4` is False and the loop stops. Answering 4 means treating `>` as "at least". Answering 2 means missing the pass that takes the level from 6 to 4.',
      notes: 'Allow one minute and ask students to draw the table with columns level and count. If 4 is popular, evaluate 4 > 4 aloud. This loop pattern returns twice today with a list inside it.',
    },
    {
      type: 'slide',
      title: 'A list holds values in order',
      text: [
        'Write the values between square brackets, separated by commas. The whole list gets one name.',
        '`len(temps)` gives the number of items in the list.',
      ],
      code: `temps = [21.5, 22.0, 19.5, 24.0]
print(temps)
print(len(temps))

# [21.5, 22.0, 19.5, 24.0]
# 4`,
      notes: 'Draw a row of four boxes on the board and write one value in each. Put the name temps beside the row with an arrow to it. Leave the drawing up, because you will add positions to it next.',
    },
    {
      type: 'code',
      title: 'Make a list',
      prompt: 'These are the lengths of three beams in metres. Run the program.',
      code: `beams = [2.4, 3.6, 3.0]   # m
print(beams)
print(len(beams))`,
      output: '[2.4, 3.6, 3.0]\n3',
      tasks: [
        'Add a fourth beam of 1.8 m to the list. The length should become 4.',
        'Make a second list called `names` that holds the strings `"north"`, `"south"` and `"east"`. Print it.',
        'Make an empty list with `spare = []`. Predict its length, then print it.',
      ],
      notes: 'Common slips are a missing comma and a decimal comma such as 2,4, which makes two items. Point out that an empty list is a normal, useful value with length 0. You will start from one in a few minutes.',
    },
    {
      type: 'slide',
      title: 'Positions start at zero',
      text: [
        'Each item has a position, called its index. The first index is 0, not 1.',
        'Read `temps[2]` as "temps at index 2". It gives the third item, because two items come before it.',
      ],
      table: [
        ['Index', '0', '1', '2', '3'],
        ['Item of `temps`', '21.5', '22.0', '19.5', '24.0'],
        ['You write', '`temps[0]`', '`temps[1]`', '`temps[2]`', '`temps[3]`'],
      ],
      notes: 'Write 0, 1, 2, 3 under the boxes you drew. Offer this reading: the index is how many items you step over from the start. Stepping over none gives the first item.',
    },
    {
      type: 'question',
      title: 'Which item?',
      prompt: 'Four wheel speeds are stored in rpm. What does this print?',
      code: `speeds = [14, 17, 12, 19]
print(speeds[2])`,
      options: ['17', '2', '12'],
      answer: 2,
      predict: true,
      why: 'Index 0 is 14, index 1 is 17 and index 2 is 12. Answering 17 means counting from 1. Answering 2 means giving the position instead of the item stored there.',
      notes: 'Give 30 seconds of silence. Expect 17 to be popular even straight after the slide. Have the class count aloud from zero while you point at each value.',
    },
    {
      type: 'code',
      title: 'Read items by index',
      prompt: 'A list of loads in newtons. An item can be used anywhere a number can be used.',
      code: `loads = [250, 400, 325, 180]   # N
print(loads[0])
print(loads[2])
print(loads[0] + loads[1])`,
      output: '250\n325\n650',
      tasks: [
        'Add a line that prints the 180 N load.',
        'Add `position = 1` and then `print(loads[position])`. It should print 400. An index can be a name.',
        'Print how much larger the first load is than the last one. The answer is 70.',
      ],
      notes: 'The second task matters most, because an index held in a name is what lets a loop walk along a list. Ask what loads[position + 1] would give. Listen for students who confuse the index with the item.',
    },
    {
      type: 'slide',
      title: 'Finding the last item',
      text: [
        'A list of 4 items has indexes 0 to 3. The last index is always one less than the length.',
        'Python also lets you count from the end with negative indexes. `-1` is the last item.',
      ],
      table: [
        ['Item', '21.5', '22.0', '19.5', '24.0'],
        ['From the start', '0', '1', '2', '3'],
        ['From the end', '-4', '-3', '-2', '-1'],
      ],
      notes: 'Add the negative indexes below the boxes. Say that -1 works for a list of any length above zero, so it is the usual way to get the latest reading. There is no -0, which is why the two rows look uneven.',
    },
    {
      type: 'code',
      title: 'Find the bug: the latest reading',
      prompt: 'This program should print the number of readings and then the latest reading. Run it and read the message.',
      code: `temps = [21.5, 22.0, 19.5, 24.0]   # deg C
n = len(temps)
print(n)
print(temps[n])`,
      output: '4',
      error: 'IndexError',
      tasks: [
        'Change the last line so that it prints 24.0. Keep `n` in the line.',
        'Now print the latest reading with a negative index instead.',
        'Print the second-last reading in two ways. Both should print 19.5.',
      ],
      notes: 'The message is "list index out of range". Ask which indexes exist before anyone suggests a fix. Point out that the first print worked, so the error happened while running, unlike a syntax error.',
    },
    {
      type: 'question',
      title: 'Which one fails?',
      prompt: 'The list `hourly` holds 24 readings, one for each hour of a day. Which expression stops with an IndexError?',
      options: ['`hourly[0]`', '`hourly[23]`', '`hourly[24]`', '`hourly[-1]`'],
      answer: 2,
      why: 'With 24 items the indexes run from 0 to 23. Index 24 would be the 25th item, which does not exist. `hourly[23]` and `hourly[-1]` both give the last reading.',
      notes: 'Ask pairs to name the smallest and largest valid index before voting. Then ask which two options give the same item. This off-by-one mistake is among the most common in the course.',
    },
    {
      type: 'slide',
      title: 'Change an item',
      text: [
        'Put an index on the left of `=` to replace one item. The other items stay where they are.',
        'The list keeps its name and its length. Only its contents change.',
      ],
      code: `temps = [21.5, 22.0, 19.5]
temps[1] = 23.0
print(temps)

# [21.5, 23.0, 19.5]`,
      notes: 'Rub out one value in your drawing and write the new one in the same box. The arrow from the name does not move. That picture explains the last topic today, so make it clear now.',
    },
    {
      type: 'question',
      title: 'After the change',
      prompt: 'Three pump settings are stored in a list. What does this print?',
      code: `pumps = [3, 5, 8]
pumps[1] = pumps[0] + pumps[2]
print(pumps)`,
      options: ['[3, 11, 8]', '[11, 5, 8]', '[3, 11, 5, 8]', '[3, 5, 8]'],
      answer: 0,
      predict: true,
      why: 'The right side is worked out first: 3 + 8 is 11. It then replaces the item at index 1. Changing the first item means counting from 1. Seeing four items means thinking that the value is inserted instead of replaced. `[3, 5, 8]` is the list before line 2 runs.',
      notes: 'Remind them of the assignment rule from Week 2: right side first, then store. Ask someone to say in words what the middle line does before you reveal.',
    },
    {
      type: 'slide',
      title: 'Methods that change a list',
      text: [
        'A method is a function that belongs to a value. Write the list, a dot, then the method.',
        'These methods change the list itself. All except `pop` return `None`.',
      ],
      table: [
        ['Method', 'What it does', '`d = [5, 2, 8]` becomes'],
        ['`d.append(4)`', 'adds 4 at the end', '`[5, 2, 8, 4]`'],
        ['`d.insert(0, 4)`', 'adds 4 at index 0', '`[4, 5, 2, 8]`'],
        ['`d.pop()`', 'removes the last item and returns it', '`[5, 2]`'],
        ['`d.remove(2)`', 'removes the first item equal to 2', '`[5, 8]`'],
        ['`d.sort()`', 'puts the items in increasing order', '`[2, 5, 8]`'],
      ],
      notes: 'Each row starts again from [5, 2, 8]. Spend your time on append, which they will use every week. Point out that remove takes a value, not an index.',
    },
    {
      type: 'code',
      title: 'Log readings as they arrive',
      prompt: 'A tank drains by 12 cm at each step. The loop appends every level to a log.',
      code: `level = 90    # cm
log = [90]
while level > 60:
    level = level - 12
    log.append(level)
print(log)
print(len(log))`,
      output: '[90, 78, 66, 54]\n4',
      tasks: [
        'Make the tank drain by 15 cm at each step. The log should be `[90, 75, 60]`.',
        'Go back to 12 cm. Add `log.pop()` before the first `print`. Which level disappears?',
        'Delete the `pop` line, start with `log = []` and move the `append` line above the line that changes `level`. Which level is now missing, and why?',
      ],
      notes: 'Trace two passes on the board with a level column and a log column. In the second and third tasks 54 is missing, for different reasons: pop removed it, or the loop ended before it was logged. Starting empty and appending in a loop is the pattern to remember.',
    },
    {
      type: 'question',
      title: 'What does append return?',
      prompt: 'What does this print?',
      code: `loads = [10, 20]
loads = loads.append(30)
print(loads)`,
      options: ['[10, 20, 30]', 'None', '[30]'],
      answer: 1,
      predict: true,
      why: '`append` changes the list and returns `None`. The second line then stores that `None` under the name `loads`, so the list is lost. Answering `[30]` means thinking that `append` returns the new item in a list. Write `loads.append(30)` on its own line.',
      notes: 'Most of the room will choose the full list, which is what the author of this code wanted. Link it to Week 3: a function without a return statement gives None. Tell them to suspect this line whenever a list turns into None.',
    },
    {
      type: 'slide',
      title: 'Two names for one list',
      text: [
        '`b = a` does not copy a list. It gives the same list a second name.',
        'A change made through either name is seen through both. To get a separate list, write `b = a.copy()`.',
      ],
      code: `a = [1, 2]
b = a
c = a.copy()
b.append(3)
print(a)   # [1, 2, 3]
print(c)   # [1, 2]`,
      notes: 'Draw one row of boxes with two arrows, from a and from b, and a second row for c. Append 3 to the shared row. Compare with numbers: a line such as x = x + 1 moves an arrow, while append changes the boxes.',
    },
    {
      type: 'question',
      title: 'Planned and actual',
      prompt: 'A rover team stores planned stop distances in metres, then records the actual ones. What does this print?',
      code: `planned = [5, 10, 15]
actual = planned
actual[0] = 6
print(planned)`,
      options: ['[5, 10, 15]', '[5, 10, 15, 6]', '[6, 10, 15]'],
      answer: 2,
      predict: true,
      why: 'Both names refer to one list, so changing `actual[0]` changes `planned[0]` as well. Answering `[5, 10, 15]` means thinking that `=` makes a copy. Answering `[5, 10, 15, 6]` confuses replacing an item with `append`.',
      notes: 'Take a vote, ask neighbours to draw the arrows, then vote again before revealing. Ask how many lists this program creates. The answer is one, because only one pair of square brackets builds a list.',
    },
    {
      type: 'code',
      title: 'Find the bug: the lost raw data',
      prompt: 'The third pressure, 95.0, is a sensor fault. The program should repair it in `clean` and keep 95.0 in `raw`. Run it and check the first line of output.',
      code: `raw = [12.1, 11.8, 95.0, 12.3]   # kPa
clean = raw
clean[2] = 12.0
print(raw[2])
print(clean[2])`,
      output: '12.0\n12.0',
      tasks: [
        'Change one line so that the program prints 95.0 and then 12.0.',
        'Append 12.2 to `clean` only. Print both lengths. They should be 4 and 5.',
        'Write a function `repair(values)` that sets `values[2] = 12.0` and returns nothing. Call `repair(raw)` and print `raw`. Did the function change your list?',
      ],
      notes: 'There is no error message here, only a wrong result, and the original measurement is gone. The third task shows that a parameter is another name for the same list, so the function does change it. Ask when that would be useful and when it would be dangerous.',
    },
    {
      type: 'code',
      title: 'Put it together: find the weak cells',
      prompt: 'A battery pack has five cells. This program walks along the list and records the index of every cell below 3.4 V.',
      code: `cells = [3.9, 4.0, 3.1, 4.1, 3.3]   # V
low = []
i = 0
while i < len(cells):
    if cells[i] < 3.4:
        low.append(i)
    i = i + 1
print(low)`,
      output: '[2, 4]',
      tasks: [
        'Change the limit to 4.0 V. Predict the list before you run it.',
        'Return the limit to 3.4 V. Store the voltages of the weak cells instead of their indexes. It should print `[3.1, 3.3]`.',
        'The cells are in series, so their voltages add. Add up all five in the loop and print the total rounded to 1 decimal place. It should be 18.4.',
      ],
      notes: 'The first task gives [0, 2, 4], because 4.0 is not below 4.0. Ask why the condition is i < len(cells) and not <=. If students find the index bookkeeping tedious, agree with them: next week the for loop removes it.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        'A list keeps many values in order under one name',
        'Indexes run from 0 to `len(x) - 1`, and `x[-1]` is the last item',
        '`x[i] = value` replaces an item and `x.append(value)` adds one',
        'Do not write `x = x.append(value)`, because `append` returns `None`',
        '`b = a` shares one list. `b = a.copy()` makes a second one',
      ],
      text: ['Next lecture: take whole sections of a list at once, treat text as a sequence, and summarise data in one line.'],
      notes: 'Ask students to write one sentence explaining the difference between b = a and b = a.copy(), then compare with a neighbour. Take one question. Remind them that every example stays runnable on the course site.',
    },
  ],
};

const b = {
  id: 'w05b',
  title: 'Slices and summaries',
  summary: 'Take sections of lists and strings, search them with in, summarise data with built-in functions and store tables as lists of lists.',
  blocks: [
    {
      type: 'slide',
      title: 'Slices and summaries',
      text: [
        'Last lecture you worked with one item at a time. Engineers more often ask about a section of the data: the last hour, the first ten samples, the middle of a test.',
      ],
      points: [
        'Take a section of a list with a slice',
        'Index and slice a string',
        'Test whether a value is present with `in`',
        'Summarise data with `sum`, `min`, `max` and `sorted`',
        'Store a table as a list of lists',
      ],
      notes: 'Remind the class of the drawing with boxes and indexes. Today reuses it, so ask a student to tell you the index of the first and the last box before you go on.',
    },
    {
      type: 'question',
      title: 'From last lecture: the last item',
      prompt: 'What does this print?',
      code: `flow = [8, 6, 7]
flow.sort()
flow.append(5)
print(flow[-1])`,
      options: ['5', '8', '7'],
      answer: 0,
      predict: true,
      why: 'After `sort` the list is `[6, 7, 8]`. `append` then adds 5 at the end, so the last item is 5. Answering 8 means sorting again after the append. Answering 7 means missing both changes.',
      notes: 'Ask students to write the list after each line. The point is that sort acts once, at the moment it runs. It does not keep the list sorted afterwards.',
    },
    {
      type: 'slide',
      title: 'A slice takes a section',
      text: [
        '`x[start:stop]` gives a new list. The item at `start` is included and the item at `stop` is not.',
        'The number of items is `stop - start`, as long as both are inside the list.',
      ],
      code: `temps = [18, 19, 23, 26, 24, 20]
# index   0   1   2   3   4   5
print(temps[2:5])

# [23, 26, 24]`,
      notes: 'Draw the boxes and number the lines between them: 0 before the first box, 1 after it, and so on. A slice cuts at two of those lines and takes what lies between. That picture makes the excluded stop feel natural.',
    },
    {
      type: 'question',
      title: 'Where does the slice end?',
      prompt: 'Five water depths are stored in metres. What does this print?',
      code: `depth = [2, 4, 6, 8, 10]
print(depth[1:3])`,
      options: ['[4, 6, 8]', '[2, 4, 6]', '[4, 6]', '[2, 4]'],
      answer: 2,
      predict: true,
      why: 'Index 1 is 4 and index 2 is 6. Index 3 is the stop, so 8 is left out. `[4, 6, 8]` includes the stop. `[2, 4, 6]` and `[2, 4]` count from 1.',
      notes: 'Ask how many items there should be before asking which ones: 3 - 1 is 2. That check alone removes two options. Have students point to the two cutting lines in the drawing.',
    },
    {
      type: 'code',
      title: 'Cut out a section',
      prompt: 'Six temperatures were taken during a day. The first three are from the morning.',
      code: `temps = [18, 19, 23, 26, 24, 20]   # deg C
morning = temps[0:3]
print(morning)
print(len(morning))
print(temps)`,
      output: '[18, 19, 23]\n3\n[18, 19, 23, 26, 24, 20]',
      tasks: [
        'Add a slice called `afternoon` that prints `[26, 24, 20]`.',
        'Add `morning[0] = 0` before the first `print`. Does `temps` change?',
        'Predict `temps[3:3]` and `temps[4:99]`, then print both.',
      ],
      notes: 'The second task shows that a slice is a new list, so temps stays the same. In the third task the results are [] and [24, 20]. A slice that runs past the end does not raise an error, unlike a single index, and this can hide a mistake.',
    },
    {
      type: 'slide',
      title: 'Leave out an end, or take steps',
      text: ['If you leave out `start`, the slice begins at the first item. If you leave out `stop`, it runs to the end. A third number is the step.'],
      table: [
        ['Slice of `[18, 19, 23, 26, 24, 20]`', 'Meaning', 'Result'],
        ['`temps[:2]`', 'the first two', '`[18, 19]`'],
        ['`temps[2:]`', 'everything after the first two', '`[23, 26, 24, 20]`'],
        ['`temps[-2:]`', 'the last two', '`[24, 20]`'],
        ['`temps[::2]`', 'every second item', '`[18, 23, 24]`'],
      ],
      notes: 'Point out that temps[:2] and temps[2:] split the list with nothing lost and nothing repeated. That is a good reason for leaving out the stop. The form with -2 is the one they will use for the latest readings.',
    },
    {
      type: 'question',
      title: 'The latest readings',
      prompt: 'Air pressure in kPa is logged as a drone climbs. What does this print?',
      code: `pressure = [101, 99, 97, 96, 95]
print(pressure[-3:])`,
      options: ['[97]', '[97, 96, 95]', '[101, 99]'],
      answer: 1,
      predict: true,
      why: 'The slice starts at the third item from the end and runs to the end. `[97]` is only the starting item, as if there were no colon. `[101, 99]` is `pressure[:-3]`, everything before that point.',
      notes: 'Write pressure[-3], pressure[-3:] and pressure[:-3] on the board and ask what each gives. The colon is small and easy to miss, so read it aloud as "to the end".',
    },
    {
      type: 'slide',
      title: 'A string is a sequence too',
      text: [
        'A string is a sequence of characters. `len`, indexes and slices work on it in the same way.',
        'There is one difference. You cannot change a character inside a string. You build a new string instead.',
      ],
      table: [
        ['With `tag = "PUMP-07"`', 'Result'],
        ['`len(tag)`', '`7`'],
        ['`tag[0]`', '`"P"`'],
        ['`tag[:4]`', '`"PUMP"`'],
        ['`tag[-2:]`', '`"07"`'],
      ],
      notes: 'Write PUMP-07 in seven boxes and count the dash as a character. Equipment tags, file names and dates all have this kind of fixed layout, and slices take them apart.',
    },
    {
      type: 'question',
      title: 'Slice a tag',
      prompt: 'What does this print?',
      code: `tag = "TANK-12"
print(tag[-2:] + "3")`,
      options: ['15', '13', '123'],
      answer: 2,
      predict: true,
      why: '`tag[-2:]` is the string `"12"`, and `+` joins two strings, giving `123`. Answering 15 means treating the text as a number. Answering 13 means taking one character, as `tag[-2]` would.',
      notes: 'This brings back string joining from Week 2. Ask what you would have to write to get 15. The answer is int(tag[-2:]) + 3, without quotes around the 3.',
    },
    {
      type: 'code',
      title: 'Find the bug: change a label',
      prompt: 'This program should print the label with a capital V. Run it and read the message.',
      code: `label = "valve-A"
print(label[0])
label[0] = "V"
print(label)`,
      output: 'v',
      error: 'TypeError',
      tasks: [
        'Replace the third line with one that builds a new string from `"V"` and `label[1:]`. It should print `Valve-A`.',
        'Build a second label that ends in B instead of A. Use `label[:-1]`. It should print `Valve-B`.',
        'Print only the word `Valve` by slicing the last two characters off.',
      ],
      notes: 'The message says that a str object does not support item assignment. Contrast it with lists, where the same line is allowed. The name label may be given a new string; the old string itself never changes.',
    },
    {
      type: 'slide',
      title: 'Is it in there?',
      text: [
        '`in` asks whether a value is present and gives `True` or `False`. `not in` asks the opposite.',
        'In a list, `in` compares whole items. In a string, it looks for any matching part.',
      ],
      table: [
        ['Expression', 'Result'],
        ['`"E07" in ["E02", "E07"]`', '`True`'],
        ['`"E0" in ["E02", "E07"]`', '`False`'],
        ['`"E0" in "E07"`', '`True`'],
        ['`5 not in [1, 2, 3]`', '`True`'],
      ],
      notes: 'Cover the result column and ask the class to call each one. The second and third rows look alike and differ, so spend your time there. Without in, this test would need a while loop and an index.',
    },
    {
      type: 'code',
      title: 'Check a fault code',
      prompt: 'A motor controller reports a list of active fault codes.',
      code: `faults = ["E02", "E07", "E11"]
code = "E07"
if code in faults:
    print(f"{code} is active")
else:
    print(f"{code} is clear")`,
      output: 'E07 is active',
      tasks: [
        'Change `code` to `"E05"`. It should print `E05 is clear`.',
        'Predict what happens with `code = "E0"`, then run it.',
        'Replace the `if` and `else` with a test that appends `code` only when it is not in the list, then print `len(faults)`. You should get 4 for `"E05"` and 3 for `"E07"`.',
      ],
      notes: 'For the second task the result is E0 is clear, because no whole item equals E0. Listen for students who expect a partial match. The third task is a common way to keep a list free of repeats.',
    },
    {
      type: 'slide',
      title: 'Summarise a list in one line',
      text: [
        'Four built-in functions answer the most common questions about a list of numbers.',
        '`sorted(x)` returns a new list and leaves `x` as it was. `x.sort()` changes `x` itself.',
      ],
      table: [
        ['With `flow = [12, 9, 15]`', 'Result'],
        ['`sum(flow)`', '`36`'],
        ['`min(flow)`', '`9`'],
        ['`max(flow)`', '`15`'],
        ['`sorted(flow)`', '`[9, 12, 15]`'],
        ['`sum(flow) / len(flow)`', '`12.0`, the mean'],
      ],
      notes: 'Say that the mean must lie between min and max, which makes a quick check on any average. Contrast sorted and sort explicitly: one hands you a new list, the other changes yours and returns None.',
    },
    {
      type: 'question',
      title: 'Sorted or not?',
      prompt: 'Three lap times are stored in seconds. What does this print?',
      code: `times = [9, 4, 7]
ordered = sorted(times)
print(times[0] + ordered[0])`,
      options: ['13', '8', '18'],
      answer: 0,
      predict: true,
      why: '`times` keeps its order, so `times[0]` is 9. `ordered` is a new list, `[4, 7, 9]`, so `ordered[0]` is 4. The sum is 13. Answering 8 means thinking that `sorted` changed `times`. Answering 18 means thinking that nothing was sorted.',
      notes: 'Have students write both lists before they vote. Then ask what would change if line two were times.sort(). The original order often carries information, such as time, so losing it matters.',
    },
    {
      type: 'code',
      title: 'Summarise a flow test',
      prompt: 'Five flow readings in litres per minute. One of them looks wrong.',
      code: `flow = [12.0, 11.5, 12.5, 30.0, 12.0]   # L/min
print(min(flow))
print(max(flow))
print(sum(flow) / len(flow))`,
      output: '11.5\n30.0\n15.6',
      tasks: [
        'Print the range, which is the largest reading minus the smallest. It should be 18.5.',
        'Use `sorted` and a slice to leave out the largest reading, then print the mean of the rest. It should be 12.0.',
        'Print the middle value with `sorted(flow)[2]`. Then change 30.0 to 300.0. Which summary stays the same, the mean or the middle value?',
      ],
      notes: 'Ask whether 15.6 describes this pump. Four of the five readings are near 12, so it does not. The middle value stays at 12.0 whatever the faulty reading is, while the mean rises to 69.6.',
    },
    {
      type: 'slide',
      title: 'A table is a list of lists',
      text: [
        'An item of a list can be another list. Use one inner list for each row of the table.',
        'The first index chooses the row and the second chooses the column. Both start at 0.',
      ],
      code: `grid = [[3, 5, 4],
        [6, 8, 7]]
print(grid[1])      # [6, 8, 7]
print(grid[1][2])   # 7
print(len(grid))    # 2 rows`,
      notes: 'Read grid[1][2] in two steps: grid[1] is a whole row, and [2] then picks from that row. Circle the row first, then the item. The line break inside the brackets is only for layout.',
    },
    {
      type: 'question',
      title: 'Row, then column',
      prompt: 'Two sensors each took three readings. What does this print?',
      code: `grid = [[10, 20, 30], [40, 50, 60]]
print(grid[0][1])`,
      options: ['40', '20', '10'],
      answer: 1,
      predict: true,
      why: '`grid[0]` is the first row, `[10, 20, 30]`, and index 1 of that row is 20. Answering 40 means choosing the column before the row. Answering 10 means counting the column from 1.',
      notes: 'Ask students to write down grid[0] first and only then apply [1]. Those who chose 40 read the indexes as across, then down, as with x and y on a graph.',
    },
    {
      type: 'code',
      title: 'Work with a table of readings',
      prompt: 'Soil moisture in percent. Each row is one field and each column is one day.',
      code: `soil = [
    [31, 28, 35],
    [22, 19, 24],
    [40, 38, 41],
]
print(len(soil))
print(soil[0])
print(soil[0][2])`,
      output: '3\n[31, 28, 35]\n35',
      tasks: [
        'Print the 19 by using two indexes.',
        'Print the highest reading in the third field by using `max`. It should be 41.',
        'Print the mean of the second field, rounded to 1 decimal place. It should be 21.7.',
      ],
      notes: 'The second task works because soil[2] is an ordinary list, so every list function applies to it. Ask how they would average one day across all the fields. A single slice cannot do it, and the loops next week can.',
    },
    {
      type: 'code',
      title: 'Put it together: a trimmed mean',
      prompt: 'Five concrete samples were crushed. A trimmed mean leaves out the lowest and highest result before averaging. This function has a mistake. Is 18.6 MPa a believable answer?',
      code: `def trimmed_mean(values):
    """Mean without the lowest and highest value."""
    kept = sorted(values)[1:-1]
    return sum(kept) / len(values)

strength = [32, 30, 31, 12, 33]   # MPa
print(trimmed_mean(strength))`,
      output: '18.6',
      tasks: [
        'Test the function with `[10, 10, 10, 10, 10]`. What should it return, and what does it return?',
        'Find and fix the mistake. The concrete samples should give 31.0.',
        'Try `[32, 30]` with your fixed function. Then change the function to return the plain mean when there are fewer than three values. It should return 31.0.',
      ],
      notes: 'The kept values are 30, 31 and 32, so a mean of 18.6 lies outside them and must be wrong. The division uses len(values) instead of len(kept). In the third task nothing is left after trimming, so the fixed function first stops with a ZeroDivisionError.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        '`x[start:stop]` includes `start`, leaves out `stop` and gives a new list',
        '`x[:n]` is the first `n` items and `x[-n:]` is the last `n`',
        'Strings can be indexed and sliced but not changed',
        '`in` matches whole items in a list and any part of a string',
        '`sum(x) / len(x)` is the mean, and it must lie between `min(x)` and `max(x)`',
        '`table[row][column]` reads one value from a list of lists',
      ],
      text: ['Next lecture: the `for` loop, which visits every item of a list without an index to manage.'],
      notes: 'Ask the class for the slice that gives the last ten samples of a long log. The answer is x[-10:]. Close by recalling the while loop over battery cells and promise a shorter version next week.',
    },
  ],
};

export default { week: 5, topic: 'Lists and slicing', lectures: [a, b] };
