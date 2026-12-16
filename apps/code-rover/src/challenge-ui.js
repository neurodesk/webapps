import { duel, stormTask } from './class-challenges.js';
import { crewNames, crewIndex } from './fleet.js';
import { box, group, action, field, node, note, codeBlock, disclose } from './study-tools.js';
import { animation } from './voyage-art.js';

export function transferBoard([w, n, first, second, both]) {
  const root = box(node('strong', 'Week ' + w + ' · ' + n + ' matched responses'));
  for (const [label, v] of [
    ['Familiar task', first],
    ['New application', second],
    ['Both correct', both],
  ]) {
    const bar = node('meter');
    bar.max = n;
    bar.value = v;
    bar.setAttribute('aria-label', label);
    root.append(group(note(label), bar, node('strong', v + ' / ' + n)));
  }
  root.append(
    note(
      'Same seats, two different tasks. Task difficulty can affect the results. This comparison cannot establish a teaching effect.',
    ),
  );
  return root;
}

export function stormBoard(shields) {
  const left = 1400 - shields.reduce((a, b) => a + b, 0);
  const description = left
    ? 'Dust storm · ' + left + ' of 1,400 strength remaining'
    : '🏆 The colony is clear. All 14 shields are online!';
  return animation(
    description,
    ({ rect, circle, line, text }, t) => {
      for (let i = 0; i < 75; i++) circle((i * 41) % 680, (i * 61) % 180, 1, 2);
      circle(560, 53, 30, 4);
      for (let x = 0; x < 680; x += 3) rect(x, 148 + 18 * Math.cos(x / 54), 3, 110, 1);
      for (let i = 0; i < 16; i++) {
        const x = 132 + Math.sin(i / 3 + t * 7) * 30,
          y = 154 - i * 8;
        const width = 12 + 4 * i;
        if (left) line(x - width, y, x + width, y + 4, i % 2 ? 4 : 6, 6);
      }
      for (let i = 0; i < 9; i++) {
        const x = 290 + i * 36;
        const y = 140 - ((i * 23) % 45);
        rect(x, y, 30, 170 - y, 7);
        for (let j = y + 6; j < 161; j += 10) rect(x + 4, j, 22, 3, 3);
      }
      for (let i = 0; i < 14; i++) {
        const h = shields[i];
        const x = 17 + i * 46;
        rect(x, 183, 41, 30, 0);
        rect(x, 213 - 0.3 * h, 41, 0.3 * h, h === 100 ? 5 : 7);
        text(String(i + 1), x + 11, 204, h === 100 ? 0 : 3, 15);
        if (h)
          circle(
            436 - 175 * Math.cos((i * Math.PI) / 13),
            164 - 108 * Math.sin((i * Math.PI) / 13),
            5 + h * 0.05,
            5,
          );
      }
      text(left ? 'HOLD THE LINE' : 'CLEAR SKIES', 318, 41, 3, 24);
      text(String(left) + ' / 1400', 327, 68, 2, 18);
    },
    4,
  ).panel;
}

