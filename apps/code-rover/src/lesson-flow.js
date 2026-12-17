import { action, box, group, node, note, field, disclose } from './study-tools.js';

import {allGames} from './constellation.js';
const paths = [
  ...allGames,
  ['example', 'Trace together'],
  ['demo', 'Code along'],
  ['explain', 'Worked example'],
  ['retry', 'Retry the concept'],
  ['apply', 'Transfer check'],
  ['lifeline', 'Live rescue'],
  ['grandprix', 'Championship'],
  ['grandTour','Python Grand Prix'],
  ['survival','Engineering Battle Royale'],
  ['cipher','Escape room'],
  ['faculty','Class vs Lecturer'],
  ['vote', 'Coding rally'],
  ['paper', 'Handwritten challenge'],
];
export const pair = () => ['example', 'apply'];
export function validForks(steps, forks) {
  return (
    Array.isArray(forks) &&
    steps.length === forks.length &&
    forks.every((p, i) =>
      steps[i] === 'fork'
        ? Array.isArray(p) && p.length === 2 && p.every((x) => paths.some(([id]) => x === id))
        : p === null,
    )
  );
}
export function forkEditor(i, p, save) {
  return box(
    node('strong', 'The lecturer chooses one path. Both rejoin at the next step.'),
    ...['Reteach', 'Extend'].map((name, k) =>
      field('branch' + i + '-' + k, name, paths, p[k], (v) => {
        p[k] = v;
        save();
      }),
    ),
  );
}
export function dragStep(row, i, move) {
  row.draggable = true;
  row.ondragstart = (e) => {
    e.dataTransfer.setData('application/x-rover-step', String(i));
    e.dataTransfer.effectAllowed = 'move';
  };
  row.ondragover = (e) => {
    if (e.dataTransfer.types.includes('application/x-rover-step')) e.preventDefault();
  };
  row.ondrop = (e) => {
    if (!e.dataTransfer.types.includes('application/x-rover-step')) return;
    e.preventDefault();
    e.stopPropagation();
    const index = Number(e.dataTransfer.getData('application/x-rover-step'));
    if (Number.isInteger(index) && index !== i) move(index, i);
  };
  return row;
}
export function decisionPanel(branches, state, choose) {
  const recent=state.campaignDesk?.released?.at(-1);
  const report = recent?.[3]>=3?[recent[4],recent[3]]:state.campaignDesk?.stages?.at(-1);
  const text = report
    ? report[0] +
      ' / ' +
      report[1] +
      ' correct on the most recent checkpoint. ' +
      (report[0] / report[1] < 0.7 ? 'Consider another example.' : 'Consider the extension.')
    : 'Check understanding with a show of hands before choosing.';
  const panel = box(
    node('strong', 'Choose a route · private'),
    note(text),
    group(
      ...branches.map((id, i) =>
        action('takeBranch' + i, (i ? 'Extend · ' : 'Reteach · ') + paths.find((a) => a[0] === id)[1], () =>
          choose(id),
        ),
      ),
    ),
  );
  panel.id = 'branchDecision';
  return panel;
}
export function teachingGuide(w) {
  return disclose(
    'Running Aster Station · W' + w,
    note('2 min · Scan the QR and check Python readiness. 3 min · Predict and choose the route.'),
    note(
      '8 min · Investigate in Python. Guided, independent and extension work run side by side. Dispatch a tutor to a requested zone.',
    ),
    note(
      '3 min · Close coding. Write the new answer before submitting. Reveal, then open the private branch decision.',
    ),
    note(
      '5 min · Model one example or stretch the class. Run a championship, take an exit ticket and ask students to download their debrief.',
    ),
    ...(w === 8
      ? [
          node('strong', 'Flood response · NumPy'),
          note(
            'Ask which channel measures runoff. Circle one value per row. Compare a[1, :] with a[:, 1] on a rectangular array. Vary the number of catchments only after the column sum is clear.',
          ),
        ]
      : []),
    note(
      'Physical pilot pending. Use the Lecture theatre pilot panel for attendance, device checks, network interruptions and paper fallback.',
    ),
  );
}
