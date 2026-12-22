import { action, box, group, node, note, disclose } from './study-tools.js';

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
      'Physical pilot pending. Use the Venue checklist panel for attendance, device checks, network interruptions and paper fallback.',
    ),
  );
}
