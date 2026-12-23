// Week 7 · Dictionaries and testing. See validate.js for the block format.
const a = {
  id: 'w07a',
  title: 'Look it up by name',
  summary: 'Store values under names in a dictionary, look them up, update them, loop over them and count with them.',
  blocks: [
    {
      type: 'slide',
      title: 'Look it up by name',
      text: [
        'A list finds a value by its position. Engineers usually look things up by name: the density of steel, the limit for pump B, the mass of part M8.',
        'Today you will meet the dictionary, which stores each value under a name that you choose.',
      ],
      points: [
        'Create a dictionary and look up a value',
        'Change a value and add a new one',
        'Loop over a dictionary and count with it',
        'Deal with a name that is not there',
      ],
      notes: 'Ask how they would find a phone number in their contacts. Nobody scrolls to position 212: they search by name. That is the whole idea of today.',
    },
    {
      type: 'question',
      title: 'From last week: reading one line of a file',
      prompt: 'This line came from a pump log. What does the program print?',
      code: `line = 'pump,12,ok'
parts = line.split(',')
print(parts[1] + parts[1])`,
      options: ['24', '1212', 'pumppump'],
      answer: 1,
      predict: true,
      why: '`split` gives a list of strings, so `parts[1]` is the text `\'12\'`. Adding two strings joins them. To get 24 you need `int(parts[1])`. Choosing pumppump means counting positions from 1 instead of 0.',
      notes: 'Give 30 seconds of silent thinking. If 24 is popular, ask what type split returns. Text that looks like a number returns in the CSV lecture next week, so it is worth a minute now.',
    },
    {
      type: 'slide',
      title: 'Two lists are hard to keep in step',
      text: [
        'You could store material names in one list and densities in another. To find the density of copper, you must first find the position of copper.',
        'If someone adds a name to one list and forgets the other, every later answer is wrong and Python gives no error.',
      ],
      code: `names = ['steel', 'aluminium', 'copper']
density = [7850, 2700, 8960]    # kg/m^3
print(density[2])               # is 2 copper?`,
      notes: 'Draw the two lists on the board, one above the other. Insert "brass" at the front of the names only, and ask what density[2] now seems to describe. The link between name and value exists only in the programmer\'s head.',
    },
    {
      type: 'slide',
      title: 'A dictionary keeps each pair together',
      text: [
        'A dictionary stores pairs. The key is what you look up. The value is what you get back.',
        'Write it in curly brackets, with a colon between key and value and a comma between pairs. Look up a value by putting its key in square brackets.',
      ],
      code: `density = {'steel': 7850, 'aluminium': 2700}
print(density['steel'])         # 7850`,
      table: [
        ['Key', 'Value (kg/m³)'],
        ['`\'steel\'`', '7850'],
        ['`\'aluminium\'`', '2700'],
      ],
      notes: 'Say the words key and value while pointing at the code, because the rest of the lecture depends on them. Curly brackets create the dictionary, and square brackets look something up. Students mix up the two.',
    },
    {
      type: 'code',
      title: 'Your first dictionary',
      prompt: 'The dictionary holds the density of three materials in kg/m³. Run it, then look up something else.',
      code: `density = {'steel': 7850, 'aluminium': 2700, 'copper': 8960}
print(density['steel'])
print(len(density))`,
      output: '7850\n3',
      tasks: [
        'Print the density of copper. You should see 8960.',
        'Add concrete, 2400 kg/m³, inside the curly brackets. `len` should now give 4.',
        'Print the mass of 0.5 m³ of aluminium, using the dictionary. The answer is 1350.0 kg.',
      ],
      notes: 'Watch for missing quotation marks: density[steel] gives a NameError because Python looks for a variable called steel. len counts pairs, not keys plus values.',
    },
    {
      type: 'question',
      title: 'Key or position?',
      prompt: 'The keys here are sensor numbers and the values are loads in kN. What does this print?',
      code: `load = {2: 40, 0: 15, 1: 30}
print(load[0])`,
      options: ['40', '15', '0'],
      answer: 1,
      predict: true,
      why: 'The square brackets hold a key, not a position. The pair with key 0 is `0: 15`, so the result is 15. Choosing 40 treats the dictionary as a list and takes the first item. Choosing 0 returns the key instead of the value.',
      notes: 'Keys may be numbers as well as strings, and this example uses that on purpose. If 40 wins the vote, ask students to point at the pair whose key is 0. Position plays no part in a lookup.',
    },
    {
      type: 'slide',
      title: 'Change a value or add a pair',
      text: [
        'Assign to a key in the same way that you assign to a list item. If the key exists, its value is replaced. If the key is new, a pair is added.',
        'Each key appears only once in a dictionary.',
      ],
      table: [
        ['Starting from `stock = {\'bolt\': 40}`', 'Result'],
        ['`stock[\'bolt\'] = 28`', '`{\'bolt\': 28}`'],
        ['`stock[\'nut\'] = 55`', '`{\'bolt\': 40, \'nut\': 55}`'],
        ['`\'bolt\' in stock`', '`True`, the key is there'],
      ],
      notes: 'Compare with a list, where assigning past the end is an IndexError. A dictionary accepts the new key silently, so a spelling mistake on the left of = creates a second entry. Each row of the table starts again from the dictionary in the header.',
    },
    {
      type: 'code',
      title: 'Update the store room',
      prompt: 'Twelve bolts are used and a box of washers arrives. Run it and match each line of code to a change in the output.',
      code: `stock = {'bolt': 40, 'nut': 55}
stock['bolt'] = stock['bolt'] - 12
stock['washer'] = 100
print(stock)
print('nut' in stock)`,
      output: "{'bolt': 28, 'nut': 55, 'washer': 100}\nTrue",
      tasks: [
        'Add a line that uses 5 nuts. The dictionary should show 50 nuts.',
        'Remove that line. Then change `\'washer\'` to `\'nut\'` in line 3. How many pairs are left, and what happened to the 55?',
        'Predict `print(28 in stock)`, then run it. Does `in` search the keys or the values?',
      ],
      notes: 'Line 2 is the update pattern from Week 2: read the old value, change it, store it back. In the second task the 55 is overwritten and two pairs remain. The third task prints False, because in searches only the keys.',
    },
    {
      type: 'question',
      title: 'How many pairs?',
      prompt: 'What does this print?',
      code: `reading = {'temp': 21}
reading['temp'] = 24
reading['flow'] = 3
print(len(reading))`,
      options: ['3', '1', '2'],
      answer: 2,
      predict: true,
      why: 'The second line replaces 21 with 24, so there is still one pair. The third line uses a new key, so it adds a pair. That makes 2. Choosing 3 assumes that every assignment adds a pair. Choosing 1 assumes that a new key is ignored.',
      notes: 'Draw a two-column table and act out each line, crossing out 21 and writing 24. Ask what happened to the old temperature. It is gone, so a dictionary holds the latest reading and not the history.',
    },
    {
      type: 'slide',
      title: 'Loop over a dictionary',
      text: [
        'A `for` loop over a dictionary gives you the keys, one at a time. Use each key to look up its value.',
        '`.items()` gives you both at once. Put two names after `for`: the first receives the key and the second receives the value.',
      ],
      code: `power = {'drive': 120, 'radio': 15}    # W

for part in power:
    print(part, power[part])

for part, watts in power.items():
    print(part, watts)`,
      notes: 'Both loops print the same two lines. The two names after for work like the two names used with enumerate last week. Pairs come out in the order in which they were added.',
    },
    {
      type: 'code',
      title: 'Add up a power budget',
      prompt: 'Each part of a rover draws some power in watts. The loop prints each part and adds up the total.',
      code: `power = {'drive': 120, 'radio': 15, 'camera': 8}   # W
total = 0
for part in power:
    print(part, power[part])
    total = total + power[part]
print('total', total, 'W')`,
      output: 'drive 120\nradio 15\ncamera 8\ntotal 143 W',
      tasks: [
        'Add a heater that draws 25 W. The total should become 168 W without any change to the loop.',
        'Rewrite the loop with `for part, watts in power.items():`. The output must stay the same.',
        'Print only the parts that draw more than 10 W, but keep every part in the total.',
      ],
      notes: 'The first task shows the benefit: the data changed and the code did not. In the third task, watch for the total line being indented inside the if, which drops the camera from the total.',
    },
    {
      type: 'question',
      title: 'What does the loop receive?',
      prompt: 'Two stations report a flow in L/s. What does this print?',
      code: `flow = {'north': 4, 'south': 6}
for item in flow:
    last = item
print(last)`,
      options: ['south', '6', '10'],
      answer: 0,
      predict: true,
      why: 'A plain loop over a dictionary gives the keys. After the last pass, `last` holds the key `\'south\'`. Choosing 6 expects the value, which needs `flow[item]`. Choosing 10 adds up the values, and nothing here adds.',
      notes: 'The variable is called item on purpose, because the name gives no hint. Ask what name would have made the answer obvious: station. Good loop names prevent this mistake.',
    },
    {
      type: 'slide',
      title: 'When the key is not there',
      text: [
        'Looking up a key that does not exist stops the program with a `KeyError`. The message shows the key that Python could not find.',
        'If a missing key is expected, use `.get(key, default)`. It returns the value if the key exists and the default if it does not. It never changes the dictionary.',
      ],
      code: `temps = {'inlet': 18, 'outlet': 42}
print(temps.get('outlet', 0))    # 42
print(temps.get('middle', 0))    # 0
print(temps['middle'])           # KeyError: 'middle'`,
      notes: 'Say that a KeyError is often good news: it stops a spelling mistake from becoming a wrong answer. Use get only when you know what a missing key should mean. If you leave out the default, get returns None, Python\'s value for "nothing here".',
    },
    {
      type: 'code',
      title: 'Find and fix the KeyError',
      prompt: 'This program should print two temperatures in °C. Run it, read the message, then fix it.',
      code: `temps = {'inlet': 18, 'outlet': 42}
print(temps['inlet'])
print(temps['Outlet'])`,
      output: '18',
      error: 'KeyError',
      tasks: [
        'Fix the key so that the program prints 18 and then 42.',
        'Put the wrong key back and use `temps.get(\'Outlet\', 0)`. The program now runs. Is its answer true?',
        'Use `if \'middle\' in temps:` with an `else` so that the program prints `no reading` for a missing sensor.',
      ],
      notes: 'Keys must match exactly, including capital letters and spaces. The second task matters most: get removes the error and reports 0 °C for a pipe that is at 42 °C. Hiding an error is not the same as fixing it.',
    },
    {
      type: 'question',
      title: 'Present, missing or zero?',
      prompt: 'What does this print?',
      code: `stock = {'bolt': 0, 'nut': 7}
print(stock.get('bolt', 10) + stock.get('gear', 5))`,
      options: ['15', '5', 'KeyError'],
      answer: 1,
      predict: true,
      why: 'The key `\'bolt\'` exists, so `get` returns its value, 0. The key `\'gear\'` is missing, so `get` returns the default, 5. The sum is 5. Choosing 15 treats a stored 0 as missing. `get` with a missing key does not raise a KeyError.',
      notes: 'The value 0 means "we checked and there are none". A missing key means "we have no record". Ask for an example where the difference matters, such as a sensor that reads 0 and a sensor that is not connected.',
    },
    {
      type: 'slide',
      title: 'Counting with a dictionary',
      text: [
        'To count how often each status code appears, use the code as the key and the count so far as the value.',
        'The first time a code appears there is no count yet, so `get` supplies 0. This one line does all the work:',
      ],
      code: 'count[code] = count.get(code, 0) + 1',
      table: [
        ['`code`', '`count.get(code, 0)`', '`count` afterwards'],
        ['`\'ok\'`', '0', '`{\'ok\': 1}`'],
        ['`\'hot\'`', '0', '`{\'ok\': 1, \'hot\': 1}`'],
        ['`\'ok\'`', '1', '`{\'ok\': 2, \'hot\': 1}`'],
      ],
      notes: 'Trace the three rows slowly, reading the right side of the = first. This is the accumulator from Week 4 with one counter for each key. Ask what the next row would be if the code were hot.',
    },
    {
      type: 'code',
      title: 'Count the status codes',
      prompt: 'A motor controller logged six status codes. The program counts how often each one appears.',
      code: `codes = ['ok', 'hot', 'ok', 'low', 'ok', 'hot']
count = {}
for code in codes:
    count[code] = count.get(code, 0) + 1
print(count)`,
      output: "{'ok': 3, 'hot': 2, 'low': 1}",
      tasks: [
        'Add another `\'low\'` to the list. Its count should become 2.',
        'Replace `count.get(code, 0)` with `count[code]`. Which error appears, and for which code?',
        'Undo that change, then set `codes = \'NNESSN\'`, the headings of a rover. You should count 3 N, 1 E and 2 S.',
      ],
      notes: 'The empty curly brackets make an empty dictionary. The second task fails on the very first pass with KeyError: \'ok\', because nothing has been counted yet. The third works because a for loop over a string gives its characters.',
    },
    {
      type: 'question',
      title: 'List or dictionary?',
      prompt: 'You must store 500 temperatures taken one second apart, and the mass of each part by part number, such as `M8-40`. Which choice suits the data best?',
      options: [
        'A dictionary for the temperatures, a list for the masses',
        'A list for both',
        'A list for the temperatures, a dictionary for the masses',
      ],
      answer: 2,
      why: 'The temperatures are a sequence, and their position already tells you the time. The masses are looked up by a name, which is what a dictionary does. With a list of masses you would need a separate record of which position belongs to which part.',
      notes: 'Ask students to say what they would put in the square brackets in each case. A position means a list. A name means a dictionary. There is no code here, so give the pairs a minute to talk.',
    },
    {
      type: 'code',
      title: 'Put it together: load a truck',
      prompt: 'One dictionary holds the mass of each part. The other holds how many of each part are ordered. The program runs, but is its answer sensible?',
      code: `mass = {'bolt': 0.05, 'plate': 2.4, 'beam': 18.0}   # kg each
order = {'bolt': 200, 'plate': 10, 'beam': 4}
total = 0
for part, number in order.items():
    total = total + mass[part]
print('Truck load:', round(total, 2), 'kg')`,
      output: 'Truck load: 20.45 kg',
      tasks: [
        'Work out the mass of the four beams alone, by hand. Can 20.45 kg be right?',
        'Fix the line inside the loop. The truck load should be 106.0 kg.',
        'Order 6 of a new part, `\'bracket\'`. Which error appears? Add its mass, 0.5 kg, to get 109.0 kg.',
      ],
      notes: 'The four beams are 72 kg, so the printed total is impossible. The loop never uses number, which is the clue. The units show the fix: kg per part times number of parts gives kg. The third task gives a KeyError because the part has no mass on record.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        'A dictionary stores pairs, and you look up a value by its key',
        'Assigning to an existing key replaces its value. A new key adds a pair',
        'A `for` loop gives the keys. `.items()` gives keys and values',
        'A missing key raises a `KeyError`. Use `get` only when you know the right default',
        'Count with `count[key] = count.get(key, 0) + 1`',
      ],
      text: ['Next lecture: how to test your code, find a bug step by step and handle bad data without stopping.'],
      notes: 'Ask each student to name one thing from their own project or hobby that they would store in a dictionary, and to say what the key would be. Take two answers aloud.',
    },
  ],
};

