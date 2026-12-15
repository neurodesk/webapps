import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { change, newRoom, newSeat, summary } from '../live/engine.js';
import { rounds } from '../live/rounds.js';
import { activity } from './bugs.js';
import { diagnostic } from './voyage-data.js';
import { application, investigation } from './investigations.js';
import { topic, writing } from './study-bank.js';
import { action, group, node, box, note, field, codeBlock, disclose, printSheet } from './study-tools.js';

export function validComparison(a) {
  if (!Array.isArray(a) || a.length !== 6 || !a.every(Number.isInteger)) return false;
  const [w, n, first, second, both, trap] = a;
  return (
    w >= 1 &&
    w <= 14 &&
    n >= 3 &&
    n <= 1200 &&
    first >= 0 &&
    first <= n &&
    second >= 0 &&
    second <= n &&
    both >= Math.max(0, first + second - n) &&
    both <= Math.min(first, second) &&
    (trap === 0 || (trap >= 3 && trap <= n - second))
  );
}
export function evidence(r) {
  const rows = [];
  const collect = (w, n, hits, source) => {
    if (n >= 3 && hits / n < 0.7) rows.push({ w, n, hits, source });
  };
  for (const [w, n, , second] of r.applications || []) collect(w, n, second, 'new application');
  for (const [w, n, ...values] of r.surveys || [])
    collect(w, n, Math.min(...values), 'weakest pre-lecture question');
  for (const { week, votes, correct } of r.insights || []) collect(week, votes, correct, 'concept check');
  for (const { week, votes, correct } of r.lessons) collect(week, votes, correct, 'coding poll');
  return rows.sort((a, b) => a.hits / a.n - b.hits / b.n || b.n - a.n);
}
const last = (data) => data.records[Object.keys(data.records).sort().at(-1)];
export function recoveryPlan(data) {
  const record = last(data);
  if (!record) return;
  const e = evidence(record)[0];
  if (!e) return;
  const steps = e.hits / e.n < 0.5 ? ['example', 'clinic', 'reasons', 'retry'] : ['reasons', 'retry'];
  return { ...e, plan: { week: e.w, steps, discipline: 0, when: '' } };
}
export function studySheet(r) {
  const weeks = new Set(r.covered);
  for (const { week } of [...r.lessons, ...(r.insights || [])]) weeks.add(week);
  for (const [week] of [...(r.applications || []), ...(r.surveys || [])]) weeks.add(week);
  const weak = evidence(r);
  return [...weeks]
    .sort((a, b) => a - b)
    .map((w) => {
      const concept = diagnostic(w),
        q = investigation(w);
      const common = r.applications?.some((row) => row[0] === w && row[5] >= 3);
      const focus = weak.some((row) => row.w === w);
      const link = 'https://engg1001.sciget.org/?week=' + w + '&today=';
      return [
        'Week ' + w + ' · ' + topic(w),
        concept.idea + ' · ' + concept.why,
        common
          ? 'Try this example\n' +
            application(w).code +
            '\nFrequent incorrect answer · ' +
            application(w).trap +
            '. ' +
            application(w).why
          : 'Trace this example\n' +
            q.code +
            '\nOutput · ' +
            q.answer +
            '\nCommon pitfall to consider · ' +
            q.options[(q.key + 1) % 3] +
            ' Correction · ' +
            q.why,
        focus ? 'Practise together · ' + concept.activity : 'Try independently · ' + writing(w, 5).prompt,
        'Open practice · ' + link + (focus ? 'beginner' : 'written'),
        'Investigate · ' + link + 'detective',
      ];
    });
}
export function recoveryPanel(data, start, active, message) {
  const r = last(data),
    suggestion = recoveryPlan(data);
  const body = box(node('strong', 'From the latest lecture'));
  if (!r) return note('Run a class to generate a recovery activity and study sheet.');
  const sheet = studySheet(r);
  if (sheet.length) {
    const title = 'ENGG1001 · Lecture study sheet';
    body.append(
      group(
        action('saveStudySheet', 'Download study sheet', () => {
          const text = [title, ...sheet.map((row) => row.join('\n'))].join('\n\n');
          downloadFile(new File([text], 'ENGG1001-study-sheet.txt', { type: 'text/plain' }));
        }),
        action('printStudySheet', 'Print study sheet', () => {
          const article = node('article');
          article.append(node('strong', title));
          for (const [title, ...lines] of sheet) {
            const section = node('section');
            section.append(
              node('strong', title),
              ...lines.map((t) => (t.includes('\n') ? codeBlock(t) : node('p', t))),
            );
            article.append(section);
          }
          if (!printSheet(article)) message.textContent = 'Allow a print window for this site.';
        }),
      ),
    );
  }
  if (!suggestion) body.append(note('No checks with at least three responses below 70% correct.'));
  else {
    const { w, n, hits, source, plan } = suggestion;
    body.append(
      node('strong', 'Recovery · Week ' + w + ' · ' + topic(w)),
      note(
        'Lowest result below 70% · ' +
          source +
          ' · ' +
          hits +
          ' / ' +
          n +
          ' correct. Separate checks can involve different students.',
      ),
      note(diagnostic(w).activity),
      note(
        (plan.steps.length === 4 ? 'Guided trace → visual explanation → ' : '') +
          'Explain to Win → second check',
      ),
      action('teachRecovery', 'Start this recovery lesson', () => {
        if (active()) {
          message.textContent = 'Leave the active room before starting another.';
          return;
        }
        start({ ...plan, steps: [...plan.steps] });
      }),
    );
  }
  return body;
}

