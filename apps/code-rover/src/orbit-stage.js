import { action, box, codeBlock, group, node, note } from './study-tools.js';
import { garages } from './festival.js';
import { animation } from './voyage-art.js';
import { collectOrbit, legalOrbit, subsystem } from './orbit-games.js';
const colours = [2, 4, 5, 6];
function relay(e) {
  const frames = e.heats;
  const stages = frames.length / 4;
  const full = frames.slice(-4);
  const leaders = full.map((score, i) => (score === Math.max(...full) ? garages[i] : null)).filter(Boolean);
  const headline =
    leaders.join(' and ') +
    (leaders.length > 1 ? ' share the lead' : ' leads') +
    ' on ' +
    Math.max(...full) +
    ' points.';
  const race = animation(
    headline,
    ({ rect, circle, text, line }, t) => {
      const pos = Math.min(stages - 1, Math.floor(t * stages)),
        part = t * stages - pos;
      text(['STRESS TEST', 'TANK FILL', 'POWER RUN'][pos], 20, 25, 3, 17);
      text(t === 1 ? 'FINISH' : 'HEAT ' + (pos + 1), 550, 25, 4, 16);
      line(635, 35, 635, 222, 3);
      for (let k = 0; k < 4; k++) {
        const prior = pos ? frames[4 * pos + k - 4] : 0;
        const v = prior + part * (frames[4 * pos + k] - prior);
        const x = 144 + (475 * v) / (100 * stages),
          y = 62 + 43 * k;
        text(garages[k], 15, y + 5, colours[k], 14);
        rect(141, y + 12, 492, 2, 1);
        rect(x - 10, y - 8, 25, 13, colours[k]);
        rect(x - 4, y - 15, 11, 9, colours[k]);
        circle(x - 5, y + 6, 5, 3);
        circle(x + 10, y + 6, 5, 3);
        text(String(Math.round(v)), Math.min(x + 21, 645), y + 3);
      }
    },
    stages * 2.5,
  );
  return box(
    node('strong', headline),
    race.panel,
    note(
      Array.from(
        { length: stages },
        (_, j) => 'Heat ' + (j + 1) + ' · ' + garages.map((g, k) => g + ' ' + frames[j * 4 + k]).join(' / '),
      ).join(' · '),
    ),
  );
}
export function orbitBoard(e) {
  const p = e.prompt;
  const card = box(node('strong', (e.closed ? 'Results' : e.stage + 1 + ' / 3') + ' · ' + p.title));
  if (e.reveal) card.append(note(e.reveal));
  if (!e.closed) card.append(codeBlock(p.code));
  if (e.kind === 'cpuRelay')
    card.append(
      note(
        (e.closed ? 'Final bus · ' : 'Incoming bus · ') +
          e.registers.map((x, j) => garages[j] + ' ' + x).join(' / '),
      ),
    );
  if (e.kind === 'orbitalBuild')
    card.append(note(subsystem.map((n, j) => n + (e.bits & (1 << j) ? ' ✓' : ' · bypass')).join(' / ')));
  if (e.closed)
    card.append(
      note(
        'Semester beacons · ' +
          e.stars.toString(2).replaceAll('0', '').length +
          ' / 14. Light this week with at least half correct in all three stages, three or more entries each.',
      ),
    );
  if (e.ending) card.append(node('strong', e.ending));
  if (e.heats?.length) card.append(relay(e));
  if (e.board) card.append(note(e.board.map(({ club, points }) => garages[club] + ' ' + points).join(' · ')));
  return card;
}
export function orbitEntry({ e, me, entry, area, output, run, stop, submit, contribute }) {
  const slot = (me.id - 1) % 4;
  entry.append(
    node('strong', garages[slot] + ' crew'),
    note(
      'One numeric entry each. Your code stays here. Points use the percentage correct. Standings need three entries per crew each heat. Unanimous results can identify answers.',
    ),
  );
  if (e.kind === 'cpuRelay')
    entry.append(
      node(
        'strong',
        'Your input is ' + e.registers[slot] + '. Send your answer to ' + garages[(slot + 1) % 4] + '.',
      ),
    );
  if (e.balances) {
    const tools = ['unit converter', 'distance sensor', 'route planner'].filter(
      (_, j) => e.kit[slot] & (1 << j),
    );
    entry.append(
      note(e.balances[slot] + ' credits left · ' + (tools.join(' / ') || 'no tools purchased yet')),
    );
  }
  const cell = area('campaignPython', 'Your Python');
  cell.value = e.prompt.starter;
  let checked;
  submit.disabled = true;
  const test = action('runCampaign', 'Run my Python', async () => {
    const code = cell.value;
    test.disabled = submit.disabled = true;
    checked = null;
    const out = await run(collectOrbit(e, code), output);
    test.disabled = false;
    if (!out || !cell.isConnected || cell.value !== code) return;
    if (!legalOrbit(e, slot, out.samples)) {
      output.textContent =
        'Return whole numbers in the stated range. Replace None and check any bid against the balance.';
      return;
    }
    checked = { code, values: out.samples };
    output.textContent = 'Ready to send · ' + out.samples.join(' / ');
    submit.disabled = false;
  });
  cell.addEventListener('input', () => {
    stop();
    checked = null;
    submit.disabled = true;
    output.textContent = '';
  });
  submit.textContent = 'Send crew entry';
  submit.onclick = () => {
    if (checked?.code === cell.value) contribute({ values: checked.values });
  };
  entry.append(cell, group(test, action('orbitStop', 'Stop', stop)));
}
