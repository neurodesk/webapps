import {lectureReview} from './lecture-run.js';
import {classMaterials} from './lesson-pack.js';
import { topic, traceCard } from './study-bank.js';
import { stageExercise } from './crew-practice.js';
import { action, group, box, codeBlock, disclose, node, note, status } from './study-tools.js';

// Keep the latest released result for each task in the newest class with evidence.
// Repeating a task supersedes its earlier check, never a different task.
export function weekSignals(records, extract) {
  const weeks = Array(14).fill(null);
  for (const record of records) {
    const checks = new Map();
    for (const r of extract(record)) {
      if (
        !Number.isInteger(r.week) ||
        r.week < 1 ||
        r.week > 14 ||
        r.n < 3 ||
        !Number.isInteger(r.n) ||
        !Number.isInteger(r.hits) ||
        r.hits < 0 ||
        r.hits > r.n
      )
        continue;
      checks.set([r.week, r.game, r.stage, r.label].join('/'), r);
    }
    for (const r of [...checks.values()].sort((a, b) => b.hits / b.n - a.hits / a.n)) weeks[r.week - 1] = r;
  }
  return weeks;
}
export function pacing(s) {
  if (s.hold) return 'Paused. Resume when the class is ready.';
  if (s.slowLinks >= 3 || s.readiness?.failed >= 3)
    return 'Switch to paper or help students reconnect before continuing.';
  const e = s.campaign;
  if (e?.kind === 'compare')
    return 'Optional comparison. Allow thinking time without a participation target.';
  if (e?.closed) return 'Check the released results and discuss one changed input.';
  if (e?.kind === 'demo')
    return 'Walk through one line and ask for a prediction before publishing the next edit.';
  const n = e
    ? e.entries
    : ['check', 'retry', 'exit', 'opinion'].includes(s.segment?.part)
      ? s.responses?.n
      : ['vote', 'revote'].includes(s.phase)
        ? s.voted
        : null;
  if (!Number.isInteger(n) || s.online < 3) return 'Ask for a prediction before showing the worked example.';
  if (n * 2 < s.online) return 'Give another minute. Ask students to explain the first step to a neighbour.';
  if (n * 5 < 4 * s.online) return 'Most have started. Invite a second approach before closing.';
  return 'Submissions cover at least 80% of current attendance. Check for raised hands before moving on.';
}
export function recovery(row, week) {
  if (row?.game) return stageExercise(row.game, row.stage, week);
  const q = traceCard(week, 4);
  return {
    ...q,
    why: q.steps.map((s) => s[1]).join(' '),
    follow: 'Change an input, predict the output and then run the cell.',
  };
}
const description = (r) =>
  r.label +
  ' · ' +
  r.hits +
  ' / ' +
  r.n +
  ' correct · ' +
  (r.hits * 2 < r.n
    ? 'Rebuild the rule'
    : 10 * r.hits < 7 * r.n
      ? 'Compare in pairs'
      : 'Try a transfer question');
