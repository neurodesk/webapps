import { challenges, challengeView, challenge } from './class-challenges.js';
import { topics } from './inference.js';
import { task } from './fleet.js';
import { sampleAt } from './follow-up.js';
import { explain } from './recall.js';
import { lensFor } from './lenses.js';
import { writing } from './study-bank.js';

export const clubNames = ['Aurora', 'Comet', 'Pulsar', 'Eclipse'];
export const events = [
  ...challenges,
  ['industry', 'Settlement league · multiplayer tycoon'],
  ['outbreak', 'Debugging outbreak'],
  ['finale', 'Championship final'],
  ['blackout', 'Exam blackout'],
  ['later', 'Seven-day class check'],
  ['clinic', 'Live visual explanation'],
];
export const isLeague = (k) => events.some(([key]) => key === k);
export const competition = (k) => ['industry', 'outbreak', 'finale'].includes(k);
export const more = (e) =>
  e.kind === 'apply' ? !e.stage : e.stage < 2 && (competition(e.kind) || e.kind === 'blackout');
export const nextLabel = (e) =>
  e.kind === 'apply'
    ? 'Open the application problem'
    : e.kind === 'blackout'
    ? e.stage === 0
      ? 'Explain the first problem'
      : 'Open the second check'
    : 'Complete shift and advance';
export const blankSeason = () => Array.from({ length: 15 }, () => [0, 0, 0, 0]);
export const validTable = (a) =>
  Array.isArray(a) &&
  a.length === 15 &&
  a.every(
    (row) =>
      Array.isArray(row) && row.length === 4 && row.every((v) => Number.isInteger(v) && v >= 0 && v <= 300),
  );
export function combineTables(...all) {
  const rows = blankSeason();
  for (const t of all)
    if (validTable(t)) t.forEach((row, w) => row.forEach((v, i) => (rows[w][i] = Math.max(rows[w][i], v))));
  return rows;
}
export const rankings = (rows) =>
  clubNames
    .map((name, i) => ({
      name,
      i,
      points: rows.reduce((n, row) => n + row[i], 0),
      wins: rows.filter((r) => r[i] && r[i] === Math.max(...r)).length,
    }))
    .sort((a, b) => b.points - a.points);
export function conditions(e) {
  const n = ((e.seed % 13) + e.stage * 5) % 9;
  return { sun: 1 + (n % 3), load: 3 + (n % 4), price: 1 + ((n + 2) % 3), budget: 10 + e.stage };
}
export function operate(e, base, a) {
  const { sun, load, price, budget } = conditions(e);
  if (
    !Array.isArray(a) ||
    a.length !== 3 ||
    !a.every((v) => Number.isInteger(v) && v >= 0) ||
    a[0] + a[1] + a[2] !== budget
  )
    return;
  const [panels, ore, water] = a,
    [power, tank, wealth] = base;
  const kWh = power + sun * panels,
    used = Math.min(ore, Math.max(0, kWh - load));
  const hydrated = Math.min(tank + water, load),
    short = Math.max(0, load - kWh);
  const gain = Math.max(0, used * price + hydrated * 2 - short * 2);
  return [Math.max(0, kWh - load - used), tank + water - hydrated, wealth + gain];
}
export const origin = () => [4, 3, 0];
export function jobFor(e) {
  const w = e.kind === 'finale' ? [4, 8, 12][e.stage] : e.week;
  return task({ ...e, week: w }, w);
}
export const infected = (mask) => Array.from({ length: 12 }, (_, i) => i).filter((i) => mask & (1 << i));
export function spread(mask) {
  let next = mask;
  for (const i of infected(mask)) next |= 1 << (i + 1) % 12;
  return next;
}
export function lectureProblem(week, part) {
  const item = sampleAt(week, part);
  const paper = writing(week, item.version);
  return {
    code: item.code,
    answer: item.answer,
    why: item.steps.at(-2)[1],
    prompt: paper.prompt,
    guide: paper.code,
    marks: paper.marks,
  };
}
export function activityView(e) {
  if (challenge(e.kind)) return challengeView(e);
  const base = {};
  if (competition(e.kind)) {
    Object.assign(base, { seed: e.seed, bases: e.bases, mask: e.mask, shifts: e.shifts, season: e.season });
    if (e.kind !== 'industry') base.clubTarget = e.clubTarget || 1;
    if (e.kind === 'outbreak') base.repairsPerSector = e.repairsPerSector || 1;
    if (e.closed) base.points = e.points;
  } else if (e.kind === 'clinic')
    Object.assign(base, {
      lens: e.lens ?? [1, 3, 4, 0, 1, 4, 2, 0][e.focus] ?? lensFor(e.week),
      example:
        e.example ??
        (topics[e.focus]
          ? topics[e.focus][0] + ' · ' + topics[e.focus][2] + ' ' + topics[e.focus][3]
          : explain(e.week, 'concrete')),
    });
  else {
    const part = e.kind === 'later' ? 2 : e.stage === 2 ? 1 : 0;
    const q = e.question || lectureProblem(e.week, part);
    base.question = { code: q.code, prompt: q.prompt };
    if (e.closed || e.stage === 1)
      Object.assign(base.question, { answer: q.answer, why: q.why, guide: q.guide, marks: q.marks });
  }
  return base;
}
