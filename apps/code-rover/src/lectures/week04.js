// Week 4 · If and while. See validate.js for the block format.
const a = {
  id: 'w04a',
  title: 'Programs that decide',
  summary: 'Compare values, choose between actions with if, elif and else, and check what happens exactly at a limit.',
  blocks: [
    {
      type: 'slide',
      title: 'Programs that decide',
      text: [
        'Until now every line of your program ran every time. A real controller must choose: open the valve or keep it closed, drive or stop.',
        'Today you will write programs that test a condition and act on the answer.',
      ],
      points: [
        'Compare values and get `True` or `False`',
        'Choose between actions with `if`, `elif` and `else`',
        'Combine conditions with `and`, `or` and `not`',
        'Check what your program does exactly at a limit',
      ],
      notes: 'Ask for two examples of automatic decisions, such as a thermostat or a lift door. For each one, ask what is measured and what the limit is. Every example today has the same parts: a measurement, a limit and an action.',
    },
    {
      type: 'question',
      title: 'From last week: a call inside a call',
      prompt: 'What does this print?',
      code: `def net(total, loss):
    return total - loss

print(net(10, net(6, 2)))`,
      options: ['6', '2', '8'],
      answer: 0,
      predict: true,
      why: 'The inner call runs first: `net(6, 2)` is 4. Then `net(10, 4)` is 6. Choosing 2 subtracts from left to right: 10 − 6 − 2. Choosing 8 uses only 10 and 2.',
      notes: 'Allow 30 seconds. Replace the inner call with 4 on the board and rewrite the line. This is a quick check that students can follow returned values before they add decisions.',
    },
    {
      type: 'slide',
      title: 'Comparisons are True or False',
      table: [
        ['You write', 'It asks', 'When `x` is 5'],
        ['`x == 5`', 'Is it equal to 5?', 'True'],
        ['`x != 5`', 'Is it different from 5?', 'False'],
        ['`x < 5`', 'Is it less than 5?', 'False'],
        ['`x <= 5`', 'Is it less than or equal to 5?', 'True'],
        ['`x > 5`', 'Is it greater than 5?', 'False'],
        ['`x >= 5`', 'Is it greater than or equal to 5?', 'True'],
      ],
      text: ['One `=` stores a value. Two `==` ask a question.'],
      notes: 'Read x = 5 as "x becomes 5" and x == 5 as "is x equal to 5?". The results are the bool values from Week 2. Cover the last column and ask the class to answer row by row.',
    },
    {
      type: 'code',
      title: 'Ask Python a question',
      prompt: 'A motor must stay below 90 degrees Celsius. Predict all three lines, then run the cell.',
      code: `temperature = 85
limit = 90
print(temperature > limit)
print(temperature == limit)
print(temperature != limit)`,
      output: 'False\nFalse\nTrue',
      tasks: [
        'Change the temperature to 90. Which two lines change?',
        'With the temperature at 90, add a comparison that uses `>=`. It should print True.',
        'Print `0.1 + 0.2 == 0.3`, then `round(0.1 + 0.2, 2) == 0.3`. Why are the answers different?',
      ],
      notes: 'At 90 the second line becomes True and the third becomes False. The last task returns to the float surprise from Week 1. The rule to state is: do not use == on calculated floats; round them first or use a limit.',
    },
    {
      type: 'slide',
      title: 'Run a line only when it is needed',
      text: [
        'An `if` statement tests a condition. If it is True, the indented lines run. If it is False, Python skips them.',
        'The first line that is not indented runs in both cases.',
      ],
      code: `if temperature > 90:
    print('too hot')
    print('motor off')
print('check finished')`,
      notes: 'Draw a flow chart: a diamond with the condition, one arrow through the two indented lines and one arrow past them. Both arrows meet at the last print. Students already know the colon and the four spaces from def.',
    },
    {
      type: 'question',
      title: 'Which lines run?',
      prompt: 'A pressure sensor reads 3 bar. What does this print?',
      code: `pressure = 3
if pressure > 5:
    print('valve open')
print('check done')`,
      options: ['valve open', 'check done', 'Nothing is printed'],
      answer: 1,
      predict: true,
      why: '3 > 5 is False, so the indented line is skipped. The last line is not indented, so it does not belong to the `if` and always runs. Expecting no output treats the last line as part of the `if`.',
      notes: 'Ask which lines belong to the if, and have students answer by looking only at the indentation. Then indent the last line on the projector and run it again: now nothing appears.',
    },
    {
      type: 'code',
      title: 'Choose one of two actions',
      prompt: '`else` gives the action for every case in which the condition is False. Exactly one of the two messages appears.',
      code: `voltage = 11.2
if voltage < 11.5:
    print('battery low')
else:
    print('battery ok')
print('test finished')`,
      output: 'battery low\ntest finished',
      tasks: [
        'Change the voltage so that the program prints `battery ok`.',
        'Set the voltage to exactly 11.5. Predict the message before you run it.',
        'Replace `<` with a single `=` and run it. Read the message. What does Python suggest?',
      ],
      notes: 'At 11.5 the condition is False, so the message is battery ok. Ask whether that is what an engineer wants; the answer depends on the specification. The third task gives a SyntaxError that suggests ==, a mistake that everybody makes.',
    },
    {
      type: 'slide',
      title: 'More than two cases',
      text: [
        '`elif` means "otherwise, if". Python tests the conditions from the top and runs the first branch that is True. It then skips all the others.',
      ],
      code: `if wind > 20:
    print('stop the crane')
elif wind > 10:
    print('light loads only')
else:
    print('normal work')`,
      table: [
        ['`wind` in m/s', 'Branch that runs'],
        ['25', '`stop the crane`'],
        ['15', '`light loads only`'],
        ['5', '`normal work`'],
      ],
      notes: 'For 25 m/s, point out that wind > 10 is also True, but Python never tests it. Emphasise the word "first". An else has no condition, because it takes everything that is left.',
    },
    {
      type: 'question',
      title: 'First true branch',
      prompt: 'A bearing is at 95 degrees Celsius. What does this print?',
      code: `temp = 95
if temp > 50:
    print('warm')
elif temp > 90:
    print('danger')
else:
    print('normal')`,
      options: ['danger', 'warm, then danger', 'warm'],
      answer: 2,
      predict: true,
      why: '95 > 50 is True, so the first branch runs and Python skips the rest. The danger branch can never run, because every value above 90 is also above 50. Choosing danger looks for the best match. Choosing both treats `elif` as a separate `if`.',
      notes: 'Allow a full minute. Ask whether any temperature can print danger, and let students try some values. The program has no error message, yet the alarm can never sound.',
    },
    {
      type: 'code',
      title: 'Find the mistake: a silent overload',
      prompt: 'Loads are in percent of the rated load. The last result should be `overload`. Run it and find out why it is not.',
      code: `def status(load):
    """Return a status word for a load in percent."""
    if load > 80:
        return 'high'
    elif load > 100:
        return 'overload'
    else:
        return 'safe'

print(status(50), status(90), status(120))`,
      output: 'safe high high',
      tasks: [
        'Change the order of the tests so that the program prints `safe high overload`.',
        'Add a branch that returns `idle` when the load is 0. Check it with `status(0)`.',
        'The safety rule says that a load of exactly 100 is already an overload. Change one operator and check `status(100)`.',
      ],
      notes: 'Students should connect this with the last question: test the most extreme case first. The idle branch works in any position before else, because 0 is not above 80. The third task changes > to >= and leads into the next slide.',
    },
    {
      type: 'slide',
      title: 'Check the boundary',
      text: [
        'Most mistakes in decisions happen exactly at the limit. Read the rule in words, choose the operator, then test the limit itself.',
      ],
      table: [
        ['Rule in words', 'Condition', 'At exactly 100'],
        ['more than 100', '`load > 100`', 'False'],
        ['at least 100', '`load >= 100`', 'True'],
        ['less than 100, or below 100', '`load < 100`', 'False'],
        ['at most 100, or up to and including 100', '`load <= 100`', 'True'],
      ],
      notes: 'Go through the phrases slowly, because "at least" and "at most" are difficult for many students whose first language is not English. Ask for the phrase used on a lift sign: maximum load 1000 kg means that 1000 kg is allowed.',
    },
    {
      type: 'question',
      title: 'Exactly at the limit',
      prompt: 'A diver is at a depth of exactly 10 m. What does this print?',
      code: `depth = 10
if depth < 10:
    print('shallow')
elif depth < 20:
    print('working depth')
else:
    print('deep')`,
      options: ['shallow', 'working depth', 'deep'],
      answer: 1,
      predict: true,
      why: '10 < 10 is False, so Python moves on. 10 < 20 is True, so the second branch runs. Choosing shallow reads `<` as "up to and including". You would need `<=` for that. The `else` branch, deep, starts at 20.',
      notes: 'Draw a number line with 10 and 20 marked. Use an open circle where the value is excluded and a filled circle where it is included. Ask what 20 prints: deep.',
    },
    {
      type: 'slide',
      title: 'Combine conditions',
      table: [
        ['You write', 'True when', 'Example'],
        ['`A and B`', 'both are True', '`level > 20 and level < 80`'],
        ['`A or B`', 'at least one is True', '`level < 20 or level > 80`'],
        ['`not A`', 'A is False', '`not door_open`'],
      ],
      text: [
        'Write a complete comparison on each side. `mode == \'drive\' or \'climb\'` does not test `mode` twice: it counts as True for every mode. Write `mode == \'drive\' or mode == \'climb\'`.',
      ],
      notes: 'In everyday English "or" often means one but not both. In Python, or is also True when both sides are True. The mistake in the last paragraph gives no error message: the condition always counts as True, whatever the mode is.',
    },
    {
      type: 'question',
      title: 'Hot, but is the fan on?',
      prompt: 'What does this print?',
      code: `temp = 70
fan_on = False
if temp > 60 and fan_on:
    print('cooling')
elif temp > 60:
    print('start fan')
else:
    print('idle')`,
      options: ['cooling', 'idle', 'start fan'],
      answer: 2,
      predict: true,
      why: '`temp > 60` is True but `fan_on` is False, so the `and` condition is False. Python then tests `temp > 60` alone, which is True. Choosing cooling treats `and` as `or`. Choosing idle assumes that one False ends the whole chain.',
      notes: 'Write True and False under each part of the first condition, then combine them. Point out that fan_on is already a bool, so it does not need == True.',
    },
    {
      type: 'code',
      title: 'Find the mistake: is it safe to drive?',
      prompt: 'The rover may drive only if the battery is above 20% and the tilt is below 30 degrees. It now stands at 35 degrees. Run the cell.',
      code: `battery = 60   # percent
tilt = 35      # degrees

if battery > 20 or tilt < 30:
    print('safe to drive')
else:
    print('stop')`,
      output: 'safe to drive',
      tasks: [
        'Change one word so that the program prints `stop`.',
        'Set the tilt to 10. Check that a battery of 60 prints `safe to drive` and a battery of 15 prints `stop`.',
        'A negative tilt means that the sensor has failed. Extend the condition so that a tilt of -5 prints `stop` and a tilt of 0 still prints `safe to drive`. Use a battery of 60.',
      ],
      notes: 'Ask the class to read the rule aloud and listen for the word "and". The third task needs tilt >= 0 as another part of the condition. If somebody writes 0 <= tilt < 30, confirm that Python accepts it.',
    },
    {
      type: 'question',
      title: 'Choose the test values',
      prompt: 'An alarm must sound when the depth is at least 10 m. You may test three depths, in whole metres. Which set best checks the limit?',
      options: ['9, 10 and 11', '0, 50 and 100', '10, 20 and 30'],
      answer: 0,
      why: 'The values just below, at and just above the limit expose the common mistakes. With 0, 50 and 100, both `>` and `>=` pass. With 10, 20 and 30 the alarm should sound every time, so you never check that it stays silent.',
      notes: 'Ask which wrong operator each set would miss. The set 10, 20 and 30 would even pass a program that always sounds the alarm. State the rule: for every limit, test below it, at it and above it.',
    },
    {
      type: 'code',
      title: 'Put it together',
      prompt: 'This controller chooses a pump speed from the tank level in percent and the pressure in kPa. High pressure must always stop the pump.',
      code: `def pump(level, pressure):
    """Return a command. Level in %, pressure in kPa."""
    if pressure > 300:
        return 'stop'
    elif level < 20:
        return 'fast'
    elif level < 80:
        return 'slow'
    else:
        return 'off'

print(pump(10, 200), pump(50, 200), pump(90, 200))`,
      output: 'fast slow off',
      tasks: [
        'Predict the command at the limits, then check: levels 20 and 80 at 200 kPa. You should get `slow` and `off`.',
        'Check that `pump(10, 350)` gives `stop`. Then move the pressure test below the level tests. What does the same call give now?',
        'Put the pressure test back first. After it, return `check sensor` if the level is below 0 or above 100. Test with levels -5 and 120.',
      ],
      notes: 'In the second task the call returns fast, which would raise the pressure further. Ask what this says about order: put the safety test first. In the third task, students need or, not and, because no level can be below 0 and above 100 at once.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        '`=` stores a value and `==` compares two values',
        'Python runs the first True branch of an `if`, `elif`, `else` chain and skips the rest',
        'Put the most extreme or most dangerous case first',
        '`and` needs both conditions. `or` needs at least one',
        'Test every limit just below it, at it and just above it',
      ],
      text: ['Next lecture: the `while` loop, which repeats an action for as long as a condition is True.'],
      notes: 'Ask students to write one rule from their own field that contains "at least" or "at most", and then the matching condition. Listen to two examples before you close.',
    },
  ],
};

