import { node, note, group, action, box, codeBlock, status } from './study-tools.js';
import {
  systemsRounds,
  roleIndex,
  validEntry,
  samplesFor,
  cityTotals,
  countLinks,
  driveCycle,
} from './systems-lab.js';
import {dispatchRounds,dispatchGame} from './dispatch.js';
import {outputPanel, homecoming} from './control-display.js';
import { garages } from './festival.js';
import { animation } from './voyage-art.js';

const tones = [2, 4, 5, 6];

export function dispatchMap(grid) {
  const names = ['HELIOS', 'DELTA', 'ORCHARD', 'FORGE'];
  const sites = [
    [106, 60],
    [452, 60],
    [452, 174],
    [106, 174],
  ];
  return animation(
    cityTotals(grid) + '. Each weekly link supplies one extra crate to the next city.',
    ({ rect, circle, text, line }, t) => {
      sites.forEach(([x, y], j) => {
        const [u, v] = sites[(j + 1) % 4],
          k = tones[j];
        const n = countLinks(grid[j]);
        const dx = x + 104,
          dy = y;
        line(dx, dy, u + 104, v, 1, 8);
        const pos = (t * 2) % 1;
        circle(dx + (u - x) * pos, dy + (v - y) * pos, n ? 7 : 4, n ? k : 3);
        text(
          ['power →', '↓ water', '← food', '↑ parts'][j],
          ...[
            [353, 48],
            [567, 121],
            [351, 197],
            [111, 120],
          ][j],
          k,
          14,
        );
      });
      sites.forEach(([x, y], j) => {
        const n = countLinks(grid[j]);
        rect(x + 15, y - 34, 149, 62, 1);
        text(names[j] + ' ' + n + '/14', x + 23, y - 10, tones[j], 14);
        for (let h = 0; h < 14; h++) rect(x + 23 + h * 10, y + 2, 7, 14, grid[j] & (1 << h) ? tones[j] : 0);
      });
    },
    6,
  ).panel;
}

function race(board) {
  const scores = garages.map((_, i) => board.find((x) => x.club === i).points);
  const best = Math.max(...scores);
  const caption =
    'Crew distance totals · ' +
    garages.map((g, i) => g + ' ' + scores[i]).join(' · ') +
    '. Leading ' +
    garages.filter((_, i) => scores[i] === best).join(' and ') +
    '.';
  return animation(
    caption,
    ({ rect, circle, text, line }, t) => {
      const f = t * t * (3 - 2 * t);
      for (let j = 0; j < 4; j++) {
        const y = 46 + j * 50,
          x = 118 + (462 * f * scores[j]) / 180;
        text(garages[j], 14, y, tones[j]);
        line(98, y + 10, 614, y + 10, 1, 3);
        for (let b = 0; b < 9; b++) rect(108 + 60 * b, y + 8, 4, 5, 2);
        rect(x - 16, y - 7, 34, 12, tones[j]);
        rect(x - 9, y - 15, 17, 8, tones[j]);
        line(x + 6, y - 10, x + 11, y - 23, 3, 2);
        circle(x + 11, y - 23, 3, 5);
        for (const side of [-10, 10]) {
          circle(x + side, y + 5, 6, 3);
          const angle = (x - 118) / 6;
          line(x + side, y + 5, x + side + 5 * Math.cos(angle), y + 5 + 5 * Math.sin(angle), 1, 2);
        }
        text(String(scores[j]), 620, y, 3, 16);
      }
    },
    4,
  ).panel;
}
export function systemsBoard(e) {
  const k = e.kind;
  const card = box(
    node('strong', (e.closed ? 'Results' : e.stage + 1 + ' / 3') + ' · ' + (systemsRounds[k]||dispatchRounds[k])[e.stage]),
  );
  if (e.reveal) card.append(note(e.reveal));
  if (!e.closed) {
    e.prompt.code.split('\n').forEach((line, i) => {
      const example = (k === 'inquiry' && i === 2) || (['refute','proveLab'].includes(k) && i > 0) || (k==='tribunal' && i>=1 && i<=3);
      card.append(example ? codeBlock(line) : node('p', line));
    });
    for (const choice of e.prompt.choices || []) {
      card.append(k === 'relayLab' ? codeBlock(choice) : node('p', choice));
    }
  }
  if (k==='allSystems' && e.dispatch)card.append(homecoming(e));
  if (k==='operations' && e.dispatch)card.append(outputPanel(e));
  if (k==='districts' || (k==='allSystems'&&!e.dispatch)) card.append(dispatchMap(e.grid));
  if (e.ending) card.append(node('strong', e.ending));
  if (e.board) {
    card.append(
      k === 'autoRover'
        ? race(e.board)
        : note('Crew points · ' + e.board.map((r) => garages[r.club] + ' ' + r.points).join(' · ')),
    );
  }
  return card;
}

