import { traceCard } from './study-bank.js';
import { intervention } from './constellation.js';

// Private examples use related operations on other inputs. A student may
// practise a stage only after it has closed.
const repairs = [
  [
    ['Count equal groups with multiplication.', 'print(5 * 4)', 20],
    ['Evaluate the sum in brackets before multiplying.', 'print((5 + 1) * 4)', 24],
    ['Compare squaring with doubling.', 'print(5 ** 2)', 25],
  ],
  [
    ['Convert a numeric string before adding.', 'tag = "40"\nprint(int(tag) + 3)', 43],
    ['Track the original and the reassigned name separately.', 'a = 5\nb = a\nb += 4\nprint(a, b)', '5 9'],
    ['Joining strings preserves every digit.', 'a = "40"\nprint(a + "3")', 403],
  ],
  [
    [
      'Use return to send the product back to the caller.',
      'def power(k):\n    return 4 * k\nprint(power(3))',
      12,
    ],
    ['Match positional arguments to parameters.', 'def gap(a,b):\n    return b - a\nprint(gap(2,8))', 6],
    [
      'A local assignment leaves the outer value unchanged.',
      'def gain(x):\n    x += 2\n    return x\nx = 3\nprint(x, gain(x))',
      '3 5',
    ],
  ],
  [
    ['Check equality at the limit.', 'x = 4\nprint(x >= 4)', true],
    ['Trace the final pass through a while loop.', 'x = 7\nwhile x >= 3:\n    x -= 2\nprint(x)', 1],
    [
      'Count passes separately from the loop variable.',
      'x = 8\nsteps = 0\nwhile x > 0:\n    steps += 1\n    x -= 2\nprint(steps)',
      4,
    ],
  ],
  [
    ['Count list positions from zero.', 'print([10,20,30][1])', 20],
    ['Stop before the slice endpoint.', 'x = [1,4,7,8]\nprint(sum(x[1:3]))', 11],
    ['Copy before changing a shared list.', 'x = [4,5]\ny = x[:]\ny.append(6)\nprint(len(x))', 2],
  ],
  [
    ['The range stop is excluded.', 'print(sum(range(1, 5)))', 10],
    ['Remove whitespace from both ends of a file field.', 'print(len(" 12 ".strip()))', 2],
    [
      'Accumulate every line, including the first.',
      's = 0\nfor line in ["7","3"]:\n    s += int(line)\nprint(s)',
      10,
    ],
  ],
  [
    ['Use the key to retrieve one value.', 'print({"w":5,"v":2}["w"])', 5],
    ['Choose a default when a key is missing.', 'print({"w":5}.get("v", 4))', 4],
    [
      'Update an existing value without dropping the original count.',
      'a = {"w":5}\na["w"] += 7\nprint(a["w"])',
      12,
    ],
  ],
  [
    ['Index a column across every row.', 'a = np.array([[2,5],[1,8]])\nprint(int(a[:,1].sum()))', 13],
    ['Scale every element before adding.', 'a = np.array([3,5])\nprint(int((a*4).sum()))', 32],
    [
      'Reduce along axis zero to total each column.',
      'a = np.array([[2,5],[1,8]])\nprint(int(a.sum(axis=0)[0]))',
      3,
    ],
  ],
  [
    ['Test equality at a filter boundary.', 'a = np.array([1,3,5])\nprint(int(a[a >= 3].sum()))', 8],
    [
      'Read the time at the lowest point.',
      't = np.array([2,4,6])\ny = np.array([3,5,1])\nprint(int(t[y.argmin()]))',
      6,
    ],
    [
      'Use the horizontal coordinate as a mask for vertical data.',
      'x = np.array([0,1,2])\ny = np.array([4,2,5])\nprint(int(y[x>=1].sum()))',
      7,
    ],
  ],
  [
    ['Focus on error magnitude.', 'print(abs(4 - 7))', 3],
    [
      'Divide by the reference value to get relative error.',
      'ref = 20\nprint(round(100 * abs(15-ref) / ref))',
      25,
    ],
    ['Find a mean by sharing the total across readings.', 'x = [5,6,10]\nprint(sum(x) / len(x))', '7.0'],
  ],
  [
    ['Subtract the start from the end, preserving the sign.', 'x = [10,4]\nprint(x[1]-x[0])', -6],
    ['Divide the distance by elapsed time.', 'print(24 / 6)', '4.0'],
    [
      'Use matching time and position intervals.',
      't = [0,2,6]\nx = [3,4,20]\nprint((x[2]-x[1])/(t[2]-t[1]))',
      '4.0',
    ],
  ],
  [
    [
      'Set each instance attribute from the constructor argument.',
      'class Car:\n    def __init__(self, v):\n        self.v = v\nprint(Car(3).v)',
      3,
    ],
    [
      'Add to the existing attribute inside a method.',
      'class Car:\n    def add(self):\n        self.v += 3\na = Car()\na.v = 4\na.add()\nprint(a.v)',
      7,
    ],
    [
      'Construct a second object for independent state.',
      'class Car:\n    pass\na = Car()\na.v = 4\nb = Car()\nb.v = 6\nprint(a.v)',
      4,
    ],
  ],
  [
    ['Check whether a threshold includes its endpoint.', 'print(sum(x<=3 for x in [1,3,5,8]))', 2],
    ['Convert hits and sample size to a percentage.', 'hits = 3\nprint(100 * hits // 4)', 75],
    ['Count every trial in the denominator.', 'a = [1,0,1,0]\nprint(100 * sum(a) // len(a))', 50],
  ],
  [
    ['Copy before writing to a list.', 'a = [4,2]\nb = a.copy()\nb[0] = 9\nprint(sum(a))', 6],
    ['Exclude the last reading with a negative slice stop.', 'a = [5,4,1]\nprint(sum(a[:-1]))', 9],
    [
      'Increment on every match.',
      's = 0\nfor x in [3,4,6,8]:\n    if x % 2 == 0:\n        s += 1\nprint(s)',
      3,
    ],
  ],
];
const extra={
  cascade:[
    ['power = 7\nprint(9 - power)',2,'Subtract the supply from the demand before tracing the pumps.'],
    ['gap = 2\npumps = 8\nprint(pumps - gap)',6,'A missing power unit takes one pump offline.'],
    ['power_gap = 2\npumps = 6 - power_gap\nprint(7 - (6 - pumps))',5,'Follow the shortage through both links.']
  ],
  exchange:[
    ['cash = 16\nprint(cash - 3 * 4)',4,'A purchase reduces cash by quantity times price.'],
    ['ore = 3\nprint(ore + 2 - 1)',4,'Track stock separately from credit.'],
    ['cash = 9\nore = 2\nprint(cash + ore * 5)',19,'Value the remaining ore at the last price.']
  ],
  sabotage:[
    ['x = 0\nprint(2 * x + 3)',3,'Zero is a useful test of the offset.'],
    ['x = 5\nprint(3 * x + 1 - 15)',1,'Subtract the observation from the expected value.'],
    ['x = 6\nprint(4 * (x + 1) - 4 * x)',4,'Compare neighbouring inputs to expose a jump.']
  ],
  inspector:[
    ['x = 4\nprint(x + 2)',6,'Check the first change before blaming a later step.'],
    ['sent = 7\nprint(sent * 3)',21,'The input is the value actually sent.'],
    ['x = 5\ny = x + 4\nprint(2 * y - 3)',15,'Rebuild the chain one assignment at a time.']
  ],
  bots:[
    ['value = 4\nprint(2 * value - 3)',5,'Reward value and subtract the cost of travel.'],
    ['dx = 2\ndy = 3\nprint(dx + dy)',5,'Count horizontal and vertical moves separately.'],
    ['energy = 4\nprint(energy * 12 // 2)',24,'Two robots arriving together share one crystal.']
  ]
};
const firstWeeks={
 human:[
   ['x = 4\nprint(x*2 + 3)',11,'Multiply before adding.'],
   ['x = 9\nprint(x + 2)',11,'Read the new input before adding two.'],
   ['a = 4\nb = 7\nc = 1\nd = 5\nprint(a + b + c + d)',17,'Write each partial total.']
 ],
 metropolis:[
   ['print(24 - 8 - 6 - 7)',3,'Subtract each allocation once.'],
   ['need = 8\nwater = 6\nprint(need - water)',2,'Compare supply with the demand for one service.'],
   ['air = 6\nprint(100 * air // 8)',75,'Multiply by 100 before dividing by demand.']
 ],
 energyBid:[
   ['n = 7\nprint(n * 3)',21,'Evaluate one offer at a time.'],
   ['n = 5\nprint(n * 2 + 1)',11,'Add the fixed cost after multiplying.'],
   ['n = 8\nprint(n * n - 5 * n)',24,'Subtract the second cost from the first.']
 ]
};
const cases = {
  human: [
    ['x = 4\nprint(x*2 + 3)', 11, 'Change x to 5. Which operation runs first?'],
    ['for x in [3,8]:\n    print(x+1 if x%2 else x//2, end=" ")', '4 4', 'Try 5 and 6. Explain each branch.'],
    ['s = 0\nfor x in [1,5,2,3]:\n    s += x\nprint(s)', 11, 'Write all four partial sums.'],
  ],
  metropolis: [
    ['plan = [8, 6, 7]\nprint(24-sum(plan))', 3, 'Find two ways to distribute the spare blocks.'],
    [
      'need = [8, 8, 7]\nplan = [8, 6, 7]\nprint([n-p for n,p in zip(need,plan)])',
      '[0, 2, 0]',
      'Which load needs more supply?',
    ],
    [
      'plan = [8, 6, 7]\nneed = [8, 8, 7]\nprint(min(100*a//b for a,b in zip(plan,need)))',
      75,
      'Where does one more block help?',
    ],
  ],
  energyBid: [
    ['n = 7\nprint(min(n*3, n+9, n*2+4))', 16, 'Find an input where a different strategy wins.'],
    ['n = 5\nprint(sum(range(n)), n+12, 2*n)', '10 17 10', 'Use one more item. Does the tie hold?'],
    ['n = 8\nprint(n**2, 5*n, n*3+19)', '64 40 43', 'Increase n by two. Which cost grows fastest?'],
  ],
};
import {isWorld,worldPractice} from './world.js';
import {dispatchGame,drillFor} from './dispatch.js';
import {isSystems,systemsExercise} from './systems-lab.js';
import {inOrbital,orbitExercise} from './orbit-games.js';
import {inLecture,lectureExercise} from './interactive.js';
import {inCampus, campusExercise} from './campus-games.js';
import {simKind,simExercise} from './simulator.js';
import {connectedGame,connectedPractice} from './connected-games.js';
export function stageExercise(kind, stage, w) {
  if(simKind(kind))return simExercise(kind,stage,w);
  if(connectedGame(kind))return {...connectedPractice(kind,stage,w),follow:'Change one input and explain how the result affects the next step.'};
  if(isWorld(kind))return worldPractice(kind,stage,w);
  if(dispatchGame(kind))return drillFor(kind,stage,w);
  if(isSystems(kind))return systemsExercise(kind,stage,w);
  if(inOrbital(kind))return orbitExercise(kind,stage);
  if(inLecture(kind))return lectureExercise(kind,stage,w);
  if(inCampus(kind))return campusExercise(kind,stage);
  if (kind==='human' && stage===1 && (w===4 || w===5)) {
    return {code:'x = 7\nif x % 2:\n    result = x + 1\nelse:\n    result = x // 2\nprint(result)',
      answer:'8',why:'An odd input leaves remainder one. Increment it. Halve an even input instead.',
      follow:'Repeat with x = 8. Which branch will run this time?'};
  }
  const pack=extra[kind]??(w<6?firstWeeks[kind]:null);
  if(pack){
    const [code,n,why]=pack[stage];
    return {code,answer:String(n),why,follow:'Change the first number by one. Recalculate before running.'};
  }
  if (kind === 'worldCup') {
    const [why, code, n] = repairs[w - 1][stage];
    return {
      why,
      code: (code.includes('np.') ? 'import numpy as np\n' : '') + code,
      answer: n === true ? 'True' : String(n),
      follow: 'Change one value. Predict the new output and explain why.',
    };
  }
  if (kind === 'universe' || !Object.hasOwn(cases,kind)) {
    const q = traceCard(kind==="decathlon"&&w===14?[5,8,14][stage]:w, 6 + stage);
    return {
      code: q.code,
      answer: q.answer,
      why: q.steps.at(-2)[1] + (stage === 2 ? ' ' + q.steps.at(-1)[1] : ''),
      follow:
        stage === 1
          ? 'Label the input and trace the first change.'
          : 'Change one input and predict the result again.',
    };
  }
  const [code, n, follow] = cases[kind][stage];
  return { code, answer: String(n), why: intervention[kind][stage], follow };
}
