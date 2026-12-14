import { team, crews, validList, hearing, design, second } from '../src/contests.js';

export function startContest(e, online) {
  e.goal = Math.max(1, Math.ceil(online * 0.65));
  e.rounds = crews.map(() => ({ count: 0, sum: 0, bids: [0, 0, 0], proof: Array(12).fill(0) }));
  if (e.kind === 'court') e.verdict = [0, 0, 0];
}
export function enterContest(e, id, a) {
  const crew = team(id),
    group = e.rounds[crew];
  if (second(e)) {
    if (e.kind === 'auction') {
      if (!validList(a, 3, 30) || a[0] + a[1] + a[2] > 30) return false;
      a.forEach((n, i) => (group.bids[i] += n));
    } else {
      if (!validList(a, 2, 3) || a[0] >= 3) return false;
      group.proof[4 * a[0] + a[1]]++;
    }
  } else {
    let score;
    if (e.kind === 'court') {
      if (!validList(a, 1, 2)) return false;
      e.verdict[a[0]]++;
      score = a[0] === hearing(e).correct ? 100 : 0;
    } else {
      score = design(e, crew).score(a);
      if (score === null) return false;
      if (['hack', 'defence'].includes(e.kind) && (!e.best || score > e.best.score))
        e.best = { crew, score, values: a };
    }
    group.sum += score;
  }
  group.count++;
  return true;
}
export function sealContest(e) {
  if (second(e)) {
    if (!e.entries) return false;
    if (e.kind === 'auction') {
      e.owners = [];
      e.prices = [];
      // Average bids preserve the 30-credit team budget at any team size.
      for (let i = 0; i < 3; i++) {
        const bids = e.rounds.map((r) => Math.floor(r.bids[i] / (r.count || 1)));
        const price = Math.max(...bids);
        e.prices.push(price);
        const start = (e.seed + i) % 3;
        e.owners.push(price ? [start, (start + 1) % 3, (start + 2) % 3].find((j) => bids[j] === price) : -1);
      }
    } else {
      e.arguments = e.rounds.map((r) => {
        const index = r.proof.indexOf(Math.max(...r.proof));
        return r.count ? [Math.floor(index / 4), index % 4] : [];
      });
    }
    for (const r of e.rounds) r.count = 0;
    e.stage++;
    e.entries = 0;
  } else {
    e.closed = true;
    e.table = e.rounds
      .map(({ count, sum }, crew) => ({ crew, count, score: Math.round(sum / (count || 1)) }))
      .filter((r) => r.count)
      .sort((a, b) => b.score - a.score);
  }
  return true;
}
