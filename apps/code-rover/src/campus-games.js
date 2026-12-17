// Append to the existing crew list. Its index is part of the release archive.
export const campusGames = [
  ['commandDeck', 'Mars Mission Command'],
  ['heist', 'Code Heist'],
  ['defenceGrid', 'Python Tower Defence'],
  ['expo', 'Engineering Hackathon'],
  ['breakLab', 'Break My Code · crew traps'],
  ['distortion', 'The Impossible Graph'],
];
export const inCampus = (id) => campusGames.some(([k]) => id === k);
export const phases = {
  commandDeck: ['Activate the lander', 'Link the life support bus', 'Light the return engine'],
  heist: ['Read the vault log', 'Extract the access code', 'Crack the final lock'],
  defenceGrid: ['Scout wave', 'Armour wave', 'Intercept the swarm'],
  expo: ['Build a microgrid', 'Survive cloud cover', 'Cut material costs'],
  breakLab: ['Design a boundary bug', 'Challenge the next crew', 'Catch the mirrored bug'],
  distortion: ['Audit a shifted scale', 'Rebuild the time axis', 'Repair the instrument units'],
};
export const stations = ['Power', 'Cooling', 'Air', 'Navigation'];
export const campusFields = (kind, i) =>
  ({
    commandDeck: ['result'],
    heist: ['result'],
    defenceGrid: ['burst', 'beam', 'slow'],
    expo: ['solar', 'storage', 'wind'],
    breakLab: i ? ['x', 'expected'] : ['boundary', 'sample'],
    distortion: ['result'],
  }[kind]);
export function collectCampus(e, source) {
  return source + '\nsamples = [' + campusFields(e.kind, e.stage).join(', ') + ']';
}

const practice = {
  commandDeck: [
    ['print(3 * 4 + 2)', 14, 'Multiply each module’s demand before adding the shared cost.'],
    ['print(24 - 2 * 3)', 18, 'Remove the full cooling draw from the bus.'],
    ['print(9 + 4 - 3)', 10, 'Track the reserve before and after the final burn.'],
  ],
  heist: [
    ['print(15 + 10)', 25, 'Combine the two labelled channels.'],
    ['print((4 + 5) % 10)', 9, 'Keep only the units digit after adding.'],
    ['print(5 * 10 + 3)', 53, 'Shift a digit left before adding the units digit.'],
  ],
  defenceGrid: [
    ['print(2 * 3 + 1)', 7, 'Multiply damage per burst by the number of bursts.'],
    ['print(8 - 3 + 4)', 9, 'Armour absorbs burst damage before the beam fires.'],
    ['print((4 + 1) * 2)', 10, 'Slowing the swarm adds firing time.'],
  ],
  expo: [
    ['print(3 * 4 + 2 * 2)', 16, 'Sum output across the two generators.'],
    ['print(4 * 2 + 3)', 11, 'Stored power covers a low-generation period.'],
    ['print(12 - 2 - 3 - 1)', 6, 'Unused materials break ties between feasible systems.'],
  ],
  breakLab: [
    ['print(2 * 5 + 1)', 11, 'Compute a reference value at the exact boundary.'],
    ['print(3 * 5 + 1)', 16, 'A counterexample needs both the input and the correct output.'],
    ['print(10 - 4)', 6, 'Mirror the boundary before computing the expected result.'],
  ],
  distortion: [
    ['print(14 - 5)', 9, 'Subtract an offset from a plotted coordinate.'],
    ['print((25 - 5) // 4)', 5, 'Divide the change by elapsed time, not by point count.'],
    ['print(3000 // 1000)', 3, 'Convert the axis units before interpreting the peak.'],
  ],
};
export function campusExercise(kind, i) {
  const [code, n, why] = practice[kind][i];
  return {
    code,
    answer: String(n),
    why,
    follow: 'Change one input and predict the new output. Explain which quantity changed.',
  };
}
export const campusHelp = {
  commandDeck: 'Use your crew number to pick one input. Write down the shared offset separately.',
  heist: 'Label the packets in order. Compute the checksum before assembling the next digit.',
  defenceGrid: 'Test your damage at each tick. More slowing adds ticks but uses up your build budget.',
  expo: 'Find the weaker of day and night. Move one token to help that period.',
  breakLab: 'Substitute the boundary exactly, then try the two numbers next to it.',
  distortion: 'Compare the raw labels and the plotted units before reading the shape.',
};

const integer = (x, l, h) => Number.isSafeInteger(x) && x >= l && x <= h;
export function legalCampus(e, v) {
  if (
    !Array.isArray(v) ||
    v.length !== campusFields(e.kind, e.stage).length ||
    !v.every((n) => integer(n, -100000, 100000))
  )
    return false;
  if (e.kind === 'breakLab') return integer(v[0], e.stage ? 0 : 1, e.stage ? 10 : 9);
  if (v.length === 3) return v.every((n) => n >= 0) && v[0] + v[1] + v[2] <= 12;
  return true;
}

// Tower simulation is deterministic. A unit of burst deals three per tick
// before armour. Beams ignore armour. Slow towers buy one extra tick apiece.
export function buildTrial(kind, params, v) {
  const [a, b, c] = v;
  const left = 12 - a - b - c;
  if (kind === 'defenceGrid') {
    const [count, armour, hp] = params;
    const ticks = 4 + c;
    const damage = Math.max(0, 3 * a - armour) + b * 2;
    const frames = [];
    let health = 0;
    for (let tick = 0; tick < ticks; tick++) {
      const spawned = tick < count ? hp : 0;
      health = Math.max(0, health + spawned - damage);
      frames.push({ health, spawned, damage });
    }
    const score = health === 0 ? 90 + Math.min(10, left * 2) : Math.floor(89 * (1 - health / (hp * count)));
    return {
      frames,
      score,
      pass: health === 0,
      summary: ticks + ' ticks · ' + damage + ' damage per tick · ' + health + ' shield damage',
    };
  }
  const [sun, nightWind, need] = params;
  const day = sun * a + 2 * c;
  const night = 4 * b + nightWind * c;
  const margin = Math.min(day, night);
  const pass = margin >= need;
  return {
    day,
    night,
    score: pass ? 90 + Math.min(10, left * 2) : Math.floor((89 * margin) / need),
    pass,
    summary: 'Day ' + day + ' · night ' + night + ' · spare tokens ' + left,
  };
}
