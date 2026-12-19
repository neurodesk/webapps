// A teaching week is one simulated resupply cycle. Only completed, adequately
// staffed exercises contribute a number. A missed week consumes no resources.
export const emptySeason = '-'.repeat(14);
export const validSeason = (v) => typeof v === 'string' && /^[0-9a-i-]{14}$/.test(v);
export function mergeSeason(...books) {
  const best = [...emptySeason];
  for (const book of books)
    if (book) {
      for (let i = 0; i < 14; i++) if (book[i] > best[i]) best[i] = book[i];
    }
  return best.join('');
}
export const served = ([power, water, transit, radio]) =>
  power > 0 && water === 0 && transit === 0 && radio === 0;
export const serviceHours = (history) => history.flat().filter(served).length;
export function census(season = emptySeason, through = 14) {
  let residents = 24,
    food = 30;
  const weeks = [];
  for (let i = 0; i < through; i++) {
    if (season[i] === '-') continue;
    const hours = parseInt(season[i], 19);
    const harvest = hours * 2;
    const shortage = Math.max(0, residents - food - harvest);
    food = Math.max(0, Math.min(72, food + harvest - residents));
    // People unable to draw a ration transfer to the orbital station.
    const change = shortage
      ? -Math.min(residents - 12, shortage)
      : hours >= 15 && food >= 6
        ? Math.min(4, 60 - residents)
        : 0;
    residents += change;
    weeks.push({ week: i + 1, hours, harvest, shortage, change, residents, food });
  }
  const reserve = food < 6 ? 3 : food >= 36 ? 6 : 4;
  return { residents, food, reserve, weeks };
}
export const cycleLine = (r) =>
  'Week ' +
  r.week +
  ' · ' +
  r.hours +
  '/18 hours online · ' +
  r.harvest +
  ' rations grown · ' +
  r.residents +
  ' residents (' +
  (r.change > 0 ? '+' : '') +
  r.change +
  ') · ' +
  r.food +
  ' stored' +
  (r.shortage ? ' · ' + r.shortage + ' emergency rations needed' : '');
export const supplyRule =
  'Start with 24 residents and 30 rations. Each fully functioning hour grows two rations. Each resident uses one per played week. Keep up to 72. After 15 or more healthy hours with six rations left, four settlers arrive (limit 60). A shortage transfers one person per missing ration to orbit, keeping 12 essential staff. Start the next emergency with 3 reserve units below six rations, 6 at 36 or more, otherwise 4.';

// Each weekly result is the rounded mean of four crews' three-heat totals.
// A duplicate file or replay cannot award a second result.
export function validLeague(rows) {
  return (
    Array.isArray(rows) &&
    rows.length <= 336 &&
    rows.every(
      (r) =>
        Array.isArray(r) &&
        r.length === 3 &&
        r.every((n, i) => Number.isInteger(n) && n >= (i === 0 ? 1 : 0) && n <= [14, 23, 300][i]),
    ) &&
    new Set(rows.map(([w, g]) => w * 24 + g)).size === rows.length
  );
}
export function mergeLeague(...books) {
  const table = new Map();
  for (const rows of books)
    for (const [w, g, n] of rows || []) {
      const key = w * 24 + g;
      if (!table.has(key) || table.get(key)[2] < n) table.set(key, [w, g, n]);
    }
  return [...table.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}
export function tutorialRanks(rows) {
  const scores = [...new Set(rows.map((r) => r[1]))]
    .map((group) => {
      const weeks = rows.filter((r) => r[1] === group);
      const top = weeks
        .filter((r) => r[0] < 14)
        .sort((a, b) => b[2] - a[2] || a[0] - b[0])
        .slice(0, 3);
      const qualifying = Math.round(top.reduce((sum, r) => sum + r[2], 0) / 3);
      const finish = weeks.find((r) => r[0] === 14)?.[2] ?? 0;
      return { group, top, qualifying, finish, points: qualifying + 2 * finish };
    })
    .sort((a, b) => b.points - a.points || a.group - b.group);
  return scores.map((r, i) => ({ ...r, place: 1 + scores.findIndex((s) => s.points === r.points) }));
}
