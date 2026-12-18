// Append these ids to allGames. Semester reports persist their numeric position.
export const systemsGames = [
  ['inquiry', 'Engineering Forensics'],
  ['refute', 'Prove Me Wrong'],
  ['gridOps', 'Mission Control Live'],
  ['relayLab', 'Python Olympics Relay'],
  ['examCrew', 'The Impossible Exam'],
  ['autoRover', 'Autonomous Rover Cup'],
  ['districts', 'Mars cities · inter-tutorial project'],
  ['allSystems', 'Home port · 14-system finale'],
];
export const systemsRounds = {
  inquiry: ['Find the faulty instrument', 'Estimate its bias', 'Correct the report'],
  refute: ['Find a boundary', 'Check signed inputs', 'Break a shortcut'],
  gridOps: ['Solar dispatch', 'Water pumping', 'Oxygen reserve'],
  relayLab: ['Calibrate', 'Combine measurements', 'Authorise launch'],
  examCrew: ['Model the problem', 'Account for the constraint', 'Test the decision'],
  autoRover: ['Crater rim', 'Solar storm', 'Ice ravine'],
  districts: ['Balance deliveries', 'Replace losses', 'Connect the cities'],
  allSystems: ['Systems 1–5', 'Systems 6–10', 'Systems 11–14'],
};
export const isSystems = (kind) => typeof kind === 'string' && Object.hasOwn(systemsRounds, kind);
export const cities = ['Helios · power', 'Delta · water', 'Orchard · food', 'Forge · parts'];
export const validGrid = (x) =>
  Array.isArray(x) && x.length === 4 && x.every((n) => Number.isInteger(n) && n >= 0 && n <= 16383);
export function joinGrid(a, b) {
  return cities.map((_, i) => (a?.[i] || 0) | (b?.[i] || 0));
}
export const countLinks = (n) => n.toString(2).split('1').length - 1;
export const cityTotals = (grid) =>
  cities.map((city, i) => city + ' ' + countLinks(grid[i]) + '/14').join(' · ');
export const roleIndex = (id, stage, n) => (id - 1 + stage + (n === 4 ? Math.floor((id - 1) / 4) : 0)) % n;
export const chapterStart = (i) => [1, 6, 11][i];
export const driverCalls = [
  [0, 0],
  [0, 1],
  [1, 0],
  [1, 1],
  [2, 0],
  [2, 1],
];
export function samplesFor(kind, code) {
  return (
    code +
    '\nsamples = ' +
    (kind === 'proveLab' ? '[x, expected]' : kind === 'autoRover' ? '[drive(s, low) for s, low in ' + JSON.stringify(driverCalls) + ']' : '[answer]')
  );
}
export function validEntry(kind, v) {
  if (!Array.isArray(v)) return false;
  if(kind==='proveLab')return v.length===2 && v.every(n=>Number.isSafeInteger(n)&&Math.abs(n)<=1000000)&&Math.abs(v[0])<=12;
  if (kind === 'autoRover') return v.length === 6 && v.every((x) => Number.isInteger(x) && x >= 0 && x <= 2);
  return v.length === 1 && Number.isSafeInteger(v[0]) && Math.abs(v[0]) <= (kind === 'refute' ? 12 : 1000000);
}

// Test a student's policy over a complete weather cycle. Each pair of
// sensor readings occurs, so a constant action cannot earn a full score.
export function driveCycle(plan, wind) {
  return driverCalls.map(([surface, low], i) => {
    const target = Math.max(0, 2 - ((surface + wind) % 3) - low);
    return Math.max(0, 10 - 6 * Math.abs(plan[i] - target));
  });
}

