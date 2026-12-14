import { action, box, codeBlock, disclose, group, node, note, status, $ } from './study-tools.js';
import { explain, names } from './recall.js';
import { diagnostic } from './voyage-data.js';
import { topic, traceCard, writing } from './study-bank.js';

export const lane = (me, wrong) => (me.passed ? 'stretch' : me.runs || wrong ? 'guided' : 'core');
export const marks = (mask) => [1, 2, 4].filter((bit) => mask & bit).length;
export function transferState(data, w) {
  const [python = 0, paper = 0, mask = 0, version = 0] = data['flight-' + w]?.transfer || [];
  const paired = python > 0 && paper >= python;
  const text = !python
    ? 'Run the Python example first'
    : !paired
    ? 'Ready for a paper check'
    : mask === 7
    ? 'All three criteria ticked'
    : mask === 6
    ? 'Revisit Python syntax'
    : mask & 1
    ? 'Review the reasoning steps'
    : 'Review reasoning and syntax';
  return { python, paper, mask, version, paired, text, needsWork: paired && mask !== 7 };
}
export function saveTransfer(player, w, mask, version = 3, time = Date.now()) {
  const data = (player.data['flight-' + w] ??= {});
  const prev = data.transfer || [0, 0, 0, 0];
  data.transfer = mask == null ? [time, ...prev.slice(1)] : [prev[0], time, mask, version];
  player.save();
}
export function transfer(panel, { player, week, open }) {
  const list = node('div', '', 'rover-stack');
  const intro = box(
    node('strong', 'Can I do it without Python?', 'rover-title'),
    note(
      'Compare a passing example with your next paper self-check. Two logic marks and one syntax mark. One passing input is evidence for that example only. This is unofficial practice.',
    ),
    action('transferStart', 'Open Python to paper · Week ' + week, () => open('paper', week)),
  );
  function attempt(w) {
    const q = writing(w, 13),
      body = box(
        node('strong', 'Week ' + w + ' · New numbers, no editor'),
        node('p', q.prompt),
        note('Write your answer before revealing the guide. Mark the reasoning even if your syntax differs.'),
      );
    const reveal = action('transferReveal', 'I have written my answer', () => {
      reveal.remove();
      body.append(codeBlock(q.code));
      const items = q.marks.map((text, i) => {
        const label = node('label'),
          input = node('input');
        input.type = 'checkbox';
        input.id = 'paperCriterion' + i;
        label.append(input, node('span', (i ? ' Logic · ' : ' Syntax · ') + text));
        body.append(label);
        return input;
      });
      body.append(
        action('transferSave', 'Record self-check', () => {
          saveTransfer(
            player,
            w,
            items.reduce((m, x, i) => m + (x.checked ? 1 << i : 0), 0),
            13,
          );
          show();
          $('transfer' + w).focus();
        }),
      );
    });
    body.append(reveal, action('transferCancel', 'Back to record', show));
    panel.replaceChildren(body);
    reveal.focus();
  }
  function show() {
    const rows = names
      .map(([w, label]) => ({ w, label, ...transferState(player.data, w) }))
      .sort((a, b) => Number(b.needsWork) - Number(a.needsWork) || Number(!!b.python) - Number(!!a.python));
    list.replaceChildren();
    for (const r of rows) {
      const evidence =
        (r.python ? 'Python example passed' : 'Python unchecked') +
        ' · ' +
        (r.paper
          ? (r.version === 13 ? 'Alternate paper' : 'Same prompt') +
            ' ' +
            marks(r.mask) +
            '/3' +
            (!r.paired ? ' · predates the latest pass or unpaired' : '')
          : 'Paper not recorded');
      const button = action('transfer' + r.w, r.python ? 'Write an alternate paper task' : 'Start in Python', () =>
        r.python ? attempt(r.w) : open('paper', r.w),
      );
      const entry = box(
        node('strong', r.label),
        note(evidence),
        node('span', r.text),
        group(
          button,
          action('reviewTransfer' + r.w, 'Review this topic', () => open('book', r.w)),
        ),
      );
      if (r.paired && r.mask !== 7)
        entry.append(
          note(
            'Check again · ' +
              writing(r.w, r.version)
                .marks.filter((_, i) => !(r.mask & (1 << i)))
                .join(' · '),
          ),
        );
      list.append(entry);
    }
    panel.replaceChildren(
      intro,
      node(
        'strong',
        rows.filter((r) => r.needsWork).length +
          ' topics to revisit · ' +
          rows.filter((r) => r.paired).length +
          ' paired self-checks',
      ),
      list,
    );
  }
  show();
}
export function recapTasks(data, w) {
  const flags = data['flight-' + w]?.lastClass?.[1] || 0;
  const struggled = !!(flags & 3),
    needs = transferState(data, w).needsWork;
  return [
    [
      flags & 1 ? 'examples' : 'book',
      flags & 1 ? 'Revisit a missed prediction' : 'Predict and trace a fresh example',
    ],
    [
      flags & 2 ? 'mission' : struggled ? 'daily' : 'datasets',
      flags & 2
        ? 'Repair your coding attempt'
        : struggled
        ? 'Try another prediction'
        : 'Apply the skill to measurements',
    ],
    [needs ? 'transfer' : 'paper', needs ? 'Retry the missed paper criteria' : 'Write the solution without Run'],
  ];
}
export function recap(panel, { player, week, open, mission }) {
  const row = player.data['flight-' + week]?.lastClass;
  panel.append(
    node('strong', 'Your three next steps · Week ' + week, 'rover-title'),
    note(
      row
        ? 'Last rally on this device · ' +
            new Date(row[0]).toLocaleDateString() +
            ' · ' +
            (row[1] & 1 ? 'Revisit your vote. ' : '') +
            (row[1] & 2 ? 'A run needed repair. ' : '') +
            (row[1] & 4 ? 'You passed the coding checks.' : '')
        : 'No recorded coding rally this week. Try this independent review.',
    ),
    ...recapTasks(player.data, week).map(([id, label], i) =>
      action('recapTask' + i, i + 1 + ' · ' + label, () => (id === 'mission' ? mission(week) : open(id, week))),
    ),
  );
}
export function latestWeek(data) {
  return names
    .map(([w]) => [w, data['flight-' + w]?.lastClass?.[0] || 0])
    .filter(([, t]) => t)
    .sort((a, b) => b[1] - a[1])[0]?.[0];
}
export function liveSupport(player, open) {
  const root = node('div', '', 'rover-stack');
  root.id = 'livePathway';
  $('studentActions').after(root);
  let previous, last, saved, preference, round, current;
  function move(inMission) {
    const target = $(inMission ? 'liveStrip' : 'studentActions');
    if (root.previousElementSibling !== target) target.after(root);
  }
  function clear() {
    previous = last = saved = preference = round = current = undefined;
    root.replaceChildren();
    root.hidden = true;
  }
  function update(s, task) {
    current = s;
    const me = s.me,
      w = s.week;
    root.hidden =
      !me ||
      s.hold ||
      !w ||
      s.custom ||
      s.campaign ||
      s.voyage ||
      s.colony ||
      !['code', 'results'].includes(s.phase) ||
      !!(s.segment && s.segment.part !== 'off');
    if (root.hidden) return;
    if (s.round !== round) {
      round = s.round;
      preference = null;
      previous = null;
      saved = 0;
    }
    const wrong = me.choice != null && me.choice !== s.answer;
    if (me.runs || me.voted) {
      const flags = (saved || 0) | (wrong ? 1 : 0) | (me.runs && !me.passed ? 2 : 0) | (me.passed ? 4 : 0);
      const stamp = s.round + '/' + flags;
      if (stamp !== last) {
        last = stamp;
        saved = flags;
        (player.data['flight-' + w] ??= {}).lastClass = [Date.now(), flags];
        player.save();
      }
    }
    const mode = preference || lane(me, wrong);
    const signature = [s.round, s.phase, mode, preference, me.passed].join('/');
    if (signature === previous) return;
    previous = signature;
    const controls = group();
    const change = (next) => {
      preference = next;
      update(current, task);
      $('lane' + (next || 'auto')).focus();
    };
    for (const [key, title] of [
      ['auto', 'Adapt to my attempts'],
      ['guided', 'Guide'],
      ['core', 'Core'],
      ['stretch', 'Stretch'],
    ]) {
      const b = action('lane' + key, title, () => change(key === 'auto' ? null : key));
      b.setAttribute('aria-pressed', String(key === (preference || 'auto')));
      controls.append(b);
    }
    const body = box(
      node(
        'strong',
        { guided: 'Guided repair', core: 'Core challenge', stretch: 'Stretch challenge' }[mode] +
          ' · Private practice',
      ),
      note('The same mission and points apply to everyone.'),
      controls,
    );
    const q = traceCard(w, 9);
    const catchup = disclose(
      'Catch up in 60 seconds',
      note('0–20 s · ' + explain(w, 'concrete')),
      codeBlock(q.code),
      note('20–40 s · Predict the last line.'),
      disclose(
        '40–60 s · Check and rejoin',
        note('Output · ' + q.answer),
        note(q.steps.at(-2)[1]),
        action('rejoinChallenge', 'Return to the challenge', () => {
          catchup.open = false;
          catchup.querySelector('summary').focus();
        }),
      ),
    );
    if (mode === 'guided')
      body.append(
        note(task?.hints?.[0] || explain(w, 'rule')),
        disclose('One step at a time', ...q.steps.map(([line, why]) => box(codeBlock(line), note(why)))),
      );
    else if (mode === 'stretch') {
      const item = traceCard(w, 16),
        answer = node('input'),
        out = status('stretchResult');
      answer.setAttribute('aria-label', 'Stretch prediction');
      answer.placeholder = 'Predict exact printed output';
      body.append(
        note('Test a new input. Predict before running.'),
        codeBlock(item.code),
        answer,
        action('checkStretch', 'Check my prediction', () => {
          out.textContent =
            answer.value.trim() === item.answer
              ? 'Correct. ' + explain(w, 'check')
              : 'Trace again. ' + item.steps.at(-2)[1];
        }),
        out,
      );
    } else body.append(note(task?.goal || explain(w, 'check')));
    body.append(catchup);
    if (s.phase === 'results') body.append(action('liveRecap', 'My three practice tasks', () => open('recap', w)));
    root.replaceChildren(body);
  }
  clear();
  return { clear, update, move };
}
