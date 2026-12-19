import { notebookQueue, drill } from './learning-data.js';
import { paperSupport, returnProblem } from './control-review.js';
import { unsolved } from './field-revision.js';
import { reviewList } from './after-class.js';
import { networkQuestion } from './revision-plan.js';
import { topic, writing, today } from './study-bank.js';

// Make one immutable set of questions for the screen, print copy and key.
// Use only the practice variant of a control error. Reserve delayed variants for After class.
export function personalPaper(data, through, count, seed, day = today()) {
  const errors = notebookQueue(data).filter((m) => !m.retried);
  const due = reviewList(data, day).filter((r) => !r.outcome && r.due <= 0);
  const weeks = Array.from({ length: through }, (_, i) => {
    const week = i + 1,
      lens = data['lens-' + week];
    const mistake = errors.find((m) => m.week === week);
    const rule = lens?.returns?.find((r) => (r[6] || r[5]) <= 0);
    const reasons = [];
    let rank = 0;
    function add(points, reason) {
      rank += points;
      reasons.push(reason);
    }
    if (mistake) add(6 + Math.min(3, mistake.count), mistake.label + ' to retry');
    if (rule) add(6, 'controller rule to revisit');
    if (lens?.papers?.[0]?.[1] < 3) add(5, 'previous paper below 3/4');
    if (unsolved(data, week)) add(5, 'unresolved field problem');
    if (data['academy-' + week]?.needsReview) add(4, 'marked for review');
    if (due.some((r) => r.w === week)) add(3, 'seven-day check due');
    if (!lens?.papers?.length) add(1, 'no paper attempt recorded');
    return { week, rank, reason: reasons.slice(0, 2).join(' · ') || 'mixed revision', mistake, rule };
  });
  return weeks
    .sort((a, b) => b.rank - a.rank || b.week - a.week)
    .slice(0, count)
    .map(({ week, reason, mistake, rule }, i) => {
      const v = seed + i * 53;
      let prediction;
      if (mistake) {
        const q = drill(mistake.index, week, v);
        prediction = {
          question: 'Predict what this program prints. Trace each change.',
          code: q.code,
          answer: q.answer,
          why: q.why,
        };
      } else if (rule) {
        const q = returnProblem(rule, 1);
        prediction = { question: q.prompt, answer: q.answer, why: q.why };
      } else prediction = networkQuestion(week, v, data['lens-' + week]?.network);
      return {
        week,
        reason,
        heading: 'W' + week + ' · ' + topic(week),
        prediction,
        written: writing(week, 1 + (v % 20)),
        support: paperSupport(data, week),
      };
    });
}
export const paperCue = (level) =>
  [
    'Independent paper practice',
    'Planning cue · test a boundary before you finish.',
    'Guided · label your inputs, trace one change per line, then check the smallest valid input.',
  ][level];
export const predictionKey = (q) => [q.working, 'Answer · ' + q.answer, q.why].filter(Boolean).join('\n');
export function workbook(items, seed, key = false) {
  const title = 'ENGG1001 · ' + (key ? 'Marking guide' : 'Personal practice workbook') + ' · Set ' + seed;
  const intro =
    items.length * 4 +
    ' marks · ' +
    items.length * 5 +
    ' minutes · unofficial practice. ' +
    (key
      ? 'Accept equivalent solutions. Award one mark per criterion.'
      : 'Write your working on paper. Then use the separate guide to self-mark.');
  const rows = items.map(({ heading, prediction: q, written: b }, i) => {
    const label = i + 1 + ' · ' + heading;
    return key
      ? [
          label,
          'A · 1 mark',
          predictionKey(q),
          'B · One possible solution',
          b.code,
          ...b.marks.map((m) => '□ ' + m),
        ]
      : [
          label,
          'A · 1 mark · ' + q.question,
          ...(q.code ? [q.code] : []),
          'Working ________________________________',
          'B · 3 marks · ' + b.prompt,
          '\n\n\n\n\n',
          'Check one input by hand __________________',
        ];
  });
  return { title, intro, rows, text: [title, intro, ...rows.map((r) => r.join('\n'))].join('\n\n') };
}
