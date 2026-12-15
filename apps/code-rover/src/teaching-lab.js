import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { diagnostic } from './voyage-data.js';
import { topic, writing, traceCard } from './study-bank.js';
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
  // Later-stage evidence supersedes screening, even when it rules out recovery.
  const rows = new Map();
  const collect = (w, n, hits, source) => {
    if (n >= 3) rows.set(w, { w, n, hits, source });
  };
  for (const [w, n, ...values] of r.surveys || [])
    collect(w, n, Math.min(...values), 'weakest pre-lecture question');
  for (const { week, votes, correct } of [...(r.insights || [])].sort((a, b) => a.level - b.level))
    collect(week, votes, correct, 'concept check');
  for (const { week, votes, correct } of r.lessons) collect(week, votes, correct, 'coding poll');
  for (const [w, n, , second] of r.applications || []) collect(w, n, second, 'new application');
  return [...rows.values()]
    .filter((e) => e.hits / e.n < 0.7)
    .sort((a, b) => a.hits / a.n - b.hits / b.n || b.n - a.n);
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
        q = traceCard(w, 8);
      const common = r.applications?.some((row) => row[0] === w && row[5] >= 3);
      const focus = weak.some((row) => row.w === w);
      const link = 'https://engg1001.sciget.org/?week=' + w + '&today=';
      return [
        'Week ' + w + ' · ' + topic(w),
        concept.idea + ' · ' + concept.why,
        (common
          ? 'Frequent incorrect answer in the application. Work through this separate example.'
          : 'Trace this example') +
          '\n' +
          q.code +
          '\nOutput · ' +
          q.answer +
          '\n' +
          q.steps.map(([, reason]) => reason).join(' '),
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

// Rehearsal uses a public practice example and simulated responses only.
// The live rally questions and scoring functions stay in the Worker.
export function cast(w, n = 24) {
  const q = diagnostic(w, 1);
  let phase = 'vote';
  const seats = Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    name: 'Practice rover ' + (i + 1),
    online: true,
    voted: false,
    passed: false,
    help: false,
  }));
  function votes(accuracy) {
    for (const s of seats) {
      s.voted = s.online;
      s.choice = s.id <= accuracy * n ? q.key : (q.key + 1) % 3;
    }
  }
  return {
    read() {
      return {
        phase,
        question: q.code,
        choices: q.options,
        reason: phase === 'code' || phase === 'results' ? q.why : '',
        counts: q.options.map((_, k) => seats.filter((s) => s.voted && s.choice === k).length),
        online: seats.filter((s) => s.online).length,
        voted: seats.filter((s) => s.voted).length,
        solved: seats.filter((s) => s.passed).length,
        hands: seats.filter((s) => s.help).length,
        rows: seats.map((s) => ({ ...s })),
      };
    },
    disconnect() {
      for (const s of seats) if (s.id % 4 === 0) s.online = false;
    },
    reconnect() {
      for (const s of seats) s.online = true;
    },
    step() {
      if (phase === 'vote') {
        votes(0.42);
        phase = 'pair';
      } else if (phase === 'pair') {
        votes(0.75);
        phase = 'revote';
      } else if (phase === 'revote') {
        for (const s of seats)
          if (s.online) {
            s.help = s.id % 3 === 0;
            s.passed = !s.help;
          }
        phase = 'code';
      } else if (phase === 'code') {
        for (const s of seats)
          if (s.online && s.help) {
            s.help = false;
            s.passed = true;
          }
        phase = 'results';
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
      'Rehearse a coding rally with simulated students and a practice question. No room or report is created. This does not test Wi-Fi.',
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
