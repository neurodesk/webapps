import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { createEditor } from './editor.js';
import { animation, palette } from './voyage-art.js';
import { action, node, group, note, field, status, box, codeBlock, disclose } from './study-tools.js';
import {
  project,
  projectReport,
  disciplines,
  streams,
  initialStores,
  forecast,
  events,
  simulateTown,
  robots,
  robotTarget,
  matrixActions,
  matrixOf,
  sortRace,
} from './engineering.js';

const options = (list) => list.map((s, i) => [i, s]);
export const storesText = ([turn, food, power, crew, science, shield]) =>
  'Shift ' +
  (turn + 1) +
  ' · ' +
  crew +
  ' residents · ' +
  food +
  ' food · ' +
  power +
  ' power · ' +
  science +
  ' science · ' +
  shield +
  ' shield turns';
export function outpost(state, lights = 0, frames = []) {
  const [, food, power, people, science] = state;
  return animation(
    storesText(state),
    ({ c, rect: r, line: l, circle: d, text: t }, time) => {
      const f = frames[Math.min(frames.length - 1, Math.floor(time * frames.length))];
      const poly = (k, points) => {
        c.beginPath();
        for (const [x, y] of points) c.lineTo(x, y);
        c.closePath();
        c.fillStyle = palette[k];
        c.fill();
      };
      for (let i = 0; i < 67; i++) d((i * 103) % 680, (i * 41) % 102, 0.5 + (i % 3) * 0.35, 2);
      d(517, 88, 68, 4);
      d(516, 84, 61, 3);
      for (let j = 0; j < 4; j++) r(446, 92 + j * 10, 142, 2 + j, 4);
      poly(7, [
        [0, 110],
        [62, 83],
        [116, 116],
        [188, 70],
        [312, 134],
        [405, 88],
        [484, 113],
        [584, 65],
        [680, 99],
        [680, 211],
        [0, 211],
      ]);
      poly(6, [
        [0, 132],
        [88, 107],
        [182, 137],
        [279, 115],
        [363, 131],
        [478, 142],
        [562, 108],
        [680, 127],
        [680, 232],
        [0, 232],
      ]);
      poly(1, [
        [0, 147],
        [145, 135],
        [235, 156],
        [435, 138],
        [600, 143],
        [680, 136],
        [680, 232],
        [0, 232],
      ]);
      for (let j = 0; j < 15; j++) {
        const x = 60 + j * 44;
        r(x, 169 + (j % 4) * 13, 17, 2, 0);
      }
      for (let j = 0; j < 3; j++) {
        const x = 295 + j * 80,
          y = 144 + Math.abs(1 - j) * 8;
        d(x, y, 39, 0);
        d(x, y, 34, 2);
        d(x - 4, y - 4, 29, 3);
        r(x - 38, y, 76, 19, 0);
        r(x - 34, y + 3, 68, 12, 7);
        for (let k = 0; k < 5; k++) r(x - 26 + k * 11, y - 14, 8, 10, 5 * j + k <= lights ? 5 : 1);
        r(x - 12, y - 5, 24, 24, 0);
        r(x - 8, y, 16, 18, j % 2 ? 4 : 5);
      }
      for (let j = 0; j < 3; j++) {
        const x = 64 + j * 48;
        r(x, 153, 4, 26, 0);
        poly(7, [
          [x - 16, 139],
          [x + 22, 132],
          [x + 13, 156],
          [x - 25, 163],
        ]);
        for (let k = 0; k < 4; k++) l(x - 13 + 10 * k, 139 - k * 2, x - 21 + 10 * k, 161 - k * 2, 2, 1);
      }
      const h = 153 - 78 * (1 - time) ** 2;
      r(573, h - 27, 42, 23, 3);
      d(594, h - 26, 19, 3);
      r(579, h - 27, 30, 12, 1);
      r(587, h - 26, 10, 10, 5);
      for (const x of [576, 612]) {
        l(x, h - 6, x + (x === 576 ? -7 : 7), h + 8, 0, 4);
        if (time < 0.88) d(x, h + 4, 4 + time * 2, 4);
      }
      t('SECTOR 07   /   AURORA BASE', 22, 30, 5, 17);
      t('SCIENCE  ' + (f?.points ?? science), 22, 57, 3, 20);
      t(
        'CREW ' + (f?.people ?? people) + '     FOOD ' + (f?.food ?? food) + '     POWER ' + (f?.energy ?? power),
        22,
        214,
        3,
        18,
      );
    },
    4,
  );
}

