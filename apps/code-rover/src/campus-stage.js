import { action, box, group, note, codeBlock, node } from './study-tools.js';
import { buildTrial, legalCampus, collectCampus, phases, stations } from './campus-games.js';
import { garages } from './festival.js';
import { animation } from './voyage-art.js';

function challengeScene(e, trial) {
  const graph = e.kind === 'distortion';
  const tower = e.kind === 'defenceGrid';
  const city = e.kind === 'expo';
  const info = trial
    ? trial.summary
    : graph
    ? 'The chart under investigation. Verify the spacing and units against the log.'
    : tower
    ? 'Stop the wave before it reaches the base.'
    : city
    ? 'Try a design for both daylight and night.'
    : e.kind === 'commandDeck'
    ? 'Four systems share the power bus.'
    : e.kind === 'breakLab'
    ? 'The reference and the faulty version part at a single input.'
    : 'Three locks protect the archive.';
  return animation(
    info,
    ({ rect, circle, line, text }, t) => {
      for (let j = 0; j < 71; j++) circle((j * 71) % 680, (j * j) % 223, 1, 2);
      if (graph) {
        const ys = e.prompt.demand;
        const top = Math.max(...ys);
        text('LOG   /   POSITION (m)', 20, 27, 4, 17);
        line(50, 46, 50, 198, 2);
        line(50, 198, 630, 198, 2);
        ys.forEach((y, j) => {
          const x = 94 + j * 166;
          const py = 189 - (119 * y) / top;
          if (j) line(x - 166, 189 - (119 * ys[j - 1]) / top, x, py, 5, 4);
          circle(x, py, 7, 4);
          text(String(y), x - 12, py - 13);
          text('t = ' + e.prompt.code.split('\n')[0].split(/\s+/)[j + 2], x - 28, 220, 2);
        });
      } else if (tower) {
        const [count, , hp] = e.prompt.demand;
        const frames = trial?.frames;
        const steps = frames?.length || 6;
        const tick = Math.min(steps - 1, Math.floor(t * steps));
        const now = frames?.[tick];
        text('DEFENCE  /  ' + (tick + 1) + ' OF ' + steps, 20, 27, 5, 18);
        rect(23, 102, 620, 28, 1);
        for (let j = 0; j < 15; j++) rect(32 + 40 * j, 114, 22, 3, 2);
        rect(594, 54, 64, 116, 2);
        rect(604, 64, 44, 96, 1);
        circle(626, 111, 15, 5);
        for (let j = 0; j < 3; j++) {
          const x = 173 + 143 * j;
          circle(x, 176, 18, 7);
          rect(x - 6, 151, 12, 28, 3);
          text(['Burst', 'Beam', 'Slow'][j], x - 26, 211);
          if (now?.damage && t < 1) line(x, 153, 85 + 410 * t, 96, 5, 3);
        }
        const left = now ? Math.ceil(now.health / hp) : count;
        for (let j = 0; j < Math.min(left, count); j++) {
          const x = 85 + 410 * t - j * 29;
          circle(x, 96, 13, 6);
          rect(x - 14, 92, 28, 5, 3);
          circle(x, 94, 3, 0);
        }
        if (now) text('HP remaining ' + now.health, 395, 27, 4, 18);
      } else if (city) {
        const [, , need] = e.prompt.demand;
        for (const [j, label] of ['DAY', 'NIGHT'].entries()) {
          const amount = trial ? (j ? trial.night : trial.day) : 0;
          const y = 46 + 92 * j;
          text(label, 18, y + 25, 3, 17);
          rect(90, y, 538, 38, 1);
          rect(90, y, Math.min(538, amount * 12) * t, 38, amount >= need ? 5 : 4);
          line(90 + 12 * need, y - 9, 90 + 12 * need, y + 45, 3);
          text('Target ' + need + ' kW' + (trial ? '   /   ' + amount + ' kW' : ''), 91, y + 63, 2, 16);
        }
      } else if (e.kind === 'commandDeck') {
        stations.forEach((s, j) => {
          const x = 94 + 162 * j;
          line(x, 94, 340, 184, 2, 5);
          circle(x, 75, 40, 1);
          circle(x, 75, 30, j + 1);
          circle(x, 75, 17, 0);
          text('0' + (j + 1), x - 10, 80);
          text(s, x - 48, 139, 3, 16);
          circle(x + (340 - x) * t, 94 + 90 * t, 6, 5);
        });
        rect(262, 171, 156, 42, 7);
        text('SHARED BUS', 285, 198, 3, 18);
      } else if (e.kind === 'breakLab') {
        for (let j = 0; j < 11; j++) {
          const x = 50 + j * 58;
          const h = j * 12 + 28;
          rect(x, 190 - h, 15, h, 5);
          rect(x + 19, 190 - h - (j === 6 ? 28 : 0), 15, h + (j === 6 ? 28 : 0), j === 6 ? 6 : 2);
        }
        text('EXAMPLE  /  ONE MISMATCH', 22, 32, 3, 18);
        text('Your own data appear below', 22, 216, 4);
      } else {
        for (let j = 0; j < 3; j++) {
          const x = 144 + j * 193,
            done = e.closed || e.stage > j;
          circle(x, 116, 70, 1);
          circle(x, 116, 58, done ? 5 : j === e.stage ? 4 : 2);
          circle(x, 116, 46, 0);
          const a = t * Math.PI * (1 + j);
          line(x, 116, x + Math.cos(a) * 34, 116 + Math.sin(a) * 34, 3, 6);
          circle(x, 116, 14, 1);
          text(done ? 'RELEASED' : 'LOCK 0' + (j + 1), x - 39, 213);
        }
      }
    },
    3.5,
  ).panel;
}