const b = {
  id: 'w04b',
  title: 'Repeating with while',
  summary: 'Repeat work with a while loop, trace it in a table, build up totals and make sure that the loop ends.',
  blocks: [
    {
      type: 'slide',
      title: 'Repeating with while',
      text: [
        'A battery charges until it is full. A pump runs until the tank is empty. In both cases the action repeats, and a condition decides when it ends.',
      ],
      points: [
        'Write a `while` loop',
        'Trace a loop in a table, one pass at a time',
        'Count passes and add up a total',
        'Find out why a loop never ends, and leave a loop with `break`',
      ],
      notes: 'Link this to the last lecture: an if tests a condition once, a while tests it again and again. Say that the trace table is the main skill today and that it is a common type of exam question.',
    },
    {
      type: 'question',
      title: 'From last lecture: two separate ifs',
      prompt: 'What does this print?',
      code: `load = 12
if load > 5:
    load = load - 10
if load > 5:
    print('high')
else:
    print('low')`,
      options: ['low', 'high', 'Nothing is printed'],
      answer: 0,
      predict: true,
      why: 'The first `if` changes `load` to 2. The second `if` is a new test and uses the new value: 2 > 5 is False, so the `else` runs. Choosing high uses the old value 12. Expecting nothing treats the second `if` as an `elif`.',
      notes: 'Write the value of load beside each line. The important point for today is that a condition is tested with the value at that moment. A loop depends on exactly this.',
    },
    {
      type: 'slide',
      title: 'The while loop',
      text: [
        'Python tests the condition. If it is True, the indented body runs, and then Python goes back to test the condition again. If it is False, Python continues after the loop.',
      ],
      code: `count = 3
while count > 0:
    print(count)
    count = count - 1
print('done')`,
      points: [
        'Before the loop: set the starting value',
        'In the condition: test the value',
        'In the body: change the value',
      ],
      notes: 'Draw the flow chart from the if statement, then add an arrow from the end of the body back to the diamond. One run through the body is called a pass. Point at the start, the test and the change, because a loop that misbehaves usually has one of them wrong.',
    },
    {
      type: 'code',
      title: 'Count down to launch',
      prompt: 'Run the countdown. Find the line that is displayed once and the line that is displayed three times.',
      code: `count = 3
while count > 0:
    print('launch in', count)
    count = count - 1
print('lift off')`,
      output: 'launch in 3\nlaunch in 2\nlaunch in 1\nlift off',
      tasks: [
        'Start the countdown at 5.',
        'Start at 3 again and change `>` to `>=`. Predict how many lines appear before `lift off`.',
        'Make the program display 6, 4 and 2 before `lift off`. Change two lines and use `>` again.',
      ],
      notes: 'In the second task there are four lines, because 0 >= 0 is True and the body runs once more. This is the boundary question from the last lecture inside a loop. For the third task, students change the start and the step.',
    },
    {
      type: 'slide',
      title: 'Trace a loop in a table',
      text: ['Write one row for each test of the condition. This battery level is in percent.'],
      code: `level = 20
while level < 50:
    level = level + 15
print(level)`,
      table: [
        ['Test', '`level` before', '`level < 50`', '`level` after'],
        ['1', '20', 'True', '35'],
        ['2', '35', 'True', '50'],
        ['3', '50', 'False', 'loop ends'],
      ],
      notes: 'Hide the table and build it on the board with the class. The last row is the one that students forget: the test that gives False also needs a row. The body ran twice, the condition was tested three times and the program prints 50.',
    },
    {
      type: 'question',
      title: 'Where does it stop?',
      prompt: 'Trace the loop in a table. What does this print?',
      code: `x = 1
while x < 10:
    x = x * 2
print(x)`,
      options: ['8', '10', '16'],
      answer: 2,
      predict: true,
      why: '`x` takes the values 1, 2, 4, 8 and 16. At 8 the condition is still True, so the body runs again and gives 16. Choosing 8 stops one pass too early. Choosing 10 assumes that the loop stops exactly at the limit.',
      notes: 'Allow a full minute and ask everybody to write the table on paper. Python tests the condition only between passes. It does not watch the value during the body, so the final value can go past the limit.',
    },
    {
      type: 'code',
      title: 'Let Python print the trace',
      prompt: 'Each stroke of a vacuum pump halves the pressure in a chamber. The `print` inside the loop shows one row of the trace table for each pass.',
      code: `pressure = 800   # Pa
stroke = 0
while pressure > 100:
    pressure = pressure / 2
    stroke = stroke + 1
    print(stroke, pressure)`,
      output: '1 400.0\n2 200.0\n3 100.0',
      tasks: [
        'Start at 1000 Pa. Predict the number of strokes, then check. The last line should be `4 62.5`.',
        'Go back to 800 Pa and change `>` to `>=`. How many strokes are there now, and why?',
        'With `>` again, move the `print` to the first line of the body. Which values does it show now, and which value is missing?',
      ],
      notes: 'With >= there is a fourth stroke that ends at 50.0, because 100 >= 100 is True. In the third task the rows are 0 800, 1 400.0 and 2 200.0, and the final value 100.0 never appears. Tell students to use this print when a loop puzzles them.',
    },
    {
      type: 'slide',
      title: 'Counters and accumulators',
      text: [
        'Two patterns appear in almost every loop. Both need a starting value before the loop.',
      ],
      table: [
        ['Pattern', 'Before the loop', 'In the body', 'It tells you'],
        ['Counter', '`hour = 0`', '`hour = hour + 1`', 'how many passes'],
        ['Accumulator', '`total = 0`', '`total = total + energy`', 'the sum so far'],
      ],
      notes: 'A counter always adds the same amount. An accumulator adds a value that may be different on each pass. Compare the accumulator with an electricity meter: it starts at zero once and is not reset every hour.',
    },
    {
      type: 'code',
      title: 'Add up the energy',
      prompt: 'A heater uses 120 Wh in each hour. The loop counts the hours and adds up the energy.',
      code: `power = 120   # W
hour = 0
total = 0     # Wh
while hour < 4:
    total = total + power
    hour = hour + 1
print(hour, 'h', total, 'Wh')`,
      output: '4 h 480 Wh',
      tasks: [
        'Run the heater for 6 hours. The total should be 720 Wh.',
        'Print `hour` and `total` at the end of the body. Match each line to a row of a trace table.',
        'Go back to 4 hours. The power falls by 10 W after each hour: 120, 110, 100, 90. Add one line to the body. The total should be 420 Wh.',
      ],
      notes: 'Students will say that 120 * 4 is easier, and they are right for constant power. The third task shows why the loop is worth it: the amount changes on every pass. The new line power = power - 10 must come after the total is updated.',
    },
    {
      type: 'question',
      title: 'The last pass',
      prompt: 'What does this print?',
      code: `n = 1
total = 0
while n <= 4:
    total = total + n
    n = n + 1
print(total)`,
      options: ['6', '10', '15'],
      answer: 1,
      predict: true,
      why: 'The loop adds 1 + 2 + 3 + 4 = 10. When `n` becomes 5 the condition is False and the loop ends. Choosing 6 stops before 4, as if the condition were `n < 4`. Choosing 15 also adds the 5.',
      notes: 'These wrong answers are one pass too few and one pass too many, the most common loop mistakes. Ask what n is after the loop: 5, although 5 was never added.',
    },
    {
      type: 'code',
      title: 'Find the mistake: a lost total',
      prompt: 'A rover drives 40 km each day for 5 days. Estimate the total distance, then run the cell.',
      code: `day = 1
while day <= 5:
    total = 0
    total = total + 40
    day = day + 1
print(total, 'km')`,
      output: '40 km',
      tasks: [
        'Move one line so that the program prints 200 km.',
        'Print the average distance per day with `total / day`. Why is it not 40? Correct it.',
        'Change the condition so that the rover stops as soon as it has driven 150 km or more. It should print 160 km.',
      ],
      notes: 'The total is set to zero on every pass, so only the last day survives. In the second task, day is 6 after the loop, which gives about 33.3; dividing by day - 1 gives 40.0. The third task needs while total < 150, which shows that a loop can test the accumulator.',
    },
    {
      type: 'slide',
      title: 'Loops that never end',
      text: [
        'If the condition never becomes False, the loop runs forever. This is an infinite loop. The course site stops a program that runs for too long and tells you to check your loop.',
      ],
      table: [
        ['Cause', 'Example with `while level > 0:`'],
        ['The body does not change the value', 'No line assigns to `level`'],
        ['The value moves the wrong way', '`level = level + 1`'],
        ['The change is not in the body', '`level = level - 1` is not indented'],
      ],
      notes: 'Everybody writes an infinite loop at some point and it does no damage. Ask students to use three questions: which value does the condition test, which line changes it, and does it move towards the limit? If you show one live, wait for the time limit message.',
    },
    {
      type: 'question',
      title: 'Which body never finishes?',
      prompt: 'A program sets `level = 10` and then repeats `while level > 0:`. The body has only one line. Which line makes the loop run forever?',
      options: ['`level = level * 2`', '`level = level - 3`', '`level = level / 10 - 1`'],
      answer: 0,
      why: 'Doubling a positive value keeps it positive, so the condition is always True. Subtracting 3 gives 7, 4, 1 and -2, which ends the loop even though the level is never exactly 0. Dividing by 10 and subtracting 1 gives 0.0 after one pass, and 0.0 > 0 is False.',
      notes: 'Some students choose the line that subtracts 3 because it jumps over 0. Point out that the test is > 0, not != 0. Work out the first two values for each option on the board.',
    },
    {
      type: 'slide',
      title: 'Leave early with break',
      text: [
        '`break` ends the loop immediately. Python continues with the first line after the loop.',
        'Use it when the reason to stop appears in the middle of the body, or to set a safety limit on the number of passes.',
      ],
      code: `depth = 0
while True:
    depth = depth + 2
    if depth > 7:
        break
print(depth)   # 8`,
      notes: 'The condition True never becomes False, so break is the only way out. Trace the depth: 2, 4, 6, 8. Say that a clear condition in the while line is usually easier to read, and that break is for cases where it does not fit.',
    },
    {
      type: 'question',
      title: 'What is left after break?',
      prompt: 'A tank receives 4 L on each pass. What does this print?',
      code: `volume = 0
while True:
    volume = volume + 4
    if volume > 10:
        break
print(volume)`,
      options: ['8', '10', '12'],
      answer: 2,
      predict: true,
      why: 'The volume takes the values 4, 8 and 12. The test is first True at 12, after the water has been added. Choosing 8 assumes that `break` cancels the last addition. Choosing 10 assumes that the loop stops exactly at the limit.',
      notes: 'Ask what changes if the test comes before the addition. The answer is still 12: the volume is 8 at the third test, then 12, and the fourth test ends the loop. Let students check this in a cell if there is time.',
    },
    {
      type: 'code',
      title: 'Find the mistake: a drill that misses its depth',
      prompt: 'The drill moves 3 cm on each step and should stop near 10 cm. A safety limit ends the loop after 20 steps. Run it and find out why the limit was needed.',
      code: `depth = 0   # cm
steps = 0
while depth != 10:
    depth = depth + 3
    steps = steps + 1
    if steps == 20:
        print('safety limit reached')
        break
print(depth, 'cm')`,
      output: 'safety limit reached\n60 cm',
      tasks: [
        'Print `depth` on each pass. Between which two values does it jump over 10?',
        'Change `!=` to `<`. The drill should stop at 12 cm and the safety message should disappear.',
        'The drill must never go deeper than 10 cm. Change the condition so that it stops at 9 cm.',
      ],
      notes: 'The depth goes 9, 12 and never equals 10, so without the limit this loop would never end. State the rule: use < or > in a loop condition, not !=. For the third task, one answer is while depth + 3 <= 10, which tests the next step before taking it.',
    },
    {
      type: 'code',
      title: 'Put it together',
      prompt: 'A hot motor stands in a 20 degree room. In each minute it loses one tenth of its temperature difference from the room. How long does it take to cool to the target?',
      code: `ROOM = 20   # degrees C

def minutes_to_cool(temp, target):
    """Return whole minutes to cool to target, both in C."""
    minutes = 0
    while temp > target:
        temp = temp - (temp - ROOM) * 0.1
        minutes = minutes + 1
    return minutes

print(minutes_to_cool(90, 40), 'minutes')`,
      output: '12 minutes',
      tasks: [
        'Test a known case: a motor that starts at 40 with a target of 40 needs 0 minutes.',
        'Cool from 90 to 60 instead. Predict the time, then check that it is 6 minutes. Why does half the time cover 30 of the 50 degrees?',
        'The motor can never cool to 10 degrees in this room. Add an `if` before the loop that returns -1 when the target is not above `ROOM`. Check that `minutes_to_cool(90, 10)` gives -1.',
      ],
      notes: 'Ask for the first pass by hand: the difference is 70, so the motor loses 7 degrees and reaches 83. Cooling to 60 takes 6 minutes, exactly half, although it covers 30 of the 50 degrees, because a hot motor cools faster. Without the check, the third task gives an infinite loop.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        'A `while` loop tests, runs the body and tests again',
        'Trace a loop with one row for each test, including the last one',
        'Set counters and accumulators before the loop and update them in the body',
        'Make sure that the body moves the value towards the limit',
        '`break` leaves the loop immediately',
      ],
      text: ['Next lecture: lists, which store many measurements under one name.'],
      notes: 'Ask students to name the three questions for a loop that never ends: what is tested, what changes it, and does it move towards the limit? Suggest that they redo one trace table from today without looking at the answer.',
    },
  ],
};

export default { week: 4, topic: 'If and while', lectures: [a, b] };
