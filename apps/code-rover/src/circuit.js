// Row-major grid. Public courses contain tile codes only. The server simulates
// every run from a bounded policy, never an uploaded program or claimed score.
export const width = 8,
  height = 5;
export const courses = [
  ['..*..~..', '.##.##.*', '..~.....', '...###..', '....~*..'],
  ['...#..*.', '~#....#.', '.*.##...', '...~..#.', '.#..*...'],
  ['..#..*..', '.*.~#.#.', '.#......', '.#.##.*.', '...~....'],
  ['...~.*..', '.#..##..', '..#...*.', '*...~#.#', '..#...~.'],
].map((rows) => rows.join(''));
export const modules = [
  'Scout · 20 charge, full crystal value',
  'Treads · sand costs one, start with 17',
  'Magnet · collect adjacent crystals, start with 15',
  'Long range · 26 charge',
];
export const neighbours = (p) => [
  p % 8 === 7 ? -1 : p + 1,
  p >= 32 ? -1 : p + 8,
  p % 8 === 0 ? -1 : p - 1,
  p < 8 ? -1 : p - 8,
];
export const stock = (w) => courses[(w - 1) % courses.length];
export const rows = (t) => Array.from({ length: 5 }, (_, i) => t.slice(8 * i, 8 * i + 8));
export function validTrack(t, mod = 0) {
  if (typeof t !== 'string' || t.length !== 40 || !/^.[.#~*]+$/.test(t) || t[0] !== '.' || t[39] !== '.')
    return false;
  const count = t.split('*').length - 1;
  if (count < 1 || count > 6) return false;
  const costs = Array(40).fill(100);
  costs[0] = 0;
  for (let iter = 0; iter < 26; iter++) {
    let changed = false;
    for (let p = 0; p < 40; p++)
      if (costs[p] < 26) {
        for (const q of neighbours(p))
          if (q >= 0 && t[q] !== '#') {
            const n = costs[p] + (t[q] === '~' && mod !== 1 ? 3 : 1);
            if (n < costs[q]) {
              costs[q] = n;
              changed = true;
            }
          }
      }
    if (!changed) break;
  }
  return costs[39] <= [20, 17, 15, 26][mod];
}
export const decode = (s) => Array.from(s, Number);
export const policyOK = (v) =>
  Array.isArray(v) && v.length === 40 && v.every((d) => Number.isInteger(d) && d >= 0 && d <= 3);
export const moduleOK = (m) => Number.isInteger(m) && m >= 0 && m <= 3;
export function race(t, policy, mod = 0, weather = 0) {
  if (!moduleOK(mod) || !policyOK(policy) || !validTrack(t)) return null;
  const start = [20, 17, 15, 26][mod],
    found = new Set(),
    path = [0],
    charge = [start],
    collect = [0];
  let p = 0,
    left = start,
    why = 'Out of charge',
    sand = 0;
  while (p !== 39 && left > 0) {
    const q = neighbours(p)[policy[p]];
    if (q < 0 || t[q] === '#') {
      why = q < 0 ? 'Edge of the course' : 'Rock at (' + (q % 8) + ', ' + Math.floor(q / 8) + ')';
      break;
    }
    const cost = t[q] === '~' && mod !== 1 ? 3 : 1;
    if (cost > left) break;
    if (t[q] === '~') sand++;
    p = q;
    left -= cost;
    for (const tile of mod === 2 ? [q, ...neighbours(q)] : [q]) if (t[tile] === '*') found.add(tile);
    path.push(q);
    charge.push(left);
    collect.push(found.size);
  }
  const win = p === 39;
  // Replays follow the same route. Each knockout round rewards a different objective.
  const score =
    (win ? 200 : 0) +
    found.size * ([16, 24, 12, 20][weather] - (mod === 0 ? 0 : 2)) +
    (win ? Math.max(0, 30 - (start - left)) * (weather === 2 ? 3 : 1) : 0) +
    (win && weather === 3 ? Math.max(0, 8 - sand * 2) : 0);
  return { path, charge, collect, score, win, why: win ? 'Docked' : why };
}
export const trackProgram = (t) => 'grid = ' + JSON.stringify(rows(t)) + '\n\n';
export const steering = 'def steer(x, y, grid):\n    # Start at (0, 0). Return a direction.\n    return 0';
export const driveAll = '\nsamples = [steer(x, y, grid) for y in range(5) for x in range(8)]';
export const fleetRunner = (tracks) =>
  '\nworlds = ' +
  JSON.stringify(tracks.map(rows)) +
  '\nmoves = [steer(x,y,grid) for grid in worlds for y in range(5) for x in range(8)]\nassert all(type(m) is int and m in range(4) for m in moves), "Return a whole direction from 0 to 3"\nsamples = [10*a+b for a,b in zip(moves[::2], moves[1::2])]';
export const routeExample =
  'def steer(x, y, grid):\n    # Scout route for the first course\n    if y == 0 and x < 7:\n        return 0\n    return 1';
export const courseGuide =
  '0 east · 1 south · 2 west · 3 north. Get from (0, 0) to (7, 4). A move costs 1, sand (~) costs 3, rocks (#) stop you. Collect crystals (*) along the way. Upgraded modules carry two fewer points per crystal than Scout.';
export function unlocked(data) {
  const n = Object.keys(data).filter(
    (k) => /^(week|circuit|drill|teaching|odyssey|sortie)-/.test(k) && data[k]?.solved,
  ).length;
  return Math.min(3, n);
}
export function programs(samples) {
  if (
    !Array.isArray(samples) ||
    samples.length !== 80 ||
    !samples.every((n) => Number.isInteger(n) && n >= 0 && n <= 33 && n % 10 <= 3)
  )
    return null;
  const digits = samples.map((x) => String(x).padStart(2, '0')).join('');
  return [0, 1, 2, 3].map((i) => digits.slice(40 * i, 40 * i + 40));
}
export const roundNames = ['Qualifying', 'Crystal sprint', 'Efficiency semi-finals', 'Dust bowl final'];
export function finals(tracks, qualifiers) {
  let entrants = qualifiers,
    round = 3 - Math.ceil(Math.log2(Math.max(1, qualifiers.length)));
  const cards = [];
  while (entrants.length > 1) {
    round++;
    const next = [];
    for (let i = 0; i < Math.ceil(entrants.length / 2); i++) {
      const a = entrants[i],
        b = entrants[entrants.length - 1 - i];
      const run = (bot) => race(tracks[round], decode(bot.policies[round]), bot.mod, round);
      const x = run(a),
        y = a === b ? null : run(b);
      const other = y && y.score > x.score;
      next.push(other ? b : a);
      cards.push({
        round,
        a: a.id,
        b: y ? b.id : 0,
        points: [x.score, y?.score || 0],
        winner: other ? b.id : a.id,
        paths: [x.path, y?.path || []],
      });
    }
    entrants = next;
  }
  return { cards, champion: entrants[0]?.id || 0 };
}
