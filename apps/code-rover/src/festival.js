import {isCrewGame, rounds, crewView} from './constellation.js';
// The live games share one envelope. Only the settled heat can supply a replay.
export const festivalGames = [
  ['grandTour', 'Python Grand Prix'],
  ['survival', 'Engineering Battle Royale'],
  ['faculty', 'Class vs Lecturer'],
  ['cipher', 'Escape room · three linked locks'],
  ['mayday', 'Mars Mission Impossible · 40 min'],
];
export const festival = (k) => isCrewGame(k) || festivalGames.some(([id]) => k === id);
export const stages = {
  grandTour: ['Qualifying lap', 'Endurance heat', 'Championship final'],
  survival: ['Found a settlement', 'Emergency redesign', 'Final stress test'],
  faculty: ['Rounding', 'The exact boundary', 'Two interacting conditions'],
  cipher: ['Rebuild the clock', 'Recover the relay', 'Decrypt the exit'],
  mayday: [
    'Choose a route',
    'Repair the navigation model',
    'Emergency power',
    'The rescue vote',
    'Make the final call',
  ],
  ...rounds,
};
export const nextFestival = (e) =>
  ['decathlon','fieldMeet','orbitalBuild','districts'].includes(e.kind) && e.stage===2 ? 'Confirm tutorial on lecturer screen' :
  stages[e.kind]?.[e.stage + 1] ? 'Open ' + stages[e.kind][e.stage + 1] : 'Finish and reveal';
export const garages = ['Cobalt', 'Amber', 'Jade', 'Coral'];
export const stageMinutes = {
  grandTour: [4, 4, 4],
  survival: [4, 4, 4],
  faculty: [2, 3, 3],
  cipher: [3, 3, 4],
  mayday: [4, 12, 10, 5, 9],
};
export const vehicle = ['Touring', 'Sprint', 'Endurance'];
export const validVector = (v, n, max, min = 0) =>
  Array.isArray(v) && v.length === n && v.every((x) => Number.isInteger(x) && x >= min && x <= max);

// Integer sector times in tenths of a second. Running out of charge still
// records distance travelled. A hard push above the safe speed earns a skid penalty.
export function driveLap(limits, v) {
  if (!validVector(limits, 10, 6, 2) || !validVector(v, 11, 6) || v[0] > 2 || v.slice(1).includes(0))
    return null;
  const gear = v[0];
  let power = [143, 129, 170][gear],
    ticks = 0,
    skids = 0;
  const splits = [0];
  for (const [j, limit] of limits.entries()) {
    const speed = v[j + 1],
      cost = speed * speed;
    if (cost > power) break;
    power -= cost;
    const skid = Math.max(0, speed - limit);
    skids += skid;
    ticks += Math.ceil(90 / speed) + skid * 20 + (gear === 2 ? 3 : gear === 1 && speed >= 5 ? -5 : 0);
    splits.push(ticks);
  }
  const sectors = splits.length - 1;
  return { splits, gear, sectors, skids, ticks, power, score: sectors * 120 - ticks };
}
export const raceStarter =
  'gear = 0\ndef throttle(limit):\n    return 3\nsamples = [gear] + [throttle(limit) for limit in limits]';
export const startingLap = w => w<5?'gear = 0\nspeed = 3':w===5?'gear = 0\nsamples = [gear] + [3] * 10':raceStarter;
export function lapCode(week,code){
  return week<5 ? code+'\nif "samples" not in globals():\n    samples = [gear] + [speed] * 10' : code;
}
export const raceGuide =
  'Set gear to 0, 1 or 2. Send ten whole speeds from 1 to 6. Each speed costs its square in charge. A sector takes 90 divided by speed, rounded up in tenths of a second. Add 20 tenths per unit over its limit. Touring has 143 charge. Sprint has 129 and saves 5 tenths at speeds 5 or 6. Endurance has 170 and adds 3 tenths per sector. Score 120 per completed sector minus elapsed tenths. A flat battery keeps the points already earned.';
export function allocation(demand, plan) {
  if (!validVector(plan, 3, 24) || plan.reduce((a, b) => a + b, 0) > 24) return null;
  const delivered = plan.map((x, i) => Math.min(x, demand[i]));
  const coverage = delivered.map((x, i) => Math.floor((100 * x) / demand[i]));
  return { delivered, score: Math.min(...coverage) + delivered.reduce((a, b) => a + b, 0) };
}
export const designGoal =
  'Allocate up to 24 whole battery packs between air, water and communications. Score the lowest percentage of demand met (rounded down) plus one point per usable pack. Excess is wasted.';