export function challengeBoard(e) {
  const root = box();
  if (e.kind === 'tempest') {
    const q = stormTask(e);
    root.append(
      stormBoard(e.shields),
      node('strong', 'Week ' + e.week + ' shield · ' + e.shields[e.week - 1] + '% best'),
      note(
        'Aim for ' +
          e.target +
          ' different solvers (55% of starting attendance, rounded up). Closing saves the best percentage for this week.',
      ),
      node('strong', q.goal),
      codeBlock(q.prefix),
    );
    if (e.closed) root.append(disclose('One solution', codeBlock(q.solution)));
  } else if (e.kind === 'duel') {
    const q = duel(e.rule,e.limit,e.edit);
    root.append(
      node('strong', q.brief),
      note(e.closed?(e.distinct>=q.target?'Class wins! ':'Lecturer holds the lead. ')+e.distinct+' distinct counterexamples · target '+q.target:'Class goal · find '+q.target+' different failing input'+(q.target===1?'':'s')+' together.'),
      codeBlock(q.code),
      note(
        'Coordinate with classmates and try different integers from 0 to 60. Submit one failing input and its correct result. The smallest reported example is highlighted.',
      ),
    );
    if (e.closed) {
      root.append(
        node(
          'strong',
          e.tied
            ? 'Smallest reported input ' +
                e.best +
                ' · ' +
                e.tied +
                ' found this example · ' +
                e.podium.join(', ') +
                (e.tied > 5 ? ' and others' : '')
            : 'No valid entries.',
        ),
        note(
          'Smallest possible input ' +
            q.minimum +
            ' · Expected ' +
            q.correct(q.minimum) +
            ' · Lecturer returned ' +
            q.wrong(q.minimum) +
            '. ' +
            q.why,
        ),
      );
    }
  } else {
    const explain = e.kind === 'reasons';
    root.append(
      node(
        'strong',
        explain
          ? 'Predict the output, then defend your reasoning.'
          : e.stage
          ? 'Apply the idea in a new setting'
          : 'Start with the familiar example',
      ),
    );
    if (explain)
      root.append(
        note(
          'A correct explanation earns two crew points. The output earns one. Larger crews can earn more. Totals at reveal may identify individual scores in small groups.',
        ),
      );
    for (const card of [e.initial, e.card].filter(Boolean)) {
      root.append(codeBlock(card.code), ...card.options.map((option, i) => note('ABC'[i] + ' · ' + option)));
      if (e.closed)
        root.append(
          node(
            'strong',
            (explain ? 'Output ' + card.answer + ' · ' : '') + 'Answer ' + 'ABC'[card.key] + ' · ' + card.why,
          ),
        );
    }
    if (e.scores)
      root.append(
        node('strong', 'Crew points · ' + crewNames.map((name, i) => name + ' ' + e.scores[i]).join(' / ')),
      );
  }
  return root;
}
function input(id, title) {
  const el = node('input');
  el.id = id;
  el.placeholder = title;
  el.autocomplete = 'off';
  el.setAttribute('aria-label', title);
  el.maxLength = 100;
  return el;
}
export function enterChallenge({ e, me, entry, area, output, run, stop, submit, contribute }) {
  if (e.kind === 'tempest') {
    const q = stormTask(e);
    const draft = area('campaignPython', 'Python to clear the storm');
    draft.value = q.prefix + q.starter;
    let values;
    const invalidate = () => {
      values = null;
      submit.disabled = true;
    };
    draft.oninput = invalidate;
    invalidate();
    entry.append(
      draft,
      group(
        action('testStorm', 'Test shield', async () => {
          const source = draft.value;
          invalidate();
          const res = await run(source, output);
          if (!res || draft.value !== source) return;
          if (!q.accepts(res.samples)) {
            output.textContent = 'Check all six values in samples. ' + q.goal;
            return;
          }
          values = res.samples;
          output.textContent = 'Shield ready · ' + values.join(', ') + '. Only these six numbers will be sent.';
          submit.disabled = false;
        }),
        action('stopStorm', 'Stop', stop),
      ),
    );
    submit.textContent = 'Power the shield';
    submit.onclick = () => values && contribute({ values });
  } else if (e.kind === 'duel') {
    const x = input('duelInput', 'Test input x'),
      y = input('duelAnswer', 'Correct result');
    const q = duel(e.rule,e.limit,e.edit);
    const read = () => (/^\d{1,2}$/.test(x.value.trim()) && Number(x.value) <= 60 ? Number(x.value) : null);
    entry.append(
      group(
        x,
        y,
        action('tryLecturer', 'Run lecturer code', () => {
          if (read() == null) {
            output.textContent = 'Choose a whole number from 0 to 60.';
            return;
          }
          run(q.code + '\nprint(lecturer(' + read() + '))', output);
        }),
      ),
    );
    submit.textContent = 'Lock counterexample';
    submit.onclick = () => {
      if (read() == null || !y.value.trim() || !q.accepts(read(), Number(y.value))) {
        output.textContent = 'Check the expected result and find a case where the lecturer disagrees.';
        return;
      }
      contribute({ x: read(), y: Number(y.value) });
    };
  } else {
    const answer = input('defendOutput', 'What will Python print?');
    const reasons = e.kind === 'reasons';
    if (reasons) entry.append(note('Your challenge crew · ' + crewNames[crewIndex(me.id)]), answer);
    entry.append(
      field(
        'classPick',
        reasons ? 'Which explanation fits?' : 'What will Python print?',
        [['', 'Select an option'], ...e.card.options.map((v, i) => [i, 'ABC'[i]])],
        '',
        () => {},
      ),
    );
    submit.textContent = reasons ? 'Submit explanation' : 'Lock prediction';
    submit.onclick = () => {
      const option = entry.querySelector('#classPick').value;
      if (!option || (reasons && !answer.value.trim())) {
        output.textContent = 'Complete each field before submitting.';
        return;
      }
      contribute({ pick: +option, ...(reasons ? { answer: answer.value.trim() } : {}) });
    };
  }
}
