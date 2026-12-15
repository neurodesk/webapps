import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { chain, stages, routeNames, projectTask } from './capstone.js';
import { action, box, codeBlock, disclose, field, group, node, note, status } from './study-tools.js';
import { animation } from './voyage-art.js';

export function editor(id, label, value, save) {
  const el = node('textarea');
  el.className = 'rover-notes';
  el.autocapitalize = 'off';
  el.id = id;
  el.rows = Math.max(5, Math.min(14, value.split('\n').length + 1));
  el.setAttribute('aria-label', label);
  el.spellcheck = false;
  el.maxLength = 12000;
  el.value = value;
  el.oninput = () => save(el.value);
  return el;
}
function diorama(model, week) {
  const { outputs: o, own, air, route } = model;
  const flight = week === 14 && own[6] && route >= 0;
  const label =
    'Solar energy ' +
    o[2][0] +
    ' kWh · Oxygen ' +
    o[3][0] +
    ' h · Best rover ' +
    air +
    ' h · Safe trials ' +
    o[5][0] +
    '/40';
  const destination = route < 0 ? 'Shelter at base' : routeNames[route];
  const msg = flight
    ? 'Rescue complete via ' + destination
    : week === 14 && own[6]
    ? destination + ' · try a larger array'
    : 'Projected route · ' + destination;
  return animation(
    label + ' · ' + msg + '. Preview uses checkpoints for unverified stages.',
    ({ line, circle, text, rect }, t) => {
      for (let i = 0; i < 68; i++) circle((i * 79) % 680, (i * 107) % 130, i % 5 === 0 ? 1.4 : 0.6, 2);
      circle(589, 52, 29, 4);
      circle(579, 48, 8, 6);
      circle(604, 60, 4, 6);
      for (let x = 0; x < 680; x += 2) rect(x, 139 + 16 * Math.sin(x / 49) + 8 * Math.cos(x / 18), 2, 120, 1);
      rect(0, 174, 680, 58, 6);
      rect(0, 187, 680, 45, 4);
      for (let i = 0; i < own.length; i++) {
        rect(17 + i * 36, 17, 32, 23, own[i] ? 5 : 1);
        text('' + (8 + i), 23 + i * 36, 34, own[i] ? 0 : 3, 15);
      }
      text('CANDOR  /  RESCUE', 285, 35, 3, 17);
      const series = week === 8 ? o[0] : o[1];
      series.forEach((v, i) =>
        rect(18 + i * 14, 118 - Math.max(1, v * 0.45), 10, Math.max(1, v * 0.45), v < 0 || v > 100 ? 6 : 5),
      );
      text('LIGHT %', 18, 62, 2, 13);
      circle(585, 167, 46, 2);
      rect(534, 162, 102, 18, 3);
      rect(571, 149, 27, 31, 1);
      circle(584, 158, 5, 5);
      line(619, 137, 619, 103, 3);
      rect(620, 103, 25, 13, flight && t > 0.86 ? 5 : 4);
      for (let i = 0; i < model.rating / 3; i++) {
        const x = 20 + i * 34;
        line(x + 14, 154, x + 14, 177, 2, 4);
        rect(x, 145, 30, 15, 7);
        line(x, 152, x + 30, 152, 2, 1);
        line(x + 14, 145, x + 14, 160, 2, 1);
      }
      for (let i = 0; i < 40; i++) rect(244 + i * 6, 85, 4, 14, i < o[5][0] ? 5 : 1);
      text('STORM TRIALS   ' + o[5][0] + ' / 40', 244, 76, 3);
      const k = flight ? Math.min(t * 1.15, 1) : 0;
      for (let i = 0; i < 2; i++) {
        const x = 171 + i * 65 + (i === 0 ? 341 * k : 0);
        const y = 157 + i * 25;
        line(x + 9, y, x + 9, y - 19, 3, 2);
        circle(x + 9, y - 20, 3, 5);
        rect(x, y, 43, 13, 3);
        rect(x + 17, y - 9, 20, 10, 2);
        for (const dx of [6, 21, 36]) {
          circle(x + dx, y + 13, 7, 0);
          circle(x + dx, y + 13, 3, 2);
        }
      }
      text(flight && t < 0.87 ? 'RETRIEVING CREW…' : msg, 17, 221, 0, 17);
    },
    4,
  ).panel;
}

