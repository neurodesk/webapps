import { traceCard, topic } from './study-bank.js';
import { campusGames } from './campus-games.js';
import { animation } from './voyage-art.js';
import { node, action, box, note, disclose, group, codeBlock } from './study-tools.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { pulseLabels } from './fleet.js';

// Each diagram walks through the matching stock demo. Edited demos never
// acquire a diagram just because they were published in the same week.
const walks = [
  [
    0,
    'Follow a signal through two arithmetic operations.',
    '10 packs',
    '× 5 cells',
    '50 cells',
    '+ 1 spare',
    '51 cells',
  ],
  [1, 'Contrast joining text with subtracting a number.', '"10"', 'join "5"', '"105"', 'int(tag)', '105 − 1'],
  [
    4,
    'Trace the argument, local name and returned value.',
    'outer x = 10',
    'bump(5)',
    'local x = 5',
    'return 10',
    '10 + 10',
  ],
  [2, 'Find the first failed loop test.', '10 > 0', 'left = 5', '5 > 0', 'left = 0', '0 > 0? No'],
  [
    1,
    'Which list changes through an alias?',
    'log [10,5]',
    'copy [10,5]',
    'alias → log',
    'log [0,5]',
    'copy [10,5]',
  ],
  [
    0,
    'Trace the accumulator through valid and invalid readings.',
    'total = 0',
    '" 10 " → 10',
    '"5" → 5',
    'skip "bad"',
    'total = 15',
  ],
  [4, 'Update a missing key and an existing key.', 'A = 10', 'B missing', 'B = 0 + 5', 'read A', 'A = 10 + 5'],
  [
    0,
    'Select the sensor column in both rows, scale and reduce.',
    '[1,10]',
    '[2,5]',
    '[:,1]',
    '[10,5] × 5',
    '50 + 25',
  ],
  [
    5,
    'Trace a Boolean mask. Include the reading on the boundary.',
    '[9,10,15]',
    '9 ✗',
    '10 ✓',
    '15 ✓',
    '10 + 15',
  ],
  [
    3,
    'Choose the reference before calculating relative error.',
    'model 100',
    'actual 150',
    'gap 50',
    '50 / 100',
    '× 100%',
  ],
  [
    5,
    'Compute velocity from differences in position and time.',
    '1 s → 6 s',
    '5 m → 55 m',
    'Δt = 5 s',
    'Δx = 50 m',
    '50 / 5',
  ],
  [2, 'Follow two references to one Cart object.', 'Cart(10)', 'a → Cart', 'b → Cart', 'b.x += 5', 'a.x = 15'],
  [3, 'Test every sample including the boundary.', 'x = 50', '1 < 2 ✓', '2 < 2 ✗', '5 < 2 ✗', 'x = 49'],
  [0, 'Find the point where the route must stop.', 'energy 10', 'pay 5', '5 left', '11 > 5', 'skip last'],
];
export function campusPlan(week) {
  const [game, goal] = walks[week - 1];
  const steps = [
    'brief',
    'opinion',
    'check',
    'demo',
    'explain',
    'retry',
    campusGames[game][0],
    'vote',
    'paper',
    'pulse',
    'exit',
  ];
  const content = {
    brief:
      'Mars campus · W' +
      week +
      ' / ' +
      topic(week) +
      '\n' +
      goal +
      ' Make a prediction on paper, compare with your neighbour, then test it in Python.',
    opinion: [
      'Where would you like support today?',
      'Following the program',
      'Making a change',
      'Writing it on paper',
    ],
    demo: traceCard(week, 7).code,
  };
  return { week, discipline: 0, when: '', steps, pages: steps.map((s) => content[s] ?? null) };
}
export function walkDemo(e) {
  if (e.kind !== 'demo' || e.code !== traceCard(e.week, 7).code) return null;
  const [, goal, ...frames] = walks[e.week - 1];
  const scene = animation(
    frames.join(' → '),
    ({ text, rect, circle, line }, t) => {
      const i = Math.min(frames.length - 1, Math.floor(t * frames.length));
      text('WEEK ' + e.week + '   /   ' + topic(e.week), 24, 30, 5, 19);
      const pos = t * (frames.length - 1);
      line(67, 86, 611, 86, 1, 5);
      line(67, 86, 67 + pos * 136, 86, 5, 5);
      frames.forEach((f, j) => {
        const x = 67 + j * 136;
        circle(x, 86, i === j ? 13 : 8, j <= i ? 5 : 2);
        rect(x - 62, 119, 124, 51, i === j ? 4 : 1);
        text(j <= i ? f : '…', x - 54, 150, i === j ? 0 : 3, 15);
      });
      text(i === 4 ? 'Explain the final state to a neighbour.' : 'What changes next?', 24, 210, 4, 18);
    },
    10,
  );
  scene.panel.dataset.walk = 'true';
  scene.panel.prepend(node('strong', goal));
  return scene.panel;
}
export function weeklyLaunch(week, start, active, feedback) {
  const plan = campusPlan(week);
  const game = campusGames[walks[week - 1][0]][1];
  return box(
    node('strong', 'Campus lecture · Week ' + week + ' / ' + game),
    note(walks[week - 1][1]),
    note(
      'Poll, predict, animate the demo, retry, play, code and finish on paper with feedback. Your saved plan stays intact.',
    ),
    action('launchCampusLecture', 'Start W' + week + ' with projector', () => {
      if (active()) {
        feedback.textContent = 'Finish the current class first.';
        return;
      }
      start(plan, true);
    }),
  );
}

