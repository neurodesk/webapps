import { activeTactic, football, rivals, playbook, pitchHelp } from './football.js';
import { stadium } from './arena-art.js';
import { groupFloor, trialLines } from './odyssey-live.js';
import { crews } from './mission-control.js';
import { action, box, codeBlock, field, group, node, note } from './study-tools.js';

export function comparisonInfo() {
  return note(
    'Voluntary, ungraded classroom practice. Participants receive one of two explanations by chance after the first answer. Your seat links both responses in the room. The lecturer sees live participation totals and saves only grouped results. Both groups need at least ' +
      groupFloor +
      ' matched replies. You can watch without voting. Small groups may make choices recognisable.',
  );
}
export function matchBoard(e) {
  if (e.kind === 'compare') {
    const b = box(
      node('strong', e.closed ? 'Try both explanations' : e.stage ? 'Second prediction' : 'First prediction'),
      comparisonInfo(),
    );
    if (e.closed) {
      for (const q of e.reveal)
        b.append(codeBlock(q.code), note('Output · ' + q.result), note(q.why), note(q.analogy));
    } else b.append(codeBlock(e.question.code), note(e.question.options.join('   /   ')));
    return b;
  }
  const b = box(
    node('strong', e.closed ? 'Rover cup · full time' : 'One tactic per player'),
    note(
      'Each tutorial faces the same weekly rival. Scores start at 40, add 12 for each net goal and up to 40 for time in attack, capped at 100. At least three submissions are needed.',
    ),
  );
  if (!e.closed)
    b.append(
      note(
        'The best tactic from each crew also plays the other crews. Only match results are shown. In small groups a result may identify a player.',
      ),
    );
  else if (!e.final) b.append(note('Too few submissions for a cup result.'));
  else {
    b.append(node('strong', 'Tutorial average · ' + e.average + ' / 100'));
    for (const [a, b2, x, y] of e.final) b.append(note(crews[a] + '  ' + x + ' – ' + y + '  ' + crews[b2]));
  }
  return b;
}
export function matchEntry({ e, me, entry, area, output, run, stop, submit, contribute, player }) {
  if (e.kind === 'compare') {
    if (e.stage && !me.cadet?.explanation) {
      entry.append(
        note(
          'Watch this time. Participation required a first prediction. Both explanations will appear at the end.',
        ),
      );
      submit.hidden = true;
      return;
    }
    if (e.stage) entry.append(node('strong', 'A way to think about it'), note(me.cadet.explanation));
    let pick = -1;
    entry.append(
      field(
        'studyPick',
        'What will print?',
        [[-1, 'Choose…'], ...e.question.options.map((s, i) => [i, s])],
        -1,
        (v) => {
          pick = +v;
        },
      ),
    );
    submit.textContent = e.stage ? 'Share my second prediction' : 'Take part and share my prediction';
    submit.onclick = () => {
      if (pick === -1) output.textContent = 'Choose an output first.';
      else contribute({ pick, optIn: true });
    };
    return;
  }
  const cell = area('campaignPython', 'Football tactics'),
    screen = node('div');
  cell.value = player.data['soccer-' + e.week]?.code ?? playbook.starter;
  let tactic;
  submit.disabled = true;
  cell.oninput = () => {
    tactic = null;
    submit.disabled = true;
    screen.replaceChildren();
  };
  submit.textContent = 'Enter my tactic';
  submit.onclick = () => {
    if (tactic) contribute({ values: tactic });
  };
  entry.append(
    ...pitchHelp.map(note),
    note(
      'Use at least two different moves. Submitting shares twelve move numbers with the server. The replay is illustrative. The server calculates the score.',
    ),
    cell,
    group(
      action('practiceMatch', 'Test on the pitch', async () => {
        const code = cell.value;
        cell.oninput();
        const r = await run(code + playbook.run, output);
        if (!r || !cell.isConnected || code !== cell.value) return;
        if (!activeTactic(r.samples)) {
          output.textContent = 'Return whole numbers from 0 to 4. Use at least two moves.';
          return;
        }
        tactic = r.samples;
        screen.replaceChildren(stadium(football(tactic, rivals[0], e.week + 7, true)).panel);
        submit.disabled = false;
      }),
      action('', 'Stop Python', stop),
    ),
    screen,
  );
}
export function compareDesk(row) {
  return box(
    node('strong', 'Matched responses · Week ' + row[0]),
    ...trialLines(row).map(note),
    note(
      'Only completers enter the before and after counts. Participation, attrition and question difficulty can affect results. This comparison cannot establish a teaching effect.',
    ),
  );
}
