import {
  action,
  box,
  node,
  group,
  note,
  disclose,
  codeBlock,
  field,
  printSheet,
  status,
} from './study-tools.js';
import { sessions, sessionPlan, interventions } from './session-bank.js';
import { topic } from './study-bank.js';
import { lectureAid, lectureGames, lectureRounds } from './interactive.js';
import { minutes } from './autopilot.js';

export function sessionLauncher(w, start, active, feedback) {
  const preview = node('div', '', 'rover-stack');
  function show(slot) {
    const item = sessionPlan(w, Number(slot));
    if (!item) {
      preview.replaceChildren(
        note('Friday public holiday · no lecture scheduled. Choose Tuesday, applied class or practical.'),
      );
      return;
    }
    const { title, task, plan } = item;
    const time = plan.steps.reduce((total, id) => total + minutes(id), 0);
    preview.replaceChildren(
      node('strong', title),
      note(task),
      note(
        'Practice content · W' +
          plan.week +
          ' · ' +
          time +
          ' min suggested. Each step waits for you. Your saved plans stay intact.',
      ),
      disclose('Preview the demonstration', codeBlock(plan.pages[plan.steps.indexOf('demo')])),
      action('startSession', 'Open session and projector', () => {
        if (active()) {
          feedback.textContent = 'Finish the current class first.';
          return;
        }
        start({ ...plan, opening: Number(slot) === 1 ? 1 : 0 }, true);
      }),
    );
  }
  show(0);
  return box(
    node('strong', 'Interactive timetable · proposed S1 2027'),
    field(
      'sessionStream',
      'Week ' + w + ' session',
      sessions.map((name, i) => [i, name]),
      0,
      show,
    ),
    preview,
    ...(w === 8 ? [pilotMaterials()] : []),
  );
}

function pilotMaterials() {
  const info = status('printPilotStatus');
  const print = (key) => {
    const page = node('article', '', 'numpy-pilot');
    page.append(node('h1', key ? 'Human NumPy · lecturer guide' : 'Human NumPy · panel duty'));
    const rows = key
      ? [
          [
            'Week 8 · venue rehearsal pending',
            'Invite 20–30 volunteers. Use the Tuesday lecture and a separate projector. Keep the dashboard private. Give out the student sheet only.',
          ],
          [
            '0–8 min · first prediction',
            'Have students do A before opening Python. Count attempts and correct responses separately. Expected [8, 5, 7]. A colon selects all rows. Index 1 selects column two.',
          ],
          [
            '8–18 min · prepare and model',
            'Try the QR from the back row. Record the first cold NumPy start. Run the briefing, opinion poll, check and demo. Use the 90-second card if needed.',
          ],
          [
            '18–32 min · play',
            'Advance through the explanation and retry to Human NumPy. Submit all three stages. One device should reconnect after a receipt. Keep a paper route for anyone offline.',
          ],
          [
            'Paper fallback · B',
            'For a[1, 2] = 6 the first check gives 0, the second gives 1, and the last gives 9. Ask why the row index stays fixed. Repeat the process in the game with the assigned cell.',
          ],
          [
            '32–42 min · transfer',
            'Do C alone. Expected [4, 9, 6]. Check the reason and output separately. The exit ticket takes b[1, :]. Ask who would play again.',
          ],
          [
            '42–50 min · debrief',
            'Use Lecture theatre pilot to record counts without names. Check keyboard, zoom, screen reader, touch and back-row contrast. Record any blocked task. Save the report before ending the room.',
          ],
          [
            'Interpret carefully',
            'Compare group attempts and correct answers, with three or more responses per task. Different groups can answer. These practice results cannot establish individual gains.',
          ],
        ]
      : [
          [
            'Week 8 · ungraded practice',
            'Work on paper first. Keep the sheet free of names. Assume import numpy as np.',
          ],
          [
            'A · Before the demonstration',
            'Write the list Python prints. Explain what the colon does.\n\na = np.array([[2, 8, 1], [3, 5, 6], [9, 7, 0]])\nprint(a[:, 1].tolist())\n\nOutput ______________________________________________\nReason ______________________________________________',
          ],
          [
            'B · Become a panel',
            'Use cell a[1, 2] from A. Count rows and columns from zero.\n\nMy row _______   My column _______   My reading _______\n\nDoes a[:, 1] include your cell? Write 1 for yes or 0 for no. _____\nDoes your reading pass a > 5? Write 1 or 0. _____\nWhat is your new value after a + np.arange(3) + 1? _____',
          ],
          [
            'C · After the demonstration',
            'Try this alone. Write the output and circle the values the slice kept.\n\nb = np.array([[4, 2, 8], [9, 5, 1], [6, 3, 7]])\nprint(b[:, 0].tolist())\n\nOutput ______________________________________________\nWhy _________________________________________________',
          ],
          [
            'Exit ticket',
            'Write a slice for the second row of b. Check it with a partner.\n\nOne thing I would like to practise ___________________',
          ],
        ];
    page.append(node('div', 'ENGG1001   /   CODE ROVER   /   WEEK 08    •    engg1001.sciget.org'));
    for (const [title, body] of rows) {
      const section = node('section');
      section.append(node('strong', title), node(body.includes('\n') ? 'pre' : 'p', body));
      page.append(section);
    }
    if (!printSheet(page)) info.textContent = 'Allow the print window and try again.';
  };
  return disclose(
    'Week 8 · Human NumPy pilot for 20–30 students',
    note('Print the two sheets separately. The lecturer guide contains answers.'),
    group(
      action('pilotStudent', 'Print student sheet', () => print(false)),
      action('pilotGuide', 'Print lecturer guide', () => print(true)),
    ),
    info,
  );
}

