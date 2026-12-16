import { task } from './fleet.js';

export const challenges = [
  ['duel', 'Beat the Lecturer'],
  ['reasons', 'Explain to Win'],
  ['apply', 'Learning transfer check'],
  ['tempest', 'Classroom Boss · The Great Dust Storm'],
];
export const challenge = (k) => challenges.some(([id]) => k === id);
export const problems = ['Storage capacity', 'Sample batches', 'Late dispatch', 'Travel allowance'];
export const validShields = (a) =>
  Array.isArray(a) && a.length === 14 && a.every((n) => Number.isInteger(n) && n >= 0 && n <= 100);
export function shields(...sets) {
  const out = Array(14).fill(0);
  for (const a of sets) if (validShields(a)) a.forEach((n, i) => (out[i] = Math.max(out[i], n)));
  return out;
}
export function duel(rule,n,edit=0){
  let [brief, expr, correct, wrong, why] = [
    [
      'Keep up to ' + n + ' samples. Return the number kept.',
      'x if x <= ' + n + ' else x - 1',
      (x) => Math.min(x, n),
      (x) => (x <= n ? x : x - 1),
      'Discard all overflow. The first extra sample hides the bug.',
    ],
    [
      'Count complete batches of ' + n + ' samples.',
      'int(x > ' + n + ') * (x // ' + n + ')',
      (x) => Math.floor(x / n),
      (x) => (x > n ? Math.floor(x / n) : 0),
      'One full batch exists at equality.',
    ],
    [
      'Every hour beyond ' + n + ' adds a fee of two credits. Return the fee.',
      'max(0, x - ' + n + ')',
      (x) => 2 * Math.max(0, x - n),
      (x) => Math.max(0, x - n),
      'The first overdue hour should cost two credits.',
    ],
    [
      'Return the number of ' + n + ' km legs started, counting a partial leg.',
      '0 if x == 0 else 1 + x // ' + n,
      (x) => Math.ceil(x / n),
      (x) => (x === 0 ? 0 : 1 + Math.floor(x / n)),
      'An exact multiple ends the last leg without starting another.',
    ],
  ][rule];
  if(edit===1){
    [expr,wrong,why]=[
      ['min(x, '+(n-1)+')',x=>Math.min(x,n-1),'The last sample still fits.'],
      ['(x + '+(n-1)+') // '+n,x=>Math.floor((x+n-1)/n),'Partial batches should be ignored.'],
      ['2 * max(0, x - '+(n+1)+')',x=>2*Math.max(0,x-n-1),'Charge from the first hour beyond the limit.'],
      ['x // '+n,x=>Math.floor(x/n),'A partial leg is still a leg.'],
    ][rule];
  }
  const accepts = (x, y) => Number.isInteger(x) && x >= 0 && x <= 60 && y === correct(x) && wrong(x) !== y;
  const minimum = Array.from({ length: 61 }, (_, i) => i).find((x) => accepts(x, correct(x)));
  const target=Math.min(3,Array.from({length:61},(_,x)=>accepts(x,correct(x))).filter(Boolean).length);
  return { target, brief, code: 'def lecturer(x):\n    return ' + expr, correct, wrong, why, accepts, minimum };
}
export const stormTask = (e) => task(e, e.week);
export const targetFor = (n) => Math.max(1, Math.ceil(n * 0.55));
export function challengeView(e) {
  if (e.kind === 'tempest') {
    return { seed: e.seed, target: e.target, shields: shields(e.shields) };
  }
  if (e.kind === 'duel') {
    const out = { rule: e.rule, limit: e.limit, edit:e.edit||0 };
    if (e.closed)
      Object.assign(out, { distinct:e.distinct??e.found?.length??0,best: e.best ?? null, tied: e.tied || 0, podium: (e.podium || []).map(String) });
    return out;
  }
  // The projector runs the same allowlist on an already public question.
  const q = e.card;
  const card = { code: q.code, options: q.options.slice() };
  if (e.closed) {
    Object.assign(card, { why: q.why, key: q.key });
    if (e.kind === 'reasons') card.answer = q.answer;
  }
  const out = { card };
  if (e.closed && e.kind === 'reasons') out.scores = (e.scores || []).slice();
  if (e.closed && e.kind === 'apply') {
    const first = e.initial;
    out.initial = { code: first.code, options: first.options.slice(), key: first.key, why: first.why };
  }
  return out;
}
