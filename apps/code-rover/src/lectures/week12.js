// Week 12 · Classes and objects. See validate.js for the block format.
const a = {
  id: 'w12a',
  title: 'Build your own objects',
  summary: 'Define a class with __init__ and methods, create several objects from it and trace how each one keeps its own data.',
  blocks: [
    {
      type: 'slide',
      title: 'Build your own objects',
      text: [
        'Python gives you numbers, lists and arrays. It has no pump, battery or rover. Today you will define them yourself.',
      ],
      points: [
        'Tell an attribute from a method',
        'Define a class with `__init__`',
        'Explain what `self` refers to',
        'Write methods that use or change the data of an object',
      ],
      notes: 'Say that this week adds no new calculations. It adds a way to organise a program that describes real equipment. Tell them that the word self confuses almost everyone at first and that you will trace it slowly.',
    },
    {
      type: 'question',
      title: 'From last week: a running total',
      prompt: 'Each flow is held for 10 s. What does this print?',
      code: `import numpy as np
flow = np.array([2, 3, 1])   # L/s
print(np.cumsum(flow * 10))`,
      options: ['60', '[2 5 6]', '[20 50 60]'],
      answer: 2,
      predict: true,
      why: 'The volumes are 20, 30 and 10 L, so the running totals are 20, 50 and 60 L. The answer 60 is only the final total. The answer [2 5 6] forgets to multiply by the time.',
      notes: 'Give 30 seconds. Ask what the units of the output are. If [2 5 6] is popular, repeat the rule from last week: multiply the rate by the time step before you add.',
    },
    {
      type: 'slide',
      title: 'You already use objects',
      text: [
        'An object keeps data together with the functions that work on it. You reach both with a dot.',
      ],
      table: [
        ['You write', 'Kind', 'What it does'],
        ['`data.shape`', 'attribute', 'reads a value stored with the array'],
        ['`data.mean()`', 'method', 'runs a function on the array'],
        ['`loads.append(4)`', 'method', 'changes the list'],
      ],
      points: ['An attribute is data. It has no brackets', 'A method is a function that belongs to an object. Call it with brackets'],
      notes: 'Ask the class for other methods they have used: split, strip, sort, max. Everything after the dot belongs to the object before the dot. Brackets mean "do it", as with any function.',
    },
    {
      type: 'code',
      title: 'Attributes and methods you know',
      prompt: 'Find one attribute and two different methods in this program.',
      code: `import numpy as np
loads = [12, 7, 9]   # kN
loads.append(4)
print(loads)
data = np.array(loads)
print(data.shape)
print(data.mean())`,
      output: '[12, 7, 9, 4]\n(4,)\n8.0',
      tasks: [
        'Print the largest load with a method of `data`. It should be 12.',
        'Remove the brackets after `mean`. Python prints a description of the method instead of 8.0. Why?',
        'Put the brackets back, then print `loads.shape`. Read the last line of the error message.',
      ],
      notes: 'shape is the attribute. append and mean are the methods. The third task gives an AttributeError: a list has no attribute called shape. They will meet this message again soon, so read it aloud together.',
    },
    {
      type: 'slide',
      title: 'A class describes a kind of object',
      text: [
        'A class is like an engineering drawing. It says what every pump has. An object is one actual pump made from the drawing.',
        '`__init__` runs when you create an object and stores its starting data. It has two underscores on each side.',
      ],
      code: `class Pump:
    def __init__(self, name, flow):
        self.name = name
        self.flow = flow

inlet = Pump('Inlet', 12)`,
      notes: 'Point at the last line first: the class name used like a function creates one object. Class names start with a capital letter by convention. Say init aloud as "initialise". Tell them that self is explained after they have run it once.',
    },
    {
      type: 'code',
      title: 'Create your first object',
      prompt: 'The class describes a pump. The line after it creates one, and the last line reads its two attributes.',
      code: `class Pump:
    def __init__(self, name, flow):
        self.name = name
        self.flow = flow   # L/min

inlet = Pump('Inlet', 12)
print(inlet.name, inlet.flow)`,
      output: 'Inlet 12',
      tasks: [
        'Create a second pump called `outlet` with the name Outlet and a flow of 9. Print both of its attributes.',
        'Directly below the line that creates `inlet`, add `inlet.flow = 15`. The output for `inlet` should become Inlet 15.',
        'Create a pump with `Pump(\'Spare\')`. Which argument does the error message say is missing?',
      ],
      notes: 'Walk around and check for underscores: some students type only one on each side. In the second task an attribute is assigned like any other name. The third task gives a TypeError that names flow, as with any function call.',
    },
    {
      type: 'slide',
      title: 'What self means',
      text: [
        '`self` is the object that is being created or used. `self.flow = flow` means: store the value of the parameter `flow` in this object, under the name `flow`.',
      ],
      table: [
        ['Step', 'What Python does for `Pump(\'Inlet\', 12)`'],
        ['1', 'Makes a new, empty object'],
        ['2', 'Calls `__init__` with that object as `self`, \'Inlet\' as `name` and 12 as `flow`'],
        ['3', 'Stores \'Inlet\' and 12 in the object as `self.name` and `self.flow`'],
        ['4', 'Gives the finished object back, and `inlet` now refers to it'],
      ],
      notes: 'Draw an empty box, then write name and flow inside it as you go through the steps. Draw a second box for another pump. You give two arguments but __init__ has three parameters: Python supplies self.',
    },
    {
      type: 'question',
      title: 'Two objects from one class',
      prompt: 'What does this print?',
      code: `class Tank:
    def __init__(self, level):
        self.level = level

a = Tank(5)
b = Tank(8)
a.level = a.level + 1
print(a.level, b.level)`,
      options: ['6 9', '6 8', '5 8'],
      answer: 1,
      predict: true,
      why: 'Each object keeps its own `level`. Changing `a.level` does not touch `b`. The answer 6 9 treats the level as shared by all tanks. The answer 5 8 ignores the change.',
      notes: 'Draw two boxes labelled a and b, each with a level inside. Change only the number in box a. If 6 9 was popular, ask whether filling one real tank fills every tank built from the same drawing.',
    },
    {
      type: 'code',
      title: 'Find the missing data',
      prompt: 'This program should print the capacity of a battery. Run it and read the last line of the message.',
      code: `class Battery:
    def __init__(self, capacity):
        capacity = capacity   # Wh

pack = Battery(800)
print(pack.capacity)`,
      output: '',
      error: 'AttributeError',
      tasks: [
        'What does the message say that the object does not have? Which line should have stored it?',
        'Fix that line so that the program prints 800.',
        'Give the battery a second attribute, `voltage`, and create a 24 V pack. Print the capacity in Ah, which is Wh divided by V, to 1 decimal place. It should be 33.3.',
      ],
      notes: 'The line sets a local name to itself, and the local name disappears when __init__ ends, as in Week 3. Only self.capacity stores data in the object. Notice that the error is reported on the last line, although the mistake is on line 3.',
    },
    {
      type: 'slide',
      title: 'Methods use the data of the object',
      text: [
        'A method is a function defined inside a class. Its first parameter is always `self`, so it can reach the data of the object.',
        'When you call it, put the object before the dot. Do not write `self` in the brackets.',
      ],
      code: `class Pump:
    # __init__ as before
    def volume(self, minutes):
        return self.flow * minutes

inlet.volume(5)     # the call: self is inlet, minutes is 5`,
      notes: 'Draw an arrow from inlet to self and from 5 to minutes. Stress the indentation: the method is inside the class, at the same level as __init__. A method can return a value like any other function.',
    },
    {
      type: 'code',
      title: 'Give the pump a method',
      prompt: 'The method already knows the flow of the pump. You only give it the time.',
      code: `class Pump:
    def __init__(self, flow):
        self.flow = flow   # L/min

    def volume(self, minutes):
        return self.flow * minutes

inlet = Pump(12)
print(inlet.volume(5), 'L')`,
      output: '60 L',
      tasks: [
        'Print the volume after 10 minutes. It should be 120 L.',
        'Create a second pump with a flow of 20 L/min. Print the volume that both pumps move together in 5 minutes. It should be 160 L.',
        'Add a method `time_to_fill(self, litres)` that returns the minutes needed. For `inlet` and 600 L it should return 50.0.',
      ],
      notes: 'Check the units in the method: L/min times min is L. For the third task, let students work out the units first: L divided by L/min gives min. A common mistake is to write flow without self, which gives a NameError.',
    },
    {
      type: 'question',
      title: 'What is self here?',
      prompt: 'While Python runs `drain.volume(4)`, what does `self` refer to?',
      code: `class Pump:
    def __init__(self, flow):
        self.flow = flow

    def volume(self, minutes):
        return self.flow * minutes

inlet = Pump(12)
drain = Pump(7)
print(drain.volume(4))`,
      options: ['The number 4', 'The pump called `drain`', 'The first pump that was created', 'The class `Pump`'],
      answer: 1,
      why: 'The object before the dot becomes `self`, so `self.flow` is 7 and the program prints 28. The number 4 goes to `minutes`. The order in which the pumps were created does not matter. The class is the description, and it has no flow of its own.',
      notes: 'Ask students to predict the printed number as well: 28. Anyone who expects 48 has self pointing at inlet. Repeat the rule: look at what is before the dot.',
    },
    {
      type: 'slide',
      title: 'Methods can change the object',
      text: [
        'Some methods answer a question and return a value. Others change the data of the object. The change stays after the method ends.',
      ],
      code: `class Tank:
    # __init__ as before
    def drain(self, litres):
        self.level = self.level - litres`,
      table: [
        ['Method', 'Effect', 'How you use it'],
        ['`volume(5)`', 'returns a value, object unchanged', '`v = inlet.volume(5)`'],
        ['`drain(30)`', 'changes `level`, returns nothing', '`tank.drain(30)`'],
      ],
      notes: 'Connect this to lists: append changes the list and returns nothing, in the same way. The data inside an object at one moment is called its state. Ask for another example of state: battery charge, position, valve open or closed.',
    },
    {
      type: 'question',
      title: 'Trace the state',
      prompt: 'What does this print?',
      code: `class Tank:
    def __init__(self, level):
        self.level = level

    def drain(self, litres):
        self.level = self.level - litres

tank = Tank(100)
tank.drain(30)
tank.drain(20)
print(tank.level)`,
      options: ['80', '100', '50'],
      answer: 2,
      predict: true,
      why: 'The object remembers its level between calls: 100, then 70, then 50. The answer 80 starts again from 100 for the second call. The answer 100 treats the change as lost when the method ends.',
      notes: 'Write the level after each line on the board: 100, 70, 50. If 100 is popular, compare with a local variable from Week 3: a local name disappears, but self.level belongs to the object and stays.',
    },
    {
      type: 'code',
      title: 'One argument too many?',
      prompt: 'You give `drain` one argument, but Python says that you gave two. Run it, read the message, then find the cause.',
      code: `class Tank:
    def __init__(self, level):
        self.level = level   # L

    def drain(litres):
        self.level = self.level - litres

tank = Tank(100)
print(tank.level)
tank.drain(30)
print(tank.level)`,
      output: '100',
      error: 'TypeError',
      tasks: [
        'Which two values did Python pass to `drain`? One of them is 30.',
        'Fix the `def drain` line. The program should print 100 and then 70.',
        'Add a method `fill(self, litres)`. Fill the tank with 50 L after draining it. It should finish at 120.',
      ],
      notes: 'The message says that drain takes 1 positional argument but 2 were given. Python always passes the object first, so tank.drain(30) passes tank and 30. Tell them to remember this message: it nearly always means that self is missing from a def line.',
    },
    {
      type: 'question',
      title: 'What does the method return?',
      prompt: 'What does the last line print?',
      code: `class Tank:
    def __init__(self, level):
        self.level = level

    def drain(self, litres):
        self.level = self.level - litres

tank = Tank(100)
print(tank.drain(30))`,
      options: ['None', '70', '30'],
      answer: 0,
      predict: true,
      why: 'The method changes `tank.level` to 70 but has no `return`, so the call gives back `None`. To see the 70, print `tank.level`. The answer 30 is the argument, which nothing returns.',
      notes: 'This is the return versus print distinction from Week 3 in a new place. Follow up with this question: after this program, what is tank.level? It is 70, because the method still ran.',
    },
    {
      type: 'code',
      title: 'Put it together: a rover',
      prompt: 'The rover uses 0.2 Wh for each metre. One call to `drive` updates both the distance and the battery.',
      code: `class Rover:
    def __init__(self, battery):
        self.battery = battery   # Wh
        self.distance = 0        # m

    def drive(self, metres):
        self.distance = self.distance + metres
        self.battery = self.battery - 0.2 * metres

scout = Rover(100)
scout.drive(150)
print(scout.distance, 'm', scout.battery, 'Wh')`,
      output: '150 m 70.0 Wh',
      tasks: [
        'Drive another 100 m before printing. The output should be 250 m 50.0 Wh.',
        'Create a second rover with a 300 Wh battery and drive it 500 m. Print both rovers and check that the first one has not changed.',
        'Add a method `range_left` that returns how many metres the rover can still drive. After `scout` has driven 250 m, it should return 250, or very close to it.',
      ],
      notes: 'Point out that distance starts at 0 for every rover, so it is not a parameter. In the second task the second rover finishes with 200.0 Wh. For the third task: Wh divided by Wh/m gives m. The remaining 50 Wh gives 250 m. Ask early finishers what happens after scout.drive(1000).',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        'A class is the description. An object is one thing made from it, with its own data',
        '`__init__` runs when the object is created and stores the starting data with `self.name = value`',
        '`self` is the object before the dot in the call',
        'Every method has `self` as its first parameter. You do not pass it yourself',
        'A method can return a value, change the state of the object, or do both',
      ],
      text: ['Next lecture: printing objects clearly, many objects in a list, and objects that contain other objects.'],
      notes: 'Ask whether anyone found that scout.drive(1000) gives a negative battery charge. The class allows it, although a real rover does not. Say that next lecture fixes this.',
    },
  ],
};