const liveCards = lectureGames.flatMap(([id, title]) =>
  lectureRounds[id].map((label, stage) => ({ id, stage, label, title })),
);
function interventionCard(w, showExample, game) {
  const [analogy, picture, code, answer, next] = game
    ? lectureAid(game.id, game.stage, w)
    : interventions[w - 1];
  return box(
    node('strong', '90-second tutor card · ' + (game?.label ?? topic(w))),
    note('0–20 seconds · ' + analogy),
    codeBlock(picture),
    note('20–60 seconds · Cover the output. Have the student trace this smaller case.'),
    codeBlock(code),
    disclose('Check the prediction', codeBlock(answer)),
    note('60–90 seconds · ' + next),
    ...(showExample
      ? [action('openRemedial', 'Open this example as a live demonstration', () => showExample(code))]
      : []),
  );
}
export function interventionLibrary() {
  const target = node('div', '', 'rover-stack');
  // Standalone game cards show the full version. A live intervention uses its teaching week.
  const show = (w) =>
    target.replaceChildren(interventionCard(Math.min(14, Number(w)), null, liveCards[Number(w) - 15]));
  show(1);
  return disclose(
    '90-second tutor cards',
    field(
      'tutorConcept',
      'Select a concept',
      [
        ...interventions.map((_, i) => [i + 1, 'W' + (i + 1) + ' · ' + topic(i + 1)]),
        ...liveCards.map(({ title, label }, i) => [15 + i, title + ' · ' + label]),
      ],
      1,
      show,
    ),
    target,
  );
}
export function snapshotGuide(rows, w, showExample) {
  const recent = new Map();
  for (const r of rows) if (r.n >= 3 && r.week === w) recent.set(r.label, r);
  if (recent.has('Follow-up')) recent.delete('Initial concept');
  const board = box(node('strong', 'Understanding by concept · W' + w));
  const sorted = [...recent.values()].sort((a, b) => a.hits / a.n - b.hits / b.n);
  for (const r of sorted) {
    const label =
      r.label +
      ' · ' +
      r.hits +
      ' / ' +
      r.n +
      ' · ' +
      (r.hits * 2 < r.n ? 'Model again' : r.hits * 10 < r.n * 7 ? 'Try in pairs' : 'Extend');
    const gauge = node('progress', '', 'nd-progress');
    gauge.max = r.n;
    gauge.value = r.hits;
    gauge.setAttribute('aria-label', label);
    board.append(note(label), gauge);
  }
  if (!sorted.length) board.append(note('Results appear after a stage closes with at least three replies.'));
  else {
    const first = sorted[0];
    board.append(
      note(
        'Practice only. Responses can include help. Crew strategies are tested against a reference challenge.',
      ),
    );
    const card = interventionCard(
      w,
      showExample,
      liveCards.find((c) => c.label === first.label),
    );
    if (first.hits * 10 < first.n * 7) {
      board.append(node('strong', 'Try another explanation · ' + first.label), note(first.advice), card);
    } else board.append(disclose('Alternative explanation', card));
  }
  return board;
}