export function debrief(rows) {
  const observed = rows.filter(Boolean);
  if (!observed.length) return ['No eligible completed checks yet.'];
  return observed
    .sort((a, b) => a.hits / a.n - b.hits / b.n)
    .flatMap((r) => [
      'Week ' + r.week + ' · ' + topic(r.week) + ' · ' + description(r),
      10 * r.hits < 7 * r.n ? 'Revisit · ' + r.advice : 'Next · ' + recovery(r, r.week).follow,
    ]);
}
export function adaptiveDesk(extract, prior, launch) {
  const pack=node('div'), quick=node('div'), pace = note(''),
    grid = node('div', '', 'rover-choices'),
    detail = node('div'),
    msg = status('adaptiveNotice');
  const panel = disclose(
    'Misconception map · 14 weeks',
    note(
      'Weakest completed task in the latest class with evidence for each week. Three replies minimum. A dash means no evidence. Use results to choose a discussion prompt.',
    ),
    grid,
    detail,
    msg,
  );
  const cells = Array.from({ length: 14 }, (_, i) => {
    const button = action('signalWeek' + (i + 1), '', () => {
      choice = i;
      show();
    });
    const meter = node('progress');
    meter.max = 100;
    meter.setAttribute('aria-hidden', 'true');
    grid.append(box(button, meter));
    return { button, meter };
  });
  let sig,
    priorRows,
    current,
    rows,
    choice,
    previousWeek,
    enabled,
    options = [], fast = [];
  function show() {
    for (const [i, { button }] of cells.entries()) button.setAttribute('aria-pressed', String(i === choice));
    const w = choice + 1,
      r = rows[choice],
      q = recovery(r, w);
    const choose = (id, label) =>
      action(id, label, () => {
        if (!mayLaunch(current) || !enabled) return;
        if (launch(id === 'recoverDemo' ? 'demo' : 'diagnose', w, q.code)) {
          enabled = false;
          for (const b of [...options,...fast]) b.disabled = true;
          msg.textContent = 'Opening Week ' + w + '. The planned next step stays in place.';
        }
      });
    options = [
      choose('recoverDemo', 'Teach this example'),
      choose('recoverCheck', 'Run a diagnostic instead'),
    ];
    detail.replaceChildren(
      node('strong', 'Week ' + w + ' · ' + topic(w)),
      node('p', r ? description(r) : 'No eligible check. Start with a diagnostic.'),
      note(r?.advice || 'Ask for a prediction before running this example.'),
      codeBlock(q.code),
      note('Lecturer key · ' + q.answer + ' · ' + q.why),
      note(q.follow),
      group(...options),
    );
    refresh();
  }
  const mayLaunch = (s) =>
    s.host &&
    !s.hold &&
    ['lobby', 'results'].includes(s.phase) &&
    (!s.campaign || s.campaign.closed) &&
    (!s.voyage || s.voyage.closed) &&
    (!s.colony || s.colony.closed) &&
    !['check', 'retry', 'opinion', 'exit'].includes(s.segment?.part);
  function refresh() {
    for (const b of [...options,...fast]) b.disabled = !enabled;
    msg.textContent = enabled
      ? 'Examples share only code. An alternative opens a new activity and keeps your place in the plan.'
      : 'Finish or reveal the current activity and resume before starting a recovery lesson.';
  }
  function update(s, w, busy) {
    current = s;
    pace.textContent = pacing(s);
    enabled = !busy && mayLaunch(s);
    if (previousWeek !== w) {
      previousWeek = w;
      choice = w - 1;
      sig = null;
    }
    const key = JSON.stringify([s.expires, s.term,s.patterns]);
    if (key !== sig) {
      if (!priorRows || priorRows.id !== s.expires)
        priorRows = {
          id: s.expires,
          rows: s.practiceRoom ? Array(14).fill(null) : weekSignals(prior(s.expires), extract),
        };
      const now = weekSignals([s.term || {}], extract);
      const review=lectureReview(s,extract(s.term||{}),(week,code)=>{
        if(!mayLaunch(current)||!enabled||!launch('demo',week,code))return;
        enabled=false;
        refresh();
      });
      pack.replaceChildren(review,classMaterials(now,recovery));
      const active=now[w-1];
      const demo=recovery(active,w);
      const alternate=traceCard(w,12);
      const example=action('quickExample','Launch worked demo',()=>send(demo.code));
      const another=action('quickVariation','Launch a variation',()=>send(alternate.code));
      function send(code){
        if(!mayLaunch(current)||!enabled||!launch('demo',w,code))return;
        enabled=false;
        refresh();
      }
      const paired=action('switchActivity',active&&active.hits*2>=active.n?'Try a debugging round':'Trace the values as a group',()=>{
        const kind=active&&active.hits*2>=active.n?'worldCup':'human';
        if(!mayLaunch(current)||!enabled||!launch(kind,w))return;
        enabled=false;
        refresh();
      });
      fast=[example,another,paired,...review.querySelectorAll('#patternDemo')];
      const rule=note(demo.why);
      const explain=action('quickExplain','Explain the rule',()=>{
        rule.hidden=!rule.hidden;
        explain.setAttribute('aria-expanded',String(!rule.hidden));
      });
      rule.id='quickRule';
      explain.setAttribute('aria-controls',rule.id);
      explain.setAttribute('aria-expanded','false');
      rule.hidden=true;
      quick.replaceChildren(node('strong',active?description(active):'Week '+w+' · no completed check with three replies yet'),
        group(explain,example,another,paired),rule,disclose('Private preview · only the code is shared',codeBlock(demo.code),note('Output · '+demo.answer),codeBlock(alternate.code),note('Output · '+alternate.answer)));
      rows = now.map((r, i) => r || priorRows.rows[i]);
      for (const [i, { button, meter }] of cells.entries()) {
        const r = rows[i];
        button.textContent = 'W' + (i + 1) + ' · ' + (r ? r.hits + '/' + r.n : '—');
        button.title = topic(i + 1);
        button.setAttribute(
          'aria-label',
          'Week ' + (i + 1) + ' · ' + topic(i + 1) + ' · ' + (r ? description(r) : 'No evidence'),
        );
        meter.hidden = !r;
        meter.value = r ? (100 * r.hits) / r.n : 0;
      }
      sig = key;
      show();
    } else refresh();
  }
  return {
    panel,pack,quick,
    pace,
    update,
    clear() {
      sig = priorRows = current = previousWeek = null;
    },
  };
}
