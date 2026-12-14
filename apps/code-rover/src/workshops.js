// These are deliberately small, dimensionless coding exercises using invented inputs.
export const labs = [
  'Span designer',
  'Solar settlement',
  'Traffic signals',
  'Synthetic brain scan',
  'Stormwater basin',
  'Rover navigation',
];
export const labWeeks = [3, 4, 7, 8, 10, 12];
export function voxel(x, y, z) {
  const a = (x - 11.5) / 10,
    b = (y - 11.5) / 11,
    c = (z - 4) / 4.5;
  if (a * a + b * b + c * c >= 1) return 0;
  const focus = (x - 15) ** 2 + (y - 10) ** 2 + 2 * (z - 4) ** 2;
  if (focus < 11) return 210;
  return Math.abs(a) < 0.08 || ((Math.abs(x - 11.5) - 3) ** 2 + (y - 11) ** 2 < 6 && Math.abs(c) < 0.6)
    ? 30
    : 80 + ((x * 17 + y * 31 + z * 13) % 51);
}
export function scan() {
  return Uint8Array.from({ length: 24 * 24 * 9 }, (_, i) =>
    voxel(i % 24, Math.floor(i / 24) % 24, Math.floor(i / 576)),
  );
}
const level = (w, s) => w + s * 2;
export function experiment(i, s = 0) {
  const intensity = level(3, s);
  const loads = [1, 2, 3, 4, 5].map((x) => Math.ceil((intensity * x * (6 - x)) / 6));
  const supply = [1, 6, 7, 6, 4, 3, 1, 0].map((v, j) => (j === 2 ? v - s : v));
  const arrivals = [
    [3, 0],
    [2, 1],
    [0, 3],
    [0, 3],
    [3, 0],
    [4, 0],
    [1, 2],
    [0, 4],
    [2, 1],
    [3, 1],
    [0, 3],
    [0, 3],
  ].map(([a, b]) => (s === 1 ? [b, a] : [a, b]));
  const rain = [1, 2, 6 + s, 8, 4, 2, 1, 0];
  const maze = ['.......', '..#.#..', '..#.#..', '..#.#..', '..#....'];
  if (s === 1) maze[0] = '....#..';
  if (s === 2) maze[4] = '..#.#..';
  const code = (prefix, expression) => prefix + '\nsamples = ' + expression;
  const task = (goal, why, prefix, bad, good, inputs = {}) => ({
    title: labs[i],
    goal,
    why,
    starter: code(prefix, bad),
    solution: code(prefix, good),
    inputs,
  });
  switch (i) {
    case 0: {
      const budget = loads.reduce((a, b) => a + b) + 2;
      return task(
        'Choose a positive integer thickness for each of five deck segments. Use at most ' +
          budget +
          ' blocks. Support the moving load at every position.',
        'For a simply supported toy span the peak bending moment at x is P × x × (6 − x) / 6. Give each segment at least that many whole blocks of capacity. The two support reactions share the load.',
        'from math import ceil\nP = ' + intensity + '\npositions = range(1, 6)',
        '[1 for x in positions]',
        '[ceil(P*x*(6-x)/6) for x in positions]',
        { loads, budget, intensity },
      );
    }
    case 1:
      return task(
        'Start with 6 battery units. Allocate 2–5 units per hour to the habitat. Harvest before spending. Deliver at least 24 units and finish with 3 or more in reserve.',
        'For each hour, add sunlight and subtract demand. Check every balance, including the night.',
        'sun = ' + JSON.stringify(supply),
        '[5 for v in sun]',
        '[3 for v in sun]',
        { supply },
      );
    case 2:
      return task(
        'Choose the green road at each tick. Use 0 for east and 1 for north. Up to 4 cars leave that queue after arrivals. Finish with at most 3 cars and never leave over 7 waiting on a road.',
        'Track both queues. Give the longer one a green light, then subtract only the cars that can leave.',
        'arrivals = ' + JSON.stringify(arrivals),
        '[0 for pair in arrivals]',
        String.raw`[]
q = [0, 0]
for a, b in arrivals:
    q[0] += a
    q[1] += b
    green = int(q[1] > q[0])
    samples.append(green)
    q[green] = max(0, q[green] - 4)`,
        { arrivals },
      );
    case 3: {
      const threshold = [180, 120, 100][s];
      return task(
        'Count voxels with intensity ≥ ' +
          threshold +
          ' separately on each of the 9 slices. Return the slice totals in order.',
        'The synthetic array has axes z, y, x. Sum a Boolean mask over y and x. In NiiMath inspect the same invented volume. No clinical use.',
        `import numpy as np
z, y, x = np.indices((9, 24, 24))
a, b, c = (x-11.5)/10, (y-11.5)/11, (z-4)/4.5
inside = a*a + b*b + c*c < 1
focus = (x-15)**2 + (y-10)**2 + 2*(z-4)**2 < 11
channel = (abs(a)<.08) | (((abs(x-11.5)-3)**2 + (y-11)**2 < 6) & (abs(c)<.6))
tissue = 80 + (x*17 + y*31 + z*13)%51
image = np.where(inside, np.where(focus, 210, np.where(channel, 30, tissue)), 0)
level = ${threshold}`,
        '[0] * 9',
        '(image >= level).sum(axis=(1, 2)).tolist()',
        { threshold },
      );
    }
    case 4:
      return task(
        'The basin starts with 3 units. Return eight releases, each 0–4. Add rain, then release. Keep the end-of-step level between 0 and 11. Finish at 4 or less.',
        'Release the smaller of available water and the outlet limit. The animation shows the resulting level after each step.',
        'rain = ' + JSON.stringify(rain),
        '[1 for inflow in rain]',
        String.raw`[]
water = 3
for inflow in rain:
    water += inflow
    out = min(4, water)
    samples.append(out)
    water -= out`,
        { rain },
      );
    case 5:
      return task(
        'Drive from the top left to the bottom right. A # blocks a square. Plan up to 28 moves. Use 0 east, 1 south, 2 west, 3 north.',
        'Read the grid with rows first. A search can visit neighbours and remember a path to each square.',
        'grid = ' + JSON.stringify(maze),
        '[0, 0, 1]',
        String.raw`[]
paths = [(0, 0, [])]
seen = {(0, 0)}
for x, y, path in paths:
    if (x, y) == (6, 4):
        samples = path
        break
    for move, (dx, dy) in enumerate([(1,0), (0,1), (-1,0), (0,-1)]):
        u, v = x+dx, y+dy
        if 0 <= u < 7 and 0 <= v < 5 and grid[v][u] == '.' and (u,v) not in seen:
            seen.add((u,v))
            paths.append((u,v,path+[move]))`,
        { maze },
      );
  }
}
export function simulateLab(i, s, values) {
  const t = experiment(i, s),
    data = t.inputs;
  const out = { data, frames: [], ok: false, message: 'Return the requested number of whole values in samples.' };
  const f = out.frames;
  if (
    !Array.isArray(values) ||
    !values.every(Number.isSafeInteger) ||
    !values.length ||
    values.length > (i === 5 ? 28 : 12) ||
    (i !== 5 && values.length !== [5, 8, 12, 9, 8][i])
  )
    return out;
  const range = (a, b) => values.every((n) => n >= a && n <= b);
  const end = (ok, message) => Object.assign(out, { ok, message });
  if (i === 0) {
    if (!range(1, 25)) return end(false, 'Thickness must be between 1 and 25.');
    const total = values.reduce((a, b) => a + b);
    for (let j = 0; j < 5; j++)
      f.push({
        load: j + 1,
        blocks: values,
        ratio: data.loads[j] / values[j],
        left: (data.intensity * (5 - j)) / 6,
        right: (data.intensity * (j + 1)) / 6,
      });
    const fail = f.find((x) => x.ratio > 1);
    return end(
      !fail && total <= data.budget,
      fail
        ? 'Segment ' + fail.load + ' needs at least ' + data.loads[fail.load - 1] + ' blocks.'
        : total + ' blocks used · budget ' + data.budget,
    );
  }
  if (i === 1 || i === 4) {
    const solar = i === 1;
    if (!range(solar ? 2 : 0, solar ? 5 : 4))
      return end(false, solar ? 'Check the 2–5 allocation.' : 'Use a release from 0 to 4.');
    let balance = solar ? 6 : 3,
      total = 0;
    const arrivals = solar ? data.supply : data.rain;
    for (const [j, n] of values.entries()) {
      balance += arrivals[j] - n;
      total += n;
      f.push({ balance, inflow: arrivals[j], out: n });
      if (balance < 0 || (!solar && balance > 11))
        return end(
          false,
          'Step ' + (j + 1) + ' ends at ' + balance + '. Adjust an earlier release or allocation.',
        );
    }
    return end(
      solar ? total >= 24 && balance >= 3 : balance <= 4,
      'Total sent ' + total + ' · final level ' + balance,
    );
  }
  if (i === 2) {
    if (!range(0, 1)) return end(false, 'Each signal must be 0 or 1.');
    const q = [0, 0];
    let peak = 0;
    for (const [j, green] of values.entries()) {
      q[0] += data.arrivals[j][0];
      q[1] += data.arrivals[j][1];
      q[green] = Math.max(0, q[green] - 4);
      peak = Math.max(peak, ...q);
      f.push({ green, east: q[0], north: q[1] });
    }
    const left = q[0] + q[1];
    return end(left <= 3 && peak <= 7, 'Longest queue ' + peak + ' · remaining ' + left);
  }
  if (i === 3) {
    const pixels = scan();
    values.forEach((v, j) => {
      const slice = pixels.slice(j * 576, (j + 1) * 576);
      f.push({ slice, guess: v, actual: slice.filter((n) => n >= data.threshold).length });
    });
    const fail = f.findIndex((x) => x.guess !== x.actual);
    return end(
      fail < 0,
      fail < 0 ? 'All nine slice totals agree.' : 'Recheck slice ' + (fail + 1) + ' and the axis order.',
    );
  }
  if (!range(0, 3)) return end(false, 'Use directions 0, 1, 2 or 3.');
  let x = 0,
    y = 0;
  f.push({ x, y });
  for (const move of values) {
    const u = x + [1, 0, -1, 0][move],
      v = y + [0, 1, 0, -1][move];
    if (data.maze[v]?.[u] !== '.')
      return end(false, 'Blocked on move ' + f.length + ' near (' + x + ', ' + y + ').');
    x = u;
    y = v;
    f.push({ x, y });
  }
  return end(x === 6 && y === 4, 'End (' + x + ', ' + y + ') · ' + values.length + ' moves');
}
