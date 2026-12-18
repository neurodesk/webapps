import {compareLessons,comparisonScope,labelPanel,schedule} from './faculty.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { action, box, group, note, node, disclose, codeBlock, status, printSheet } from './study-tools.js';
import { topic, traceCard } from './study-bank.js';
import { stageExercise } from './crew-practice.js';
import { transferCase } from './systems-lab.js';
import { evidenceReport } from './teaching-kit.js';
import { requires } from './mission-control.js';

// Compare the most recent attempt at the same task in each lecture.
// Never replace a difficult task with the results of an easier game.
export function misconceptionMap(records, findings) {
  const rows = Array.from({ length: 14 }, (_, i) => ({
    week: i + 1,
    attempts: 0,
    ratings: 0,
    confidence: 0,
    tasks: new Map(),
  }));
  for (const id of Object.keys(records).sort()) {
    const session = records[id];
    for (const [w, n, , , total] of session.pulses || [])
      if (n >= 3) {
        const row = rows[w - 1];
        row.ratings += n;
        row.confidence += total;
      }
    const last = new Map();
    for (const x of findings(session)) {
      if (x.n < 3) continue;
      rows[x.week - 1].attempts += x.n;
      last.set([x.week, x.game, x.stage, x.label].join('/'), x);
    }
    for (const [key, x] of last) {
      const tasks = rows[x.week - 1].tasks;
      const prior = tasks.get(key);
      const low = x.hits < 0.7 * x.n;
      tasks.set(key, {
        ...x,
        low,
        streak: low ? (prior?.streak || 0) + 1 : 0,
        rechecked: !low && !!prior?.low,
      });
    }
  }
  return rows.map(({ tasks, ...r }) => {
    const observations = [...tasks.values()].sort(
      (a, b) => b.streak - a.streak || a.hits / a.n - b.hits / b.n,
    );
    const focus = observations[0];
    const state = !focus
      ? 'Awaiting evidence'
      : focus.streak >= 2
        ? 'Repeated difficulty'
        : focus.low
          ? 'Revisit'
          : observations.some((t) => t.rechecked)
            ? 'Rechecked'
            : 'Extend';
    const base = requires[r.week - 1];
    const change = focus?.low
      ? (focus.hits * 2 < focus.n
          ? 'Start with a two-minute prediction on ' + topic(base) + '. '
          : 'Pair up and trace one example before the next poll. ') + focus.advice
      : focus
        ? 'Change the inputs and ask for a new prediction before running the code.'
        : 'Collect a prediction before explaining the topic.';
    return { ...r, observations, focus, change, state };
  });
}

const scope =
  'At least three replies per check. Participation counts task responses, including repeats. Help may have been used. Confidence is a self-rating out of five. These are practice results. A unanimous small group can reveal an individual answer.';
function description(r) {
  return 'Week ' + r.week + ' · ' + topic(r.week) + ' · ' + r.state;
}
const signal = (t) =>
  t.label +
  ' · ' +
  t.hits +
  '/' +
  t.n +
  ' met the target' +
  (t.streak > 1 ? ' · below 70% in ' + t.streak + ' successive sessions with this task' : '');
const participation = (r) =>
  r.attempts +
  ' task responses · ' +
  (r.ratings
    ? 'confidence ' + (r.confidence / r.ratings).toFixed(1) + '/5 from ' + r.ratings + ' ratings'
    : 'no eligible confidence poll');
