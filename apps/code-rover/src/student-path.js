import { reviewList } from './after-class.js';
import { dueReturn } from './control-review.js';
import { pendingWindow } from './retention.js';
import { dueForLater } from './follow-up.js';
import { nextWeek } from './recall.js';

// Some questions rely on a particular program. Keep unrelated code out of short concept checks.
export function predictionSource(lesson) {
  if (lesson.hunt)
    return lesson.starter
      .split('\n')
      .map((line, i) => i + 1 + ' | ' + line)
      .join('\n');
  if (lesson.custom) return '';
  if (lesson.week === 1) return lesson.starter.split('\n').slice(1).join('\n');
  return [7, 8, 12].includes(lesson.week) ? lesson.starter : '';
}

// A device bookmark only. Drafts, evidence and scores stay in the existing journal.
const key = 'engg1001:rover:place';
const resumable = [
  'mission',
  'hunt',
  'studio',
  'book',
  'fieldwork',
  'projects',
  'beginner',
  'simulator',
  'papers',
  'mistakes',
];
export function validPlace(place) {
  if (!place || !resumable.includes(place.mode) || !Number.isInteger(place.w) || place.w < 1 || place.w > 14)
    return;
  const { mode, w, index } = place;
  return { mode, w, index: Number.isInteger(index) && index >= 0 && index < 50 ? index : undefined };
}
export function bookmark(remember, place, storage) {
  try {
    storage ??= window.localStorage;
    if (!remember) {
      storage.removeItem(key);
      return;
    }
    const safe = validPlace(place);
    if (safe) storage.setItem(key, JSON.stringify(safe));
    return validPlace(JSON.parse(storage.getItem(key)));
  } catch {
    /* Storage may be blocked, full, or contain an earlier format. */
  }
}

export function nextStep(data, week, { live, draft, place } = {}) {
  if (live) return { mode: 'live', w: live.week || week };
  if (draft) return { mode: 'mock', w: week };
  const reviews = reviewList(data);
  const review = reviews.find((r) => r.rank < 2);
  if (review) return { mode: 'after', w: review.w, review };
  const recent = reviews.find((r) => r.rank === 2 && r.due === 7);
  if (recent) return { mode: 'after', w: recent.w, recent: true };
  const lessons = Array.from({ length: 14 }, (_, i) => i + 1);
  const due = lessons.find((w) => data['lens-' + w]?.follow?.some((r) => pendingWindow(r)));
  if (due) return { mode: 'mistakes', w: due, due: true };
  const follow = lessons.find((w) => dueForLater(data['trail-' + w]?.recall));
  if (follow) return { mode: 'follow', w: follow, due: true };
  const repair = lessons.find((w) => data['lens-' + w]?.returns?.some((r) => dueReturn(r)));
  if (repair) return { mode: 'after', w: repair, due: true };
  if (place && !['mission', 'hunt'].includes(place.mode)) return { ...place, resume: true };
  const row = place && data[(place.mode === 'hunt' ? 'bug-' : 'week-') + place.w];
  if (row && !row.solved && (row.predicted || row.misread || row.code != null))
    return { ...place, resume: true };
  const incomplete = lessons.find((w) => {
    const r = data['week-' + w];
    return r && !r.solved && (r.code != null || r.predicted || r.misread);
  });
  if (incomplete) return { mode: 'mission', w: incomplete, resume: true };
  if (lessons.every((w) => data['week-' + w]?.solved)) return { mode: 'mix', w: 14 };
  const w = nextWeek(data, data['week-' + week]?.solved ? undefined : week);
  return { mode: 'mission', w };
}

const games =
  'play campus simulator freight track circuit football critter world story friends race robots tycoon survey valley drill teach library snapshot creator'.split(
    ' ',
  );
const revision =
  'revise mistakes after clinic practice papers mix confidence evidence debrief crossing traceLab cup assignment ai arena written weekly follow journey daily readiness marker mock paper revision transfer recap proof'.split(
    ' ',
  );
export function destination(mode) {
  if (mode === 'home') return 'mission';
  if (games.includes(mode)) return 'arcade';
  if (revision.includes(mode)) return 'paper';
  return 'mission';
}
