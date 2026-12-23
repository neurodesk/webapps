// Week 3 · Functions and scope. See validate.js for the block format.
const a = {
  id: 'w03a',
  title: 'Writing your own functions',
  summary: 'Call the functions Python gives you, define your own with parameters, and hand back a result with return.',
  blocks: [
    {
      type: 'slide',
      title: 'Writing your own functions',
      text: [
        'Engineers use the same calculation many times with different numbers. A function lets you write it once, give it a name and use it whenever you need it.',
      ],
      points: [
        'Call a function and use the value it gives back',
        'Define a function with `def`, parameters and `return`',
        'Explain the difference between `return` and `print`',
        'Write a docstring that states the units',
      ],
      notes: 'Ask the class which calculation they repeated most often in the last two weeks. Say that today they stop copying lines and start naming calculations. Functions are used in every later week of the course.',
    },
    {
      type: 'question',
      title: 'From last week: what type is it?',
      prompt: 'A sensor sends its reading as text. What does this print?',
      code: `reading = '12'
print(reading * 2)`,
      options: ['24', '1212', 'TypeError'],
      answer: 1,
      predict: true,
      why: 'The quotes make `reading` a string, and `*` repeats a string. To get 24 you must convert first: `int(reading) * 2`. A TypeError would appear for `reading + 2`, because Python cannot add a number to a string.',
      notes: 'Allow 30 seconds without discussion. If 24 is popular, ask what the quotes tell Python. End on int(reading), because it is a function call and leads into the next slide.',
    },
    {
      type: 'slide',
      title: 'You already call functions',
      text: [
        'To call a function, write its name and then brackets. The values inside the brackets are the arguments. The function does its work, and the value it gives back replaces the call.',
        '`print` accepts several arguments. It shows them on one line with a space between them.',
      ],
      table: [
        ['Call', 'Arguments', 'Value it gives back'],
        ['`int(\'12\')`', '`\'12\'`', '12'],
        ['`round(3.14159, 2)`', '`3.14159` and `2`', '3.14'],
        ['`round(3.14159)`', '`3.14159`', '3'],
      ],
      notes: 'Write round(3.14159, 2) on the board, cross it out and write 3.14 in its place. That picture, a call replaced by its value, explains most of today. Mention that print is the unusual one: its job is to display, not to give a value back.',
    },
    {
      type: 'code',
      title: 'Call and combine',
      prompt: 'A flow meter gives more digits than you need. Run the cell and match each output to a call.',
      code: `flow = 12.3456
print('flow:', round(flow, 2), 'L/min')
print('flow:', round(flow), 'L/min')`,
      output: 'flow: 12.35 L/min\nflow: 12 L/min',
      tasks: [
        'Change one argument so that the first line shows 12.3 L/min.',
        'Set `flow` to 12.9 and add `print(int(flow))`. Why do `round(flow)` and `int(flow)` give 13 and 12?',
        'Set `flow` back to 12.3456. Print `round(flow * 60, 2)` and `round(flow, 2) * 60`. They give 740.74 and 741.0. Which one should you report?',
      ],
      notes: 'For the third task, draw the two orders of work. Rounding early throws away information, and the multiplication then makes the loss larger. The rule to state is: round only when you display.',
    },
    {
      type: 'slide',
      title: 'Define a function',
      code: `def drive_distance(turns):
    return turns * 2.1

print(drive_distance(10))   # 21.0`,
      table: [
        ['Part', 'What it does'],
        ['`def drive_distance`', 'Creates a function with this name'],
        ['`(turns):`', 'Names the input. The colon starts the body'],
        ['Four spaces', 'Mark the lines that belong to the function'],
        ['`return turns * 2.1`', 'Works out the value and gives it back'],
      ],
      notes: 'Each turn of the rover wheel moves it 2.1 m. Point at the indentation: Python uses it to know where the function ends. The print line is not indented, so it is not part of the function.',
    },
    {
      type: 'code',
      title: 'Your first function',
      prompt: 'This function converts litres to cubic metres. It is defined once and called twice.',
      code: `def litres_to_m3(litres):
    return litres / 1000

print(litres_to_m3(500))
print(litres_to_m3(2500))`,
      output: '0.5\n2.5',
      tasks: [
        'Add a call that converts 40 litres. It should print 0.04.',
        'Remove the four spaces before `return` and run it. Read the message, then put the spaces back.',
        'Below the first function, define `minutes_to_hours(minutes)`. Check that `minutes_to_hours(90)` gives 1.5.',
      ],
      notes: 'Give the third task the most time, because it is the first function they write from nothing. Walk around and look for a missing colon and for a missing return. The second task gives an IndentationError, which they will meet often.',
    },
    {
      type: 'question',
      title: 'Defined, but is it called?',
      prompt: 'Read every line carefully. What does this print?',
      code: `def report():
    print('pump on')

print('start')`,
      options: ['start', 'pump on, then start', 'start, then pump on'],
      answer: 0,
      predict: true,
      why: '`def` only stores the function. Its body runs when the function is called, and nothing here calls it. A line `report()` at the end would display `pump on` after `start`. The other two answers treat the definition as if it were a call.',
      notes: 'Many students expect a definition to run immediately. Compare it with writing down a procedure: writing it does not carry it out. Point out that this function has no parameters, and that the brackets are still needed.',
    },
    {
      type: 'slide',
      title: 'Parameters and arguments',
      text: [
        'A parameter is a name in the `def` line. An argument is a value in the call. Python matches them by position: first to first, second to second.',
      ],
      code: `def moment(force, distance):
    return force * distance

print(moment(200, 3))   # 600 N m`,
      table: [
        ['Parameter', 'Argument', 'Meaning'],
        ['`force`', '`200`', '200 N'],
        ['`distance`', '`3`', '3 m'],
      ],
      notes: 'Draw a box for the call with force and distance inside, and write 200 and 3 into it. Then write 600 as the value that leaves the box. Students mix up the two words, so repeat: parameter in the definition, argument in the call.',
    },
    {
      type: 'question',
      title: 'Position decides',
      prompt: 'A battery starts at 100 Wh and uses 30 Wh. What does this print?',
      code: `def remaining(start, used):
    return start - used

used = 30
start = 100
print(remaining(used, start))`,
      options: ['70', '-70', 'TypeError'],
      answer: 1,
      predict: true,
      why: 'The call passes `used` first, so the parameter `start` receives 30 and the parameter `used` receives 100. 30 − 100 is -70. Choosing 70 assumes that Python matches the names. It matches the positions. The number of arguments is correct, so there is no TypeError.',
      notes: 'Expect 70 to be the most popular wrong answer. Draw the function box and write the arguments into it from left to right. Point out that Python gave no error: negative energy is the only sign that something is wrong.',
    },
    {
      type: 'code',
      title: 'Too few arguments',
      prompt: 'This program should print the power of a motor in watts. Run it and read the message.',
      code: `def power(voltage, current):
    return voltage * current

print(power(12))`,
      output: '',
      error: 'TypeError',
      tasks: [
        'The motor draws 2.5 A. Fix the call so that it prints 30.0.',
        'Now pass three arguments: 12, 2.5 and 4. How does the message change?',
        'Define `energy(voltage, current, hours)` that returns the energy in watt hours. `energy(12, 2.5, 4)` should give 120.0.',
      ],
      notes: 'The message names the missing parameter, current. Ask a student to read it aloud and say what they would change. "Positional argument" means an argument matched by its position, which they have just seen.',
    },
    {
      type: 'slide',
      title: 'return is not print',
      table: [
        ['Question', '`return value`', '`print(value)`'],
        ['Who receives it', 'The line that made the call', 'The person at the screen'],
        ['Can you calculate with it', 'Yes', 'No'],
        ['Does the function stop there', 'Yes', 'No, it continues'],
      ],
      text: [
        'A function that finishes without a `return` gives back `None`, a special value that means "nothing here".',
      ],
      notes: 'This is the most common confusion in the first half of the course. Say it in two ways: print is for people, return is for the program. Tell students that when they see None in their output, they should look for a missing return.',
    },
    {
      type: 'question',
      title: 'What comes back?',
      prompt: 'A design rule says to double every load. What does this print?',
      code: `def design_load(load):
    load * 2

print(design_load(5))`,
      options: ['10', '5', 'None'],
      answer: 2,
      predict: true,
      why: 'The body works out 10 but never returns it, so the value is thrown away and the call gives back `None`. Choosing 10 supplies a `return` that is not there. Choosing 5 assumes that the argument comes back by itself.',
      notes: 'Ask students to point at the word that gives the value back. There is none. Remind them of Week 1: without print, a value was worked out and thrown away. The same thing happens here inside a function.',
    },
    {
      type: 'code',
      title: 'Find the mistake: a total that fails',
      prompt: 'This program should add the areas of two panels. Both areas appear, but the total does not.',
      code: `def area(width, height):
    print(width * height)

total = area(3, 4) + area(2, 5)
print(total)`,
      output: '12\n10',
      error: 'TypeError',
      tasks: [
        'Change one word inside the function so that the program prints 22.',
        'Add a third panel of 1 m by 6 m to the total. It should print 28.',
        'Inside the function, add `print(\'done\')` on a new line after the `return`. Does it appear? Why not?',
      ],
      notes: 'Ask what the message means: both sides of the plus sign are None. The areas on the screen make students think that the function works. In the third task the line never runs, because return ends the function.',
    },
    {
      type: 'question',
      title: 'Two returns',
      prompt: 'What does this print?',
      code: `def margin(load):
    return load + 1
    return load + 10

print(margin(5))`,
      options: ['16', '15', '6'],
      answer: 2,
      predict: true,
      why: 'The first `return` that runs ends the function, so Python gives back 6 and never reaches the second line. Choosing 15 assumes that the last `return` wins. Choosing 16 assumes that both additions are applied.',
      notes: 'This confirms the third task of the last cell. Next week a function will have several returns with a condition in front of each. For now the rule is: the first return that runs is the only one.',
    },
    {
      type: 'slide',
      title: 'Say what the function expects',
      text: [
        'A docstring is a short description in triple quotes on the first line of the body. State what comes back and give the unit of every value.',
        'Python cannot check units. The docstring tells the next person which numbers to pass.',
      ],
      code: `def stress(force, area):
    """Return stress in Pa from force in N and area in m^2."""
    return force / area`,
      notes: 'The next person is often the same student three weeks later. Point out that the docstring changes nothing about the result. In 1999 NASA lost the Mars Climate Orbiter because one program supplied values in imperial units and another expected metric units.',
    },
    {
      type: 'code',
      title: 'Use a docstring',
      prompt: 'A steel rod carries 5000 N on an area of 0.25 square metres. Run the cell and read the docstring.',
      code: `def stress(force, area):
    """Return stress in Pa from force in N and area in m^2."""
    return force / area

print(stress(5000, 0.25))`,
      output: '20000.0',
      tasks: [
        'Add the line `help(stress)` at the end. Find your docstring in the output.',
        'Another rod carries 8 kN on the same area. Which argument follows the docstring, 8 or 8000? The stress should be 32000.0.',
        'Define `to_kpa(pascals)` with its own docstring. `print(to_kpa(stress(5000, 0.25)))` should print 20.0.',
      ],
      notes: 'In the second task, passing 8 gives 32.0 without any error. Ask how anybody would notice. The third task puts one call inside another: Python works out the inner call first and passes its value on.',
    },
    {
      type: 'question',
      title: 'Return or print?',
      prompt: 'You write a function that works out the mass of a cable. Later lines will add this mass to the mass of the whole rover. What should the function do with its result?',
      options: ['Return it', 'Print it', 'Print it, and let the later lines read it from the screen'],
      answer: 0,
      why: 'Later lines need the value, so the function must return it. A program cannot read a value back from the screen. If you also want to see the mass, print the returned value outside the function.',
      notes: 'Ask for a reason, not only a vote. A good rule for this course: a function that calculates should return, and the main part of the program decides what to print.',
    },
    {
      type: 'code',
      title: 'Put it together',
      prompt: 'A solar panel charges a 640 Wh battery. The second result should be the charging time in hours. Estimate it before you trust the output.',
      code: `def panel_power(area, sunlight):
    """Return power in W from area in m^2, sunlight in W/m^2."""
    return area * sunlight * 0.2

def charge_time(capacity, power):
    """Return time in h from capacity in Wh and power in W."""
    return power / capacity

power = panel_power(2, 800)
print(power, 'W')
print(charge_time(640, power), 'h')`,
      output: '320.0 W\n0.5 h',
      tasks: [
        'Write the units of `power / capacity`. Fix the function so that the time is 2.0 h.',
        'Double the panel area to 4 square metres. You should get 640.0 W and 1.0 h.',
        'Replace 0.2 with a third parameter called `efficiency`. An area of 2 with an efficiency of 0.25 should give 400.0 W and 1.6 h.',
      ],
      notes: 'The starter runs and 0.5 h looks reasonable, so let students vote on whether it is right. W divided by Wh gives 1/h, which is not a time. At 320 W, one hour adds only 320 Wh, so 640 Wh must take two hours.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        '`def` stores a function. Its body runs only when you call it',
        'Arguments go to parameters by position',
        '`return` gives a value back and ends the function. `print` only displays',
        '`None` in your output usually means a missing `return`',
        'A docstring states what comes back and the unit of every value',
      ],
      text: ['Next lecture: which names a function can see, the `math` module, and how to test a function before you rely on it.'],
      notes: 'Ask students to tell a neighbour the difference between return and print in one sentence. Listen to two or three answers before you close.',
    },
  ],
};

