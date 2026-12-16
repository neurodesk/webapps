import {modelBench} from './model-bench.js';
import { node, box, note, action, group, codeBlock, status, field, disclose } from './study-tools.js';
import { notebookCell, award } from './practice-studio.js';
import { animation } from './voyage-art.js';

const models = [
  [
    'Bridge',
    'Load (kN)',
    'Stiffness (kN/mm)',
    'Track the elastic response of a toy span as a carrier crosses.',
    'deflection mm',
    'return demand * (4*t*(1-t))**2 / design',
    (t, d, k) => (d * (4 * t * (1 - t)) ** 2) / k,
    'Predict which position gives the largest deflection.',
    't is the fraction of the span travelled. The deck shape is illustrative.',
  ],
  [
    'Solar farm',
    'Cloud cover (tenths)',
    'Panel count',
    'Simulate storage for one daylight period. A nearby base draws 2 Wh each tick. Each panel yields up to 1 Wh per tick.',
    'storage Wh',
    'sun = max(0, sin(pi*t))\nreturn max(0, last + design*sun*(1-demand/10) - 2)',
    (t, d, k, x) => Math.max(0, x + k * Math.sin(Math.PI * t) * (1 - d / 10) - 2),
    'Will the battery finish with energy to spare?',
    't runs from sunrise to sunset. The initial charge is zero.',
  ],
  [
    'Traffic',
    'Arrivals',
    'Capacity',
    'Compare arrivals and capacity during a short rush hour.',
    'waiting',
    'arrivals = demand + (4 if 0.25 <= t <= 0.6 else 0)\nreturn max(0, last + arrivals - design)',
    (t, d, k, x) => Math.max(0, x + d + (t >= 0.25 && t <= 0.6 ? 4 : 0) - k),
    'How long does the queue take to clear?',
    'A tick is one traffic cycle. The queue starts empty.',
  ],
  [
    'Spring and mass',
    'Initial pull',
    'Spring strength',
    'Trace damped motion with two previous positions.',
    'position',
    'if tick == 0:\n    return demand\nif tick == 1:\n    return last\nreturn last + 0.93*(last-previous) - design*last*0.01',
    (t, d, k, x, b, i) => (!i ? d : i === 1 ? x : x + 0.93 * (x - b) - k * x * 0.01),
    'How does the spring strength change the oscillation?',
    'A tick is one fixed time step. The force pulls toward zero.',
  ],
  [
    'Water network',
    'Households',
    'Pump flow (L/min)',
    'A pump feeds a 60 L tank. Each home draws 1 L/min and a second line opens during peak use.',
    'water L',
    'draw = demand + (3 if 12 <= tick < 22 else 0)\nreturn min(60, max(0, last + design - draw))',
    (t, d, k, x, b, i) => Math.min(60, Math.max(0, x + k - d - (i >= 12 && i < 22 ? 3 : 0))),
    'Can you supply the peak without emptying the tank?',
    'Empty start. Each tick lasts one minute. The second line draws 3 L/min. Excess spills and unmet demand is lost.',
  ],
  [
    'Biomedical sensor',
    'Noise amplitude (mV)',
    'Smoothing (tenths)',
    'Track a synthetic instrument test pulse through alternating noise.',
    'signal mV',
    'raw = (8 if 10 <= tick < 30 else 0) + demand * (-1)**tick\nreturn last + (raw-last) * design / 10',
    (t, d, k, x, b, i) => x + (((i >= 10 && i < 30 ? 8 : 0) + d * (-1) ** i - x) * k) / 10,
    'Can you reduce the ripple without hiding the pulse?',
    'Bench data only. Sample interval 1 ms. A response of 10 follows the probe immediately. The filter starts at zero.',
  ],
];
export function experiment(id, demand, design) {
  const [title, x, y, goal, unit, body, step, question, definition] = models[id];
  const code = 'def model(tick, t, demand, design, last, previous):\n    ' + body.replaceAll('\n', '\n    ');
  const prefix = 'from math import sin, pi\n';
  const suffix =
    '\nsamples = []\nfor tick in range(41):\n    last = samples[-1] if samples else 0\n    prev = samples[-2] if len(samples)>1 else 0\n    samples.append(model(tick, tick/40, ' +
    demand +
    ', ' +
    design +
    ', last, prev))\nprint("Final", round(samples[-1], 3))';
  const reference = [];
  for (let i = 0; i <= 40; i++)
    reference.push(step(i / 40, demand, design, reference.at(-1) || 0, reference.at(-2) || 0, i));
  return { title, x, y, goal, unit, code, prefix, suffix, reference, question, definition };
}
export function validSeries(a) {
  return Array.isArray(a) && a.length === 41 && a.every((v) => Number.isFinite(v) && Math.abs(v) <= 1e5);
}
const fmt = (x) => Number(x.toFixed(2));
export function simulation(id, values, unit, baseline, preview = false) {
  const peak = Math.max(1, ...values.map(Math.abs), ...baseline.map(Math.abs));
  const min = Math.min(...values),
    max = Math.max(...values);
  const caption =
    (preview ? 'Reference · ' : '') +
    unit +
    ' · minimum ' +
    fmt(min) +
    ' · peak ' +
    fmt(max) +
    ' · final ' +
    fmt(values.at(-1)) +
    (preview ? '' : ' · reference final ' + fmt(baseline.at(-1)));
  const bench=modelBench(id,unit,preview);
  const scene=animation(
    caption,
    ({ line, circle, rect, text }, t) => {
      const pos = Math.min(t * 40, 40),
        i = Math.floor(pos);
      const value = values[i] + ((values[i + 1] ?? values[i]) - values[i]) * (pos - i);
      const h = value / peak;
      bench.render(t,h,value,values,peak);
      const graph = (a, k, m) => {
        for (let j = 1; j <= m; j++)
          line(
            348 + (j - 1) * 7.6,
            121 - (70 * a[j - 1]) / peak,
            348 + j * 7.6,
            121 - (70 * a[j]) / peak,
            k,
            2,
          );
      };
      rect(334, 36, 330, 166, 1);
      line(348, 121, 652, 121, 2, 1);
      graph(baseline, 2, 40);
      if (!preview) graph(values, 5, i);
      circle(348 + pos * 7.6, 121 - 70 * h, 4, 4);
      text('REFERENCE', 354, 24, 2);
      if (!preview) text('YOUR MODEL', 518, 24, 5);
      text('0', 348, 221, 2);
      text('40', 632, 221, 2);
      text('TICK ' + i, 18, 25, 4);
      text(unit.toUpperCase() + ' ' + fmt(value), 16, 218, 5);
      if (id === 0) {
        rect(0, 154, 320, 36, 7);
        for (const x of [20, 292]) rect(x, 102, 16, 88, 2);
        const y = (x) => 101 + 42 * h * Math.sin(x * Math.PI);
        for (let j = 0; j < 40; j++) line(28 + j * 6.8, y(j / 40), 28 + (j + 1) * 6.8, y((j + 1) / 40), 3, 5);
        const x = 28 + 272 * t;
        rect(x - 14, y(t) - 18, 28, 9, 4);
        rect(x - 7, y(t) - 27, 14, 9, 4);
        for (const off of [-9, 9]) circle(x + off, y(t) - 6, 5, 1);
      } else if (id === 1) {
        circle(24 + 268 * t, 124 - 84 * Math.sin(t * Math.PI), 14, 4);
        rect(0, 160, 314, 28, 1);
        for (let k = 0; k < 4; k++) {
          const x = 13 + 51 * k;
          rect(x + 17, 144, 4, 18, 2);
          rect(x, 118, 42, 26, 7);
          line(x + 21, 118, x + 21, 144, 2, 1);
          line(x, 131, x + 42, 131, 2, 1);
        }
        rect(233, 64, 60, 105, 2);
        rect(237, 68, 52, 97, 0);
        rect(248, 58, 30, 8, 2);
        const p = 96 * Math.max(0, h);
        rect(238, 164 - p, 50, p, 5);
      } else if (id === 2) {
        rect(0, 96, 315, 62, 1);
        for (let x = 0; x < 300; x += 26) rect(x, 126, 14, 3, 3);
        rect(272, 60, 4, 37, 2);
        circle(274, 58, 10, value > 0 ? 6 : 5);
        for (let k = 0; k < Math.min(10, Math.ceil(value)); k++) {
          rect(246 - 25 * k, 104, 21, 13, k % 2 ? 4 : 5);
          rect(250 - 25 * k, 105, 5, 11, 1);
        }
        text('Queue display capped at 10', 16, 178, 2, 13);
      } else if (id === 4) {
        rect(34, 57, 82, 15, 2);
        rect(99, 57, 17, 35, 2);
        circle(35, 64, 20, 7);
        line(25, 64, 45, 64, 5, 4);
        line(35, 54, 35, 74, 5, 4);
        rect(72, 95, 113, 82, 2);
        rect(77, 95, 103, 76, 0);
        const depth = Math.max(0, Math.min(1, value / 60)) * 76;
        rect(77, 171 - depth, 103, depth, 5);
        rect(183, 150, 76, 10, 2);
        for (let j = 0; j < 3; j++) {
          rect(218 + j * 30, 117, 24, 28, 4);
          rect(225 + j * 30, 130, 8, 15, 1);
        }
        for (let j = 0; j < 6; j++) circle(42 + ((22 * t + j / 6) % 1) * 52, 64, 3, 5);
        text('60 L', 146, 83, 2);
      } else if (id === 5) {
        rect(17, 53, 285, 126, 2);
        rect(23, 59, 273, 114, 0);
        for (let j = 0; j < 9; j++) line(28 + j * 32, 61, 28 + j * 32, 171, 1, 1);
        for (let j = 0; j < 6; j++) line(26, 64 + j * 21, 292, 64 + j * 21, 1, 1);
        const y = (n) => 130 - 50 * Math.max(-1, Math.min(1, n / peak));
        for (let j = 1; j <= i; j++)
          line(30 + 6.5 * (j - 1), y(values[j - 1]), 30 + 6.5 * j, y(values[j]), 5, 2);
        circle(30 + 6.5 * pos, y(value), 4, 4);
        text('PROBE', 111, 47, 3);
      } else {
        const cy = 116 + 56 * h;
        rect(102, 40, 98, 5, 2);
        for (let j = 0; j < 14; j++)
          line(
            151 + (j % 2 ? 18 : -18),
            45 + ((cy - 45) * j) / 14,
            151 + (j % 2 ? -18 : 18),
            45 + ((cy - 45) * (j + 1)) / 14,
            4,
          );
        line(50, 116, 256, 116, 2, 1);
        circle(151, cy, 15, 5);
      }
    },
    6,
  );
  scene.panel.prepend(bench.panel);
  return scene;
}
export function sandbox(panel, ctx) {
  const { player, execute, stop } = ctx;
  let id = 0,
    scene;
  const workspace = box();
  let pending;
  function cancel(){clearTimeout(pending);stop()}
  function load() {
    cancel();
    scene?.stop();
    const row = (player.data['sim-' + (id + 1)] ??= {});
    const defaults = id === 1 ? [3, 8] : id === 4 ? [5, 6] : [6, 5];
    const t = experiment(id, ...defaults);
    const target = experiment(
      id,
      ...[
        [8, 4],
        [2, 9],
        [6, 7],
        [6, 4],
        [5, 7],
        [3, 4],
      ][id],
    ).reference;
    const calibrate = node('input');
    calibrate.type = 'checkbox';
    calibrate.id = 'calibrate';
    const targetLabel = node('label', '', 'nd-check');
    targetLabel.append(calibrate, node('span', 'Match the hidden model’s readings'));
    const view = box(),
      out = codeBlock(''),
      msg = status('modelStatus');
    const refresh = () => {
      scene?.stop();
      const reference = calibrate.checked ? target : experiment(id, ...params()).reference;
      scene = simulation(id, reference, t.unit, reference, true);
      scene.stop();
      scene.seek(0.5);
      const readings = reference.map((v, i) => i + '\t' + fmt(v)).join('\n');
      view.replaceChildren(
        scene.panel,
        disclose('Reference readings · tick and ' + t.unit, codeBlock(readings)),
      );
      out.textContent = '';
      msg.textContent = calibrate.checked
        ? 'Match the reference curve. Different settings can produce the same readings.'
        : 'Run Python to compare your model with this reference.';
    };
    const follow=node('input'),liveLabel=node('label','','nd-check');
    follow.type='checkbox';follow.id='followModel';
    liveLabel.append(follow,node('span','Run my model as I edit it. Enable only for code you trust.'));
    function schedule(){
      clearTimeout(pending);
      if(!follow.checked||!cell.isConnected)return;
      pending=setTimeout(()=>{
        if(!follow.checked||!cell.isConnected||document.hidden)return;
        if(run.disabled)schedule();
        else run.click();
      },650);
    }
    follow.onchange=()=>{if(!follow.checked)cancel()};
    calibrate.onchange = ()=>{refresh();schedule()};
    const cell = notebookCell(
      'modelPython',
      'Python model',
      row.code ?? t.code,
      (code) => {
        row.code = code;
        player.save();
        refresh();
      },
      9,
    );
    cell.addEventListener('input',e=>{
      if(!e.isTrusted||e.inputType==='insertFromPaste'||e.inputType==='insertFromDrop'){
        follow.checked=false;
      }
      schedule();
    });
    const controls = [t.x, t.y].map((label, i) => {
      const input = node('input'),
        value = node('span');
      input.type = 'range';
      input.min = 1;
      input.max = 10;
      input.value = defaults[i];
      input.id = i ? 'designLevel' : 'demandLevel';
      const el = node('label', '', 'nd-field');
      const update = () => (value.textContent = label + ' · ' + input.value);
      el.append(value, input);
      update();
      input.oninput = () => {
        update();
        refresh();schedule();
      };
      return { el, input };
    });
    const params = () => controls.map((c) => +c.input.value);
    refresh();
    const run = action('runModel', 'Simulate 41 steps', async () => {
      clearTimeout(pending);
      const code = cell.value,
        inputs = params(),
        q = experiment(id, ...inputs);
      const calibrating = calibrate.checked;
      run.disabled = true;
      const result = await execute(q.prefix + code + q.suffix, out);
      run.disabled = false;
      if (
        !result ||
        calibrating !== calibrate.checked ||
        !cell.isConnected ||
        cell.value !== code ||
        params().join() !== inputs.join()
      )
        return;
      if (!validSeries(result.samples)) {
        msg.textContent = 'Return one finite number between −100,000 and 100,000 each step.';
        return;
      }
      scene?.stop();
      const series = calibrating ? target : q.reference;
      scene = simulation(id, result.samples, q.unit, series);
      const same = result.samples.every((n, i) => Math.abs(n - series[i]) < 1e-6);
      const log = result.samples.map((n, i) => [i, fmt(n), fmt(series[i])].join('\t')).join('\n');
      const cursor = node('input'),
        reading = note('');
      cursor.type = 'range';
      cursor.id = 'twinTick';
      cursor.min = 0;
      cursor.max = 40;
      cursor.value = 40;
      cursor.setAttribute('aria-label', 'Inspect model tick');
      const inspect = () => {
        const j = +cursor.value;
        reading.textContent =
          'Tick ' + j + ' · ' + q.unit + ' ' + fmt(result.samples[j]) + ' · reference ' + fmt(series[j]);
      };
      cursor.oninput = () => {
        scene.stop();
        scene.seek(+cursor.value / 40);
        inspect();
      };
      inspect();
      view.replaceChildren(scene.panel, reading, cursor, disclose('Tick · model · reference', codeBlock(log)));
      if (calibrating) {
        const error = Math.sqrt(result.samples.reduce((n, v, i) => n + (v - series[i]) ** 2, 0) / 41);
        msg.textContent = same
          ? 'Calibrated · all 41 readings match.' + award(ctx, row)
          : 'Root mean square error ' +
            error.toPrecision(3) +
            ' · ' +
            t.unit +
            '. Change a slider or adjust your model and run again.';
        return;
      }
      msg.textContent = same
        ? 'Matches the reference. Change one rule and compare.'
        : 'Model differs from the reference' + award(ctx, row);
    });
    const grid = node('div', '', 'rover-grid rover-experiment');
    grid.append(
      box(
        node('strong', t.title),
        note(t.goal),
        note(t.definition),
        targetLabel,liveLabel,
        group(...controls.map((c) => c.el)),
        cell,
        group(
          run,action('stopModel','Stop',()=>{follow.checked=false;cancel()}),
          action('restoreModel', 'Reset model', () => {
            if (cell.value !== t.code && !window.confirm('Replace this model with the original?')) return;
            row.code = t.code;
            player.save();
            load();
          }),
        ),
        out,
        msg,
      ),
      box(note(t.question), view),
    );
    workspace.replaceChildren(grid);
  }
  panel.append(
    node('strong', 'Engineering Sandbox · Digital twins', 'rover-title'),
    note(
      'Simulated systems for practice. Sliders range from 1 to 10. Match the reference using your own Python model.',
    ),
    field(
      'scenario',
      'System',
      models.map(([n], i) => [i, n]),
      id,
      (v) => {
        id = +v;
        load();
      },
    ),
    workspace,
  );
  load();
  return () => {clearTimeout(pending);scene?.stop()};
}
