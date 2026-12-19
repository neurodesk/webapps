// The terrain alphabet is exactly the 12 sensor triples the Python controller sees.
// Accept four distinct hazards. Repeats would let a designer overweight a single decision.
export function validGates(gates) {
  return (
    Array.isArray(gates) &&
    gates.length === 4 &&
    new Set(gates).size === 4 &&
    gates.every((n) => Number.isSafeInteger(n) && n >= 0 && n < 12 && !Object.is(n, -0)) &&
    Object.keys(gates).length === 4
  );
}
export function raceCourse(roll, heat, gates) {
  const count = heat === 2 ? 3 : 1;
  return Array.from({ length: count }, (_, lap) => {
    const start = ((roll % 12) + heat * 7 + lap * 3) % 12;
    const base = Array.from({ length: 12 }, (_, i) => (start + (lap === 1 ? 7 : 5) * i) % 12);
    const extra = gates ?? base.slice(0, 4);
    return base.flatMap((n, i) => (i % 3 === 2 ? [n, extra[(Math.floor(i / 3) + lap) % 4]] : [n]));
  }).flat();
}
export const weatherNames = ['Clear', 'Dust front', 'Eclipse', 'Solar wind'];
// The middle four hours each see one event. First and last hours allow recovery.
export function weatherAt(week, stage, h) {
  return h === 0 || h === 5 ? 0 : (week + stage * 3 + h) % 4;
}
export const solarChange = [0, -1, -1, 1];
export function forecastText(week, stage) {
  return Array.from({ length: 6 }, (_, h) => {
    const id = weatherAt(week, stage, h);
    return weatherNames[id] + ' ' + (solarChange[id] > 0 ? '+' : '') + solarChange[id];
  }).join(' → ');
}
