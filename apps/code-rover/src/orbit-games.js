// These ids are appended to the semester signal index. Keep their order stable.
export const orbitalGames = [
  ['duelLive', 'Students vs Lecturer · live formula'],
  ['cpuRelay', 'Human Computer · pass the register'],
  ['orbitalBuild', 'Build a Space Station'],
  ['fieldMeet', 'Engineering Olympics · tutorial relay'],
  ['blackBox', 'Mystery Machine'],
  ['toolMarket', 'Code Auction · engineering toolkit'],
];
export const inOrbital = (k) => orbitalGames.some(([id]) => id === k);
export const orbitalRounds = {
  duelLive: ['Negative inputs', 'Across zero', 'Positive inputs'],
  cpuRelay: ['Load a variable', 'Write to memory', 'Call a function'],
  orbitalBuild: ['Prototype', 'Handle a cold start', 'Connect the bus'],
  fieldMeet: ['Materials · tensile stress', 'Water · tank filling', 'Circuits · power'],
  blackBox: ['Read the calibration', 'Find the curve', 'Find the repeating signal'],
  toolMarket: ['Buy a conversion function', 'Buy a distance sensor', 'Buy a routing algorithm'],
};
// Each purchased component recovers a measurable loss on later delivery runs.
export function toolYield(bits, work) {
  const [minutes, speed, detour] = work;
  return (bits & 1 ? minutes : 0) + (bits & 2 ? speed : 0) + (bits & 4 ? detour : 0);
}
export const subsystem = ['Solar', 'Water', 'Oxygen', 'Thermal', 'Navigation', 'Communications'];
export const taskRange = (stage) => [stage * 6 - 8, stage * 6 - 3];
export const defaultFormula = 'x * x + 3';
// A small integer-only subset of a Python return expression. Neither device
// executes the lecturer's input. Match Python's floor division and remainder.
export function formulaResults(text) {
  if (typeof text !== 'string' || !text.length || text.length > 64 || /[^x0-9 +*%/()-]|\*\*/.test(text))
    return null;
  const tokens = text.match(/\d+|\/\/|[^\s]/g) || [];
  const read = (x) => {
    let i = 0;
    function bound(v) {
      if (!Number.isSafeInteger(v) || Math.abs(v) > 1000000) throw Error();
      return v || 0;
    }
    function term() {
      const t = tokens[i++];
      if (t === '(') {
        const v = sum();
        if (tokens[i++] !== ')') throw Error();
        return v;
      }
      if (t === '-' || t === '+') return bound((t === '-' ? -1 : 1) * term());
      if (t === 'x') return x;
      if (!/^(0|[1-9]\d*)$/.test(t)) throw Error();
      return bound(+t);
    }
    function product() {
      let a = term();
      while (['*', '//', '%'].includes(tokens[i])) {
        const op = tokens[i++],
          b = term();
        a = bound(op === '*' ? a * b : op === '//' ? Math.floor(a / b) : a - b * Math.floor(a / b));
      }
      return a;
    }
    function sum() {
      let a = product();
      while (['+', '-'].includes(tokens[i])) {
        const op = tokens[i++];
        a = bound(a + (op === '+' ? 1 : -1) * product());
      }
      return a;
    }
    const v = sum();
    if (i !== tokens.length) throw Error();
    return v;
  };
  try {
    const values = Array.from({ length: 18 }, (_, i) => read(i - 8));
    return [0, 1, 2].every((s) =>
      values.slice(s * 6, s * 6 + 6).some((v, i) => v !== 2 * (s * 6 + i - 8) + 3),
    )
      ? values
      : null;
  } catch {
    return null;
  }
}
export const validOrbit = (m) =>
  (m.kind !== 'duelLive' || !!formulaResults(m.formula)) &&
  (m.kind !== 'orbitalBuild' ||
    (Number.isInteger(m.stationBits) && m.stationBits >= 0 && m.stationBits <= 63));
export function collectOrbit(e, source) {
  const k = e.kind;
  const expression =
    k === 'blackBox'
      ? '[machine(x) for x in ' + JSON.stringify(e.prompt.demand) + ']'
      : k === 'orbitalBuild'
        ? '[Module().process(x) for x in ' + JSON.stringify(e.prompt.demand) + ']'
        : k === 'toolMarket'
          ? '[answer, bid]'
          : '[answer]';
  return source + '\nsamples = ' + expression;
}
export function legalOrbit(e, slot, v) {
  if (
    !Array.isArray(v) ||
    v.length !== ({ blackBox: 3, orbitalBuild: 6, toolMarket: 2 }[e.kind] || 1) ||
    !v.every((n) => Number.isSafeInteger(n) && Math.abs(n) <= 1000000)
  )
    return false;
  // A rounded mean must still fit the next operation (double, then subtract).
  if (e.kind === 'cpuRelay') return Math.abs(v[0]) <= [100, 300, 1000][e.stage];
  if (e.kind === 'toolMarket') return v[1] >= 0 && v[1] <= Math.min(12, e.balances[slot]);
  if (e.kind === 'duelLive') {
    const [lo, hi] = taskRange(e.stage);
    return v[0] >= lo && v[0] <= hi;
  }
  return true;
}
const exercises = {
  duelLive: [
    ['2 * (-3) + 3', -3, 'Substitute the negative input with its sign.'],
    ['0 * 0 + 3', 3, 'One matching input does not prove two rules agree.'],
    ['6 * 6 - 2 * 6', 24, 'Find a nonzero difference between the two outputs.'],
  ],
  cpuRelay: [
    ['7 + 3', 10, 'A load copies a value.'],
    ['12 + 5', 17, 'Read the previous value before writing the new one.'],
    ['2 * (3 + 4)', 14, 'Evaluate the argument before applying the function.'],
  ],
  orbitalBuild: [
    ['4 * 2 + 2', 10, 'Apply the gain before adding the offset.'],
    ['0 + 6', 6, 'Check the zero input separately.'],
    ['(2 * 4 + 1) + 3', 12, 'Each output becomes the next input.'],
  ],
  fieldMeet: [
    ['60 / 3', 20, 'Divide force in newtons by area in square millimetres. The result is in MPa.'],
    ['8 * 4 + 2', 34, 'Add the initial volume to flow times duration.'],
    ['9 * 3', 27, 'Multiply voltage by current for a DC load.'],
  ],
  blackBox: [
    ['3 * 5 + 1', 16, 'Compare adjacent outputs to find the slope.'],
    ['5 * 5 + 1', 26, 'A quadratic has constant second differences.'],
    ['11 % 4', 3, 'A repeated pattern starts over at its period.'],
  ],
  toolMarket: [
    ['8 * 60', 480, 'Convert minutes to seconds before using the rate.'],
    ['3 * 7', 21, 'Multiply speed by travel time.'],
    ['12 + 7', 19, 'Compare whole routes using the same units.'],
  ],
};
export function orbitExercise(kind, stage) {
  const [expr, n, why] = exercises[kind][stage];
  return {
    code: 'print(' + expr + ')',
    answer: expr.includes('/') ? n + '.0' : String(n),
    why,
    follow: 'Change the first input by one. Predict how the output changes, then run it.',
  };
}
