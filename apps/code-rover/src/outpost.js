// The notebook produces commands, never a replacement save. Validate the
// complete trip first so a single bad command cannot consume resources.
export const freshWorld = () => [14, 16, 8, 0, ...Array(35).fill(0)];
export function validWorld(a) {
  return (
    Array.isArray(a) &&
    a.length === 39 &&
    a.every((n, i) => Number.isInteger(n) && n >= 0 && n <= ([34, 99, 99, 9999][i] ?? 9))
  );
}
export const tiles = ['Plain', 'Panel', 'Mine', 'Fabricator'];
export function tile(n) {
  return n ? 1 + ((n - 1) % 3) : 0;
}
export function height(n) {
  return Math.ceil(n / 3);
}
export const recipes = [
  ['First factory', 'for x in range(3):\n    drive(x, 2)\n    build(x + 1)\n    work()'],
  [
    'Factory loop',
    'def harvest(y):\n    for x in range(3):\n        drive(x, y)\n        work()\n\nfor _ in range(2):\n    harvest(2)',
  ],
  [
    'Autonomous rover',
    'class Rover:\n    def visit(self, x, y):\n        drive(x, y)\n        work()\n\nbot = Rover()\nfor x in range(3):\n    bot.visit(x, 2)',
  ],
];
export function builderProgram(text, world) {
  return (
    'x, y, power, ore, parts = ' +
    [world[0] % 7, Math.floor(world[0] / 7), ...world.slice(1, 4)].join(', ') +
    '\n' +
    'samples = []\ndef drive(x, y): samples.extend([1, x, y])\ndef build(kind): samples.extend([2, kind, 0])\ndef work(): samples.extend([3, 0, 0])\ndef clear(): samples.extend([4, 0, 0])\n' +
    text
  );
}
export function journey(world, commands, modules) {
  const steps = [world];
  const fail = (msg) => ({ error: 'Command ' + steps.length + ' · ' + msg });
  if (
    !validWorld(world) ||
    !Array.isArray(commands) ||
    !commands.length ||
    commands.length % 3 ||
    commands.length > 120 ||
    !commands.every(Number.isInteger)
  )
    return fail('Use 1–40 whole-number commands.');
  for (let j = 0; j < commands.length; j += 3) {
    const [op, x, y] = commands.slice(j, j + 3);
    const a = steps.at(-1).slice();
    const i = 4 + a[0],
      kind = tile(a[i]),
      h = height(a[i]);
    if (op === 1) {
      if (x < 0 || x > 6 || y < 0 || y > 4) return fail('Stay within x = 0–6, y = 0–4.');
      // The hand-cranked rover and the first panel are always available.
      a[0] = 7 * y + x;
    } else if (op === 2) {
      if (x < 1 || x > 3 || (kind && kind !== x) || h === 3)
        return fail('Stack up to three of the same block. Use clear() to reclaim a plot.');
      if (x !== 1 && a[2] < 2) return fail('Mine or reclaim two ore to build here.');
      if (x !== 1) a[2] -= 2;
      a[i] = x + h * 3;
    } else if (op === 3) {
      if (!h) a[2]++;
      else if (kind === 1) a[1] += h * (5 + modules.filter(Boolean).length);
      else {
        if (a[1] < 2 * h) return fail('Visit a solar panel and call work() for more power.');
        a[1] -= 2 * h;
        if (kind === 2) a[2] += h * (3 + Number(!!modules[7]));
        else {
          if (a[2] < h) return fail('Collect more ore at a mine.');
          a[2] -= h;
          a[3] += h * (1 + Number(!!modules[9]));
        }
      }
    } else if (op === 4) {
      if (kind > 1) a[2] += 2 * h;
      a[i] = 0;
    } else return fail('Unknown command.');
    a[1] = Math.min(a[1], 99);
    a[2] = Math.min(a[2], 99);
    a[3] = Math.min(a[3], 9999);
    steps.push(a);
  }
  return { steps };
}
export function personal(data) {
  return Array.from({ length: 14 }, (_, i) =>
    Math.max(0, ...Array.from({ length: 5 }, (_, d) => data['job' + d + '-' + (i + 1)]?.capacity || 0)),
  );
}
export function coordinates(i) {
  return [155 + 59 * (i % 7) - 23 * Math.floor(i / 7) + 49, 72 + 5 * (i % 7) + 25 * Math.floor(i / 7)];
}
