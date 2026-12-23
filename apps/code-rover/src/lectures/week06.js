// Week 6 · For loops and file I/O. See validate.js for the block format.
const a = {
  id: 'w06a',
  title: 'Repeat for every item',
  summary: 'Use for loops to visit every item, count with range, build totals, track positions with enumerate and work through a table.',
  blocks: [
    {
      type: 'slide',
      title: 'Repeat for every item',
      text: [
        'With `while` you had to start an index, test it and increase it. Most loops visit every item once, and Python has a shorter way to say that.',
      ],
      points: [
        'Visit every item of a list with `for`',
        'Produce a sequence of whole numbers with `range`',
        'Build a total or a count inside a loop',
        'Get the position and the item together with `enumerate`',
        'Work through a table with one loop inside another',
      ],
      notes: 'Put the battery cell program from last week on the board and circle the three lines that only manage i. Say that those lines disappear today. Reassure the class that the ideas of tracing and accumulating stay the same.',
    },
    {
      type: 'question',
      title: 'From last week: sum a slice',
      prompt: 'Four loads are stored in kN. What does this print?',
      code: `loads = [5, 10, 15, 20]
print(sum(loads[1:3]))`,
      options: ['45', '15', '25'],
      answer: 2,
      predict: true,
      why: 'The slice takes indexes 1 and 2, which are 10 and 15. The sum is 25. Answering 45 includes the item at the stop index. Answering 15 counts from 1 and adds 5 and 10.',
      notes: 'Give 30 seconds, then ask for the slice before the sum. If many chose 45, redraw the boxes with cutting lines. The same rule about the stop value returns today with range.',
    },
    {
      type: 'slide',
      title: 'The for loop',
      text: [
        'Read it as: for each value in the list, do the indented lines.',
        'Python puts the first item into the name `volts`, runs the block, then does the same with the next item. When no items are left, it continues after the loop.',
      ],
      code: `voltages = [12.1, 11.9, 12.4]
for volts in voltages:
    print(volts)
print("done")`,
      notes: 'Trace it with a column for volts: 12.1, 11.9, 12.4. Stress the colon and the indentation, which work as they do for while and if. The name volts is chosen by the programmer, so use a singular word for one item.',
    },
    {
      type: 'code',
      title: 'Your first for loop',
      prompt: 'Each mass is turned into an approximate weight, using 10 N for each kilogram.',
      code: `masses = [4, 7, 3]   # kg
for mass in masses:
    weight = mass * 10
    print(f"{mass} kg weighs about {weight} N")
print("finished")`,
      output: '4 kg weighs about 40 N\n7 kg weighs about 70 N\n3 kg weighs about 30 N\nfinished',
      tasks: [
        'Add a mass of 12 kg to the list. One new line should appear, and nothing else needs to change.',
        'Indent the last line so that it is inside the loop. How many times is `finished` printed now?',
        'Move it back out. Then add an `if` so that only masses above 3 kg are printed.',
      ],
      notes: 'The second task shows that indentation decides what is repeated: finished appears once for each mass. Walk around and look for a missing colon. In the third task the 3 kg line must disappear, because 3 is not above 3.',
    },
    {
      type: 'question',
      title: 'What is in the loop variable?',
      prompt: 'What does this print?',
      code: `depths = [5, 8, 6]
for d in depths:
    last = d
print(last)`,
      options: ['6', '2', '5'],
      answer: 0,
      predict: true,
      why: '`d` holds each item in turn: 5, then 8, then 6. Each pass replaces `last`, so the final value is 6. Answering 2 means thinking that `d` is the index. Answering 5 means thinking that the first value is kept.',
      notes: 'The key idea is that the loop variable is the item and not its position. Trace two columns, d and last. Students who learned another language may expect the index.',
    },
    {
      type: 'slide',
      title: 'Count with range',
      text: [
        '`range` produces whole numbers for a loop. As with a slice, the stop value is left out.',
        'Wrap it in `list(...)` when you want to see the numbers.',
      ],
      table: [
        ['You write', 'The loop gets', 'Meaning'],
        ['`range(4)`', '0, 1, 2, 3', 'four numbers, starting at 0'],
        ['`range(1, 5)`', '1, 2, 3, 4', 'from 1, stopping before 5'],
        ['`range(0, 20, 5)`', '0, 5, 10, 15', 'in steps of 5, stopping before 20'],
      ],
      notes: 'Compare it with the slice x[1:5]: the same start, stop and step, and the same excluded stop. Note that range(4) gives exactly the indexes of a list of four items. That is why it starts at 0.',
    },
    {
      type: 'question',
      title: 'Which numbers?',
      prompt: 'What does this print?',
      code: 'print(list(range(2, 8, 2)))',
      options: ['[2, 4, 6, 8]', '[2, 4, 6]', '[2, 3, 4, 5, 6, 7]'],
      answer: 1,
      predict: true,
      why: 'It starts at 2 and goes up in steps of 2. The next number would be 8, but the stop value is never included. The third option ignores the step.',
      notes: 'Ask what stop value would include 8. Both 9 and 10 work, which shows that the stop is a limit and does not have to be a number in the sequence.',
    },
    {
      type: 'code',
      title: 'A table of time and distance',
      prompt: 'A rover drives at a constant 3 m/s. The loop prints its distance at each second.',
      code: `speed = 3   # m/s
for t in range(5):
    distance = speed * t
    print(f"t = {t} s, distance = {distance} m")`,
      output: 't = 0 s, distance = 0 m\nt = 1 s, distance = 3 m\nt = 2 s, distance = 6 m\nt = 3 s, distance = 9 m\nt = 4 s, distance = 12 m',
      tasks: [
        'Make the table run up to and including 8 s. The last distance should be 24 m.',
        'Print only the times 2, 4, 6 and 8 s by changing the `range`.',
        'Predict the first and last times printed with `range(5, 0, -1)`, then run it.',
      ],
      notes: 'In the first task many will write range(8) and stop at 7 s. Let them discover it and correct it. In the third task the times run from 5 down to 1, because the stop value 0 is still left out.',
    },
    {
      type: 'slide',
      title: 'Build a result in a loop',
      text: ['The accumulator from Week 4 has three parts. Each one belongs in a particular place.'],
      code: `total = 0                  # 1. start, before the loop
for rain in [4, 0, 9]:
    total = total + rain   # 2. update, inside the loop
print(total)               # 3. use, after the loop

# 13`,
      notes: 'Trace total as 0, 4, 4, 13. Ask what would happen if part 1 or part 3 were in the wrong place, but do not answer yet. The next block shows one of these mistakes.',
    },
    {
      type: 'code',
      title: 'Find the bug: total rainfall',
      prompt: 'This program should print the total rain over four days. Add up the values by hand first, then run it.',
      code: `rain = [4, 0, 9, 5]   # mm per day
for day in rain:
    total = 0
    total = total + day
print(total)`,
      output: '5',
      tasks: [
        'Add an indented `print(total)` at the end of the loop body. What do you notice about the values?',
        'Remove that line and move one other line so that the program prints 18.',
        'Also count the days with no rain. The count should be 1.',
      ],
      notes: 'There is no error message, and 5 looks like a possible rainfall. Only the hand calculation shows that it is wrong. The extra print shows 4, 0, 9, 5, so the total is being reset on every pass.',
    },
    {
      type: 'question',
      title: 'Count or add?',
      prompt: 'Four engine bay temperatures are stored in degrees Celsius. What does this print?',
      code: `temps = [18, 31, 35, 22]
count = 0
for t in temps:
    if t > 30:
        count = count + 1
print(count)`,
      options: ['66', '4', '2'],
      answer: 2,
      predict: true,
      why: 'The count goes up by 1 each time a temperature is above 30, which happens for 31 and 35. Answering 66 adds the temperatures themselves. Answering 4 counts every pass and ignores the `if`.',
      notes: 'Ask what single change to the code would make 66 correct: add t instead of 1. This connects counting and adding as one pattern. Check that students see two levels of indentation.',
    },
    {
      type: 'slide',
      title: 'Position and item together',
      text: [
        'Sometimes you need to know where an item is as well as what it is. `enumerate` gives both on each pass.',
        'The loop then has two names. The first receives the index, starting at 0. The second receives the item.',
      ],
      code: `flows = [30, 45, 28]
for i, flow in enumerate(flows):
    print(f"pump {i}: {flow} L/min")

# pump 0: 30 L/min
# pump 1: 45 L/min
# pump 2: 28 L/min`,
      notes: 'Trace two columns, i and flow. The comma between the two names is required. Say that for i in range(len(flows)) also works, and that enumerate is easier to read when both values are needed.',
    },
    {
      type: 'code',
      title: 'Which bearing is hot?',
      prompt: 'An alarm is useful only if it says which bearing to inspect.',
      code: `bearings = [41, 67, 52, 71]   # deg C
for i, temp in enumerate(bearings):
    if temp > 60:
        print(f"bearing {i} is hot: {temp} C")`,
      output: 'bearing 1 is hot: 67 C\nbearing 3 is hot: 71 C',
      tasks: [
        'Lower the limit to 50. How many lines are printed?',
        'The labels on the machine start at 1. Change only the f-string so that it reports bearings 2 and 4 with the limit at 60.',
        'Find the index of the hottest bearing. Start with `best = 0` before the loop and replace it when `temp > bearings[best]`. Print `best` after the loop. It should be 3.',
      ],
      notes: 'The first task prints three lines. The third task is the "best so far" pattern, so trace best as 0, 1, 1, 3 on the board. Some will store the temperature instead of the index, so ask what the technician needs to know.',
    },
    {
      type: 'question',
      title: 'Does the list change?',
      prompt: 'What does this print?',
      code: `loads = [2, 3]
for load in loads:
    load = load * 10
print(loads)`,
      options: ['[20, 30]', '[2, 3]', '30'],
      answer: 1,
      predict: true,
      why: 'The line inside the loop gives the name `load` a new value. It does not touch the list. To change the list, assign to an index: `loads[i] = load * 10`, with `enumerate` giving `i`. The value 30 is what `load` holds at the end, but the program prints `loads`.',
      notes: 'Draw the arrow from load to an item, then move the arrow to a new value. The box in the list is unchanged. Link this to last week: only an index on the left of = replaces an item.',
    },
    {
      type: 'code',
      title: 'Find the bug: one step too far',
      prompt: 'The position of a rover was measured once per second. This program should print how far it moved between each pair of readings.',
      code: `position = [0, 2, 5, 9]   # m
for i in range(len(position)):
    step = position[i + 1] - position[i]
    print(f"from reading {i}: moved {step} m")`,
      output: 'from reading 0: moved 2 m\nfrom reading 1: moved 3 m\nfrom reading 2: moved 4 m',
      error: 'IndexError',
      tasks: [
        'Work out the value of `i` when it fails, then change the `range` so that the same three lines print without an error.',
        'Collect the steps in a list and print it after the loop. It should be `[2, 3, 4]`.',
        'Print the largest step by using one built-in function. It should be 4.',
      ],
      notes: 'Ask how many gaps there are between four fence posts. Four readings have three steps between them, so the loop needs len(position) - 1 passes. The correct lines printed first can mislead students into thinking that the calculation is wrong.',
    },
    {
      type: 'slide',
      title: 'A loop inside a loop',
      text: [
        'For each pass of the outer loop, the inner loop runs from start to finish.',
        'This suits a table: the outer loop chooses a row and the inner loop moves across it.',
      ],
      code: `for row in range(2):
    for col in range(3):
        print(f"row {row}, col {col}")

# row 0, col 0
# row 0, col 1
# row 0, col 2
# row 1, col 0
# row 1, col 1
# row 1, col 2`,
      notes: 'Read the output aloud and point out that col changes fastest. A clock is a helpful comparison: the minutes run through a full cycle for every hour. Point at the two levels of indentation.',
    },
    {
      type: 'question',
      title: 'How many passes?',
      prompt: 'A building has 3 floors with 4 smoke sensors on each floor. What does this print?',
      code: `count = 0
for floor in range(3):
    for sensor in range(4):
        count = count + 1
print(count)`,
      options: ['12', '7', '4'],
      answer: 0,
      predict: true,
      why: 'The inner loop makes 4 passes for each of the 3 floors, so the count goes up 3 × 4 = 12 times. Answering 7 adds the two loops instead of multiplying. Answering 4 means thinking that the count starts again on each floor.',
      notes: 'Ask for the value of count after the first floor, then after the second: 4, then 8. Then ask where count = 0 would have to be for the answer to be 4.',
    },
    {
      type: 'code',
      title: 'Add up a table',
      prompt: 'A floor slab is divided into squares. Each number is the load on one square in kN.',
      code: `slab = [
    [3, 5, 4],
    [6, 8, 7],
]
total = 0
for row in slab:
    for load in row:
        total = total + load
print(total)`,
      output: '33',
      tasks: [
        'Add a third row, `[2, 2, 2]`. The total should be 39.',
        'Inside the outer loop, also print `sum(row)`. You should see 12, 21 and 6 before the total.',
        'Use `enumerate` in both loops to print the row and column of every load above 6 kN. You should find row 1, column 1 and row 1, column 2.',
      ],
      notes: 'Here the loop variable row is itself a list, which is why it can be looped over. For the third task, write the outer line on the board if needed: for r, row in enumerate(slab). Allow about four minutes.',
    },
    {
      type: 'code',
      title: 'Put it together: pump energy',
      prompt: 'Each inner list is one pump run: power in kW, then time in hours. Energy is power multiplied by time.',
      code: `runs = [[2.0, 3], [1.5, 6], [0.5, 10]]   # kW, h
energy = 0
for run in runs:
    energy = energy + run[0] * run[1]
print(f"Energy: {energy} kWh")`,
      output: 'Energy: 20.0 kWh',
      tasks: [
        'Add a run of 2.5 kW for 2 hours. The energy should become 25.0 kWh.',
        'Remove that run again. Electricity costs $0.30 for each kWh. Print the cost rounded to 2 decimal places. It should be 6.0.',
        'Print the index and the energy of the run that used the most energy. It should be run 1 with 9.0 kWh.',
      ],
      notes: 'Check the units with the class before running: kW times h is kWh, so adding the products makes sense. The third task combines enumerate with the best-so-far pattern. Ask early finishers why the highest power is not the highest energy.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        '`for item in x:` runs the block once for each item',
        '`range(start, stop, step)` leaves out the stop value',
        'Start a total before the loop, update it inside, and use it after',
        '`enumerate(x)` gives the index and the item together',
        'Changing the loop variable does not change the list',
        'Use `for` when you know what to visit, and `while` when you wait for a condition',
      ],
      text: ['Next lecture: read measurements from a file, turn the text into numbers and save your results.'],
      notes: 'Ask for one example of each kind of loop. Averaging a day of readings suits for, and draining a tank until it is empty suits while. Remind students that the examples stay available for revision.',
    },
  ],
};