export function capstone(panel, { week, player, execute, stop, open, awards }) {
  const w = Math.max(8, week),
    data = player.data;
  const row = (data['base-' + w] ??= {});
  const task = projectTask(data, w);
  const summary = node('div', '', 'rover-stack');
  const diagram = node('div', '', 'rover-stack');
  const result = status('baseResult');
  const output = codeBlock('');
  const draft = editor('baseCode', 'Python for ' + task.name, row.code ?? task.starter, (v) => {
    row.code = v;
    player.save();
    result.textContent = 'Draft changed. Your last checked numbers remain in use.';
  });
  function draw() {
    const m = chain(data);
    diagram.replaceChildren(diorama(m, w));
    const n = m.own.filter(Boolean).length;
    summary.replaceChildren(
      node('strong', n === 7 ? '🏆 All seven systems verified' : n + ' of 7 systems verified'),
      note(
        'Weeks in green use your checked outputs. The others use supplied checkpoints. No previous code runs.',
      ),
      disclose(
        'Flight log · inspect handovers',
        ...stages.map(([title], i) =>
          group(
            action('', 'W' + (8 + i) + ' · ' + title, () => open('capstone', 8 + i)),
            note((m.own[i] ? 'Your output' : 'Checkpoint') + ' · ' + m.outputs[i].join(', ')),
          ),
        ),
      ),
    );
  }
  const verify = action('baseRun', 'Run system check', async () => {
    const code = draft.value;
    verify.disabled = true;
    result.textContent = '';
    const out = await execute(code + task.suffix, output, task.test);
    verify.disabled = false;
    if (!out || !panel.isConnected) return;
    if (draft.value !== code || task.suffix !== projectTask(data, w).suffix) {
      result.textContent = 'Inputs changed. Reopen this stage before checking again.';
      return;
    }
    if (!task.correct(out.samples) || !out.checks[0]) {
      result.textContent =
        (task.correct(out.samples)
          ? 'The mission input passed. A second test failed. '
          : 'Check the mission output. ') + task.hint;
      return;
    }
    row.samples = out.samples;
    row.solved = true;
    awards();
    player.save();
    draw();
    result.textContent =
      w === 14
        ? task.model.route < 0
          ? 'Shelter plan verified. No safe route is available. Try a larger array in Week 10.'
          : 'Rescue plan verified. Watch the crew return to base.'
        : 'System online. Your output now feeds the next stage.';
    next.textContent = w === 14 ? 'Review from Week 8' : 'Continue to Week ' + (w + 1);
  });
  const next = action('nextBase', w === 14 ? 'Review from Week 8' : 'Next stage · checkpoints available', () =>
    open('capstone', w === 14 ? 8 : w + 1),
  );
  const layout = node('div', '', 'rover-grid');
  const workspace = node('div', '', 'rover-stack');
  const controls = group();
  if (w === 10)
    controls.append(
      field(
        'arraySize',
        'Panel rating · kW',
        [
          [0, 3],
          [1, 9],
          [2, 12],
        ],
        data['base-10'].route ?? 1,
        (v) => {
          row.route = +v;
          player.save();
          open('capstone', 10);
        },
      ),
    );
  if (w === 13)
    controls.append(
      action('stormDraw', 'New storm sample', () => {
        row.scenario = 1 + Math.floor(Math.random() * 1000000);
        player.save();
        open('capstone', 13);
      }),
    );
  workspace.append(
    node('strong', 'Week ' + w + ' · ' + task.name, 'rover-title'),
    node('p', task.prompt),
    controls,
    codeBlock(task.suffix.trim()),
    draft,
    group(verify, action('baseStop', 'Stop', stop)),
    output,
    result,
    disclose('Engineering hint', note(task.hint), disclose('Worked solution', codeBlock(task.solution))),
    group(
      next,
      action('baseDownload', 'Download this Python cell', () =>
        downloadFile(
          new File([draft.value + task.suffix + '\n'], 'ENGG1001-stage-' + w + '.py', { type: 'text/plain' }),
        ),
      ),
    ),
  );
  const scene = node('div', '', 'rover-stack');
  scene.append(diagram, summary);
  layout.append(workspace, scene);
  panel.append(node('strong', 'Mars Engineering Capstone · 40 XP per system'), layout);
  draw();
}