const b = {
  id: 'w03b',
  title: 'Scope, the math module and testing',
  summary: 'Work out which names a function can see, build functions from other functions and test them with known answers.',
  blocks: [
    {
      type: 'slide',
      title: 'Functions you can rely on',
      text: [
        'A large program is many small functions that work together. Today you will learn how functions keep their names separate, how they call each other and how you check that each one is correct.',
      ],
      points: [
        'Tell a local name from a global name',
        'Build a function from other functions',
        'Use the `math` module, with angles in radians',
        'Test a function with cases whose answers you know',
      ],
      notes: 'Remind the class of the last lecture: a function takes arguments and returns a value. Say that today is about trust. By the end they should be able to show that a function is right.',
    },
    {
      type: 'question',
      title: 'From last lecture: calls and values',
      prompt: 'What does this print?',
      code: `def half(length):
    return length / 2

a = half(10)
half(40)
print(a)`,
      options: ['5.0', '20.0', 'None'],
      answer: 0,
      predict: true,
      why: 'The first call returns 5.0, which is stored in `a`. The second call returns 20.0, but nothing stores that value, so it is lost. Choosing 20.0 assumes that `a` stays connected to the function. Choosing `None` assumes that there is no `return`.',
      notes: 'Trace it on the board with one box for the name a. The call half(40) really runs, but its value has nowhere to go. Listen for students who think that a remembers the function instead of a value.',
    },
    {
      type: 'slide',
      title: 'Names inside a function are local',
      text: [
        'Each call gets its own private workspace. Parameters and names assigned inside the function live there. When the function returns, the workspace is deleted.',
        'Only the returned value comes out.',
      ],
      code: `def drop(current, resistance):
    voltage = current * resistance
    return voltage`,
      table: [
        ['Name', 'Where it lives'],
        ['`current`, `resistance`, `voltage`', 'Local: only during a call of `drop`'],
        ['`drop`', 'Global: the whole program'],
      ],
      notes: 'Draw a large box for the program and a smaller box for one call of drop(2, 5). Fill in the three local names, move 10 out through the return, then rub out the small box. Use this drawing for the rest of the lecture.',
    },
    {
      type: 'code',
      title: 'Find the mistake: a name that has gone',
      prompt: 'The first `print` works and the second one fails. Run the cell and read the message.',
      code: `def drop(current, resistance):
    voltage = current * resistance
    return voltage

print(drop(2, 5))
print(voltage)`,
      output: '10',
      error: 'NameError',
      tasks: [
        'Store the result of `drop(2, 5)` in a global name `v`, then print `v` instead of `voltage`. It should print 10.',
        'Print `current` on the last line. Do you get the same kind of error?',
        'Add `voltage = 99` as the first line of the program and `print(voltage)` as the last. Does the call to `drop` change it?',
      ],
      notes: 'Point at the drawing: the small box has been rubbed out, so voltage has gone. In the third task the last line prints 99, because the voltage inside the call is a different name in a different box. Many students expect 10.',
    },
    {
      type: 'question',
      title: 'Same name, two places',
      prompt: 'A tank is 50% full. What does this print?',
      code: `level = 50

def refill(level):
    level = level + 30
    return level

refill(level)
print(level)`,
      options: ['80', '50', 'NameError'],
      answer: 1,
      predict: true,
      why: 'The parameter `level` is local. It becomes 80 and that value is returned, but the call does not store it. The global `level` is still 50. Choosing 80 treats the two names as one. To update the tank, write `level = refill(level)`.',
      notes: 'This is the central question of the lecture, so allow a full minute with discussion. If most choose 80, draw the two boxes with a level in each. Then change the call to level = refill(level) and ask again.',
    },
    {
      type: 'slide',
      title: 'What can a function see?',
      table: [
        ['The function wants to', 'What happens'],
        ['Read a local name', 'It uses its own value'],
        ['Read a name that is not local', 'Python looks for a global with that name'],
        ['Assign to a name', 'It creates or changes a local name. The global stays the same'],
        ['Run `level = level + 1` without a parameter `level`', 'UnboundLocalError: the assignment makes `level` local, and it has no value yet'],
      ],
      text: [
        'Pass values that change as arguments. Read a global only for a constant. Write its name in capitals to show that it should not change.',
      ],
      notes: 'State the search order: local first, then global. A function that depends on a changing global can give two answers for the same arguments, which makes it hard to test. The next cell shows an acceptable use, a physical constant.',
    },
    {
      type: 'code',
      title: 'Weight on Mars',
      prompt: '`GRAVITY` is a global constant. The function reads it but does not change it.',
      code: `GRAVITY = 3.7   # m/s^2 on Mars

def weight(mass):
    """Return weight in N of a mass in kg."""
    return mass * GRAVITY

print(weight(900))`,
      output: '3330.0',
      tasks: [
        'Change the constant to 1.6 for the Moon. The program should print 1440.0.',
        'Delete the constant and give the function a second parameter `gravity`. `weight(900, 9.8)` should give 8820.0.',
        'Call your new function three times, for Mars (3.7), the Moon (1.6) and Earth (9.8). Why is this harder with the constant?',
      ],
      notes: 'Both versions are correct Python. Ask when each one is better. If the rover only ever drives on Mars, the constant is clear. If you compare planets, gravity is an input and belongs in the brackets.',
    },
    {
      type: 'question',
      title: 'When is a global read?',
      prompt: 'A pump rate is changed after the function is defined. What does this print?',
      code: `rate = 5

def volume(minutes):
    return rate * minutes

rate = 8
print(volume(10))`,
      options: ['50', '80', 'NameError'],
      answer: 1,
      predict: true,
      why: 'The body runs when the function is called. At that moment `rate` is 8, so the result is 80. Choosing 50 assumes that `def` stores the old value. There is no NameError, because a function may read a global name.',
      notes: 'Trace the program line by line and write the value of rate beside each line. The def line stores the instructions and calculates nothing. Then ask how to make the function safer: pass the rate as an argument.',
    },
    {
      type: 'slide',
      title: 'Functions that call functions',
      text: [
        'A function can call another function. The first one waits, receives the returned value and then continues.',
      ],
      code: `def volume(length, width, depth):
    return length * width * depth

def mass(length, width, depth):
    return 2400 * volume(length, width, depth)`,
      table: [
        ['Step in `mass(4, 2, 0.5)`', 'Value'],
        ['`mass` calls `volume(4, 2, 0.5)` and waits', 'none yet'],
        ['`volume` returns', '4.0 m³'],
        ['`mass` returns 2400 kg/m³ × 4.0 m³', '9600.0 kg'],
      ],
      notes: 'The example is a concrete slab. Draw a box for mass, then a second box for volume beside it, and an arrow that carries 4.0 back. Each small function does one job, so each can be checked by itself.',
    },
    {
      type: 'code',
      title: 'Build one function from another',
      prompt: 'Concrete has a density of 2400 kg per cubic metre. The slab is 4 m by 2 m and 0.5 m deep.',
      code: `def volume(length, width, depth):
    """Return volume in m^3 from lengths in m."""
    return length * width * depth

def mass(length, width, depth):
    """Return the mass in kg of a concrete slab, sizes in m."""
    return 2400 * volume(length, width, depth)

print(mass(4, 2, 0.5))`,
      output: '9600.0',
      tasks: [
        'Also print the volume of the slab. It should be 4.0.',
        'Move the last line to the top of the program and run it. Read the message, then move the line back.',
        'Define `weight_kn(length, width, depth)`. It calls `mass`, multiplies by 9.8 and divides by 1000. Rounded to 1 decimal place, this slab gives 94.1.',
      ],
      notes: 'The second task gives a NameError: the def line has not run yet, so the name does not exist. In the third task, check that students call mass and do not copy 2400 into the new function. One fact should live in one place.',
    },
    {
      type: 'question',
      title: 'Inside first',
      prompt: 'What does this print?',
      code: `def double(x):
    return x * 2

def add_five(x):
    return x + 5

print(double(add_five(3)))`,
      options: ['8', '11', '16'],
      answer: 2,
      predict: true,
      why: 'Python works out the inner call first: `add_five(3)` is 8. Then `double(8)` is 16. Choosing 11 doubles first and then adds five. Choosing 8 stops after the inner call.',
      notes: 'Students who read from left to right choose 11. Compare it with brackets in arithmetic: the innermost is worked out first. Both functions use the name x, and there is no conflict because each x is local.',
    },
    {
      type: 'slide',
      title: 'The math module',
      text: [
        'A module is a collection of functions that somebody has already written and tested. `import math` makes this one available. Write `math.` before each name.',
        'The functions `math.sin`, `math.cos` and `math.tan` expect radians, not degrees.',
      ],
      table: [
        ['You write', 'It gives'],
        ['`math.sqrt(16)`', '4.0'],
        ['`math.pi`', '3.141592653589793'],
        ['`math.ceil(2.1)`', '3, rounded up'],
        ['`math.radians(180)`', '3.141592653589793'],
      ],
      notes: 'Put the import on the first line of the program. The name math.pi is a value, not a function, so it has no brackets. Underline the word radians and tell the class that the next cell contains exactly this mistake.',
    },
    {
      type: 'code',
      title: 'Find the mistake: a ramp that goes down',
      prompt: 'A 10 m ramp slopes up at 30 degrees. Its rise should be half its length. Run the cell and compare.',
      code: `import math

def rise(length, angle):
    """Return rise in m. Length in m, angle in degrees."""
    return length * math.sin(angle)

print(round(rise(10, 30), 2))`,
      output: '-9.88',
      tasks: [
        'Use `math.radians` inside the function so that the program prints 5.0.',
        'A vertical ramp rises by its full length. Check that `rise(10, 90)` gives 10.0.',
        'Define `run(length, angle)` with `math.cos` for the horizontal distance. Rounded to 2 decimal places, `run(10, 60)` should give 5.0.',
      ],
      notes: 'Python gives no error, because 30 is a perfectly good number of radians. The negative rise is the warning. Ask why the conversion belongs inside the function: the docstring promises degrees to the person who calls it.',
    },
    {
      type: 'question',
      title: 'Using a module',
      prompt: 'What happens when this program runs?',
      code: `import math

print(sqrt(16))`,
      options: ['4.0', '4', 'NameError'],
      answer: 2,
      predict: true,
      why: 'The program imports `math`, but the name `sqrt` by itself does not exist. You must write `math.sqrt(16)`, which gives 4.0. Choosing 4.0 or 4 assumes that the import makes every function available without the prefix.',
      notes: 'The prefix says where the function comes from, which helps when two modules use the same name. Fix the line on the projector and run it. Point out that the result is the float 4.0, not 4.',
    },
    {
      type: 'slide',
      title: 'Test with cases you already know',
      text: [
        'A function that runs without an error can still be wrong. Before you use it, call it with inputs whose answers you know from another source.',
        'Choose several cases. One lucky match proves very little.',
      ],
      table: [
        ['Celsius', 'Expected Fahrenheit', 'How you know'],
        ['0', '32', 'Water freezes'],
        ['100', '212', 'Water boils'],
        ['-40', '-40', 'The two scales meet'],
      ],
      notes: 'Stress that the expected answer must not come from the function itself. Good sources are hand calculations, physical facts and tables. Ask the class for a known case for the slab function, for example 1 m by 1 m by 1 m, which gives 2400 kg.',
    },
    {
      type: 'code',
      title: 'Find the mistake: one test passes',
      prompt: 'Each line prints the result and then the expected value. Which test shows the problem?',
      code: `def to_fahrenheit(celsius):
    """Return the temperature in F from celsius."""
    return celsius * 5 / 9 + 32

print(round(to_fahrenheit(0), 1), 'expected 32.0')
print(round(to_fahrenheit(100), 1), 'expected 212.0')`,
      output: '32.0 expected 32.0\n87.6 expected 212.0',
      tasks: [
        'Repair the formula so that both lines match.',
        'Add the test for -40 from the last slide. It should print -40.0.',
        'Define `to_celsius(fahrenheit)` and test it: 32 should give 0.0 and 212 should give 100.0.',
      ],
      notes: 'Ask why the first test passes: zero times any factor is zero, so it cannot detect a wrong factor. The fraction is upside down and should be 9 / 5. Zero is a useful test, but never the only one.',
    },
    {
      type: 'question',
      title: 'Which evidence is strongest?',
      prompt: 'You have written `circle_area(radius)`. Which check gives the best evidence that it is correct?',
      options: [
        'Radii 0, 1 and 2 match areas worked out by hand',
        'It runs without an error for a radius of 3',
        'Radius 0 gives 0, and nothing else is checked',
      ],
      answer: 0,
      why: 'Three cases with independent answers can expose most mistakes. A program can run without an error and still be wrong. Radius 0 gives 0 even if you forget π or forget to square the radius.',
      notes: 'Ask which wrong formulas would pass each check. The formula π × r passes for 0 and also for 1, so radius 2 is the case that exposes it. Students should leave with the habit of asking what a test could miss.',
    },
    {
      type: 'code',
      title: 'Put it together',
      prompt: 'Water moves at 2 m/s through a pipe with a diameter of 0.1 m. One function finds the area and the other uses it.',
      code: `import math

def pipe_area(diameter):
    """Return area in m^2 from diameter in m."""
    radius = diameter / 2
    return math.pi * radius ** 2

def flow_rate(diameter, speed):
    """Return flow in L/s. Diameter in m, speed in m/s."""
    return pipe_area(diameter) * speed * 1000

print(round(flow_rate(0.1, 2), 1), 'L/s')`,
      output: '15.7 L/s',
      tasks: [
        'Test `pipe_area` with a known case: a diameter of 2 m has a radius of 1 m, so the area should be π, about 3.14.',
        'Double the pipe diameter to 0.2 m. Predict the flow first. It should be 62.8 L/s, not 31.4.',
        'Define `fill_time(litres, diameter, speed)` that calls `flow_rate` and returns seconds. A 1000 L tank with the original pipe takes 63.7 s.',
      ],
      notes: 'Go through the units: square metres times metres per second gives cubic metres per second, and 1000 converts to litres. In the second task the diameter is squared, so the flow is four times larger. Ask where radius lives and whether the last line could print it.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        'Parameters and names assigned in a function are local and end with the call',
        'A function can read a global name, but assigning creates a local one',
        'Small functions that call each other can be checked one at a time',
        '`math.sin`, `math.cos` and `math.tan` expect radians',
        'Test with several cases whose answers you know from another source',
      ],
      text: ['Next lecture: programs that make decisions with `if`, `elif` and `else`.'],
      notes: 'Ask each student to choose one function from today and write down one more test for it. Next week the functions will choose between different actions.',
    },
  ],
};

export default { week: 3, topic: 'Functions and scope', lectures: [a, b] };
