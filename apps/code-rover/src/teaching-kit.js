import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { node, action, disclose, note, group, box, codeBlock } from './study-tools.js';
import { traceCard, writing } from './study-bank.js';
import { corrections } from './recall.js';
import { aim, requires, branchChoice, branchCard, routes } from './mission-control.js';

export const pilotScript = [
  'Before the class · print student sheets. Bring the lecturer laptop, projector, tutor device, laptops and phones. Invite 20–30 students.',
  '0–3 min · create a room. Keep the dashboard private. Open Lecture theatre pilot, enter headcount, scan the QR from the back row and test zoom, keyboard and speech output.',
  '3–6 min · launch Interactive lecture slides. Compare the two predictions after discussion. Check that the projector hides unrevealed answers.',
  '6–10 min · approve a suggested branch or skip it. Complete a coding rally. Observe time to first error-free run. Let one student reconnect and another request a hint.',
  '10–15 min · try Focus mode and Shared Mars. Preview a trip, trade ore, settle the shift and verify the next crew receives its share. Try a pen trace on a tablet.',
  '15–20 min · switch a test device offline after downloading practice. Use the paper fallback, try the short exit ticket and export the pilot report and semester record. End the room.',
  'Week 8 extension · compare NumPy rows and columns. Record correct responses and attempts separately, then stage a Python Grand Prix and ask who would play again. Use the touch controls and save the private teaching notes.',
  'Repeat with a late joiner, a paper-only submission and two consecutive Shared Mars sessions. Check crew scores, paper marks and the weekly building limits.',
  'Debrief · record device and Wi-Fi problems, unclear instructions, accessibility barriers and student suggestions. Resolve any loss of work or privacy issue before scaling up.',
];

export function teachingPack(w, kind) {
  const version = 1 + ((w * 7) % 20),
    q = traceCard(w, version),
    task = writing(w, version);
  const escape = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const text = (t) => '<p>' + escape(t) + '</p>',
    code = (t) => '<pre>' + escape(t) + '</pre>';
  const section = (title, body) => '<section><h2>' + escape(title) + '</h2>' + body + '</section>';
  const link = (mode, label) =>
    '<a href="https://engg1001.sciget.org/?today=' + mode + '&amp;week=' + w + '">' + escape(label) + '</a>';
  const exercises = [
    ['traceLab', 'Spot the first mistake'],
    ['time', 'Test a new value'],
    ['career', 'Program a spacecraft system'],
    ['notes', 'Record the idea in Jupyter'],
  ]
    .map((a) => link(...a))
    .join(' ');
  const heading = 'ENGG1001 · ' + aim(w) + ' · Set ' + version;
  const slides = [
    ['Predict on your own', code(q.code) + text('What is printed? Record it before you run Python.')],
    [
      'Compare with a neighbour',
      text(
        'Find the first step where your reasoning differs. Explain the rule and suggest one input that would test it.',
      ) + link('traceLab', 'Try a step trace'),
    ],
    [
      'Try a change',
      text('Change one input. Which lines give different results? Check your prediction in Python.') +
        link('time', 'Open Time Machine'),
    ],
    [
      'From code to paper',
      text(task.prompt) + text('Write a solution independently. Swap papers and test one boundary case.'),
    ],
    [
      'Exit ticket',
      text('State one rule you can now explain. What would you try on a different problem?') + exercises,
    ],
  ];
  let title, body;
  if (kind === 'key') {
    title = 'Private teaching guide';
    body =
      section(
        'A · Output ' + q.answer,
        code(q.code) +
          q.steps.map(([line, why]) => text(line + ' · ' + why)).join('') +
          text(corrections[w - 1]),
      ) +
      section(
        'B · One possible answer',
        text(task.prompt) +
          code(task.code) +
          task.marks.map((m, i) => text((i ? 'Reasoning' : 'Syntax') + ' · ' + m)).join('') +
          text(
            'Practice only. Give one point for the trace and one for each criterion. Credit a sound algorithm separately from Python syntax.',
          ),
      );
  } else if (kind === 'slides') {
    title = 'Class slides';
    body = slides
      .map(
        ([name, content], i) =>
          '<article id="s' +
          i +
          '">' +
          section(i + 1 + ' / 5 · ' + name, content) +
          '<nav>' +
          (i ? '<a href="#s' + (i - 1) + '">Previous</a>' : '') +
          (i < 4 ? '<a href="#s' + (i + 1) + '">Next</a>' : '') +
          '</nav></article>',
      )
      .join('');
  } else if (kind === 'pilot') {
    title = 'Lecture theatre pilot · rehearsal guide';
    body = section('Pending physical trial', pilotScript.map((t) => text('□ ' + t)).join(''));
  } else {
    title = 'Student worksheet';
    body =
      section(
        'A · Trace and predict',
        code(q.code) +
          text('What is printed? Where did your reasoning differ from your partner’s?') +
          text('Output _____________________') +
          text('Working ____________________________________________________'),
      ) +
      section(
        'B · Write and test',
        text(task.prompt) + text('Write your algorithm and an edge case.') + code('\n\n\n\n\n\n\n\n'),
      ) +
      section('Continue in class', exercises);
  }
  return (
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' +
    escape(title + ' · ' + heading) +
    '</title><style>body{font:1.1rem/1.5 system-ui;max-width:60rem;margin:auto;padding:1.2rem;color:#142541;background:white}pre{white-space:pre-wrap;overflow-wrap:anywhere;padding:1em;background:#edf5ff}section{break-inside:avoid}article{min-height:90vh;font-size:clamp(1.1rem,2.7vw,2rem);padding-top:.3em}a{display:inline-block;color:#075445;font-weight:bold;padding:.7em .7em .7em 0}@media print{article{min-height:0;font-size:16pt;break-after:page}nav{display:none}h1{font-size:15pt}pre{padding:.25em}}</style><h1>' +
    escape(title) +
    '</h1>' +
    text(heading) +
    body +
    '</html>'
  );
}
export function kits(w,prefix='') {
  return disclose(
    'Teaching pack · Week ' + w,
    note(
      'Download printable HTML files. Slides and worksheets link to practice. Keep the guide on a private screen.',
    ),
    group(
      ...[
        ['slides', 'Class slides'],
        ['worksheet', 'Student worksheet'],
        ['key', 'Solutions · private'],
        ['pilot', 'Venue rehearsal'],
      ].map(([kind, label]) =>
        action(prefix+'pack-' + kind, label, () =>
          downloadFile(
            new File([teachingPack(w, kind)], 'ENGG1001-W' + w + '-' + kind + '.html', { type: 'text/html' }),
          ),
        ),
      ),
    ),
    disclose('Pilot · run in the venue', ...pilotScript.map(note)),
  );
}