const b = {
  id: 'w07b',
  title: 'Code you can trust',
  summary: 'Write tests with assert, choose cases that find mistakes, debug step by step and handle bad data with try and except.',
  blocks: [
    {
      type: 'slide',
      title: 'Code you can trust',
      text: [
        'A program that runs without an error can still give a wrong answer. In engineering, that is the more dangerous kind of mistake.',
        'Today you will let Python check your work, and learn a method for finding a mistake when a check fails.',
      ],
      points: [
        'Write a test with `assert`',
        'Choose test cases that are likely to find a mistake',
        'Follow a method when you debug',
        'Handle bad data with `try` and `except`',
      ],
      notes: 'Remind the class of the truck load from last lecture: 20.45 kg printed without any error. Ask who would have noticed if the hand estimate had not been a task.',
    },
    {
      type: 'question',
      title: 'From last lecture: counting',
      prompt: 'A valve reports its state three times. What does this print?',
      code: `count = {}
for state in ['open', 'shut', 'open']:
    count[state] = count.get(state, 0) + 1
print(count['open'])`,
      options: ['1', '2', 'KeyError'],
      answer: 1,
      predict: true,
      why: 'The state `\'open\'` appears twice, so its count goes from 0 to 1 and then to 2. Choosing 1 assumes that the count starts again each time. There is no KeyError, because `get` supplies 0 for a state that has not been seen.',
      notes: 'Keep this short: 30 seconds to think and one volunteer to trace it. If many choose KeyError, repeat what the second argument of get does.',
    },
    {
      type: 'slide',
      title: 'Running is not the same as correct',
      text: [
        'A function that works for one input may fail for the next. Checking one example by eye is not enough.',
        'A test is an input for which you already know the correct answer. You work out that answer without the program, for example by hand.',
      ],
      code: `def mean_load(loads):
    """Return the mean of a list of loads in kN."""
    return sum(loads) / 3`,
      notes: 'Ask the class to find the problem before you say anything. The function is right for every list of three loads. Its author probably tested it with three loads and was satisfied.',
    },
    {
      type: 'code',
      title: 'One good answer proves little',
      prompt: 'The function should return the mean load in kN. The first answer is correct. Check the second one by hand.',
      code: `def mean_load(loads):
    return sum(loads) / 3

print(mean_load([10, 20, 30]))
print(mean_load([10, 20]))`,
      output: '20.0\n10.0',
      tasks: [
        'Work out the mean of 10 and 20 by hand. What should the second line print?',
        'Fix the function so that it works for any number of loads. The output should be 20.0 and then 15.0.',
        'Add a call with the single load 50. The mean should be 50.0.',
      ],
      notes: 'The fix is to divide by len(loads). The mean of two values can never equal the smaller of them unless they are the same, and that is a quick check anyone can do in their head.',
    },
    {
      type: 'slide',
      title: 'Let Python do the checking',
      text: [
        '`assert` is followed by a condition. If the condition is `True`, nothing happens and the program continues. If it is `False`, the program stops with an `AssertionError`.',
        'After a comma you can add a message that says what went wrong.',
      ],
      code: `assert mean_load([10, 20]) == 15
assert mean_load([50]) == 50, 'one load'
print('all tests passed')`,
      notes: 'Silence means success, which surprises people. That is why the last line prints a message: it can only be reached if every assert passed. Tests stay in the file, so they check the code again after every change.',
    },
    {
      type: 'question',
      title: 'What does a passing test show?',
      prompt: 'What does this print?',
      code: `def area(width, height):
    return width * height

assert area(3, 4) == 12
print('done')`,
      options: ['True', '12', 'done'],
      answer: 2,
      predict: true,
      why: 'The condition is true, so `assert` does nothing visible and the program moves on to print done. An `assert` never prints the result of its condition or the value that it checked.',
      notes: 'Students who choose True expect the condition to be displayed. Link this to Week 1: only print displays a value. Ask what they would see if the function returned width + height instead.',
    },
    {
      type: 'code',
      title: 'A failing test',
      prompt: 'Water freezes at 0 °C, which is 32 °F, and boils at 100 °C, which is 212 °F. Run the tests, read the message, then repair the function.',
      code: `def to_fahrenheit(celsius):
    return celsius * 9 / 5 + 23

print('testing')
assert to_fahrenheit(0) == 32, 'freezing point'
assert to_fahrenheit(100) == 212, 'boiling point'
print('all tests passed')`,
      output: 'testing',
      error: 'AssertionError',
      tasks: [
        'Fix the function, not the tests, until the program prints `all tests passed`.',
        '−40 °C is exactly −40 °F. Test `to_fahrenheit(-40)` before the last line. All tests should still pass.',
        'Change `9 / 5` to `5 / 9`. Which test stops the program, and why does the freezing point still pass?',
      ],
      notes: 'Two digits are swapped: 23 should be 32. In the third task the freezing point still passes, because 0 times anything is 0. The boiling point stops the program, so the −40 test never runs, although it would fail too. The freezing test alone would miss that mistake. Discourage anyone from editing the expected value to make a test pass.',
    },
    {
      type: 'slide',
      title: 'Choose cases that can find a mistake',
      text: [
        'You cannot test every input. Pick a few different kinds, because each kind catches different mistakes.',
        'Example: a tank pump must start when the level is below 20 %.',
      ],
      table: [
        ['Kind of case', 'Level', 'Pump on?'],
        ['Typical, on each side', '10 and 60', 'yes and no'],
        ['Boundary', '20', 'no'],
        ['Just beside the boundary', '19 and 21', 'yes and no'],
        ['Extreme', '0 and 100', 'yes and no'],
      ],
      notes: 'Read the rule aloud with the stress on "below". At exactly 20 the pump stays off. The expected answers in the last column come from the written rule and never from running the code.',
    },
    {
      type: 'question',
      title: 'Which pair finds the mistake?',
      prompt: 'A lift may carry up to and including 8 people. The function below contains a mistake. Which pair of test values reveals it?',
      code: `def can_lift(people):
    return people < 8

print(can_lift(5))`,
      options: ['3 and 5', '8 and 9', '20 and 100'],
      answer: 1,
      why: 'The rule allows 8 people, but `people < 8` is `False` for 8. Only a test at the boundary shows this. For 3, 5, 20 and 100 the wrong function gives the same answers as the correct one, `people <= 8`.',
      notes: 'Ask pairs to write down what the function returns and what the rule says for each value. This is the boundary idea from Week 4, now used to choose tests. Give a full minute.',
    },
    {
      type: 'code',
      title: 'Test the boundaries',
      prompt: 'The rule: 80 % or more is `full`, 20 % or more is `ok`, anything lower is `low`. Compare the three outputs with the rule.',
      code: `def status(percent):
    if percent > 80:
        return 'full'
    elif percent > 20:
        return 'ok'
    return 'low'

print(status(50))
print(status(80))
print(status(20))`,
      output: 'ok\nok\nlow',
      tasks: [
        'Decide which of the three outputs break the rule.',
        'Fix both comparisons so that the output is ok, full, ok.',
        'Replace each `print` with an `assert`, then print `all tests passed` at the end.',
      ],
      notes: 'The typical case, 50, is correct and hides two mistakes. The outputs for 80 and 20 break the rule, and >= fixes both. For the third task the first line is assert status(50) == \'ok\'.',
    },
    {
      type: 'question',
      title: 'A function that usually works',
      prompt: 'This function should return the largest value. The list holds temperatures in °C from a freezer. What does this print?',
      code: `def largest(values):
    best = 0
    for value in values:
        if value > best:
            best = value
    return best

print(largest([-5, -2, -9]))`,
      options: ['0', '-2', '-9'],
      answer: 0,
      predict: true,
      why: 'The function starts with `best = 0`. No temperature in the list is greater than 0, so `best` never changes and the function returns 0, which is not in the list. The correct answer is −2. Choosing −9 compares sizes without the sign.',
      notes: 'Most students will choose -2, because they read what the function should do and not what it does. Trace best through the three passes on the board. Ask what a better starting value would be: the first item.',
    },
    {
      type: 'slide',
      title: 'Edge cases',
      text: [
        'An edge case is an input that is allowed but unusual. Mistakes gather there, because the programmer was thinking about the ordinary case.',
        'Before you test a function, ask which of these can really occur.',
      ],
      table: [
        ['Input', 'Edge cases to try'],
        ['A number', 'zero, negative, very large'],
        ['A list', 'empty, one item, all items equal'],
        ['Text', 'empty, extra spaces, capital letters'],
        ['A dictionary', 'empty, a missing key'],
      ],
      notes: 'Ask which edge case broke the previous function: a list where every value is negative. Then ask for an edge case for the lift example. Zero people is a good answer.',
    },
    {
      type: 'code',
      title: 'Try the edge cases',
      prompt: 'The function now starts from the first item. It handles negative values and a single value. Run it to see what is left.',
      code: `def largest(values):
    best = values[0]
    for value in values:
        if value > best:
            best = value
    return best

print(largest([-5, -2, -9]))
print(largest([7]))
print(largest([]))`,
      output: '-2\n7',
      error: 'IndexError',
      tasks: [
        'Which edge case fails? The message gives the line of the call. Which line inside the function causes the error?',
        'At the top of the function, return `None` if `len(values) == 0`. The last line should print None.',
        'Add `assert largest([4, 4, 4]) == 4` at the end. No error means that it passes.',
      ],
      notes: 'An empty list has no first item, so values[0] raises the error. None means "no value". It is an honest answer here, because returning 0 would look like a real temperature. The decision about empty input belongs to the engineer and not to Python.',
    },
    {
      type: 'question',
      title: 'Testing a decimal result',
      prompt: 'What does this print?',
      code: `total = 0.1 + 0.2
print(total == 0.3, round(total, 6) == 0.3)`,
      options: ['True True', 'False True', 'False False'],
      answer: 1,
      predict: true,
      why: 'As you saw in Week 1, `0.1 + 0.2` is stored as a number very slightly above 0.3, so the first comparison is `False`. After rounding to 6 decimal places the two agree. When you test a float, round it before you compare.',
      notes: 'This saves hours of confusion later: a correct function can fail an exact float test. Write the pattern on the board: assert round(result, 6) == expected. Choose the number of decimals from the accuracy that you need.',
    },
    {
      type: 'slide',
      title: 'A method for debugging',
      text: ['When a test fails, do not change lines at random. Follow the same steps each time.'],
      points: [
        'Repeat: find the smallest input that still goes wrong',
        'Predict: write down what each variable should hold',
        'Look: print the variables and find the first wrong value',
        'Fix: change one thing',
        'Check: run all the tests again, and keep the new one',
      ],
      notes: 'Compare it with finding a fault in a circuit: you measure at one point after another until the reading is wrong. Changing two things at once means that you do not know which one helped. The next cell uses all five steps.',
    },
    {
      type: 'code',
      title: 'Find the first wrong value',
      prompt: 'A rover drives for 10 s at each speed in the list, in m/s. The function should return the total distance in metres.',
      code: `def distance(speeds):
    total = 0
    for speed in speeds:
        total = speed * 10
    return total

print(distance([2, 3, 1]))`,
      output: '10',
      tasks: [
        'Work out the distance by hand. It should be 60 m.',
        'Add `print(speed, total)` as the last line inside the loop. On which pass is `total` first wrong?',
        'Fix the line, remove the extra `print`, and add tests: `[2, 3, 1]` gives 60 and `[]` gives 0.',
      ],
      notes: 'The extra print shows 20, then 30, then 10. The first pass looks right and the second should be 50. The line replaces the total instead of adding to it. A test with one speed would have passed, so ask why that is.',
    },
    {
      type: 'slide',
      title: 'Some errors come from the data',
      text: [
        'A sensor file may contain `n/a` where a number should be. Then `float(\'n/a\')` raises a `ValueError`, although your code is correct.',
        'Python runs the lines under `try`. If the named error occurs, it jumps straight to the lines under `except`. Then the program continues.',
      ],
      code: `try:
    level = float('n/a')
    print('level is', level)
except ValueError:
    print('not a number')
print('still running')`,
      notes: 'This prints "not a number" and then "still running". Name the exact error that you expect. An except with no name also hides your own spelling mistakes, so do not use one. Use try for bad data from outside, and tests for mistakes in your own code.',
    },
    {
      type: 'question',
      title: 'Which lines run?',
      prompt: 'A voltmeter sends the text `12.5 V`. What does this print?',
      code: `result = 'none'
try:
    volts = float('12.5 V')
    result = 'stored'
except ValueError:
    result = 'skipped'
print(result)`,
      options: ['stored', 'none', 'skipped', 'ValueError'],
      answer: 2,
      predict: true,
      why: '`float` cannot convert text that contains a unit, so it raises a ValueError. Python leaves the `try` lines at once, so `\'stored\'` is never assigned. The `except` lines run and set `\'skipped\'`. The error is handled, so the program does not stop.',
      notes: 'Trace it with a finger on the projector and jump over the stored line. Those who choose stored believe that Python finishes the try block, or that float ignores the V. Those who choose ValueError have not yet seen that except deals with the error.',
    },
    {
      type: 'code',
      title: 'Skip the bad readings',
      prompt: 'One temperature in this log is not a number. The program skips it and still finds the mean in °C.',
      code: `readings = ['20.5', 'n/a', '21.5', '24.0']
total = 0
count = 0
for text in readings:
    try:
        total = total + float(text)
        count = count + 1
    except ValueError:
        print('skipped', text)
print('mean', total / count)`,
      output: 'skipped n/a\nmean 22.0',
      tasks: [
        'Add `\'error\'` to the list. The mean should stay at 22.0.',
        'Move `count = count + 1` above the `total` line. What happens to the mean, and why?',
        'Undo that change, then also count the skipped readings and print how many there were.',
      ],
      notes: 'In the second task the count goes up before float fails, so the bad readings are counted and the mean drops. With the original list it becomes 16.5, and with the extra `error` it becomes 13.2. Stress the third task: a report should always say how much data was left out.',
    },
    {
      type: 'code',
      title: 'Put it together: pressure alarm',
      prompt: 'The function should count the tanks at or above the limit. Pressures are in kPa. Test it before you trust it.',
      code: `def count_high(pressures, limit):
    """Count the tanks at or above the limit."""
    count = 0
    for tank in pressures:
        if pressures[tank] > limit:
            count = count + 1
    return count

tanks = {'A': 310, 'B': 350, 'C': 290}   # kPa
print(count_high(tanks, 350))`,
      output: '0',
      tasks: [
        'Count by hand the tanks at or above 350 kPa. Write that as an `assert` and watch it fail.',
        'Fix the function. Then add tests for a limit of 300, which gives 2, and for the empty dictionary `{}`, which gives 0.',
        'Add `\'D\': \'n/a\'` to `tanks`. Which error appears? Use `try` and `except` in the loop so that 350 gives 1 again.',
      ],
      notes: 'The docstring says "at or above" and the code says >, so tank B is missed. That is an alarm that stays silent at its limit. In the third task the comparison of text with a number raises a TypeError, so except must name TypeError, and the if goes inside the try.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        'A test compares the program with an answer that you worked out separately',
        '`assert` is silent when the condition is true and stops the program when it is false',
        'Test typical values, boundaries and edge cases. Round floats before you compare',
        'Debug by finding the first wrong value, then change one thing',
        'Use `try` and `except` with a named error for bad data, and report what you skipped',
      ],
      text: ['Next lecture: NumPy arrays, which calculate with thousands of measurements in one line.'],
      notes: 'Ask students to open one function they wrote in an earlier week and write a boundary test for it before next lecture. Take one question before closing.',
    },
  ],
};

export default { week: 7, topic: 'Dictionaries and testing', lectures: [a, b] };