function plot(kind, a, title) {
  return animation(
    title + ' · ' + a.join(', '),
    ({ line: l, text: t, rect: r, circle: d }, p) => {
      t(title, 22, 28, 3, 18);
      if (kind === 'bots') {
        const k = Math.min(7, Math.floor(p * 8));
        for (let i = 0; i < 2; i++) {
          const y = 94 + i * 70,
            x = 58 + Math.min(24, Math.max(0, a[2 * k + i])) * 23;
          l(58, y + 15, 610, y + 15, 7);
          l(426, 50, 426, 195, 4);
          for (let j = 0; j <= 24; j++) r(58 + j * 23, y + 11, 2, 9, 2);
          r(x - 18, y - 14, 36, 20, 5 - i);
          r(x - 11, y - 22, 22, 10, 3);
          d(x - 10, y + 7, 7, 2);
          d(x + 10, y + 7, 7, 2);
          t((i ? 'B' : 'A') + ' · ' + a[2 * k + i], x - 26, y - 28, 3);
        }
        t('Tick ' + (k + 1) + ' / 8', 24, 214);
        t('x = 16', 400, 214, 4);
        return;
      }
      if (kind === 0) {
        for (let i = 0; i < 96; i++)
          r(213 + (i % 12) * 21, 42 + Math.floor(i / 12) * 21, 19, 19, i < p * 96 && a[i] ? 5 : 1);
        return;
      }
      const low = Math.min(0, ...a),
        high = Math.max(1, ...a),
        unit = 150 / (high - low),
        zero = 204 + low * unit;
      l(36, zero, 658, zero, 7);
      a.forEach((v, i) => {
        if (i < p * a.length) r(40 + (i * 610) / a.length, zero, Math.max(1, 565 / a.length), -v * unit, 5);
      });
      if (kind === 1 && high >= 40) {
        l(36, zero - 40 * unit, 658, zero - 40 * unit, 4);
        t('40', 4, zero - 40 * unit, 4);
      }
    },
    kind === 'bots' ? 6 : 2,
  );
}