// Preserve the original matched groups. Never subtract unrelated cohorts or
// merge the two-stage and delayed samples into one apparent learning gain.
export function evidenceReport(records) {
  const groups = new Map();
  for (const r of Object.values(records)) {
    for (const [w, n, a, b, c] of r.trends || []) {
      if (n < 3) continue;
      const k = w + '/' + (c < 0 ? 'Immediate' : 'Delayed');
      if (!groups.has(k)) groups.set(k, { week: w, n: 0, first: 0, second: 0, later: c < 0 ? null : 0 });
      const g = groups.get(k);
      g.n += n;
      g.first += a;
      g.second += b;
      if (c >= 0) g.later += c;
    }
  }
  return [...groups.values()].sort((a, b) => a.week - b.week);
}
export function matchedReview(data) {
  const rows = evidenceReport(data.records);
  const csv = [
    'Week,Matched responses,First correct,After correct,Seven day correct,After minus first (percentage points),Later minus first (percentage points)',
  ];
  const cards = rows.map(({ week, n, first, second, later }) => {
    const change = (h) => Number(((100 * (h - first)) / n).toFixed(1));
    csv.push([week, n, first, second, later, change(second), later == null ? '' : change(later)].join(','));
    return box(
      node('strong', aim(week) + ' · ' + n + ' matched responses'),
      ...[first, second, later].flatMap((v, i) => {
        if (v == null) return [];
        const label =
          ['Initial', 'After explanation', '7+ days'][i] +
          ' · ' +
          v +
          '/' +
          n +
          (i ? ' · ' + change(v) + ' percentage points from initial' : '');
        const bar = node('meter');
        bar.max = n;
        bar.value = v;
        bar.setAttribute('aria-label', label);
        return [group(note(label), bar)];
      }),
    );
  });
  const branches = Object.values(data.records)
    .flatMap((r) => r.branches || [])
    .filter((r) => r[2] >= 3);
  return disclose(
    'Teaching review · response changes',
    note(
      'Separate matched groups for immediate and delayed checks. Repeat participation can count again. Earlier answers are self-reported. These results cannot establish a teaching effect.',
    ),
    ...(rows.length
      ? [
          action('responseCsv', 'Download matched comparisons', () =>
            downloadFile(new File([csv.join('\r\n')], 'ENGG1001-matched.csv', { type: 'text/csv' })),
          ),
          ...cards,
        ]
      : [note('Use Exam blackout and Seven-day class check with at least three matched responses.')]),
    disclose(
      'Guided branches · latest 42',
      ...branches
        .slice(-42)
        .reverse()
        .map(([w, t, n, h]) => note(aim(w) + ' · ' + routes[t] + ' · ' + h + '/' + n + ' correct')),
    ),
  );
}