export function campusBoard(e) {
  const board = box(
    node('strong', (e.closed ? 'Results' : e.stage + 1 + ' / 3') + ' · ' + phases[e.kind][e.stage]),
  );
  if (e.reveal) board.append(note(e.reveal));
  if (!e.closed) board.append(note(e.prompt.title), codeBlock(e.prompt.code), challengeScene(e));
  if (e.board) board.append(node('strong', e.board.map((r) => garages[r.club] + ' ' + r.points).join(' · ')));
  if (e.closed) board.append(node('strong', e.ending, 'rover-title'));
  return board;
}

export function campusEntry({ e, me, entry, area, output, run, stop, submit, contribute }) {
  const q = e.prompt;
  const local = me.cadet;
  const build = e.kind === 'defenceGrid' || e.kind === 'expo';
  const slot = (me.id - 1) % 4;
  entry.append(
    node('strong', 'Crew · ' + garages[slot]),
    note('Only numbers are sent. One entry per phase. Standings need three per crew.'),
  );
  if (local?.station) entry.append(node('strong', 'Your system · ' + local.station));
  if (local?.observed) {
    const columns = (values) => values.map((v) => String(v).padStart(3)).join('');
    const inputs = local.observed.map((_, i) => i);
    entry.append(codeBlock('x    ' + columns(inputs) + '\nRival' + columns(local.observed)));
  }
  if (build)
    entry.append(
      note(
        'Meet the target for 90 points, plus 2 per spare token up to 100. Compare your design with a neighbour.',
      ),
    );
  const cell = area('campaignPython', 'Write your solution in Python');
  cell.value = q.starter;
  let tested;
  submit.disabled = true;
  const feedback = node('div', '', 'rover-stack');
  const test = action('runCampaign', build ? 'Test my design' : 'Run my Python', async () => {
    const code = cell.value;
    test.disabled = submit.disabled = true;
    feedback.replaceChildren();
    const out = await run(collectCampus(e, code), output);
    test.disabled = false;
    if (!out || code !== cell.value || !cell.isConnected) return;
    const numbers = out.samples;
    if (!legalCampus(e, numbers)) {
      output.textContent = build
        ? 'Use whole numbers from zero and spend at most 12 tokens.'
        : 'Check the required variable names, range and integer values.';
      return;
    }
    if (build) {
      const result = buildTrial(e.kind, q.demand, numbers);
      feedback.append(node('strong', 'Test score · ' + result.score + ' / 100'), challengeScene(e, result));
    }
    output.textContent = 'Ready to send · ' + numbers.join(' / ');
    tested = { code, numbers };
    submit.disabled = false;
  });
  cell.addEventListener('input', () => {
    stop();
    tested = null;
    submit.disabled = true;
    feedback.replaceChildren();
  });
  submit.textContent = 'Send crew entry';
  submit.onclick = () => {
    if (tested?.code === cell.value) contribute({ values: tested.numbers });
  };
  entry.append(cell, group(test, action('haltCampus', 'Stop', stop)), feedback);
}
