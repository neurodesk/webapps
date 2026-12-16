import { freshWorld, journey, builderProgram, height } from './outpost.js';
import { traceCard } from './study-bank.js';
import { corrections } from './recall.js';
import { objectives } from './full-paper.js';

export const controlGames = [
  ['commons', 'Shared Mars · expedition'],
  ['medley', 'Coding Olympics · four events'],
  ['detour', 'Guided teaching branch'],
];
export const controlKind = (kind) => controlGames.some(([id]) => id === kind);
export const advanceControl = (e) => (e.kind === 'commons' ? e.stage < 2 : e.kind === 'medley' && e.stage < 3);
export const crews = ['Aurora', 'Comet', 'Pulsar', 'Eclipse'];
export const emptyAtlas = '0'.repeat(35);
export const validAtlas = (s) => typeof s === 'string' && s.length === 35 && /^[0-9a]+$/.test(s);
// 0 = unexplored, 1 = plain, 2..a = structure and height. The higher
// stack wins, with factory > mine > solar on ties. Order cannot change it.
export function combineAtlas(a = emptyAtlas, b = emptyAtlas) {
  return Array.from(a, (v, i) => (v > b[i] ? v : b[i])).join('');
}
export function atlasFor(records, skip) {
  return Object.entries(records).reduce(
    (a, [id, r]) => (id === String(skip) || !r.atlas ? a : combineAtlas(a, r.atlas)),
    emptyAtlas,
  );
}
export const terrain = (s) => [
  ...freshWorld().slice(0, 4),
  ...Array.from(s, (v) => Math.max(0, parseInt(v, 11) - 1)),
];
export const validSites=v=>Array.isArray(v)&&v.length===4&&v.every(i=>Number.isInteger(i)&&i>=0&&i<35);
export const skies=[
 ['Sunrise · panels charged overnight',20],
 ['Dust front · solar charging reduced',16],
 ['Night shift · borrow reserve cells',18],
 ['Relay fault · rescue supply released',22],
];
export const condition=e=>e.weather==null?['Clear',16]:skies[e.weather];
export function tripStart(e, crew) {
  const map = terrain(e.base);
  map[1]=condition(e)[1];
  map[2] = 4 + e.bonus[crew];
  return map;
}
export function roverProgram(e, crew, source) {
  return builderProgram('def trade(team): samples.extend([5, team, 0])\n' + source, tripStart(e, crew));
}
// Open the second layer on six plots per week, then the third on five.
export const layerLimit = (week, pos) =>
  1 + Number(week >= 2 + Math.floor(pos / 6)) + Number(week >= 8 + Math.floor(pos / 5));