const guidance = [
  [
    'Sketch the grid as equal rows.',
    'Count all cells, even the ones with cables.',
    'Multiply row count by column count.',
  ],
  [
    'Start with the previous area.',
    'Subtract the three supplied cables.',
    'Use // with shuttle capacity. Set the remainder aside.',
  ],
  [
    'Compare the uncabled cells with a full load.',
    'Use % to test for a remainder.',
    'If any cables remain, add exactly one trip.',
  ],
];

export function systemsEntry({ e, me, entry, area, output, run, stop, submit, contribute }) {
  const p = e.prompt;
  const role = p.choices?.[roleIndex(me.id, e.stage, p.choices.length)];
  if(dispatchGame(e.kind)) {
    if(role)entry.append(node('strong','Your task · '+role));
  } else entry.append(node('strong', garages[(me.id - 1) % 4] + ' crew' + (role ? ' · Your task · ' + role : '')));
  if (e.kind === 'examCrew') {
    const prompt = note('Sketch a solution on paper first.');
    let index = 0;
    const more = action('examClue', 'Reveal a smaller step', () => {
      prompt.textContent = guidance[e.stage][index++];
      more.disabled = index === 3;
    });
    entry.append(prompt, more, note('Clues are private. Class results can include guided solutions.'));
  }
  const auto = e.kind === 'autoRover';
  const proving=e.kind==='proveLab';
  if(e.kind==='tribunal'&&e.stage===2){
    entry.append(note('Explain your evidence aloud. Only the numbered choice is sent or scored.'));
  }
  entry.append(
    note(
      auto
        ? 'Only six speed choices travel. Crew totals add each heat’s mean distance rounded to the nearest unit.'
        : proving?'Send two integers, x and expected. The class wins a round with three or more entries and at least half valid tests. Win two rounds to take the match.'
        : e.kind==='operations'?'Set answer to one integer. Full service needs three replies per desk and at least half correct on each. Only your number travels.'
        : e.kind==='tribunal'?'Set answer to one integer. Only your number travels. Discuss your conclusion after the reveal.'
        : 'Send one whole number as answer. Each heat earns the rounded crew percentage correct.',
    ),
  );
  if(dispatchGame(e.kind))entry.append(note('Practice only. With three or more replies, a unanimous group can reveal individual results.'));
  if(!dispatchGame(e.kind))entry.append(
    note(
      'Standings need three players per crew in every heat. Unanimous answers can reveal individual choices.',
    ),
  );
  const cell = area('campaignPython', auto ? 'Your rover controller' : 'Your Python answer');
  cell.value = p.starter;
  const summary = status('systemRunSummary');
  submit.disabled = true;
  let pending,
    serial = 0;
  function reset() {
    serial++;
    stop();
    pending = null;
    submit.disabled = true;
    test.disabled = false;
    output.textContent = '';
    summary.textContent = '';
  }
  const test = action('runCampaign', auto ? 'Test rover' : 'Run my Python', async () => {
    const source = cell.value,
      ticket = ++serial;
    pending = null;
    test.disabled = submit.disabled = true;
    summary.textContent = '';
    const out = await run(samplesFor(e.kind, source), output);
    if (ticket !== serial || !cell.isConnected || source !== cell.value) return;
    test.disabled = false;
    if (!out) return;
    if (!validEntry(e.kind, out.samples)) {
      summary.textContent = auto
        ? 'Return a whole speed between 0 and 2 in every state.'
        : proving?'Use an integer x from −12 to 12 and a whole expected value.': e.kind === 'refute'
          ? 'Enter a whole input from −12 to 12.'
          : 'Assign a whole number to answer.';
      return;
    }
    pending = { source, values: out.samples };
    summary.textContent = auto
      ? 'Speed table · ' +
        out.samples.join(' / ') +
        ' · Trial distance ' +
        driveCycle(out.samples, p.demand[0]).reduce((a, b) => a + b, 0) +
        '/60'
      : 'Ready to send · ' + out.samples.join(' → ');
    submit.disabled = false;
  });
  submit.textContent = auto ? 'Enter heat' : 'Send answer';
  submit.onclick = () => {
    if (pending?.source === cell.value) contribute({ values: pending.values });
  };
  cell.addEventListener('input', reset);
  entry.append(cell, group(test, action('stopSystems', 'Stop', reset)), summary);
}