export function fieldwork(panel, ctx) {
  const { player, mode, open, execute, awards } = ctx;
  const projects = mode === 'projects',
    town = mode === 'tycoon';
  const i = ctx.index || 0,
    key = projects ? 'project-' + (i + 1) : town ? 'workshop-4' : 'workshop-3';
  const row = (player.data[key] ??= {});
  const stream = projects ? row.route ?? 0 : 0;
  const task = projects ? project(i, stream) : robots;
  const stores = player.data['workshop-4']?.settlement || initialStores;
  const lab = node('div', '', 'rover-stack'),
    drawing = node('div'),
    out = status('fieldOutput'),
    outcome = node('div'),
    banner = node('div');
  let scene;
  const starter = town ? 'samples = [0, 1, 2, 3, 3, 3]  # one shift' : task.starter;
  const commit = action('commitTown', 'Commit this shift', () => {
    if (!preview || JSON.stringify(player.data[key]?.settlement || initialStores) !== JSON.stringify(stores)) {
      out.textContent = 'Your settlement changed in another tab. Reopen Tycoon to check the latest shift.';
      return;
    }
    player.data[key].settlement = preview.next;
    player.data[key].solved = true;
    player.save();
    awards();
    open(mode);
  });
  let preview;
  function clear() {
    ctx.stop();
    preview = null;
    commit.hidden = true;
    outcome.replaceChildren();
    out.textContent = '';
  }
  const editor = createEditor(lab, run, (code) => {
    clear();
    player.data[key].code = code;
    player.save();
  });
  const draw = (vis) => {
    scene?.stop();
    scene = vis;
    drawing.replaceChildren(scene.panel);
  };
  editor.open(row.code ?? starter);
  function change(index) {
    player.data[key].route = index;
    player.save();
    open(mode, ctx.week, i);
  }
  if (projects) {
    const csv = () =>
      downloadFile(
        new File(
          [[task.columns, ...task.rows].map((a) => a.join(',')).join('\n') + '\n'],
          'rover-data-' + (i + 1) + '-' + stream + '.csv',
          { type: 'text/csv' },
        ),
      );
    panel.append(
      group(
        field('discipline', 'Project', options(disciplines), i, (v) => open(mode, ctx.week, +v)),
        field('incident', 'Scenario', options(streams), stream, (v) => change(+v)),
      ),
      node('strong', streams[stream] + ' · ' + task.title, 'rover-title'),
      note('Synthetic field data · ' + task.columns.join(' / ')),
      node('p', task.goal),
      note('Python loads the data below first. Leave your result as a list called samples.'),
      disclose('View data and constants', codeBlock(task.prefix)),
      group(
        action('getData', 'Download CSV', csv),
        action('disaster', 'Trigger a surprise incident', () =>
          change(stream === 0 ? 1 + Math.floor(Math.random() * 2) : stream === 1 ? 2 : 1),
        ),
      ),
    );
  } else if (town) {
    const turn = stores[0];
    draw(outpost(stores, 14));
    panel.append(
      node('strong', 'Mars Tycoon · ' + events[forecast(turn)], 'rover-title'),
      drawing,
      note('Coming next · ' + events[forecast(turn + 1)]),
      node(
        'p',
        'Plan six actions in samples. Build science while keeping food and energy at four or more at the end of the shift. Test a plan before committing.',
      ),
      codeBlock(
        '0   Farm       +12 food\n1   Solar      +12 energy\n2   Recruit    +1 person, −2 food (up to 10 people)\n3   Research   +1 science per person, −2 energy\n4   Shield     block dust and leaks for 3 actions, −1 energy',
      ),
      note(
        'After each action subtract 1 food per 3 people and 1 energy per 4 people, rounding up. Stores hold 60 each. No resource can go below zero.',
      ),
    );
  } else
    panel.append(
      node('strong', 'Rover workshop · two robots, one class', 'rover-title'),
      node('p', task.goal),
      note('Return 8 pairs of A and B coordinates, interleaved in samples.'),
    );
  const prefix = town
    ? 'turn, food, power, people, science, shield = ' +
      JSON.stringify(stores) +
      '\nweather = ' +
      forecast(stores[0]) +
      '\n'
    : projects
    ? task.prefix
    : '';
  if (town) panel.append(codeBlock(prefix), note('weather · 0 clear, 1 dust, 2 leak, 3 festival, 4 supply drop'));
  const play = action('runToday', town ? 'Preview shift' : 'Run model', run);
  commit.hidden = true;
  async function run() {
    if (play.disabled) return;
    clear();
    play.disabled = true;
    const response = await execute(prefix + editor.read(), out);
    play.disabled = false;
    if (!response) return;
    const a = response.samples;
    if (town) {
      const trial = simulateTown(stores, a);
      out.textContent = trial.text;
      if (trial.ok) {
        preview = trial;
        commit.hidden = false;
        draw(outpost(trial.next, 14, trial.frames));
      }
      return;
    }
    const report = projectReport(projects ? task : { expected: robotTarget }, a);
    out.textContent = report.text + (response.text ? ' ' + response.text : '');
    if (a?.length === (projects ? task.expected.length : robotTarget.length))
      draw(plot(projects ? i : 'bots', a, projects ? task.label : 'Rendezvous · positions'));
    if (report.ok) {
      const result = player.data[key];
      result.solved = true;
      result[['guided', 'practised', 'decoded'][stream]] = true;
      player.save();
      awards();
      if (projects)
        outcome.append(
          node(
            'strong',
            [result.guided, result.practised, result.decoded].filter(Boolean).length + ' / 3 scenarios solved',
          ),
          action('nextIncident', 'Try another scenario', () => change((stream + 1) % 3)),
        );
    }
  }
  banner.append(
    lab,
    group(
      play,
      commit,
      action('restoreModel', 'Restore starter', () => editor.reset(starter)),
    ),
    out,
    outcome,
  );
  panel.append(box(banner));
  if (!town)
    panel.append(
      drawing,
      disclose(
        'A way to think about it',
        note(projects ? task.why : 'In drive, look up the step on self. Each object has a different value.'),
        disclose(
          'Show an example solution',
          codeBlock(projects ? task.solution : starter.replace('self.x += 1', 'self.x += self.step')),
        ),
      ),
    );
  return () => {
    scene?.stop();
    editor.destroy();
  };
}