export function evaluation(data, rows, recall, comparisons=[]) {
  const matched = evidenceReport(data.records);
  return [
    'ENGG1001 · teaching evaluation · private',
    scope,
    'A flag is a reason to check a misconception with the class. The map uses the last result per task. Different groups may answer each time. The figures do not establish a teaching effect or predict grades.',
    ...(comparisons.length?['Teaching approaches',comparisonScope,...comparisons]:[]),
    ...rows.map((r) => {
      const stages = recall[r.week - 1].stages;
      return [
        description(r),
        participation(r),
        ...r.observations.map(signal),
        'Concept checks · ' +
          stages
            .map(
              ({ votes, correct }, i) =>
                ['initial', 'follow-up', '7+ days'][i] + ' ' + (votes >= 3 ? correct + '/' + votes : '—'),
            )
            .join(' · '),
        ...matched
          .filter((m) => m.week === r.week)
          .map(
            (m) =>
              'Matched volunteers · ' +
              m.n +
              ' responses · first ' +
              m.first +
              ' · after ' +
              m.second +
              (m.later == null ? '' : ' · 7+ days ' + m.later),
          ),
        'Next lecture · ' + r.change,
      ].join('\n');
    }),
  ].join('\n\n');
}
export function worksheetItems(rows) {
  return rows
    .filter((r) => r.focus?.low)
    .sort((a, b) => b.focus.streak - a.focus.streak || a.focus.hits / a.focus.n - b.focus.hits / b.focus.n)
    .slice(0, 4)
    .map((r) => {
      const { week: w, focus: f } = r;
      const check = f.game ? stageExercise(f.game, f.stage, w) : traceCard(w, 11);
      const fresh = transferCase(w, 3 * w + r.observations.length);
      return { week: w, check, fresh, why: check.why || check.steps?.map((s) => s[1]).join(' ') || f.advice };
    });
}
export function worksheet(items, key = false) {
  return [
    'ENGG1001 · ' + (key ? 'Tutor guide' : 'Tutorial practice'),
    schedule(items,key),
    'Use paper first. Work through each problem before checking it in Python.',
    ...items.map(({ week, check, fresh, why }, i) =>
      [
        'Task ' + (i + 1) + ' · ' + topic(week),
        'Predict the output and underline the operation that decides it.',
        check.code,
        ...(key
          ? ['Expected output · ' + check.answer, why]
          : ['Prediction and working\n\n_________________________']),
        'Now apply the idea in a different setting. ' + fresh.name + ' · ' + fresh.prompt,
        ...(key
          ? ['Answer · ' + fresh.answer, fresh.why]
          : ['Working and conclusion\n\n_________________________']),
      ].join('\n\n'),
    ),
  ].join('\n\n');
}

const save = (name, body) =>
  downloadFile(new File([body], 'ENGG1001-' + name + '.txt', { type: 'text/plain' }));
export function teachingReview(data, findings, recall, plan, changeMethod) {
  const comparisons=compareLessons(data.records,findings);
  const rows = misconceptionMap(data.records, findings),
    items = worksheetItems(rows);
  const reports = disclose(
    'Semester misconception map · next lecture',
    note(scope),
    note(
      'Check the reason with the class. A task below 70% is flagged until its next eligible result meets the threshold. The first recommendation prioritises repeated difficulty, then the lowest result.',
    ),
    action('downloadEvaluation', 'Download teaching evaluation', () =>
      save('teaching-evaluation', evaluation(data, rows, recall, comparisons)),
    ),
  );
  reports.append(labelPanel(data.records,comparisons,changeMethod));
  if (items.length) {
    const msg = status('worksheetNotice');
    const buttons = group();
    for (const key of [false, true]) {
      const title = key ? 'tutor guide' : 'student worksheet';
      const id = key ? 'Guide' : 'Sheet';
      const sheet = worksheet(items, key);
      buttons.append(
        action('saveAdaptive' + id, 'Save ' + title, () => save(key ? 'tutor-key' : 'tutorial', sheet)),
        action('printAdaptive' + id, 'Print ' + title, () => {
          const page = node('article');
          const [heading, ...rest] = sheet.split('\n\n');
          page.append(node('h1', heading), ...rest.map((t) => node('pre', t)));
          msg.textContent = printSheet(page) ? '' : 'Allow pop-ups or save the text file.';
        }),
      );
    }
    reports.append(
      box(
        node('strong', 'Targeted tutorial · up to four priority topics'),
        note(
          'Weeks ' +
            items.map((x) => x.week).join(', ') +
            '. The student sheet omits answers and class results.',
        ),
        disclose('Preview the 50-minute tutorial',codeBlock(schedule(items,true))),
        buttons,
        msg,
      ),
    );
  } else reports.append(note('A worksheet becomes available when a completed check is below 70%.'));
  const map = node('div', '', 'rover-grid');
  for (const r of rows) {
    const card = box(node('strong', description(r)), note(participation(r)), note(r.change));
    if (r.focus) {
      const bar = node('meter');
      bar.min = 0;
      bar.max = r.focus.n;
      bar.value = r.focus.hits;
      bar.setAttribute('aria-label', signal(r.focus));
      card.append(bar, note(signal(r.focus)));
      if (r.observations.length > 1)
        card.append(disclose('Other checks', ...r.observations.slice(1).map((t) => note(signal(t)))));
      if (r.focus.low) card.append(action('planRepair' + r.week, 'Plan this follow-up', () => plan(r.focus)));
    }
    map.append(card);
  }
  reports.append(map);
  return reports;
}
