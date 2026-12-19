import { topic, traceCard, writing } from './study-bank.js';
import { action, group, disclose, note, node } from './study-tools.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';

// Use only released tasks. Build student copies independently of the key.
// A second question for early weeks stays within the week's trace syntax.
export function lessonPack(rows, example) {
  const chosen = rows
    .filter(
      (r) =>
        r && Number.isInteger(r.n) && r.n >= 3 && Number.isInteger(r.hits) && r.hits >= 0 && r.hits <= r.n,
    )
    .sort((a, b) => a.hits / a.n - b.hits / b.n || a.week - b.week)
    .slice(0, 3);
  if (!chosen.length) return null;
  const tutorial = [
      'ENGG1001 · Tutorial · ' + 10 * chosen.length + ' min',
      'Work in pairs. Swap roles for the next topic.',
    ],
    revision = [
      'ENGG1001 · Individual revision',
      'Write each answer before running Python. Revisit the last question in seven days.',
    ],
    guide = ['ENGG1001 · Lecturer guide · Keep separate from the student sheets'];
  const sections = [];
  for (const r of chosen) {
    const w = r.week,
      title = 'Week ' + w + ' · ' + topic(w);
    const q = example(r, w),
      later = traceCard(w, 13),
      next = traceCard(w, 18);
    const task = w > 2 ? writing(w, 12) : null;
    const delayed = task ? null : traceCard(w, 7);
    tutorial.push(
      '',
      title,
      '0–2 min · Predict the printed output separately.',
      q.code,
      '2–6 min · Trace the changes together. Where could your predictions diverge?',
      q.follow,
      '6–10 min · Try this independently, then explain it to your partner.',
      next.code,
    );
    revision.push(
      '',
      title,
      'Tomorrow · Predict the output and justify each change.',
      later.code,
      'In seven days · ' +
        (task ? task.prompt : 'Write the calculations on paper. What is printed?\n' + delayed.code),
    );
    const advice =
      2 * r.hits < r.n
        ? 'Model each step aloud, then repeat without the prompts.'
        : 10 * r.hits < 7 * r.n
          ? 'Compare two predictions before explaining the rule.'
          : 'Ask for a different input that tests the same rule.';
    guide.push(
      '',
      title,
      advice,
      'Tutorial · ' + q.answer + ' · ' + q.why,
      'Second trace · ' + next.answer + ' · ' + next.steps.map((s) => s[1]).join(' '),
      'Tomorrow · ' + later.answer + ' · ' + later.steps.map((s) => s[1]).join(' '),
      'Seven days · ' + (task ? task.code + '\n' + task.marks.join('\n') : delayed.answer),
    );
    sections.push(title);
  }
  return { sections, tutorial: tutorial.join('\n'), revision: revision.join('\n'), guide: guide.join('\n') };
}
export function classMaterials(rows, example, prefix = '') {
  const pack = lessonPack(rows, example);
  const panel = disclose('Follow-up tutorial and revision');
  if (!pack) {
    panel.append(note('Close a check with at least three replies to prepare materials.'));
    return panel;
  }
  const button = (key, text) =>
    action(prefix + 'pack' + key, text, () =>
      downloadFile(new File([pack[key]], 'ENGG1001-' + key + '.txt', { type: 'text/plain;charset=utf-8' })),
    );
  panel.append(
    note(
      'Based on up to three topics from this class, starting with the lowest proportion correct. Downloads contain no class results.',
    ),
    ...pack.sections.map((q) => node('strong', q)),
    group(
      button('tutorial', 'Pair tutorial'),
      button('revision', 'Revision sheet'),
      button('guide', 'Lecturer guide · answers'),
    ),
    disclose('Preview the student tutorial', node('pre', pack.tutorial, 'rover-code rover-choice')),
  );
  return panel;
}