const drills = {
  inquiry: [
    ['first - normal', 'Subtract the expected value from each reading.'],
    ['observed - normal', 'Keep the sign when measuring bias.'],
    ['observed - bias', 'Subtract the signed bias from the new reading.'],
  ],
  refute: [
    ['int(first >= normal)', 'Try equality before either side of the limit.'],
    ['abs(normal - observed)', 'The signed difference is negative. The absolute difference is positive.'],
    ['(observed + 2) // 3', 'A partial crate needs one more place.'],
  ],
  gridOps: [
    ['observed - normal', 'Reserve power before starting the pumps.'],
    ['normal * 3', 'Multiply the allocated units by the pump yield.'],
    ['observed // 2', 'Only whole tanks count.'],
  ],
  relayLab: [
    ['first + bias', 'Apply the calibration before passing the reading.'],
    ['first + normal + observed', 'Keep each component in the same unit.'],
    ['observed - first', 'Deduct the reserve exactly once.'],
  ],
  examCrew: [
    ['normal * first', 'Write the area before working out capacity.'],
    ['observed // 3', 'Count complete loads, then check the remainder.'],
    ['(observed + 2) // 3', 'A final partial load needs its own trip.'],
  ],
  autoRover: [
    ['(first + 1) % 3', 'Wrap the sensor index after the third state.'],
    ['max(0, 2 - first)', 'Check the lower speed limit.'],
    ['max(0, 2 - first - 1)', 'Low charge removes one speed level.'],
  ],
  districts: [
    ['normal + first', 'Add the delivery to the local stock.'],
    ['observed - bias', 'Subtract losses before dispatch.'],
    ['normal * 2 + first', 'Combine imports only after production.'],
  ],
  allSystems: [
    ['first * 2', 'Write the unit conversion explicitly.'],
    ['observed // 2', 'Count full pairs.'],
    ['normal + first - bias', 'Trace the net change before applying the final update.'],
  ],
};
export function systemsExercise(kind, i, w) {
  const [expr, why] = drills[kind][i];
  const v = 3 + (w % 4);
  const sensor = (w + i) % 3;
  const boundary = kind === 'refute' && i === 0;
  const loads = (kind === 'examCrew' || kind === 'refute') && i > 0;
  const observed = loads && (v + 4) % 3 === 0 ? v + 5 : v + 4;
  const early =
    w < 4 &&
    ((kind === 'autoRover' && ['first + 1', '2 - first', '2 - first - 1'][i]) ||
      (kind === 'refute' && ['first - normal', 'normal - observed', null][i]));
  const speed = kind === 'autoRover' ? (w < 4 ? sensor % 2 : sensor) : null;
  const results = {
    inquiry: [1, 4, v + 3],
    refute: [early ? 0 : 1, early ? v - observed : observed - v, Math.ceil(observed / 3)],
    gridOps: [4, v * 3, Math.floor((v + 4) / 2)],
    relayLab: [v + 2, 3 * v + 5, 3],
    examCrew: [v * (v + 1), Math.floor(observed / 3), Math.ceil(observed / 3)],
    autoRover: [w < 4 ? speed + 1 : (speed + 1) % 3, 2 - speed, Math.max(0, 1 - speed)],
    districts: [2 * v + 1, v + 3, 3 * v + 1],
    allSystems: [2 * v + 2, Math.floor((v + 4) / 2), 2 * v],
  };
  const code =
    'normal = ' +
    v +
    '\nfirst = ' +
    (speed ?? (boundary ? v : v + 1)) +
    '\nobserved = ' +
    observed +
    '\nbias = 1\nprint(' +
    (early || expr) +
    ')';
  return {
    code,
    answer: String(results[kind][i]),
    why:
      early && boundary
        ? 'Subtract the reference from the reading. Equal inputs give zero.'
        : early && kind === 'refute' && i === 1
          ? 'Subtracting a larger reading gives a negative result.'
          : early && kind === 'autoRover' && i === 0
            ? 'Add the wind adjustment before checking the speed limit.'
            : why,
    follow: 'Change one input by a unit. Explain whether the result changes.',
  };
}

