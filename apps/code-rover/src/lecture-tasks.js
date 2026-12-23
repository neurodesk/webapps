import { isWelcome, welcome, welcomeIndex } from './welcome.js';
import { box, node, note } from './study-tools.js';

// A spoken explanation doesn't require a device. Only interrupt independent
// study on a new action, including polls, paper work and practical exercises.
export function needsStudent(seg) {
  if (!seg || seg.part === 'off' || seg.results || seg.part === 'showTotals') return false;
  if (seg.part === 'opinion') return true;
  if (isWelcome(seg)) {
    const index = welcomeIndex(seg);
    const item = welcome[index];
    return !!(item?.estimate || item?.practice || index === welcome.length - 1);
  }
  return ['check', 'retry', 'exit', 'paper', 'field'].includes(seg.part);
}

export function studentNotice(seg, me, practice) {
  let text = 'Follow the lecturer';
  let detail = 'Your next activity will appear here.';
  if (seg.part === 'showTotals') {
    text = 'Poll closed';
    if (Number.isInteger(me.pollChoice))
      detail = 'Your vote · ' + 'ABC'[me.pollChoice] + ' · ' + seg.page[me.pollChoice + 1];
  } else if (seg.results) {
    text = 'Check closed';
    if (me.answered) detail = 'Your response was counted.';
  } else if (isWelcome(seg) && welcomeIndex(seg) === 4 && practice.reminder()) {
    text = practice.reminder();
    detail = 'Compare your estimate with the program on screen.';
  }
  const card = box(node('strong', text, 'rover-goal'), note(detail));
  card.id = 'listen';
  return card;
}
