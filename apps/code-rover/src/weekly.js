import { traceCard, quizzes, topic } from './study-bank.js';
import { structures, directions, brief } from './field-briefs.js';
import { diagnostic } from './voyage-data.js';
import {
  node,
  group,
  box,
  field,
  status,
  note,
  action,
  codeBlock,
  disclose,
  printSheet,
} from './study-tools.js';
import { animation } from './voyage-art.js';
import { notebookCell, pick } from './practice-studio.js';
import { studyBoards } from './lesson-board.js';

// Handbook topics only. Applied classes, practicals and quizzes follow the
// proposed S1 timetable independently of the current lecture number.
const sessions = [
  ['Computing history', 'Arithmetic in Python', 'First calculations', 1, 'Set up and try a cell', 1],
  ['Variables and memory', 'Immutable values', 'Python as a calculator', 1, 'Arithmetic and input', 1],
  ['Functions', 'Scope', 'Variables and casting', 2, 'Immutable data', 2],
  ['Selection', 'While loops', 'Functions and scope', 3, 'Calling functions', 3],
  ['Lists and references', 'Friday public holiday', 'Control structures', 4, 'Mid-semester practice', 4],
  ['For loops', 'File input and strings', 'For loops', 6, 'If statements and loops', 4],
  ['Dictionaries', 'Testing and debugging', 'File processing', 6, 'Loops, lists and strings', 5],
  ['From lists to NumPy', 'Engineering data', 'Dictionaries and debugging', 7, 'Files and dictionaries', 7],
  ['Filtering data', 'Visualisation', 'NumPy and data preparation', 8, 'Introducing arrays', 8],
  ['Comparing measurements', 'Models and data', 'Analysis and visualisation', 9, 'Arrays revisited', 9],
  ['Applied data analysis', 'Preparing for simulation', 'Engineering analysis', 10, 'Reading graphs', 9],
  ['Objects and classes', 'Object-oriented programming', 'Analysis and simulation', 11, 'Data analysis', 11],
  ['Deterministic models', 'Stochastic simulation', 'Exam revision', 13, 'Objects in practice', 12],
  ['Revision', 'Revision', 'Integration and review', 14, 'Final paper rehearsal', 14],
];
const story = [
  'Bring the first radio online so the landing party can call home.',
  'Read the weather dial before the first survey leaves.',
  'Pack cargo for the next landing window.',
  'Connect the power stores before the long night.',
  'Keep an untouched copy of every crew log.',
  'Recover sensor readings from a broken transmission.',
  'Handle missing oxygen telemetry in the control room.',
  'Combine two satellite feeds in the observatory.',
  'Find which greenhouse readings are inside the limits.',
  'Compare measured power with the workshop model.',
  'Estimate the skyrail journey from uneven measurements.',
  'Keep two independent survey vehicles moving.',
  'Simulate repeated dust storms before opening the shelter.',
  'Choose a route for the last crew and complete the launch pad.',
];
export function timetable(w) {
  const [first, second, applied, appliedWeek, practical, practiceWeek] = sessions[w - 1];
  const quiz = quizzes.findIndex((q) => q[0] === w);
  return { first, second, applied, appliedWeek, practical, practiceWeek, quiz };
}
export function weekPlan({ week: w, open, learn, mission }) {
  const t = timetable(w);
  const practical =
    t.quiz >= 0
      ? action('todayQuiz', 'Quiz ' + (t.quiz + 1) + ' · ' + quizzes[t.quiz][1], () => learn('quiz', w, t.quiz))
      : action('todayPractical', w === 5 || w === 14 ? 'Exam rehearsal' : 'Open practical', () =>
          w === 5 || w === 14 ? open('mock', w) : open('beginner', t.practiceWeek),
        );
  const box1 = box(
    node('strong', 'Lectures · Week ' + w),
    note(t.first + '  /  ' + t.second),
    group(
      action('todayMission', 'Open mission', () => mission(w)),
      action('todayGuide', 'Step-by-step guide', () => learn('guide', w)),
      action('weeklySlides', 'Interactive slides', () => open('slides', w)),
    ),
  );
  const milestone = {
    3: 'Assignment 1 opens',
    8: 'Assignment 1 due · Assignment 2 opens',
    12: 'Assignment 2 due',
  }[w];
  const box2 = box(
    node('strong', 'Applied class'),
    note(t.applied),
    action('appliedTask', w === 13 ? 'Exam Arena' : 'Work through the example', () =>
      open(w === 13 ? 'arena' : 'examples', t.appliedWeek),
    ),
    node('strong', 'Practical'),
    note(t.practical),
    practical,
    ...(milestone
      ? [
          node('strong', milestone),
          note('Proposed schedule. Confirm dates and rules with the course team.'),
          action('planBrief', 'Practise reading a brief', () => open('assignment', w)),
        ]
      : []),
  );
  return [box1, box2];
}
export function settlement(levels, w) {
  const n = levels.filter((x) => x >= 100).length;
  const title =
    n === 14
      ? 'Launch authorised · all 14 districts online'
      : structures[w - 1] + ' · ' + levels[w - 1] + '% · ' + n + ' of 14 districts online';
  const scene = animation(
    title,
    ({ rect, circle, line, text }, t) => {
      for (let i = 0; i < 57; i++) rect((i * 113) % 680, 12 + ((i * 47) % 102), i % 5 ? 1 : 2, 2, 2);
      circle(592, 45, 27, 4);
      circle(603, 39, 7, 3);
      for (let x = 0; x < 680; x += 4) {
        const ridge = 92 + Math.sin(x * 0.021) * 16 + Math.sin(x * 0.065) * 8;
        rect(x, ridge, 4, 145, 1);
        rect(x, 119 + Math.sin(x * 0.019) * 9, 4, 110, 7);
      }
      rect(0, 160, 680, 72, 1);
      for (let i = 0; i < 14; i++) {
        const x = 33 + 47 * i,
          active = levels[i] >= 100,
          k = active ? 5 : levels[i] ? 4 : 2;
        const high = 31 + ((i * 17) % 50);
        rect(x - 20, 159, 40, 6, k);
        if (i + 1 === w) {
          line(x - 6, 47, x, 54, 4, 3);
          line(x, 54, x + 6, 47, 4, 3);
        }
        if (active) {
          if (i % 3 === 0) {
            line(x, 154, x, 160 - high, k, 4);
            line(x - 13, 153, x, 174 - high, k, 2);
            line(x + 13, 153, x, 174 - high, k, 2);
            circle(x, 160 - high, 6, 4);
            circle(x, 160 - high, 2, 3);
          } else {
            if (i % 3 === 1) circle(x, 160 - high / 2, 17, k);
            rect(x - 16, 160 - high / 2, 32, high / 2, k);
            for (let j = 0; j < 3; j++) rect(x - 13 + 10 * j, 165 - high / 2, 7, 6, 0);
            rect(x - 6, 147, 12, 13, 1);
          }
        } else {
          for (let j = 0; j < 4; j++) rect(x - 14 + j * 9, 152, 4, 6, k);
          rect(x - 17, 147, (34 * levels[i]) / 100, 4, 4);
        }
        text(String(i + 1), x - 7, 185, i + 1 === w ? 4 : k, 14);
      }
      text('AURORA   /   ' + n + ' DISTRICTS', 17, 25, 3, 15);
      line(12, 210, 666, 210, 7, 3);
      const x = 24 + (8 + 47 * (w - 1)) * t;
      rect(x - 13, 195, 27, 10, 3);
      rect(x - 4, 188, 11, 8, 4);
      for (const dx of [-9, 9]) circle(x + dx, 206, 5, 0);
      if (n === 14) {
        const y = 195 - 221 * t;
        rect(646, y - 28, 14, 28, 3);
        circle(653, y - 28, 7, 3);
        rect(649, y + 1, 8, 13 + 8 * Math.sin(38 * t), 4);
      }
    },
    3,
  );
  return scene.panel;
}
export function soloLevels(data) {
  return structures.map((_, i) => {
    const w = i + 1;
    if (['week', 'bug', 'assignment', 'ai', 'base', 'district'].some((k) => data[k + '-' + w]?.solved)) return 100;
    return data['week-' + w]?.predicted || data['casebook-' + w]?.decoded ? 50 : 0;
  });
}
export const chapterLine = (w) => story[w - 1];
export function tutorKit(w) {
  const { applied, appliedWeek, practical, first, second, quiz } = timetable(w);
  const t = brief(appliedWeek),
    d = diagnostic(appliedWeek);
  const rows = () => [
    node('strong', 'Tutor briefing · Week ' + w + ' · ' + applied),
    note('Lectures · ' + first + ' / ' + second),
    note('Practical · ' + practical + (quiz >= 0 ? ' · quiz ' + (quiz + 1) : '')),
    node('strong', 'First five minutes'),
    note(directions[appliedWeek - 1]),
    codeBlock(d.code),
    note('Ask everyone to commit a prediction before discussing it.'),
    node('strong', 'Likely wrong prediction · ' + d.options[d.trap]),
    note(d.why),
    node('strong', 'If the class is stuck'),
    note(d.activity),
    note(t.why),
    node('strong', 'Pair task · swap roles halfway'),
    note(t.goal),
    codeBlock(t.prefix + t.fault),
    codeBlock(t.tests),
    node('strong', 'Extension'),
    note('Compare these approaches. Find a case where the flawed program differs.'),
    ...t.solutions.map(codeBlock),
    note('Exit ticket · explain one design choice without running the program.'),
  ];
  return disclose(
    'Applied class toolkit · private answers',
    ...rows(),
    action('printTutorKit', 'Print tutor briefing', () => {
      const page = node('article');
      page.append(...rows());
      printSheet(page);
    }),
  );
}
export function guidedCard(w, version, execute) {
  const t = traceCard(w, version),
    output = codeBlock(''),
    box2 = box();
  const cell = notebookCell('slideCode', 'Experiment with the slide', t.code, () => {
    output.textContent = '';
  });
  const run = action('runSlide', 'Run slide', async () => {
    run.disabled = true;
    await execute(cell.value, output);
    run.disabled = false;
  });
  const step = note('');
  let i = 0;
  const draw = () => (step.textContent = 'Line ' + (i + 1) + ' · ' + t.steps[i][0] + ' · ' + t.steps[i][1]);
  const next = action('stepSlide', 'Explain next line', () => {
    i = (i + 1) % t.steps.length;
    draw();
  });
  draw();
  box2.append(
    node('strong', 'Experiment · ' + topic(w)),
    cell,
    group(
      run,
      next,
      action('resetSlide', 'Original code', () => {
        if (cell.value !== t.code && !window.confirm('Restore the original example?')) return;
        cell.value = t.code;
        output.textContent = '';
        i = 0;
        draw();
      }),
    ),
    note('Line guide for the original example'),
    step,
    output,
  );
  return box2;
}
export function interactiveSlides(panel, ctx) {
  const { week: w, player, execute, mode, open } = ctx;
  const record = mode === 'review' ? player.data['district-' + w]?.lecture : null;
  const variant = record?.[2] ?? 0;
  const a = diagnostic(w, variant),
    b = diagnostic(w, (variant + 1) % 3);
  const path = box(),
    message = status('slideStatus');
  const course = record
    ? ['First vote', 'After discussion']
        .map((label, i) => {
          const choice = record[3 + i];
          return (
            label + ' · ' + (choice ? (choice - 1 === (i ? b : a).key ? 'correct' : 'revisit') : 'no answer')
          );
        })
        .join(' / ')
    : '';
  let stage = 0;
  const answers = [-1, -1];
  const practice = guidedCard(w, 5 + variant, execute);
  function show() {
    const step = field(
      'slidePage',
      'Slide',
      [
        [0, '1 · Predict'],
        [1, '2 · Experiment'],
        [2, '3 · Apply'],
        [3, '4 · Review'],
      ],
      stage,
      (i) => {
        stage = +i;
        show();
      },
    );
    message.textContent = '';
    path.replaceChildren(step);
    if (stage === 1) path.append(note(a.why), practice);
    else if (stage === 3) {
      const success = answers[1] === b.key;
      path.append(
        ...[a, b].map((q, i) =>
          box(
            codeBlock(q.code),
            note('Prediction · ' + (q.options[answers[i]] ?? 'Skipped') + ' · result ' + q.options[q.key]),
            note(q.why),
          ),
        ),
        action('slidePath', success ? 'Stretch · tackle a new brief' : 'Review · step through this topic', () =>
          open(success ? 'assignment' : 'beginner', w),
        ),
      );
    } else {
      const q = stage ? b : a,
        index = stage ? 1 : 0;
      const choice = pick('slidePick', 'What will Python print?', q.options, (v) => (answers[index] = v));
      if (answers[index] !== -1) choice.querySelector('select').value = String(answers[index]);
      path.append(codeBlock(q.code), choice);
    }
    if (stage < 3)
      path.append(
        action('advanceSlide', stage === 2 ? 'Review answers' : 'Next slide', () => {
          if (stage !== 1 && answers[stage ? 1 : 0] === -1) {
            message.textContent = 'Choose a prediction first.';
            return;
          }
          stage++;
          show();
        }),
      );
  }
  panel.append(
    node(
      'strong',
      (mode === 'review' ? 'Personal lecture replay' : 'Interactive slides') + ' · Week ' + w,
      'rover-title',
    ),
    note(a.idea),
    note(story[w - 1]),
  );
  if (mode === 'review') {
    panel.append(
      note(course || 'No live slide responses on this device for this week. Try a private rehearsal.'),
      action('recordedReplay', 'Open a lecturer recording', () => open('playback', w)),
    );
    if (record) {
      const passed = record[4] === b.key + 1;
      panel.append(
        action('replayPath', passed ? 'Try a boundary case' : 'Rebuild the idea with a guide', () =>
          open(passed ? 'assignment' : 'beginner', w),
        ),
      );
      stage = passed ? 2 : 1;
    }
  }
  panel.append(studyBoards(w, execute), path, message);
  show();
}