const b = {
  id: 'w12b',
  title: 'Objects that work together',
  summary: 'Print objects clearly, keep them in lists and inside each other, protect their state and decide when a class is worth writing.',
  blocks: [
    {
      type: 'slide',
      title: 'Objects that work together',
      text: [
        'One object is useful. Real systems have many: a rack of batteries, the loads on a beam, a rover with a motor and a battery.',
      ],
      points: [
        'Choose what `print` shows for an object with `__str__`',
        'Loop over a list of objects',
        'Put one object inside another',
        'Write methods that keep the state of an object possible',
        'Decide when a class is worth writing',
      ],
      notes: 'Remind the class of the rover from last lecture that could finish with a negative battery charge. Say that by the end of today its class will not allow that.',
    },
    {
      type: 'question',
      title: 'From last lecture: which power?',
      prompt: 'What does this print?',
      code: `class Motor:
    def __init__(self, power):
        self.power = power   # W

    def energy(self, hours):
        return self.power * hours

fan = Motor(50)
fan.power = 60
print(fan.energy(2))`,
      options: ['100', 'None', '120'],
      answer: 2,
      predict: true,
      why: 'The method reads `self.power` when it is called, and by then it is 60. So 60 × 2 = 120 Wh. The answer 100 uses the starting value. The answer None would be right only if the method had no `return`.',
      notes: 'Trace the state: power is 50, then 60, then the method reads it. If 100 is popular, stress that __init__ runs once, when the object is created, and does not fix the value for ever.',
    },
    {
      type: 'slide',
      title: 'Choose what print shows',
      text: [
        'By default, printing your own object shows something like `<__main__.Sensor object at 0x7f3a>`. That does not help anyone.',
        'Define a method called `__str__` that returns a string. `print` calls it for you.',
      ],
      code: `class Sensor:
    # __init__ as before
    def __str__(self):
        return f'{self.name}: {self.value} C'`,
      notes: 'The double underscores mark methods that Python calls for you, like __init__. Underline the word return: __str__ gives a string back and print displays it. The long number in the default text is a memory address and has no engineering meaning.',
    },
    {
      type: 'code',
      title: 'A sensor that prints itself',
      prompt: 'The last line prints the object itself, not one of its attributes.',
      code: `class Sensor:
    def __init__(self, name, value):
        self.name = name
        self.value = value   # deg C

    def __str__(self):
        return f'{self.name}: {self.value} C'

inlet = Sensor('Inlet', 21.5)
print(inlet)`,
      output: 'Inlet: 21.5 C',
      tasks: [
        'Set `inlet.value` to 23.0 and print the object again. The text should show the new value.',
        'Change `__str__` so that a value of 21.5 is shown as Inlet reads 21.5 C.',
        'Rename `__str__` to `text`. What does `print(inlet)` show now? What must you write to see the old text?',
      ],
      notes: 'In the third task Python no longer recognises the method, so print shows the default text. They must write print(inlet.text()). Rename it back before moving on.',
    },
    {
      type: 'question',
      title: 'When is the text made?',
      prompt: '`str(pump)` returns the text from `__str__`. What does this print?',
      code: `class Pump:
    def __init__(self, flow):
        self.flow = flow

    def __str__(self):
        return f'Flow {self.flow} L/min'

pump = Pump(12)
label = str(pump)
pump.flow = 20
print(label)`,
      options: ['Flow 12 L/min', 'Flow 20 L/min', 'Flow {self.flow} L/min'],
      answer: 0,
      predict: true,
      why: 'The text was made when `str(pump)` ran, and the flow was 12 at that moment. `label` is an ordinary string, so it does not change later. `print(pump)` would show 20. In an f-string, the part in curly brackets is replaced by its value.',
      notes: 'Compare with variables in Week 2: a name keeps the value it was given. Ask what to change so that the program prints 20: move the label line below the change, or print the pump.',
    },
    {
      type: 'code',
      title: 'Find and fix the error',
      prompt: 'The text appears, and then the program fails. Read the last line of the message.',
      code: `class Pump:
    def __init__(self, name, flow):
        self.name = name
        self.flow = flow   # L/min

    def __str__(self):
        print(f'{self.name}: {self.flow} L/min')

inlet = Pump('Inlet', 12)
print(inlet)`,
      output: 'Inlet: 12 L/min',
      error: 'TypeError',
      tasks: [
        'The message says that `__str__` returned a non-string. What did it return?',
        'Change one line inside `__str__` so that the text prints once with no error.',
        'Add a second pump and print both objects with a single `print`. Use a comma between them.',
      ],
      notes: 'The method displays the text itself and returns None. print then receives None instead of a string and stops. The fix is to return the f-string. This is the return versus print mistake again, so ask a student to explain it in their own words.',
    },
    {
      type: 'slide',
      title: 'A list of objects',
      text: [
        'Without objects you need one list for names and another for masses. If you sort or delete from one and forget the other, the data no longer matches.',
        'With a list of objects, each name stays with its mass.',
      ],
      code: `for load in loads:
    print(load.name, load.mass)`,
      table: [
        ['Expression', 'What it is'],
        ['`loads`', 'the list'],
        ['`loads[0]`', 'the first object'],
        ['`loads[0].mass`', 'the mass of the first object'],
      ],
      notes: 'Read loads[0].mass from left to right: take the list, take its first item, take the mass of that item. Ask how they would write the name of the last load: loads[-1].name.',
    },
    {
      type: 'code',
      title: 'Loads on a platform',
      prompt: 'Each object holds the name and mass of one load. The loop visits every object and adds up the masses.',
      code: `class Load:
    def __init__(self, name, mass):
        self.name = name
        self.mass = mass   # kg

loads = [Load('Motor', 40), Load('Pump', 25), Load('Frame', 60)]
total = 0
for load in loads:
    total = total + load.mass
print('Total:', total, 'kg')`,
      output: 'Total: 125 kg',
      tasks: [
        'After the list is created, append a load called Cargo with a mass of 30 kg. The total should be 155 kg.',
        'Inside the loop, print the names of the loads that are heavier than 30 kg.',
        'Find the heaviest load and print its name. Start with `heaviest = loads[0]` and replace it in a loop. It should be Frame.',
      ],
      notes: 'For the first task the line is loads.append(Load(\'Cargo\', 30)). For the third task, the loop compares load.mass with heaviest.mass and stores the whole object. Listen for students who store only the mass and then cannot print the name.',
    },
    {
      type: 'question',
      title: 'Change every object',
      prompt: 'What does this print?',
      code: `class Tank:
    def __init__(self, level):
        self.level = level

tanks = [Tank(50), Tank(30)]
for tank in tanks:
    tank.level = tank.level - 10
print(tanks[0].level, tanks[1].level)`,
      options: ['50 30', '40 20', '40 30'],
      answer: 1,
      predict: true,
      why: 'In each pass, `tank` is a second name for an object in the list, not a copy of it. Changing its level changes the object in the list. The answer 50 30 assumes a copy. The answer 40 30 changes only the first tank.',
      notes: 'Draw the list with arrows to two boxes, then draw the name tank pointing at each box in turn. This is the idea of two names for one list from Week 5. It works because the loop changes an attribute. Writing tank = something else would not change the list.',
    },
    {
      type: 'slide',
      title: 'An object inside an object',
      text: [
        'A rover has a battery. The battery is an object with its own data, so store it as an attribute of the rover.',
        'Read a chain of dots from left to right.',
      ],
      code: `pack = Battery(100)
scout = Rover(pack)
scout.battery.charge     # the charge of the battery of scout`,
      notes: 'Draw a large box for the rover with an arrow to a smaller box for the battery. The word to listen for is "has": a rover has a battery, a bridge has beams. Ask for an example from their own discipline.',
    },
    {
      type: 'code',
      title: 'A rover with a battery',
      prompt: 'The rover travels 5 m for each Wh. Driving changes the battery that is inside the rover.',
      code: `class Battery:
    def __init__(self, charge):
        self.charge = charge   # Wh

class Rover:
    def __init__(self, battery):
        self.battery = battery

    def drive(self, metres):
        used = metres / 5      # Wh
        self.battery.charge = self.battery.charge - used

scout = Rover(Battery(100))
scout.drive(200)
print(scout.battery.charge, 'Wh')`,
      output: '60.0 Wh',
      tasks: [
        'Drive another 50 m before printing. The charge should be 50.0 Wh.',
        'Swap the battery: after driving, set `scout.battery` to a new battery with 150 Wh. Print the charge.',
        'Go back to the original program. Give `Battery` a method `use(self, energy)` that lowers the charge, and call it from `drive`. The output should still be 60.0 Wh.',
      ],
      notes: 'Trace the inner line slowly: self is the rover, self.battery is its battery, self.battery.charge is a number. In the third task drive contains self.battery.use(metres / 5). This is better design, because the battery now looks after its own charge.',
    },
    {
      type: 'question',
      title: 'Two rovers, one battery',
      prompt: 'What does this print?',
      code: `class Battery:
    def __init__(self, charge):
        self.charge = charge

class Rover:
    def __init__(self, battery):
        self.battery = battery

pack = Battery(100)
a = Rover(pack)
b = Rover(pack)
a.battery.charge = 60
print(b.battery.charge)`,
      options: ['100', '60', '40'],
      answer: 1,
      predict: true,
      why: 'Only one `Battery` was created, and both rovers refer to it. A change through `a` is visible through `b`. The answer 100 assumes that each rover received its own copy. The answer 40 treats 60 as an amount to take away, but the line sets the charge.',
      notes: 'Count the calls to Battery in the code: one call, so one battery. Ask how to give each rover its own battery: call Battery(100) twice. Shared objects are sometimes what you want, for example two pumps on one tank.',
    },
    {
      type: 'slide',
      title: 'Keep the state possible',
      text: [
        'A tank cannot hold −30 L. A battery cannot be charged past its capacity. Python does not know this, so the class must check.',
        'Put the check in the method that makes the change. Every part of the program that uses the method is then protected.',
      ],
      points: [
        'Decide the rule, for example 0 ≤ level ≤ capacity',
        'Check the rule in every method that changes the level',
        'Change the state through methods, not with `tank.level = ...` from outside',
      ],
      notes: 'The rule that must always be true for an object is worth writing in a comment in the class. Python will not stop anyone from writing tank.level = -5 outside the class. Using the methods is an agreement between programmers.',
    },
    {
      type: 'code',
      title: 'An impossible tank',
      prompt: 'This program runs without an error, but its answer cannot be true. Make `drain` obey the rule that the level is never below 0.',
      code: `class Tank:
    def __init__(self, level):
        self.level = level   # L

    def drain(self, litres):
        self.level = self.level - litres

tank = Tank(50)
tank.drain(80)
print(tank.level, 'L')`,
      output: '-30 L',
      tasks: [
        'How much water can really leave this tank? What should the program print?',
        'In `drain`, add an `if` that sets the level to 0 when `litres` is more than the level, and an `else` that subtracts as before. The program should print 0 L.',
        'Test the normal case too: create a tank with 50 L, drain 20 L and use `assert` to check that the level is 30.',
      ],
      notes: 'At most 50 L can leave, so the level is 0 L. Without the else, the subtraction still runs after the level is set to 0. Ask which other test matters: draining exactly 50 L, the boundary value.',
    },
    {
      type: 'question',
      title: 'A tank with a limit',
      prompt: '`min` returns the smaller of its two arguments. What does this print?',
      code: `class Tank:
    def __init__(self, capacity):
        self.capacity = capacity
        self.level = 0

    def fill(self, litres):
        self.level = min(self.level + litres, self.capacity)

tank = Tank(100)
tank.fill(70)
tank.fill(50)
print(tank.level)`,
      options: ['120', '70', '100'],
      answer: 2,
      predict: true,
      why: 'After the first call the level is 70. In the second call, 70 + 50 = 120 is more than the capacity, so `min` gives 100. The answer 120 ignores the limit. The answer 70 assumes that the whole second fill is refused, but this method fills as far as it can.',
      notes: 'Ask what min returns in each call: min(70, 100), then min(120, 100). Discuss the design choice for a minute. Filling to the limit, refusing the whole amount and reporting an overflow are all reasonable, but the class must do one of them consistently.',
    },
    {
      type: 'slide',
      title: 'When is a class worth it?',
      text: ['A class adds lines and ideas to a program. Use the simplest tool that does the job.'],
      table: [
        ['You have', 'Use'],
        ['One calculation with inputs and a result', 'a function'],
        ['Many numbers of the same kind', 'a NumPy array'],
        ['A few labelled values that nothing acts on', 'a dictionary'],
        ['Several similar things, each with data that changes and actions of its own', 'a class'],
      ],
      notes: 'Say that a program made only of functions is not worse. Good signs that a class would help: the same group of arguments is passed to many functions, or several dictionaries have the same keys and the same functions act on them.',
    },
    {
      type: 'question',
      title: 'Which job suits a class?',
      prompt: 'Which of these jobs gains most from writing a class?',
      options: [
        'Convert one temperature from Celsius to kelvin',
        'Track 20 batteries as each one is charged and used',
        'Find the mean of 1000 pressure readings',
      ],
      answer: 1,
      why: 'Each battery has its own state, which changes over time, and the same actions apply to all of them. The conversion is one calculation, so a function is enough. The mean of many numbers is one NumPy method call.',
      notes: 'Ask students to name the attributes and methods of the battery class before you continue. Expect charge and capacity, then use and recharge. The next example builds part of it.',
    },
    {
      type: 'code',
      title: 'Put it together: a battery rack',
      prompt: 'Each battery is asked to supply 60 Wh. `max` keeps the charge from going below 0, and `__str__` prints the state.',
      code: `class Battery:
    def __init__(self, name, charge):
        self.name = name
        self.charge = charge   # Wh

    def use(self, energy):
        self.charge = max(self.charge - energy, 0)

    def __str__(self):
        return f'{self.name}: {self.charge} Wh'

rack = [Battery('A', 100), Battery('B', 40)]
for battery in rack:
    battery.use(60)
    print(battery)`,
      output: 'A: 40 Wh\nB: 0 Wh',
      tasks: [
        'Add battery C with 250 Wh to the rack. Its line should read C: 190 Wh.',
        'Add a method `is_empty` that returns `True` when the charge is 0. After the loop, print the name of every empty battery. Only B is empty.',
        'Battery B could not supply all 60 Wh. Make `use` return the energy it really supplied, and print the total for the rack. With A, B and C it should be 160 Wh.',
      ],
      notes: 'Check task two for the brackets: battery.is_empty without them is always treated as true. For the third task, work out the supplied energy before the charge changes: min(energy, self.charge). A supplies 60, B supplies 40 and C supplies 60.',
    },
    {
      type: 'slide',
      title: 'What to take away',
      points: [
        '`__str__` returns the text that `print` shows for an object',
        'A list of objects keeps the data for each thing together',
        'An attribute can be another object. Read a chain of dots from left to right',
        'Methods that change the state should keep it physically possible',
        'Write a class when several similar things have changing data and shared actions',
      ],
      text: ['Next week: simulation and chance. You will use random numbers to estimate how likely something is.'],
      notes: 'Return to the rover with the negative battery charge and ask where the check belongs: in the use method of the battery. Close by asking for one thing in their own field that would make a good class, with two attributes and one method.',
    },
  ],
};

export default { week: 12, topic: 'Classes and objects', lectures: [a, b] };
