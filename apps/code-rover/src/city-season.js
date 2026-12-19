// Weekly best crew totals are the only racing data that outlive a room.
export function validHeats(value) {
  return (
    Array.isArray(value) &&
    value.length <= 14 &&
    value.every(
      (row) =>
        Array.isArray(row) &&
        row.length === 5 &&
        row.every((v, i) => Number.isSafeInteger(v) && v >= (i ? 0 : 1) && v <= (i ? 300 : 14)),
    ) &&
    new Set(value.map((row) => row[0])).size === value.length
  );
}
export function mergeHeats(...books) {
  const table = new Map();
  for (const book of books)
    for (const [week, ...points] of book || []) {
      const current = table.get(week) || [0, 0, 0, 0];
      table.set(
        week,
        points.map((v, i) => Math.max(current[i], v)),
      );
    }
  return [...table].sort(([a], [b]) => a - b).map(([week, score]) => [week, ...score]);
}
export function rankings(book) {
  const heats = book.filter((row) => row[0] !== 14);
  const final = book.find((row) => row[0] === 14);
  return Array.from({ length: 4 }, (_, club) => {
    const scores = heats
      .map((row) => row[club + 1])
      .sort((a, b) => b - a)
      .slice(0, 3);
    const qualifying = Math.round(scores.reduce((a, b) => a + b, 0) / 3);
    const finish = final?.[club + 1] ?? 0;
    return { club, qualifying, finish, points: qualifying + 2 * finish };
  }).sort((a, b) => b.points - a.points);
}
// Each completed four-city circuit commissions one permanent transit viaduct.
export function bridges(grid) {
  return Array.from({ length: 14 }, (_, i) => grid?.length === 4 && grid.every((mask) => mask & (1 << i)));
}
export function cityBrief(grid) {
  const done = bridges(grid).flatMap((v, i) => (v ? [i + 1] : []));
  return done.length + ' / 14 viaducts' + (done.length ? ' · Weeks ' + done.join(', ') : '');
}
export function shock(e) {
  const prior = e.works.slice(0, e.week - 1);
  const routes = bridges(e.grid)
    .slice(0, e.week - 1)
    .filter(Boolean).length;
  const shield = [/3/.test(prior), routes > 0, /[23]/.test(prior)][e.stage];
  const label = ['Solar eclipse', 'Dam surge', 'Antenna failure'][e.stage];
  const supply = ['earlier level-three battery', 'earlier viaduct', 'earlier level-two or higher battery'][
    e.stage
  ];
  const severity = shield ? 1 : 3;
  const carry = e.carry.slice();
  const index = [0, 1, 3][e.stage];
  if (index === 0) carry[0] = Math.max(0, carry[0] - severity);
  else carry[index] = Math.min(4, carry[index] + severity);
  return {
    carry,
    label:
      label +
      ' · ' +
      (shield ? 'protected by an ' + supply : 'no ' + supply) +
      ' · ' +
      (index ? 'add up to ' + severity + ' faults' : 'lose up to ' + severity + ' reserve'),
  };
}