// A closed-stage debrief is private. No new seat fields or live per-topic counts.
export function teachingNext(rows, w) {
  const latest = new Map();
  for (const r of rows) if (r.week === w && r.n >= 3) latest.set(r.label, r);
  const t = box(node('strong', 'W' + w + ' · Next teaching move'));
  if (!latest.size) {
    t.append(note('Waiting for a completed check with at least three responses.'));
    return t;
  }
  const all = Array.from(latest.values());
  const follow = latest.get('Follow-up');
  const focus = all
    .filter((r) => !follow || r.label !== 'Initial concept')
    .sort((a, b) => a.hits / a.n - b.hits / b.n)[0];
  const rate = focus.hits / focus.n;
  const prompt =
    rate < 0.5
      ? 'Pause for a worked example. '
      : rate < 0.7
      ? 'Pair up and retry with one changed input. '
      : 'Invite a student to explain a boundary case. ';
  t.append(
    note(focus.label + ' · ' + focus.hits + ' / ' + focus.n + ' met the target. ' + prompt),
    note(focus.advice),
    note('Lowest current result here. A follow-up replaces the initial concept check for this suggestion.'),
  );
  return t;
}

export function reviewText(records) {
  const classes = Object.values(records);
  const feedback = classes.flatMap((r) => r.pulses || []).filter((r) => r[1] >= 3);
  const transfers = classes.flatMap((r) => r.applications || []).filter((r) => r[1] >= 3);
  const lines = [
    'ENGG1001 · Teaching reflection',
    'Private, voluntary classroom feedback. Different activities can involve different students.',
    'These totals count responses, including repeat visits. They do not establish learning gains or represent official SECaT responses.',
    'Use the paper tasks and student explanations to check how well practice transfers to written code.',
  ];
  for (let w = 1; w <= 14; w++) {
    const polls = feedback.filter((p) => p[0] === w);
    const checks = transfers.filter((p) => p[0] === w);
    if (!polls.length && !checks.length) continue;
    const total = (set, j) => set.reduce((s, p) => s + p[j], 0);
    lines.push('', 'W' + w + ' · ' + topic(w));
    const n = total(polls, 1);
    if (n) {
      lines.push(n + ' feedback responses · average out of 5');
      pulseLabels.forEach((label, j) => {
        const score = total(polls, j + 2) / n;
        const action = [
          'Explain one line with a diagram.',
          'Pause before running the example.',
          'Offer a private retry before sharing.',
        ][j];
        lines.push(label + ' ' + score.toFixed(1) + (score < 3.5 ? ' · Try this next time. ' + action : ''));
      });
    }
    const m = total(checks, 1);
    if (m)
      lines.push(
        'Paired application checks · first ' +
          total(checks, 2) +
          ' / ' +
          m +
          ' · second ' +
          total(checks, 3) +
          ' / ' +
          m,
      );
  }
  if (!feedback.length && !transfers.length)
    lines.push(
      'No eligible results yet. Each poll needs at least three responses or each check three matched pairs.',
    );
  lines.push(
    '',
    'Next class · what will I change?',
    'Which line was hardest to write without a keyboard?',
    'What will count as evidence on a fresh problem?',
  );
  return lines.join('\n');
}
export function reflection(records) {
  const body = reviewText(records);
  return disclose(
    'Teaching reflection · clarity, pace and application',
    codeBlock(body),
    group(
      action('saveReflection', 'Download teaching reflection', () =>
        downloadFile(new File([body], 'ENGG1001-reflection.txt', { type: 'text/plain' })),
      ),
    ),
  );
}