export function matrix(panel, ctx) {
  let op = 0,
    factor = 3;
  const values = [2, 5, 1, 7, 3, 4, 1, 6, 9],
    grid = node('div', '', 'rover-stack'),
    source = codeBlock(''),
    output = codeBlock(''),
    result = status('matrixResult');
  const param = field(
    'matrixFactor',
    'Factor or threshold',
    Array.from({ length: 11 }, (_, n) => [n, n]),
    factor,
    (v) => {
      factor = +v;
      update();
    },
  );
  for (let i = 0; i < 3; i++)
    grid.append(
      group(
        ...values.slice(3 * i, 3 * i + 3).map((v, j) =>
          field(
            'matrix' + i + j,
            'a[' + i + ', ' + j + ']',
            Array.from({ length: 20 }, (_, n) => [n - 9, n - 9]),
            v,
            (n) => {
              values[i * 3 + j] = +n;
              update();
            },
          ),
        ),
      ),
    );
  function update() {
    ctx.stop();
    result.textContent = '';
    param.hidden = ![2, 4].includes(op);
    const { code, cols, expected } = matrixOf(values, op, factor);
    source.textContent = code;
    output.textContent = Array.from(
      { length: expected.length / cols },
      (_, j) =>
        '[ ' +
        expected
          .slice(cols * j, cols * (j + 1))
          .map((n) => String(n).padStart(3))
          .join('  ') +
        ' ]',
    ).join('\n');
  }
  panel.append(
    node('strong', 'NumPy playground', 'rover-title'),
    note('Change a cell and predict what will move. Row and column indices start at zero.'),
    box(grid),
    group(
      field('matrixOp', 'Operation', options(matrixActions), op, (v) => {
        op = +v;
        update();
      }),
      param,
    ),
    source,
    node('strong', 'Preview'),
    output,
    action('runToday', 'Verify in NumPy', async () => {
      const response = await ctx.execute(source.textContent, result);
      if (response)
        result.textContent =
          (projectReport(matrixOf(values, op, factor), response.samples).ok
            ? 'NumPy matches the preview. '
            : 'Check the preview. ') + response.text;
    }),
    result,
  );
  update();
}
export function sorting(panel) {
  const input = node('input'),
    label = node('label', 'Elevation samples · 3–14 whole numbers from 1 to 99');
  label.htmlFor = input.id = 'raceValues';
  input.value = '5, 2, 9, 1, 7, 3, 6, 4';
  const stage = node('div'),
    out = status('compareResults');
  let art;
  function race() {
    const a = input.value
      .trim()
      .split(/[,\s]+/)
      .map(Number);
    if (a.length < 3 || a.length > 14 || a.some((n) => !Number.isInteger(n) || n < 1 || n > 99)) {
      out.textContent = 'Use 3–14 numbers from 1 to 99.';
      return;
    }
    const races = sortRace(a),
      n = Math.max(...races.map((v) => v.frames.length));
    art?.stop();
    out.textContent = races
      .map((v) => v.kind + ' · ' + v.frames.length + ' comparisons · ' + v.swaps + ' swaps')
      .join(' / ');
    art = animation(
      'All three sort to ' + races[0].output.join(', ') + '. Gold marks the compared values.',
      ({ rect: r, text: t }, p) => {
        const k = Math.min(n - 1, Math.floor(p * n));
        races.forEach(({ frames, kind }, j) => {
          const y = 70 + j * 74,
            f = frames[Math.min(k, frames.length - 1)];
          t(kind, 14, y - 25, 3, 18);
          t(Math.min(k + 1, frames.length) + ' / ' + frames.length, 14, y, 5);
          f.a.forEach((v, i) => {
            const x = 177 + (i * 489) / a.length;
            r(
              x,
              y,
              400 / a.length,
              (-47 * v) / Math.max(...a),
              k < frames.length && [f.i, f.j].includes(i) ? 4 : 5,
            );
            t(String(v), x + 2, y - 50, 3, 13);
          });
        });
      },
      Math.max(4, n / 5),
    );
    const slider = node('input');
    slider.type = 'range';
    slider.min = 1;
    slider.max = n;
    slider.value = 1;
    slider.setAttribute('aria-label', 'Inspect comparison');
    const detail = note('');
    slider.oninput = () => {
      art.stop();
      art.seek((+slider.value - 1) / n);
      detail.textContent =
        'Comparison ' +
        slider.value +
        ' · ' +
        races.map((r) => r.kind + ' ' + (r.frames[slider.value - 1]?.a || r.output).join(' ')).join(' / ');
    };
    stage.replaceChildren(art.panel, slider, detail);
  }
  panel.append(
    node('strong', 'Algorithm race', 'rover-title'),
    note(
      'One comparison per beat. Insertion moves each item into a sorted prefix. Bubble moves the largest remaining item to the end. Selection finds each minimum.',
    ),
    label,
    input,
    group(
      action('goSort', 'Race', race),
      action('easySort', 'Already sorted', () => {
        input.value = '1 2 3 4 5 6 7 8';
        race();
      }),
      action('reverseSort', 'Reverse order', () => {
        input.value = '8 7 6 5 4 3 2 1';
        race();
      }),
    ),
    stage,
    out,
    note(
      'Worst case for all three is quadratic, O(n²). On sorted data, insertion and early-exit bubble do a single linear pass. Selection still compares n(n−1)/2 pairs.',
    ),
  );
  race();
  return () => art?.stop();
}