const b = {
  id: 'w06b',
  title: 'Data in and out of files',
  summary: 'Write and read text files, clean each line, split it into fields and turn the text into numbers you can calculate with.',
  blocks: [
    {
      type: 'slide',
      title: 'Data in and out of files',
      text: [
        'When a program ends, its names and lists are gone. A file keeps the data, and lets one program pass results to another.',
        'Data loggers, test machines and weather stations all produce text files.',
      ],
      points: [
        'Write text to a file and read it back',
        'Process a file line by line',
        'Clean a line with `strip` and separate it with `split`',
        'Turn text into numbers before you calculate',
      ],
      notes: 'Ask who has opened a data file from a laboratory or a phone app. Explain that each example today first writes its own small file, so that it can run on any device. In practice the file would come from an instrument.',
    },
    {
      type: 'question',
      title: 'From last lecture: range and a total',
      prompt: 'What does this print?',
      code: `total = 0
for i in range(1, 4):
    total = total + i
print(total)`,
      options: ['10', '6', '3'],
      answer: 1,
      predict: true,
      why: 'The loop gets 1, 2 and 3, so the total is 6. Answering 10 includes the stop value 4. Answering 3 keeps only the last number instead of adding.',
      notes: 'Take a quick vote, then trace i and total. Loops over files use this same accumulator, so be sure that everyone is comfortable before you go on.',
    },
    {
      type: 'slide',
      title: 'Open a file and use it',
      text: [
        '`open` connects your program to a file. `"w"` means write. `with` closes the file for you when the indented block ends.',
        '`\\n` inside a string is the newline character. It ends a line. `write` does not add it for you.',
      ],
      code: `with open("log.txt", "w") as file:
    file.write("pump on\\n")

with open("log.txt") as file:
    print(file.read())`,
      notes: 'Read the first line aloud: with this file open for writing, call it file. Without a mode, open reads. Say that \\n is typed as two characters but is stored as one.',
    },
    {
      type: 'code',
      title: 'Write a file, then read it',
      prompt: 'The first block creates the file. The second block opens it again and reads all of its text into one string.',
      code: `with open("notes.txt", "w") as file:
    file.write("Pump started\\n")
    file.write("Pressure steady\\n")

with open("notes.txt") as file:
    text = file.read()
print(text)`,
      output: 'Pump started\nPressure steady',
      tasks: [
        'Write a third line, `Pump stopped`, to the file. Three lines should be printed.',
        'Remove the `\\n` from the first `write`. What happens to the first two messages?',
        'Put it back. Change the file name in the second `open` to `"missing.txt"`. Which error do you get?',
      ],
      notes: 'The file is stored in the browser, not on the student\'s device. The error in the third task is FileNotFoundError. Tell students that it nearly always means a spelling mistake in the name or a file in a different folder.',
    },
    {
      type: 'question',
      title: 'Two writes',
      prompt: 'Two voltages are written to a file. What does this print?',
      code: `with open("volts.txt", "w") as file:
    file.write("12.5")
    file.write("13.1")
with open("volts.txt") as file:
    print(file.read())`,
      options: ['12.513.1', '12.5 13.1', '13.1'],
      answer: 0,
      predict: true,
      why: '`write` puts down exactly the characters you give it, with no space and no new line. The two values run together. Answering `13.1` means thinking that the second `write` replaces the first, but the file is still open and the text continues.',
      notes: 'Contrast write with print, which ends its line for you. Ask whether the original two numbers could be recovered from this file. They could not be recovered reliably, so a missing newline destroys data.',
    },
    {
      type: 'slide',
      title: 'Three ways to open a file',
      text: ['The second argument of `open` is the mode. Choose it with care, because `"w"` empties an existing file at the moment you open it.'],
      table: [
        ['Mode', 'Use it to', 'If the file exists', 'If it does not'],
        ['`"r"`', 'read (the default)', 'reads it', 'FileNotFoundError'],
        ['`"w"`', 'write', 'deletes the old contents', 'creates it'],
        ['`"a"`', 'append', 'adds to the end', 'creates it'],
      ],
      notes: 'Say clearly that opening the raw data file with "w" loses the measurements, with no warning and no undo. Good practice is to write results to a new file name and never to the raw file.',
    },
    {
      type: 'question',
      title: 'Open twice',
      prompt: 'A program records the state of a valve. What does this print?',
      code: `with open("state.txt", "w") as file:
    file.write("open")
with open("state.txt", "w") as file:
    file.write("shut")
with open("state.txt") as file:
    print(file.read())`,
      options: ['openshut', 'open', 'shut'],
      answer: 2,
      predict: true,
      why: 'The second `open` uses mode `"w"`, so it empties the file before writing `shut`. Answering `openshut` describes mode `"a"`, or two writes inside one `with` block. Answering `open` means thinking that the first text is protected.',
      notes: 'Compare it with the previous question, where one open had two writes. The emptying happens when the file is opened and not at each write. Ask for the one-letter change that gives openshut.',
    },
    {
      type: 'slide',
      title: 'Read one line at a time',
      text: [
        'A `for` loop over an open file gives you one line on each pass. Each line is a string.',
        'The string still has its newline character at the end.',
      ],
      code: `with open("log.txt") as file:
    for line in file:
        print(line)`,
      notes: 'This is the for loop from last lecture with a file where the list used to be. Ask the class to predict what happens when print adds its own newline to a line that already has one. The next block shows it.',
    },
    {
      type: 'code',
      title: 'Loop over the lines',
      prompt: 'Run this and look at the gaps in the output. Where do the empty lines come from?',
      code: `with open("events.txt", "w") as file:
    file.write("valve open\\nflow high\\nvalve shut\\n")

with open("events.txt") as file:
    for line in file:
        print(line)`,
      output: 'valve open\n\nflow high\n\nvalve shut',
      tasks: [
        'Print `len(line)` as well. The text `valve open` has 10 characters. What does Python report, and why?',
        'Count the lines and print the count after the loop. It should be 3.',
        'Print only the lines that contain `valve`, using `in`. There are two.',
      ],
      notes: 'Each line brings one newline and print adds another. In the first task the length is 11, because the newline counts as a character. That evidence prepares the next slide.',
    },
    {
      type: 'slide',
      title: 'Clean a line with strip',
      text: [
        '`strip()` returns a new string without the spaces and newlines at both ends. Characters in the middle are kept.',
        'It does not change the original string, so store or use the result.',
      ],
      table: [
        ['String', 'After `.strip()`'],
        ['`"48.2\\n"`', '`"48.2"`'],
        ['`"  48.2 \\n"`', '`"48.2"`'],
        ['`" flow high\\n"`', '`"flow high"`'],
        ['`"\\n"`', '`""`, an empty string'],
      ],
      notes: 'Remind students that strings cannot be changed, so writing line.strip() alone on a line has no effect. They need line = line.strip() or to use the result directly. Point at the last row, because blank lines return later today.',
    },
    {
      type: 'question',
      title: 'What is left?',
      prompt: 'The string has a space on each side of 48 and a newline at the end. What does this print?',
      code: `raw = " 48 \\n"
clean = raw.strip()
print(len(clean))`,
      options: ['5', '4', '2'],
      answer: 2,
      predict: true,
      why: 'Only the two characters 4 and 8 remain. Answering 5 is the length of `raw`, where `\\n` counts as one character. Answering 4 means removing only the newline.',
      notes: 'Draw the five boxes: space, 4, 8, space, newline. Cross out from each end until you meet a visible character. Ask what type clean has: it is still a string and not the number 48.',
    },
    {
      type: 'slide',
      title: 'A file contains text, not numbers',
      text: [
        'Everything you read from a file is a string, even when it looks like a number. Convert it with `float` or `int` before you calculate.',
      ],
      table: [
        ['Expression', 'Result'],
        ['`"48.2" + "1.0"`', '`"48.21.0"`'],
        ['`float("48.2") + 1.0`', '`49.2`'],
        ['`int("300") * 2`', '`600`'],
        ['`float("high")`', 'ValueError'],
      ],
      notes: 'This is the same conversion they used with input() in Week 2. Use float for measurements, because int("48.2") also raises a ValueError. Ask what "300" * 2 would give without the conversion: "300300".',
    },
    {
      type: 'code',
      title: 'Find the bug: add up the voltages',
      prompt: 'This program should print the sum of three battery voltages. Run it and read the message.',
      code: `with open("cells.txt", "w") as file:
    file.write("12.5\\n11.0\\n12.0\\n")

total = 0
with open("cells.txt") as file:
    for line in file:
        total = total + line.strip()
print(total)`,
      output: '',
      error: 'TypeError',
      tasks: [
        'Convert each line to a number so that the program prints 35.5.',
        'Count the lines as well, and print the mean rounded to 2 decimal places. It should be 11.83.',
        'Store the numbers in a list called `volts`, then print the largest. It should be 12.5.',
      ],
      notes: 'The message names int and str: total is a number and the line is text. Accept both float(line.strip()) and float(line), since float ignores the spaces and the newline. Collecting the numbers in a list first is often the better design, because the file is then read only once.',
    },
    {
      type: 'slide',
      title: 'Separate the fields with split',
      text: [
        'Many data files hold several values on each line, separated by commas. `split(",")` cuts a string at every comma and returns a list of strings.',
        'Methods can be chained. Python works from left to right: strip first, then split.',
      ],
      code: `line = "T1,21.5\\n"
parts = line.strip().split(",")
print(parts)

# ['T1', '21.5']`,
      notes: 'The commas disappear and the pieces become items of a list. Both pieces are still strings, as the quotes show. Mention that split() with empty brackets cuts at spaces, which suits files without commas.',
    },
    {
      type: 'question',
      title: 'Pick a field',
      prompt: 'One line of a pressure log has a sensor name, a value and a unit. What does this print?',
      code: `parts = "P3,48.2,bar".split(",")
print(parts[1])`,
      options: ['P3', '48.2', '3'],
      answer: 1,
      predict: true,
      why: '`parts` is the list `["P3", "48.2", "bar"]`, and index 1 is its second item. Answering `P3` counts from 1. Answering `3` takes the second character of the string, as if it had not been split.',
      notes: 'Ask students to write out the whole list before they choose. Then ask for the type of parts[1]. It prints like a number but is a string, so it needs float before any calculation.',
    },
    {
      type: 'code',
      title: 'Read a file of records',
      prompt: 'Each line holds a sensor name and a temperature. Follow one line through strip, split and float.',
      code: `with open("temps.csv", "w") as file:
    file.write("T1,21.5\\nT2,38.0\\nT3,24.5\\n")

with open("temps.csv") as file:
    for line in file:
        parts = line.strip().split(",")
        name = parts[0]
        temp = float(parts[1])
        print(f"{name}: {temp} C")`,
      output: 'T1: 21.5 C\nT2: 38.0 C\nT3: 24.5 C',
      tasks: [
        'Add a sensor T4 with a reading of 19.0 to the text that is written. A fourth line should be printed.',
        'Print only the sensors above 30 C. Only T2 should remain.',
        'Collect the temperatures in a list and print their mean for the four sensors. It should be 25.75.',
      ],
      notes: 'Write the first line of the file on the board and transform it step by step: the raw string, the stripped string, the list, then the name and the number. This loop is the most reusable piece of code in the lecture.',
    },
    {
      type: 'code',
      title: 'Find the bug: the header line',
      prompt: 'The first line of many data files names the column. This program should print the sum of three depths.',
      code: `with open("depth.txt", "w") as file:
    file.write("depth_m\\n1.5\\n2.5\\n2.0\\n")

total = 0
with open("depth.txt") as file:
    for line in file:
        total = total + float(line.strip())
print(total)`,
      output: '',
      error: 'ValueError',
      tasks: [
        'Read the message. Which text could Python not convert?',
        'Use `for i, line in enumerate(file):` and convert a line only when `i > 0`. It should print 6.0.',
        'Print the mean depth instead. It should be 2.0.',
      ],
      notes: 'The message quotes the exact text that failed, which is the fastest clue in any data problem. Do not let students delete the header from the file, because it records the quantity and its unit. In the third task, watch for people who divide by 4.',
    },
    {
      type: 'question',
      title: 'A blank line in the log',
      prompt: 'A program runs `float(line.strip())` on every line of a log. The log has a blank line at the end, and the program stops with a ValueError. Which change fixes it?',
      options: [
        'Convert only when `line.strip() != ""`',
        'Use `int` instead of `float`',
        'Remove `.strip()` so that the line is not empty',
      ],
      answer: 0,
      why: 'A blank line becomes an empty string, and an empty string is not a number. The test skips it. `int` fails on an empty string too. Without `strip` the text is a newline, which `float` still cannot convert.',
      notes: 'Let pairs discuss for a minute, then ask one pair to explain why the other two options fail. Real files often end with blank lines, so this test belongs in most programs that read data.',
    },
    {
      type: 'code',
      title: 'Put it together: a beam test',
      prompt: 'A beam was loaded in steps and its bend was measured. The program counts the loads that bend it by more than 4.0 mm.',
      code: `with open("beam.csv", "w") as file:
    file.write("load_N,bend_mm\\n")
    file.write("100,2.0\\n200,4.1\\n300,9.5\\n")

count = 0
with open("beam.csv") as file:
    for i, line in enumerate(file):
        if i > 0:
            parts = line.strip().split(",")
            if float(parts[1]) > 4.0:
                count = count + 1
print(f"{count} loads bend the beam too far")`,
      output: '2 loads bend the beam too far',
      tasks: [
        'Change the limit to 5.0 mm. The count should be 1.',
        'For each load, print the stiffness in N/mm, which is load divided by bend, rounded to 1 decimal place. You should get 50.0, 48.8 and 31.6.',
        'Go back to 4.0 mm. Collect the loads that are over the limit in a list. After the loop, write them to `report.txt`, one on each line, then read the file and print it. It should show 200 and 300.',
      ],
      notes: 'Ask what the falling stiffness suggests: the beam is no longer behaving as it did at first and may be yielding. For the third task, remind students that write needs a string and a newline. Opening report.txt with "w" inside the loop would keep only the last load.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        '`with open(name, mode) as file:` opens a file and closes it for you',
        'Mode `"w"` empties an existing file, so never use it on raw data',
        '`write` adds nothing: put `\\n` at the end of each line yourself',
        'For each line: strip, split, convert, then calculate',
        'Everything read from a file is a string until you convert it',
        'Expect header lines and blank lines',
      ],
      text: ['Next lecture: dictionaries, which look up a value by its name instead of its position.'],
      notes: 'Ask students to list the steps from a line of text to a number, in order, without looking. Close by recalling parts[0] and parts[1]: next week a sensor name will lead straight to its reading.',
    },
  ],
};

export default { week: 6, topic: 'For loops and file I/O', lectures: [a, b] };
