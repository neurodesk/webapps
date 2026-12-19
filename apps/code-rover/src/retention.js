import { today, traceCard } from './study-bank.js';

// One dated topic per day. A signed date records the first response in each window.
export function validFollow(rows) {
  return (
    Array.isArray(rows) &&
    rows.length <= 6 &&
    new Set(rows.map((r) => r?.[0])).size === rows.length &&
    rows.every((r) => {
      if (!Array.isArray(r) || r.length !== 4 || !r.every(Number.isSafeInteger)) return false;
      const [day, v, week, month] = r;
      return (
        day >= 1 &&
        day <= 1000000 &&
        v >= 1 &&
        v <= 20 &&
        (!week || (Math.abs(week) >= day + 7 && Math.abs(week) < day + 28 && Math.abs(week) <= 1000000)) &&
        (!month || (Math.abs(month) >= day + 28 && Math.abs(month) <= 1000000))
      );
    })
  );
}
function earlier(a, b) {
  if (!b) return a;
  if (!a || Math.abs(b) < Math.abs(a) || b === -Math.abs(a)) return b;
  return a;
}
export function joinFollow(a = [], b = []) {
  const days = new Map();
  for (const row of [...a, ...b]) {
    const keep = days.get(row[0]);
    if (!keep) days.set(row[0], row.slice());
    else if (keep[1] === row[1]) {
      for (const i of [2, 3]) keep[i] = earlier(keep[i], row[i]);
    } else {
      // Different questions must never inherit each other's results.
      const strength = (r) => Number(!!r[2]) + Number(!!r[3]);
      if (strength(row) > strength(keep) || (strength(row) === strength(keep) && row[1] < keep[1]))
        days.set(row[0], row.slice());
    }
  }
  return [...days.values()].sort((x, y) => y[0] - x[0]).slice(0, 6);
}
export function followTopic(data, w, v, day = today()) {
  const row = [day, v, 0, 0];
  if (!validFollow([row])) return;
  const log = (data['lens-' + w] ??= {});
  if (log.follow?.some((r) => r[0] === day)) return;
  log.follow = joinFollow(log.follow, [row]);
}
export function pendingWindow(r, day = today()) {
  if (day > 1000000 || day < r[0] + 7) return 0;
  if (day >= r[0] + 28) return !r[3] && Math.abs(r[2]) < day ? 28 : 0;
  return r[2] || r[3] ? 0 : 7;
}
export function retentionCard(w, row, delay) {
  const used = new Set([traceCard(w, row[1]).answer]);
  for (const gap of [7, 28]) {
    for (let i = 0; i < 20; i++) {
      const q = traceCard(w, 1 + ((row[1] + gap + i) % 20));
      if (used.has(q.answer)) continue;
      used.add(q.answer);
      if (gap === delay) return q;
      break;
    }
  }
  throw Error('Missing practice variant');
}
export function firstRecall(data, w, day, v, window, value, now = today()) {
  const row = data['lens-' + w]?.follow?.find((r) => r[0] === day && r[1] === v);
  if (!row || ![7, 28].includes(window) || pendingWindow(row, now) !== window || !Number.isSafeInteger(value))
    return;
  const q = retentionCard(w, row, window),
    hit = value === Number(q.answer);
  row[window === 7 ? 2 : 3] = hit ? now : -now;
  return { hit, q };
}
export function recallNeed(data, w, day = today()) {
  const log = data['lens-' + w]?.follow ?? [];
  if (log.some((r) => pendingWindow(r, day))) return 5;
  const last = log.find((r) => r[3] || r[2]);
  return last && (last[3] || last[2]) < 0 ? 3 : 0;
}