// Fresh practice applications. The finale sends only each rendered task.
export function transferCase(w, variant) {
  const a = 3 + (variant % 8),
    b = 2 + (Math.floor(variant / 8) % 5),
    n = a * b;
  const prefix = Array.from({ length: 1 + (variant % 5) }, (_, j) => b + ((a + j) % 4));
  const delta = b + (variant % 7);
  const cases = [
    [
      'Propulsion',
      a + ' burns use ' + b + ' kg each. Allow 2 kg for docking. Total kg?',
      n + 2,
      'Multiply burns by fuel per burn, then add the fixed reserve.',
    ],
    [
      'Packaging',
      'Pack ' + (n + 1) + ' bolts into bags of ' + b + '. How many full bags?',
      a,
      'Use integer division and leave the loose bolt out.',
    ],
    [
      'Instrument',
      'A sensor calls scale(x) = ' + b + ' * x - 1. What is scale(' + a + ')?',
      n - 1,
      'Substitute the argument for x before subtracting the offset.',
    ],
    [
      'Interlock',
      'Output 1 when pressure is at least ' +
        a +
        ' and below ' +
        (a + b) +
        ', else 0. Reading ' +
        (variant % 2 ? a : a + b) +
        '. Output?',
      variant % 2 ? 1 : 0,
      'The lower bound is included. The upper bound is excluded.',
    ],
    [
      'Storage',
      'r = [' +
        a +
        ', ' +
        b +
        ', ' +
        n +
        ']. A spare points at r. The spare sets index 1 to ' +
        (b + 1) +
        '. What is r[1]?',
      b + 1,
      'Both names refer to the same list.',
    ],
    [
      'Shuttle',
      'Start at ' + a + '. Add k for each k in range(1, ' + (b + 1) + '). Final position?',
      a + (b * (b + 1)) / 2,
      'Include 1 through ' + b + ' and exclude the stop value.',
    ],
    [
      'Inventory',
      'stock = {"A": ' + a + '}. How many units does stock.get("B", ' + b + ') + stock["A"] return?',
      a + b,
      'Use the default only for the missing key.',
    ],
    [
      'Imaging',
      'A NumPy panel has rows [' + a + ', ' + b + '] and [' + n + ', ' + (b + 1) + ']. Sum A[:, 1].',
      2 * b + 1,
      'Take column index 1 across both rows.',
    ],
    [
      'Plotter',
      'A chart plots t = [0, 1, 2], y = [' + a + ', ' + n + ', ' + b + ']. What y is plotted at t = 1?',
      n,
      'Match the x and y entries at the same index.',
    ],
    [
      'Forecast',
      'A model predicts ' +
        10 * a +
        ' kW. The meter reads ' +
        (10 * a + (variant % 2 ? -delta : delta)) +
        ' kW. Absolute difference in kW?',
      delta,
      'Subtract the smaller reading from the larger one.',
    ],
    [
      'Navigation',
      'Distance changes from ' + a + ' to ' + (a + delta * b) + ' m over ' + b + ' s. Mean speed in m/s?',
      delta,
      'Divide the distance change by elapsed time.',
    ],
    [
      'Fuel carts',
      'Two independent carts hold ' +
        a +
        ' and ' +
        b +
        ' units. Add ' +
        b +
        ' only to the first. Combined fuel?',
      a + 2 * b,
      'Update just the first instance, then add the untouched second one.',
    ],
    [
      'Tank',
      'A tank starts with ' +
        a +
        '. Drain ' +
        (a + b) +
        ' down to a minimum of zero. Refill ' +
        b +
        '. Final level?',
      b,
      'Clamp after the drain, before the refill.',
    ],
    [
      'Flight',
      'Stop at the first reading below ' +
        b +
        '. In [' +
        [...prefix, b - 1, a + b].join(', ') +
        '], how many readings precede the stop?',
      prefix.length,
      'Equality is safe. Ignore readings after the first low value.',
    ],
  ];
  const [name, prompt, answer, why] = cases[w - 1];
  return { name, prompt, answer, why };
}