export function dispatch(e, crew, commands) {
  if (
    !Array.isArray(commands) ||
    commands.length < 3 ||
    commands.length > 120 ||
    commands.length % 3 ||
    !commands.every((n) => Number.isInteger(n) && n >= 0 && n <= 6)
  )
    return { error: 'Send 1–40 valid commands. Stay on the 7 × 5 grid.' };
  const donated = [0, 0, 0, 0],
    steps = [tripStart(e, crew)];
  let atlas = emptyAtlas;
  for (let j = 0; j < commands.length; j += 3) {
    const command = commands.slice(j, j + 3),
      [op, x, y] = command,
      world = steps.at(-1);
    if (op === 5) {
      if (x < 1 || x > 4 || x === crew + 1 || y !== 0 || world[2] < 2)
        return { error: 'Trade two ore with a different crew numbered 1–4.' };
      const copy = world.slice();
      copy[2] -= 2;
      copy[1] = Math.min(99, copy[1] + 6);
      donated[x - 1] += 2;
      steps.push(copy);
    } else {
      if (op === 2 && height(world[4 + world[0]]) >= layerLimit(e.week, world[0]))
        return {
          error: 'This plot has reached its Week ' + e.week + ' height limit. Try another plot or use work().',
        };
      if (op === 4) return { error: 'Plots in the shared world cannot be cleared.' };
      const t = journey(world, command, []);
      if (t.error) return { error: 'Instruction ' + (j / 3 + 1) + ' · ' + t.error.split(' · ').at(-1) };
      steps.push(t.steps.at(-1));
    }
    const after = steps.at(-1),
      pos = after[0];
    // Include only local discoveries and improvements, never the prior term map.
    if (e.base[pos] === '0' || after[pos + 4] !== steps[0][pos + 4])
      atlas = atlas.slice(0, pos) + (after[pos + 4] + 1).toString(11) + atlas.slice(pos + 1);
  }
  return { atlas, steps, donated };
}
export function exampleTrip(e, id) {
  const first = (id - 1 + e.stage * 11) % 35;
  const map = terrain(e.base);
  let pos = first;
  for (let i = 0; i < 35; i++) {
    pos = (first + i) % 35;
    if (height(map[pos + 4]) < layerLimit(e.week, pos)) break;
  }
  const block = Math.max(0, parseInt(e.base[pos], 11) - 1);
  const kind = block ? 1 + ((block - 1) % 3) : 1 + (pos % 3);
  const route = ['drive(x, plot // 7)'];
  if (height(block) < layerLimit(e.week, pos)) route.push('build(' + kind + ')');
  if (kind !== 3) route.push('work()');
  route.push('trade(' + ((id % 4) + 1) + ')');
  return (
    'plot = ' +
    pos +
    '\n# Replace None with the remainder of plot divided by 7\nx = None\nif x is not None:\n    ' +
    route.join('\n    ')
  );
}
export const events = ['Predict', 'Debug', 'Optimise', 'Engineer'];
export function eventTask(e) {
  const n = 3 + (e.seed % 6),
    stage = e.stage;
  if (stage === 0) {
    const q = traceCard(e.week, 1 + (e.seed % 20));
    return {
      goal: 'What does Python print? Submit the exact output.',
      code: q.code,
      solution: q.answer,
      why: q.steps.at(-1)[1],
      score: (a) => (typeof a === 'string' && a.trim() === q.answer ? 100 : 0),
    };
  }
  if (stage === 1) {
    const inputs = [n - 1, n, n + 1, n * 2];
    return {
      goal: 'Fix the comparison. Each reading at least ' + n + ' should return 1, otherwise 0.',
      starter: 'def check(x):\n    return int(x < ' + n + ')',
      solution: 'def check(x):\n    return int(x >= ' + n + ')',
      suffix: '\nsamples = [check(i) for i in ' + JSON.stringify(inputs) + ']',
      score: (a) => a.reduce((s, x, i) => s + 25 * Number(x === Number(inputs[i] >= n)), 0),
    };
  }
  if (stage === 2) {
    const total = 4 * n + 2;
    return {
      goal:
        'Move ' + total + ' crates in four loads. Minimise the sum of squared loads. Balanced loads earn 100.',
      starter: 'samples = [0, 0, 0, ' + total + ']',
      solution: 'samples = [' + n + ', ' + n + ', ' + (n + 1) + ', ' + (n + 1) + ']',
      suffix: '',
      score: (a) =>
        a.reduce((s, v) => s + v, 0) === total
          ? Math.max(0, 100 - a.reduce((s, v) => s + v * v, 0) + 2 * (n * n + (n + 1) ** 2))
          : 0,
    };
  }
  const demand = [n + 1, n - 1, n + 2, n];
  return {
    goal:
      'Power four habitats with up to ' +
      (4 * n + 2) +
      ' cells. Meet demand ' +
      demand.join(', ') +
      ' in order. Award 25 per fully supplied site. Overspend scores zero.',
    starter: 'samples = [0, 0, 0, 0]',
    suffix: '',
    solution: 'samples = ' + JSON.stringify(demand),
    score: (a) =>
      a.reduce((s, v) => s + v, 0) > 4 * n + 2 ? 0 : a.reduce((s, v, i) => s + 25 * Number(v >= demand[i]), 0),
  };
}
export function eventPoints(e, m) {
  const value = e.stage ? m.values : m.answer;
  if (
    e.stage
      ? !Array.isArray(value) ||
        value.length !== 4 ||
        !value.every((n) => Number.isInteger(n) && n >= 0 && n <= 60)
      : typeof value !== 'string' || !value.trim() || value.length > 50
  )
    return null;
  return eventTask(e).score(value);
}
export const routes = ['Rebuild a prerequisite', 'Walk through together', 'Stretch the idea'];
export function branchCard(e) {
  const q = traceCard(e.week, e.version ?? [12, 15, 18][e.track]);
  return {
    q,
    explanation: [
      corrections[e.week - 1],
      q.steps.map((s) => s[1]).join(' '),
      'Predict without running. Which change to the input would change the answer? Explain it to your neighbour.',
    ][e.track],
  };
}
export function publicControl(e) {
  if (e.kind === 'commons') return { ...(validSites(e.sites)?{sites:[...e.sites],weather:e.weather}:{}), base: e.base, atlas: e.atlas, bonus: [...e.bonus], cargo: [...e.cargo] };
  if (e.kind === 'medley')
    return { seed: e.seed, ...(e.closed ? { results: e.results.map((row) => [...row]) } : {}) };
  return { track: e.track, version: e.version };
}
export function branchChoice(week, n, hits, trap = 0) {
  if (n < 3) return null;
  const low = hits / n < 0.5 || trap / n >= 0.3;
  const track = low ? 0 : hits / n < 0.8 ? 1 : 2;
  return { week: low ? requires[week - 1] : week, track };
}
export const requires = [1, 1, 2, 3, 2, 5, 6, 5, 8, 3, 10, 3, 4, 13];
export const aim = (w) => 'W' + w + ' · ' + objectives[w - 1];
