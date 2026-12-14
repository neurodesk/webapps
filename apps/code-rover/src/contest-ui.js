import { crews, team, fragments, lotNames, conditions, design, hearing, second } from './contests.js';
import { node, group, box, field, note, codeBlock, action } from './study-tools.js';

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
    const cell = area('campaignPython', 'Your Python design');
    cell.value = task.starter;
    let values;
    cell.oninput = () => {
      stop();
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
          submit.disabled = false;
          output.textContent =
            'Ready · ' +
            values.join(', ') +
            (e.kind === 'mystery' ? ' · diagnosis sealed until reveal' : ' · ' + score + ' points');
        }),
        action('haltContest', 'Stop', stop),
      ),
    );
    submit.onclick = () => values && contribute({ values });
  }
}
