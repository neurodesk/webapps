import { writing } from './study-bank.js';

// The first two lectures precede function definitions. Use the same prompt in print and on screen.
export function lecturePaper(week, v) {
  if (week === 1)
    return {
      prompt:
        'A pack contains ' +
        (v + 3) +
        ' cells. Use packs = 5 and add three spare cells. Write Python that prints the total.',
      code: 'packs = 5\nprint(packs * ' + (v + 3) + ' + 3)',
      marks: ['Multiply packs by cells per pack.', 'Add the spares once.', 'Print the result.'],
    };
  if (week === 2)
    return {
      prompt:
        'A sensor sends the text "42". Convert it to an integer, subtract ' +
        (v + 3) +
        ' and print the corrected value.',
      code: 'text = "42"\nprint(int(text) - ' + (v + 3) + ')',
      marks: [
        'Keep the original reading as text.',
        'Convert to int before subtracting.',
        'Print the result.',
      ],
    };
  return writing(week, v);
}

// The lecturer's presentation is a bounded sequence. Only the launched step
// enters a room. Treat imported text like typed text, including Python.
// A separate snapshot for piloting. Launching it leaves the lecturer's weekly plans intact.
export function pilotPresentation() {
  return {
    week: 8,
    discipline: 0,
    when: '',
    steps: ['brief', 'opinion', 'demo', 'cascade', 'bots', 'paper', 'exit'],
    pages: [
      'Mars Station • The cooling loop is losing power. Trace a reading with your neighbour before you run any code.',
      ['A pump stops. What should we inspect first?', 'Incoming power', 'Working pumps', 'Water supply'],
      'import numpy as np\n# Columns are hour, then available power in MW\nreadings = np.array([[1, 8], [2, 5], [3, 9]])\nprint(readings[:, 1])\nprint(readings[:, 1].min())',
      null,
      null,
      null,
      null,
    ],
  };
}
// Older semester backups can contain unfinished slides or polls. Never open a room on one.
export function incomplete(plan) {
  return plan.steps.findIndex(
    (id, i) => ['brief', 'opinion'].includes(id) && !readyPage(id, plan.pages?.[i] ?? starterPage(id)),
  );
}
const plain = (x, limit) =>
  typeof x === 'string' && x.length <= limit && !/[\p{Cc}\p{Cf}]/u.test(x.replace(/[\n\t]/g, ''));
export function validPage(id, page) {
  if (id === 'opinion')
    return Array.isArray(page) && page.length === 4 && page.every((v, j) => plain(v, j ? 80 : 220));
  return (id === 'brief' || id === 'demo') && plain(page, 600);
}
export function validPages(steps, pages) {
  return (
    Array.isArray(pages) &&
    steps.length === pages.length &&
    pages.every((p, i) => p === null || validPage(steps[i], p))
  );
}
export function starterPage(id) {
  if (id === 'brief') return 'What would fail first if power to the cooling pumps dropped?';
  if (id === 'opinion')
    return ['Which should we try next?', 'Another example', 'An independent challenge', 'A team activity'];
  return '';
}
export function readyPage(id, p) {
  return (
    validPage(id, p) &&
    (id === 'opinion'
      ? p.every((s) => s.trim()) && new Set(p.slice(1).map((v) => v.trim())).size === 3
      : !!p.trim())
  );
}
// The room carries only a selection into the built-in lessons. The first
// frame of Explain is the existing walkthrough of the class prediction.
export const firstFrame = (part) => part === 'explain' ? -1 : 0;
export const lastFrame = 4;
export function hasBoard({ part, board, frame }) {
  return (part === 'brief' || part === 'explain') && (board === 0 || board === 1) &&
    Number.isInteger(frame) && frame >= firstFrame(part) && frame <= lastFrame;
}
export function publicSlide(s) {
  const { id, part, week } = s;
  const visual = hasBoard(s) ? { board: s.board, frame: s.frame } : {};
  if (['check', 'retry', 'exit'].includes(part) && s.results) {
    const { n, correct } = s.results;
    return { id, part, week, results: { n, correct: [...correct] } };
  }
  if (part === 'brief') return { id, part, week, page: s.page, ...visual };
  if (part === 'opinion' || part === 'showTotals')
    return {
      id,
      part,
      week,
      page: [...s.page],
      ...(part === 'showTotals' && s.tally ? { tally: [...s.tally] } : {}),
    };
  return { id, part, week, ...visual };
}
