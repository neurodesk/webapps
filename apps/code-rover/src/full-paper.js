import {
  action,
  box,
  field,
  group,
  note,
  node,
  disclose,
  status,
  codeBlock,
  printSheet,
} from './study-tools.js';
import { topic, today } from './study-bank.js';
import { readinessRows, paperQuestion } from './recall.js';

export const objectives = [
  'Compute using precedence',
  'Distinguish text from numbers',
  'Follow local variables and returns',
  'Trace stopping conditions',
  'Predict list changes',
  'Clean and filter records',
  'Update missing keys',
  'Select rows and columns',
  'Handle a mask boundary',
  'Compare model and measurement',
  'Use elapsed time',
  'Track object identity',
  'Advance a simulation',
  'Stop at an invalid step',
];
export function priorities(data) {
  return readinessRows(data, today()).map((r) => {
    const rec = data['academy-' + r.w],
      missed = rec?.needsReview || r.mismatch || (r.last && !r.hit);
    const gaps = r.syntax === 0 || r.logic < 2 || rec?.misread || (r.last && r.due <= today());
    return missed ? 3 : gaps ? 2 : 1;
  });
}
export function objectivesPanel(data, open) {
  const weights = priorities(data);
  return disclose(
    'Revision by learning objective',
    note('First predictions, self-marked code and step practice. These are practice signals only.'),
    ...readinessRows(data).map((r, i) => {
      const a = data['academy-' + r.w];
      const reason = a?.needsReview ? 'Latest paper trace missed' : r.state;
      return box(
        node('strong', 'W' + r.w + ' · ' + objectives[i]),
        note(
          reason +
            ' · ' +
            (r.syntax == null ? 'No self-marks yet' : 'Syntax ' + r.syntax + '/1 · Logic ' + r.logic + '/2') +
            (a?.misread ? ' · Revisit the first mismatch' : a?.guided ? ' · Steps checked' : '') +
            ' · Recommended weight ×' +
            weights[i],
        ),
        action('traceObjective' + r.w, 'Practise these steps', () => open('traceLab', r.w)),
      );
    }),
  );
}

export function makePaper(weights, minutes, seed, now = Date.now()) {
  if (
    ![60, 90, 120, 150, 180].includes(minutes) ||
    !Array.isArray(weights) ||
    weights.length !== 14 ||
    !weights.every((x) => Number.isInteger(x) && x >= 0 && x <= 3) ||
    !weights.some(Boolean) ||
    !Number.isInteger(seed) ||
    seed < 0 ||
    seed >= 20
  )
    return null;
  return {
    end: now + minutes * 60000,
    minutes,
    items: weights.flatMap((weight, i) =>
      weight ? [{ w: i + 1, v: 1 + ((seed + 7 * i) % 20), weight, answer: '', code: '', c: 1 }] : [],
    ),
  };
}
export function totalMarks(items) {
  return items.reduce((n, q) => n + 4 * (q.weight || 1), 0);
}
export function questionSheet(s) {
  const sheet = node('article');
  sheet.append(
    node('strong', 'ENGG1001 · Practice paper · ' + s.minutes + ' min · ' + totalMarks(s.items) + ' marks'),
    note('Write on paper. Record your predictions and mark your reasoning after hand-in.'),
  );
  for (const item of s.items) {
    const { trace, task } = paperQuestion(item.w, item.v);
    const part = node('section');
    part.append(
      node(
        'strong',
        'Week ' + item.w + ' · ' + topic(item.w) + ' · Set ' + item.v + ' · ' + item.weight * 4 + ' marks',
      ),
      note('A · Trace each step. What is printed?'),
      codeBlock(trace.code),
      note('Output ________________________'),
      node('p', 'B · ' + task.prompt),
      node('pre', '\n\n\n\n\n\n\n\n'),
    );
    sheet.append(part);
  }
  return sheet;
}
export function fullPaper(ctx, launch) {
  const pick = () => crypto.getRandomValues(new Uint32Array(1))[0] % 20;
  let seed = pick(),
    minutes = 120;
  const changed = status('paperSize'),
    inputs = [],
    weights = Array(14).fill(1);
  const build = () => makePaper(weights, minutes, seed);
  function update() {
    const paper = build();
    changed.textContent = paper
      ? paper.items.length +
        ' topics · ' +
        totalMarks(paper.items) +
        ' marks · ' +
        minutes +
        ' minutes. Each question has four criteria multiplied by its topic weight.'
      : 'Include at least one topic.';
    begin.disabled = print.disabled = !paper;
  }
  const set = (next) => {
    weights.forEach((_, i) => {
      weights[i] = next[i];
      inputs[i].value = String(next[i]);
    });
    update();
  };
  const fields = objectives.map((name, i) => {
    const el = field(
      'paperWeight' + (i + 1),
      'W' + (i + 1) + ' · ' + name,
      [
        [0, 'Omit'],
        [1, '×1 · 4 marks'],
        [2, '×2 · 8 marks'],
        [3, '×3 · 12 marks'],
      ],
      1,
      (v) => {
        weights[i] = +v;
        update();
      },
    );
    inputs.push(el.querySelector('select'));
    return el;
  });
  const begin = action('fullStart', 'Start timed paper', () => launch(build()));
  const print = action('fullPrint', 'Print this question set', () => {
    if (!printSheet(questionSheet(build()))) changed.textContent = 'Allow a new tab for printing.';
  });
  const outer = disclose(
    'Full mock exam · customise time and topics',
    note(
      'Set a weight for each objective. Focus on mistakes gives more marks to weak areas. Handwriting stays on your paper.',
    ),
    field(
      'fullMinutes',
      'Time allowed',
      [60, 90, 120, 150, 180].map((v) => [v, v + ' minutes']),
      minutes,
      (v) => {
        minutes = +v;
        update();
      },
    ),
    group(
      action('weightMistakes', 'Focus on mistakes', () => set(priorities(ctx.player.data))),
      action('weightAll', 'Equal weights', () => set(Array(14).fill(1))),
      action('weightNew', 'Change question set', () => {
        seed = (seed + 1 + (pick() % 19)) % 20;
        update();
        changed.textContent += ' New numbers selected.';
      }),
    ),
    disclose('Topic weights', ...fields),
    changed,
    group(print, begin),
  );
  outer.id = 'fullPaper';
  update();
  return outer;
}