export function recommendation(e, d) {
  if (!e?.closed) return null;
  if (d.radar) {
    const r = d.radar;
    return branchChoice(
      e.week,
      r.counts.reduce((s, n) => s + n, 0),
      r.counts[r.key],
      r.counts[r.trap],
    );
  }
  if (d.rates && Number.isInteger(d.lowest) && e.entries >= 3) return branchChoice(e.week, e.entries, d.lowest);
  if (d.matched) return branchChoice(e.week, d.matched[1], d.matched[3]);
  return null;
}
export function proposal(e, d, launch) {
  const choice = recommendation(e, d);
  if (!choice) return;
  const { week, track } = choice;
  const version = 1 + ((e.id * 7 + week + track) % 20);
  const { q, explanation } = branchCard({ week, track, version });
  return box(
    node('strong', 'Prepared branch · ' + routes[track]),
    note(aim(week)),
    note(explanation),
    codeBlock(q.code),
    note(
      'Private preview · ' +
        q.answer +
        '. Approving opens a new activity and preserves your next planned step.',
    ),
    action('approveBranch', 'Approve and open branch', () =>
      launch('detour', week, undefined, { track, version }),
    ),
  );
}
export function conceptRows(r) {
  const latest = new Map();
  const add = (w, n, h, label) => {
    if (n >= 3) latest.set(w, { n, h, label });
  };
  for (const [w, n, ...hits] of r.surveys || []) add(w, n, Math.min(...hits), 'lowest diagnostic');
  for (const row of r.lessons || []) add(row.week, row.votes, row.correct, 'coding poll');
  for (const i of r.insights || []) add(i.week, i.votes, i.correct, 'concept check');
  for (const [w, n, , hits] of r.applications || []) add(w, n, hits, 'application');
  const rows = [...latest].map(([w, entry]) => ({ w, ...entry }));
  const guided = new Map();
  for (const [w, , n, h] of r.branches || []) if (n >= 3) guided.set(w, { w, n, h, label: 'guided branch' });
  return [...rows, ...guided.values()]
    .map((entry) => ({
      ...entry,
      prerequisite: requires[entry.w - 1],
      prior: latest.get(requires[entry.w - 1]),
    }))
    .sort((a, b) => a.h / a.n - b.h / b.n);
}
const rendered = new WeakMap();
export function liveMap(parent, term) {
  const rows = conceptRows(term),
    sig = JSON.stringify(rows);
  if (parent.firstChild && rendered.get(parent) === sig) return;
  rendered.set(parent, sig);
  const open = parent.querySelector('details')?.open;
  const details = disclose(
    'Live prerequisite map · ' + rows.length + ' results',
    note(
      'Completed checks only, from three replies. Guided results are separate. For other checks, priority goes to applications, then concept checks, coding polls and diagnostics.',
    ),
    ...rows.map(({ w, h, n, label, prerequisite, prior }) => {
      const meter = node('meter');
      meter.max = n;
      meter.value = h;
      meter.setAttribute('aria-label', aim(w) + ' · ' + h + ' out of ' + n);
      return box(
        node('strong', aim(w)),
        group(meter, note(h + '/' + n + ' · ' + label + (h / n < 0.7 ? ' · revisit' : ''))),
        note(
          w === prerequisite
            ? 'Starting concept'
            : 'Builds on ' +
                aim(prerequisite) +
                (prior ? ' · ' + prior.h + '/' + prior.n + ' correct' : ' · no group result yet'),
        ),
      );
    }),
  );
  details.open = !!open;
  const refocus = parent.contains(document.activeElement);
  parent.replaceChildren(details);
  if (refocus) details.querySelector('summary').focus({ preventScroll: true });
}