export function facultyTest(index, n) {
  const [goal, expression, correct, wrong] = [
    [
      'One bin holds ' + n + ' units. Return the minimum number of bins to hold x units.',
      'x // ' + n,
      (x) => Math.ceil(x / n),
      (x) => Math.floor(x / n),
    ],
    [
      'Count integers from ' + n + ' to x inclusive. Return zero when x is smaller.',
      'max(0, x - ' + n + ')',
      (x) => Math.max(0, x - n + 1),
      (x) => Math.max(0, x - n),
    ],
    [
      'Return 1 for positive multiples of ' + n + ' up to and including ' + n * 4 + '. Return 0 otherwise.',
      'int(x % ' + n + ' == 0 or (0 < x <= ' + n * 4 + '))',
      (x) => +(x > 0 && x <= n * 4 && x % n === 0),
      (x) => +(x % n === 0 || (0 < x && x <= n * 4)),
    ],
  ][index];
  return { goal, code: 'def lecturer(x):\n    return ' + expression, correct, wrong };
}
export function decipher(stage, parts, prior) {
  const [x, y, z] = parts;
  return [x + y * z, (x + y) * z + prior, (prior + x * y) % z][stage];
}
export const locks = ['A + B × C', '(A + B) × C + previous key', '(previous key + A × B) % C'];
export const adventure = [
  [
    'The lander is stranded beyond the canyon. Choose the route that will set the calibration readings.',
    'Cross the exposed ridge',
    'Descend into the ice caves',
  ],
  ['Decode the beacon before the next transmission. The chosen route changes its readings.'],
  ['The rover has lost a battery rack. Balance the emergency grid. A successful repair restores power.'],
  [
    'Only one payload can travel with the crew. Choose what to save.',
    'Carry the seed vault',
    'Carry the radio mast',
  ],
  ['The landing window is closing. Predict the new reading on paper before sending a final instruction.'],
];
// Local variations, independent of the room's current inputs and scoring.
export function practiceCase(kind, stage) {
  const bank = {
    grandTour: [
      ['charge = 20\nprint(charge - 3**2)', 11, 'A speed of 3 spends 9 charge. Subtract that from 20.'],
      [
        'speeds = [2, 4]\nprint(sum(v**2 for v in speeds))',
        20,
        'Square each speed first. The two costs are 4 and 16.',
      ],
      [
        'limit = 3\nspeed = 5\nprint(20 * max(0, speed - limit))',
        40,
        'Only the two units above the limit earn the extra 20 tenths each.',
      ],
    ],
    survival: [
      [
        'need = [5, 8, 9]\nsent = [6, 7, 9]\nprint(sum(min(a,b) for a,b in zip(need, sent)))',
        21,
        'The first system can use only 5 packs. The others use 7 and 9.',
      ],
      [
        'fractions = [100, 60, 75]\nprint(min(fractions))',
        60,
        'Find the smallest percentage, even if all the others are full.',
      ],
      [
        'used = [7, 6, 8]\nprint(60 + sum(used))',
        81,
        'Add the smallest coverage percentage to the 21 useful packs.',
      ],
    ],
    faculty: [
      [
        'items = 11\ncapacity = 4\nprint((items + capacity - 1) // capacity)',
        3,
        'Two full bins leave three items. They need one more bin.',
      ],
      ['print(len(range(5, 5 + 1)))', 1, 'The interval starts and ends at 5. There is one integer in it.'],
      [
        'x = 7\nprint(int(0 < x <= 20 and x % 5 == 0))',
        0,
        'The range check passes. The divisibility check fails, so the conjunction is false.',
      ],
    ],
    cipher: [
      ['print(2 + 3 * 4)', 14, 'Multiply first. Add 2 to 12.'],
      [
        'previous = 5\nprint((2 + 3) * 4 + previous)',
        25,
        'Add in parentheses first, then multiply by 4 and add 5.',
      ],
      ['previous = 7\nprint((previous + 3 * 2) % 5)', 3, '13 divided by 5 leaves a remainder of 3.'],
    ],
  };
  const entry = kind === 'mayday' && stage === 2 ? bank.survival[1] : bank[kind]?.[stage];
  if (entry) return { code: entry[0], answer: String(entry[1]), why: entry[2] };
}
export function festivalView(e) {
  if(isCrewGame(e.kind))return crewView(e);
  const { id, kind, week, stage, entries, closed, participants, goal } = e;
  const out = { id, kind, week, stage, entries, closed, participants, goal };
  if(kind==='grandTour'&&e.telemetry===1)out.telemetry=1;
  if (kind === 'mayday') Object.assign(out, { route: e.route, cargo: e.cargo, charge: e.charge });
  if (e.prompt) {
    const { title, code, runner, input, choices, limits, demand, starter, lock, count } = e.prompt;
    out.prompt = { title, code, runner, input, choices, limits, demand, starter, lock, count };
  }
  if (e.standings) out.standings = e.standings.map(({ club, points, lives }) => ({ club, points, lives }));
  if (e.debuts >= 3) out.debuts = e.debuts;
  if (e.replay)
    out.replay = e.replay.map(({ club, gear, sectors, ticks, splits, score }) => ({
      club,
      gear,
      sectors,
      ticks,
      splits,
      score,
    }));
  if (e.reveal) out.reveal = e.reveal;
  if (closed) out.ending = e.ending;
  return out;
}
