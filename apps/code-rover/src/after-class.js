import { isWelcome } from './welcome.js';
import {worlds} from './world.js';
import { today } from './study-bank.js';
import { allGames } from './constellation.js';
import { joinGrid, validGrid, roleIndex, chapterStart } from './systems-lab.js';

// Each topic keeps 12 recent lectures. Entries hold a local deduplication tag,
// calendar day, first delayed outcome (0 pending, 1 missed, 2 passed), then
// [exercise index, repaired]. No room codes, submitted values or seat IDs.
const natural = (x, limit) => Number.isSafeInteger(x) && x >= 0 && x <= limit;
export function validReviews(entries) {
  return (
    Array.isArray(entries) &&
    entries.length <= 12 &&
    entries.every(
      (r) =>
        Array.isArray(r) &&
        r.length === 4 &&
        natural(r[0], 0xffffffff) &&
        natural(r[1], 1000000) &&
        natural(r[2], 2) &&
        Array.isArray(r[3]) &&
        r[3].length <= 24 &&
        r[3].every(
          (m) =>
            Array.isArray(m) &&
            m.length === 2 &&
            (natural(m[0], 3 * allGames.length) || (Number.isInteger(m[0]) && natural(m[0] - 1001, 13))) &&
            natural(m[1], 1),
        ),
    )
  );
}
export function mergeReviews(a = [], b = []) {
  const byKey = new Map();
  for (const [tag, day, done, list] of [...a, ...b]) {
    const r = byKey.get(tag) || [tag, day, done, []];
    r[1] = Math.min(day, r[1]);
    if (done) r[2] = r[2] ? Math.min(done, r[2]) : done;
    for (const [id, ok] of list) {
      const item = r[3].find((m) => m[0] === id);
      if (item) item[1] |= ok;
      else if (r[3].length < 24) r[3].push([id, ok]);
    }
    byKey.set(tag, r);
  }
  return [...byKey.values()].sort((x, y) => y[1] - x[1] || y[0] - x[0]).slice(0, 12);
}
export function recordLesson(player, s, day = today()) {
  if (s.practiceRoom || s.host || !s.me || !s.expires || isWelcome(s.segment)) return;
  const e = s.campaign;
  const segment = s.segment?.part !== 'off' && s.segment;
  const w =
    e?.week ||
    s.colony?.week ||
    segment?.week ||
    s.voyage?.week ||
    (!s.custom && !s.assignment && s.round && s.week);
  if (!Number.isInteger(w) || w < 1 || w > 14) return;
  const tag = Math.imul(s.expires ^ (s.expires / 4294967296), 2654435761) >>> 0;
  const row = (player.data['lens-' + w] ??= {});
  const last = s.me.cadet?.last;
  const game = allGames.findIndex(([kind]) => kind === e?.kind);
  let task = -1;
  // Only a settled, personally answered task can create a repair card.
  if (
    game >= 0 &&
    last?.passed === false &&
    last.stage >= 0 &&
    last.stage < 3 &&
    !(last.stage === 0 && ['universe', 'sabotage'].includes(e.kind))
  )
    task =
      e.kind === 'allSystems'
        ? 1000 + chapterStart(last.stage) + roleIndex(s.me.id, last.stage, last.stage === 2 ? 4 : 5)
        : 1 + 3 * game + last.stage;
  else if (
    !e &&
    !segment &&
    s.week === w &&
    !s.custom &&
    !s.assignment &&
    ((s.answer != null && s.me.voted && s.me.choice !== s.answer) ||
      (s.phase === 'results' && s.me.runs && !s.me.passed))
  )
    task = 0;
  const found = row.reviews?.find((x) => x[0] === tag);
  let changed = false;
  if (!found || (task >= 0 && found[3].length < 24 && !found[3].some((x) => x[0] === task))) {
    row.reviews = mergeReviews(row.reviews, [[tag, day, 0, task >= 0 ? [[task, 0]] : []]]);
    changed = true;
  }
  if(e?.world?.history?.length){
    const record=e.world.history.at(-1);
    const hour=record.peak;
    const next=[worlds.findIndex(([kind])=>kind===e.kind),hour,...record.rows[hour]];
    if(next[0]>=0&&row.network?.join()!==next.join()){
      row.network=next;
      changed=true;
    }
  }
  if (validGrid(e?.grid) && e.grid.some(Boolean)) {
    const shared = (player.data['lens-1'] ??= {});
    const grid = joinGrid(shared.grid, e.grid);
    if (grid.some((x, j) => x !== shared.grid?.[j])) {
      shared.grid = grid;
      changed = true;
    }
  }
  if (changed) player.save();
}
export function reviewList(data, day = today()) {
  const list = [];
  for (let w = 1; w <= 14; w++)
    for (const [tag, start, outcome, items] of data['lens-' + w]?.reviews || []) {
      const due = start + 7 - day;
      list.push({
        w,
        tag,
        start,
        due,
        outcome,
        items,
        rank: !outcome && due <= 0 ? 0 : items.some((m) => !m[1]) ? 1 : !outcome ? 2 : 3,
      });
    }
  return list.sort((x, y) => x.rank - y.rank || x.due - y.due);
}
export function recordReview(player, w, tag, id, ok) {
  const row = player.data['lens-' + w]?.reviews?.find((x) => x[0] === tag);
  if (!row) return;
  if (id == null) {
    if (row[2] || today() < row[1] + 7) return;
    row[2] = ok ? 2 : 1;
  } else {
    const item = row[3].find((m) => m[0] === id);
    if (!ok || !item) return;
    item[1] = 1;
  }
  player.save();
}
