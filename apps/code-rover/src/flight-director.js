import {lecturePaper} from './deck.js';
import { stageExercise } from './crew-practice.js';
import { action, box, group, note, disclose, node, codeBlock, printSheet } from './study-tools.js';
import { traceCard, topic } from './study-bank.js';
import { priorities } from './room-insights.js';
import { palette } from './voyage-art.js';
import { rounds } from './constellation.js';
import { minutes } from './autopilot.js';

export function directorRoute(w) {
  const second = [
    'metropolis',
    'worldCup',
    'energyBid',
    'worldCup',
    'worldCup',
    'energyBid',
    'metropolis',
    'metropolis',
    'worldCup',
    'energyBid',
    'energyBid',
    'worldCup',
    'metropolis',
    'worldCup',
  ][w - 1];
  return ['intro', 'demo', 'human', second, 'universe', 'paper', 'exit'];
}
export function presentation(w, choices, launch) {
  const steps = directorRoute(w);
  return disclose(
    'Mission Control · Week ' + w + ' presentation',
    note(
      'Use a private laptop and a separate projector. Advance each activity from Touch controls or the remote. The class sees the current step only.',
    ),
    node('strong', steps.reduce((n, s) => n + minutes(s), 0) + ' minutes · ' + topic(w)),
    ...steps.map((s, i) =>
      note(i + 1 + ' · ' + choices.find(([id]) => id === s)[1] + ' · ' + minutes(s) + ' min'),
    ),
    action('launchDirector', 'Launch presentation with projector', () => launch(steps)),
  );
}
export function tutorial(rows, key = false) {
  const cases = priorities(rows).map(({ week, label, advice }) => {
    const kind = Object.keys(rounds).find((k) => rounds[k].includes(label));
    const card = traceCard(week, 9),
      written = lecturePaper(week, 9);
    const practice = kind ? stageExercise(kind, rounds[kind].indexOf(label), week) : null;
    const [goal, code, answer, follow] = practice
      ? [practice.why, practice.code, practice.answer, practice.follow]
      : [topic(week), card.code, card.answer, 'Change one input. Predict which line changes first.'];
    return [
      'Week ' + week + ' · ' + label,
      '1. Predict together · 2 min',
      goal,
      code,
      ...(key ? ['Teaching prompt · ' + advice, 'Output · ' + answer] : ['Output _____________________']),
      '2. Swap explanations · 3 min',
      follow,
      'Take turns as driver and reviewer. Test a boundary case.',
      '3. Work independently · 5 min',
      written.prompt,
      ...(key ? [written.code, ...written.marks] : ['\n________________________________\n'.repeat(5)]),
      'Practise · https://engg1001.sciget.org/?today=hands&week=' + week,
    ].join('\n');
  });
  return [
    'ENGG1001 · ' + (key ? 'Tutor guide' : 'Follow-up tutorial') + ' · ungraded practice',
    ...cases,
  ].join('\n\n');
}
export function tutorialTools(rows, id) {
  const text = tutorial(rows);
  const result = note('');
  return disclose(
    'Generated tutorial · ten minutes per topic',
    codeBlock(text),
    group(
      ...[false, true].map((key) =>
        action(
          id + (key ? 'TutorialKey' : 'Tutorial'),
          key ? 'Print private tutor guide' : 'Print student activities',
          () => {
            if (!printSheet(box(node('strong', 'ENGG1001 · tutorial'), codeBlock(tutorial(rows, key)))))
              result.textContent = 'Allow a print window and try again.';
          },
        ),
      ),
    ),
    result,
  );
}
// Each dot is one percentage point of participation, never a student.
export function flightBoard() {
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.id = 'flightBoard';
  canvas.width = 800;
  canvas.height = 234;
  canvas.setAttribute('role', 'img');
  const ctx = canvas.getContext('2d'),
    caption = note('');
  let stamp;
  function refresh(s, rows) {
    const count = s.campaign?.entries ?? s.voted ?? 0;
    const base = Math.max(count, s.online || 0);
    const list = rows.filter((r) => r.n >= 3).slice(-7);
    const key = JSON.stringify([count, base, list]);
    if (key === stamp) return;
    stamp = key;
    const progress = base >= 3 ? Math.round((100 * count) / base) : 0;
    caption.textContent =
      (base >= 3
        ? 'Participation · ' + count + ' entries across ' + base + ' estimated seats.'
        : 'Waiting for three seats.') +
      ' Completed · ' +
      (list.map((r) => r.label + ' ' + r.hits + '/' + r.n).join(' → ') || 'no completed checks');
    canvas.setAttribute('aria-label', caption.textContent);
    ctx.fillStyle = palette[0];
    ctx.fillRect(0, 0, 800, 234);
    ctx.font = 'bold 18px system-ui';
    ctx.fillStyle = palette[3];
    ctx.fillText('ENTRIES   /   ' + (base >= 3 ? progress + '%' : '—'), 24, 32);
    ctx.fillText('CHECKS   /   BY ACTIVITY', 344, 32);
    for (let i = 0; i < 100; i++) {
      ctx.fillStyle = palette[i < progress ? 5 : 1];
      ctx.beginPath();
      ctx.arc(30 + (i % 10) * 28, 56 + Math.floor(i / 10) * 17, 6, 0, Math.PI * 2);
      ctx.fill();
    }
    list.forEach((r, i) => {
      const pct = Math.round((r.hits * 100) / r.n),
        x = 344 + i * 63;
      ctx.fillStyle = palette[1];
      ctx.fillRect(x, 64, 46, 123);
      ctx.fillStyle = palette[r.hits * 10 < 7 * r.n ? 4 : 5];
      ctx.fillRect(x, 187 - pct * 1.23, 46, pct * 1.23);
      ctx.fillText(pct + '%', x, 213);
    });
  }
  return { panel: box(node('strong', 'Mission Control · live view'), canvas, caption), refresh };
}
