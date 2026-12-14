import { animation } from './voyage-art.js';
import { crews, team, fragments, lotNames, conditions, design, hearing, second } from './contests.js';
import { node, group, box, field, note, codeBlock, action } from './study-tools.js';

// Replay the actual six power settings locally. Only the best accepted
// design is exposed to the display, and only after the lecturer closes.
function replay(e, values) {
  const { demand } = design(e, -1),
    meteor = e.kind === 'defence';
  const caption =
    (meteor ? 'Shield power' : 'Water delivered') +
    ' against demand · ' +
    values.map((v, i) => Math.min(v, demand[i]) + '/' + demand[i]).join(' · ');
  return animation(
    caption,
    ({ circle, rect, text, line }, time) => {
      for (let i = 0; i < 70; i++) rect((i * 137) % 680, (i * i * 11) % 157, i % 4 ? 1 : 2, 2, 2);
      rect(0, 174, 680, 28, 1);
      text(meteor ? 'METEOR FRONT' : 'PUMP NETWORK', 15, 24, 3);
      demand.forEach((n, i) => {
        const x = 60 + 112 * i,
          filled = Math.min(n, values[i]),
          ok = filled === n,
          colour = ok ? 5 : 4;
        const t = Math.max(0, Math.min(1, (time - 0.06 * i) / 0.69));
        if (meteor) {
          circle(x, 169, 28, 2);
          rect(x - 28, 168, 56, 6, 7);
          rect(x - 8, 154, 16, 20, 1);
          for (let j = 0; j < 19; j++) {
            const a = (Math.PI * j) / 18;
            if (j / 18 <= filled / n && filled > 0)
              circle(x + 40 * Math.cos(a), 165 - 40 * Math.sin(a), 3, colour);
          }
          const f = Math.min(1, t / 0.84);
          const y = 28 + (ok ? 90 : 110) * f * f;
          if (f < 1) {
            line(x - 38 * (1 - f) - 12, y - 23, x - 38 * (1 - f), y, 4, 4);
            circle(x - 38 * (1 - f), y, n + 2, 6);
          } else
            for (let j = 0; j < 8; j++) {
              const z = (t - 0.84) / 0.16;
              circle(x + 30 * Math.cos(j * 2.4) * z, y - ((j % 3) + 1) * 11 * z + 15 * z * z, 3 - z, colour);
            }
          if (t >= 0.84) text(ok ? 'SAFE' : 'GAP', x - 17, 92, colour);
        } else {
          if (i < 5) line(x, 161, x + 112, 161, 2, 5);
          rect(x - 24, 55, 48, 119, 7);
          rect(x - 20, 59, 40, 110, 1);
          const h = 13 * filled * t;
          rect(x - 20, 169 - h, 40, h, 5);
          line(x - 28, 169 - 13 * n, x + 28, 169 - 13 * n, 3, 2);
        }
        text(filled + ' / ' + n, x - 21, 219, colour);
      });
    },
    4,
  ).panel;
}
export function arena(panel, e) {
  const weather = conditions(e);
  panel.append(
    node('strong', 'W' + e.week + ' quest · Restore the ' + weather.goal + ' · ' + weather.name),
    note(
      'Cooperative goal · ' +
        e.goal +
        ' contributors to unlock the weekly supply drop. Crew scores use the mean entry. Discuss before submitting.',
    ),
  );
  if (e.kind === 'court') {
    const q = hearing(e);
    panel.append(
      node(
        'p',
        'A list is safe only if all readings are below ' +
          q.threshold +
          '. Which implementation is correct AND stops inspecting as soon as it can? Count inspected values.',
      ),
    );
    q.choices.forEach((code, i) => panel.append(codeBlock('ABC'[i] + ' · ' + code)));
    if (!e.stage)
      panel.append(
        note(
          'Build a defence. Pick a candidate and an input that highlights its behaviour. The most popular argument in each crew goes to the jury.',
        ),
      );
    else {
      e.arguments.forEach(([candidate, i], crew) => {
        if (i != null)
          panel.append(
            node('strong', crews[crew] + ' backs ' + 'ABC'[candidate] + ' on ' + JSON.stringify(q.witnesses[i])),
            note('Result / inspections · ' + q.results[i].map((v, j) => 'ABC'[j] + ' ' + v).join(' · ')),
          );
      });
      if (e.closed)
        panel.append(
          node('p', q.reason),
          note('Final votes · ' + e.verdict.map((n, i) => 'ABC'[i] + ' ' + n).join(' · ')),
        );
    }
  } else if (second(e)) {
    panel.append(
      node(
        'p',
        'Bid for the Python helpers to calibrate a sensor array. Each bidder gets 30 credits. The highest whole average bid buys each helper. Ties rotate by lot. Zero bids leave a helper unsold.',
      ),
      codeBlock(fragments.join('\n')),
    );
  } else {
    const task = design(e, -2);
    if (e.owners)
      panel.append(
        note(
          e.owners
            .map((c, i) => lotNames[i] + ' → ' + (crews[c] || 'unsold') + ' (' + e.prices[i] + ')')
            .join(' · '),
        ),
      );
    panel.append(node('p', task.goal), codeBlock(task.prefix.trim()));
    if (e.best && task.demand) panel.append(replay(e, e.best.values));
    if (e.closed) panel.append(note(task.reason), codeBlock(task.solution));
  }
  if (e.closed) {
    panel.append(
      node(
        'strong',
        e.participants >= e.goal
          ? 'Supply drop unlocked!'
          : 'Quest finished · ' + e.participants + ' of ' + e.goal + ' contributors',
      ),
    );
    if (e.best) panel.append(note('Leading design · ' + crews[e.best.crew] + ' · ' + e.best.values.join(' / ')));
    for (const row of e.table)
      panel.append(node('strong', crews[row.crew] + ' · ' + row.score + ' points · ' + row.count + ' entries'));
  }
}
export function enter({ e, id, entry, area, output, run, stop, submit, contribute }) {
  const crew = team(id);
  entry.append(node('strong', 'Your crew · ' + crews[crew]));
  if (e.kind === 'court') {
    let candidate = -1,
      test = -1;
    const cases = hearing(e).witnesses;
    entry.append(
      field(
        'courtChoice',
        e.stage ? 'Jury vote' : 'Defend a solution',
        [
          [-1, 'Choose…'],
          [0, 'A'],
          [1, 'B'],
          [2, 'C'],
        ],
        -1,
        (v) => (candidate = +v),
      ),
    );
    if (!e.stage)
      entry.append(
        field(
          'courtTest',
          'Evidence',
          [[-1, 'Choose a test…'], ...cases.map((x, i) => [i, JSON.stringify(x)])],
          -1,
          (v) => (test = +v),
        ),
      );
    submit.onclick = () =>
      candidate < 0 || (!e.stage && test < 0)
        ? (output.textContent = 'Complete your case.')
        : contribute({ values: e.stage ? [candidate] : [candidate, test] });
  } else if (second(e)) {
    const bids = [0, 0, 0],
      balance = note('30 credits left');
    const controls = group(
      ...lotNames.map((name, i) =>
        field(
          'bid' + i,
          name,
          Array.from({ length: 31 }, (_, n) => [n, String(n)]),
          0,
          (v) => {
            bids[i] = +v;
            const left = 30 - bids.reduce((x, y) => x + y);
            balance.textContent = left + ' credits left';
            submit.disabled = left < 0;
          },
        ),
      ),
    );
    entry.append(controls, balance);
    submit.textContent = 'Seal bids';
    submit.onclick = () => contribute({ values: [...bids] });
  } else {
    const task = design(e, crew);
    const preview = node('div');
    const cell = area('campaignPython', 'Your Python design');
    cell.value = task.starter;
    let values;
    cell.oninput = () => {
      stop();
      preview.replaceChildren();
      values = null;
      submit.disabled = true;
      output.textContent = '';
    };
    submit.disabled = true;
    entry.append(
      note('Return a list called samples. The setup below runs before your code.'),
      codeBlock(task.prefix),
      cell,
      group(
        action('runCampaign', 'Test in Python', async () => {
          const code = cell.value;
          const out = await run(task.prefix + code, output);
          if (!out || code !== cell.value) return;
          const score = task.score(out.samples);
          if (score === null) {
            output.textContent = 'Check the number of entries, integers and bounds.';
            return;
          }
          values = out.samples;
          if (task.demand) preview.replaceChildren(replay(e, values));
          submit.disabled = false;
          output.textContent =
            'Ready · ' +
            values.join(', ') +
            (e.kind === 'mystery' ? ' · diagnosis sealed until reveal' : ' · ' + score + ' points');
        }),
        action('haltContest', 'Stop', stop),
      ),
    );
    entry.append(preview);
    submit.onclick = () => values && contribute({ values });
  }
}