// This private exercise drives the same ballot and code-round state machine
// as the Worker. It never opens a socket, runs student Python or writes a term.
export function cast(w, n = 24) {
  const room = newRoom('practice', 0),
    seats = Array.from({ length: n }, (_, i) => newSeat(i + 1));
  const online = new Set(seats.map((s) => s.id));
  const act = (s, type, payload = {}) =>
    change(room, s, { type, round: room.weeks.length, phase: room.phase, ...payload }, 1, online);
  const [, , key] = rounds[w - 1];
  const read = () => summary(room, seats, online, 1).host;
  const mask = (1 << activity(w, false).checks.length) - 1;
  act(null, 'start', { week: w, teams: 4, minutes: 0, pair: true });
  function votes(accuracy) {
    for (const s of seats)
      if (online.has(s.id)) act(s, 'vote', { choice: s.id <= accuracy * n ? key : (key + 1) % 3 });
  }
  return {
    read,
    disconnect() {
      for (const s of seats.filter((s) => s.id % 4 === 0)) online.delete(s.id);
    },
    reconnect() {
      for (const s of seats) online.add(s.id);
    },
    step() {
      if (room.phase === 'vote') {
        votes(0.42);
        act(null, 'discuss');
      } else if (room.phase === 'pair') {
        act(null, 'revote');
        votes(0.75);
      } else if (room.phase === 'revote') {
        act(null, 'reveal');
        for (const s of seats)
          if (online.has(s.id)) {
            const failed = s.id % 3 === 0;
            act(s, 'run', { week: w, mask: failed ? 0 : mask, attempt: 1, issue: failed ? 3 : undefined });
            if (failed) act(s, 'help', { value: true });
          }
      } else if (room.phase === 'code') {
        for (const s of seats)
          if (online.has(s.id) && s.turns[0]?.help) act(s, 'run', { week: w, mask, attempt: 2 });
        act(null, 'finish');
      }
    },
  };
}
export function rehearsal(w) {
  let n = 24,
    sim = cast(w, n);
  const board = box();
  function reset() {
    sim = cast(w, n);
    show();
  }
  function show() {
    const s = sim.read();
    const next = {
      vote: 'Collect first votes',
      pair: 'Discuss and vote again',
      revote: 'Reveal and simulate Python runs',
      code: 'Resolve help requests and finish',
    };
    const actionRow = group();
    if (next[s.phase])
      actionRow.append(
        action('simulateNext', next[s.phase], () => {
          sim.step();
          show();
        }),
      );
    actionRow.append(
      action('loseWifi', 'Disconnect one quarter', () => {
        sim.disconnect();
        show();
      }),
      action('recoverWifi', 'Reconnect everyone', () => {
        sim.reconnect();
        show();
      }),
      action('resetCast', 'Reset rehearsal', reset),
    );
    board.replaceChildren(
      node('strong', 'Simulated Week ' + w + ' · ' + s.phase + ' · ' + s.online + ' / ' + n + ' online'),
      codeBlock(s.question),
      ...s.choices.map((choice, k) => note(choice + ' · ' + s.counts[k] + ' votes')),
      note(s.voted + ' voted · ' + s.solved + ' passed · ' + s.hands + ' waiting for help'),
      note(
        s.phase === 'pair'
          ? 'Discuss the most popular error before the second vote.'
          : s.reason || 'Take a prediction before giving a hint.',
      ),
      actionRow,
      disclose(
        'Practice roster',
        ...s.rows.map((r) =>
          note(
            r.name +
              ' · ' +
              (!r.online
                ? 'offline'
                : r.help
                ? 'needs a tutor'
                : r.passed
                ? 'passed'
                : r.voted
                ? 'voted'
                : 'waiting'),
          ),
        ),
      ),
    );
  }
  show();
  return disclose(
    'Simulated classroom · private rehearsal',
    note(
      'Synthetic students. Rehearse the weekly coding rally without a room or a saved report. This does not test Wi-Fi.',
    ),
    field(
      'castSize',
      'Simulated students',
      [
        [12, 12],
        [24, 24],
        [60, 60],
      ],
      n,
      (v) => {
        n = Number(v);
        reset();
      },
    ),
    board,
  );
}
