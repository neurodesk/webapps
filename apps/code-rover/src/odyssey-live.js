export const odysseyGame = (kind) => kind === 'football' || kind === 'compare';
export const tutorials = Array.from({ length: 24 }, (_, i) => [i, 'Tutorial ' + (i + 1)]);
export const groupFloor = 5;
export const approaches = ['Rule and reasoning', 'Physical analogy'];
const within = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
export const validFixtures = (a) =>
  Array.isArray(a) &&
  a.length <= 500 &&
  a.every(
    (r) =>
      Array.isArray(r) &&
      r.length === 4 &&
      within(r[0], 1, 14) &&
      within(r[1], 0, tutorials.length - 1) &&
      within(r[2], 3, 1200) &&
      within(r[3], 0, 100 * r[2]),
  );
export const validTrials = (a) =>
  Array.isArray(a) &&
  a.length <= 500 &&
  a.every(
    (r) =>
      Array.isArray(r) &&
      r.length === 9 &&
      within(r[0], 1, 14) &&
      r[1] + r[5] <= 1200 &&
      [1, 5].every(
        (i) =>
          within(r[i], groupFloor, 1200) &&
          within(r[i + 1], groupFloor, r[i]) &&
          within(r[i + 2], 0, r[i + 1]) &&
          within(r[i + 3], 0, r[i + 1]),
      ),
  );
export function screenOdyssey(e) {
  const { kind, id, stage, closed, week } = e;
  const base = { kind, id, stage, closed, week };
  if (kind === 'football') {
    return {
      ...base,
      entries: e.entries,
      ...(closed && e.final ? { final: e.final.map(([i, j, a, b]) => [i, j, a, b]), average: e.average } : {}),
    };
  }
  // No arm, response count, assignment or variant seed on a public display.
  const { code, options } = e.question;
  return {
    ...base,
    question: { code, options },
    ...(closed
      ? { reveal: e.reveal.map(({ code, result, why, analogy }) => ({ code, result, why, analogy })) }
      : {}),
  };
}
export function trialLines(r) {
  return [1, 5].map(
    (i, a) =>
      approaches[a] +
      ' · ' +
      r[i] +
      ' started and assigned · ' +
      r[i + 1] +
      ' completed · matched correct ' +
      r[i + 2] +
      ' → ' +
      r[i + 3] +
      ' of ' +
      r[i + 1],
  );
}

export function table(results) {
  const totals = new Map();
  for (const [week, id, n, sum] of Object.values(results).flat()) {
    if (!totals.has(id)) totals.set(id, new Map());
    const rows = totals.get(id);
    const old = rows.get(week) || [0, 0];
    rows.set(week, [old[0] + n, old[1] + sum]);
  }
  return [...totals]
    .map(([id, weeks]) => {
      const earned = [...weeks.values()].reduce((v, [n, sum]) => v + sum / n, 0);
      return { id, weeks: weeks.size, points: Math.round(earned * 10) / 10 };
    })
    .sort((a, b) => b.points - a.points || a.id - b.id);
}
export function validCup(input) {
  return (
    input &&
    typeof input === 'object' &&
    !Array.isArray(input) &&
    Object.keys(input).length <= 500 &&
    Object.entries(input).every(([id, rows]) => /^\d{13}$/.test(id) && validFixtures(rows) && rows.length)
  );
}
export function combineFixtures(...sheets) {
  const combined = {};
  for (const sheet of sheets) {
    if (!validCup(sheet)) throw Error('Choose a valid tutorial results file.');
    for (const [id, rows] of Object.entries(sheet)) {
      const old = combined[id];
      if (old && !old.slice(0, rows.length).every((row, i) => row.join() === rows[i].join()))
        throw Error('Two versions of a room disagree. Check the source file.');
      if (!old || rows.length > old.length) combined[id] = rows;
    }
  }
  if (!validCup(combined)) throw Error('This cup already contains 500 rooms.');
  return combined;
}
export const resultsFor = (data) =>
  combineFixtures(
    data.imported || {},
    Object.fromEntries(
      Object.entries(data.records).flatMap(([id, r]) => (r.fixtures?.length ? [[id, r.fixtures]] : [])),
    ),
  );
