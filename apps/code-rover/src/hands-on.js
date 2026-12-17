import { action, node, box, group, note, field, status, disclose, codeBlock } from './study-tools.js';
import { editor } from './rescue-base.js';
import { cue } from './crew-audio.js';
import { palette } from './voyage-art.js';
import { personalCoach } from './flight-coach.js';

export const experiments = [
  'Memory bay',
  'Loop canyon',
  'Function factory',
  'NumPy painter',
  'Sketch the flight',
  'Robot assembly',
  'Storm simulator',
];
export const experimentFor = (w) => [0, 0, 2, 1, 0, 1, 2, 3, 4, 4, 4, 5, 6, 1][w - 1];
export const initial = (i) =>
  [[0, 0], [1, 1, 1], [0, 0], Array(12).fill(0), [0, 0, 0, 0, 0], [5, 5, 1], [3000, 40, 17]][i].slice();
const machines = ['x + 3', 'x * 2', 'x ** 2'];
const transform = (v, k) => [v + 3, v * 2, v ** 2][k];
const triples = [2, 7, 4, 1, 5, 3, 8, 9, 6, 4, 2, 8];
export function storm(count, risk, state) {
  let safe = 0;
  const samples = [];
  for (let i = 0; i < count; i++) {
    state = (state * 48271) % 2147483647;
    safe += Number(state % 100 >= risk);
    if ((i + 1) % (count / 50) === 0) samples.push(Math.round((100 * safe) / (i + 1)));
  }
  return { safe, samples };
}
export function buildExample(i, a) {
  const [x, y, z] = a;
  if (i === 0)
    return [
      'Store 6 in fuel and 2 in reserve. Launch when fuel − reserve is 4.',
      'fuel = ' + x + '\nreserve = ' + y + '\nprint(fuel - reserve)',
      x - y,
      x === 6 && y === 2,
      'Assign with =. A later assignment changes only that name.',
    ];
  if (i === 1)
    return [
      'Drive east to column 2, north to row 2, then east to the dock at (5, 2). Stay on the lit path.',
      'x = y = 0\nfor dx, dy, steps in [(1,0,' +
        x +
        '), (0,1,' +
        y +
        '), (1,0,' +
        z +
        ')]:\n    for _ in range(steps):\n        x += dx\n        y += dy\nprint(x, y)',
      x + z + ' ' + y,
      x === 2 && y === 2 && z === 3,
      'range(3) moves three times. Count edges between stops, starting at zero.',
    ];
  if (i === 2) {
    const first = transform(4, x),
      last = transform(first, y);
    return [
      'Wire two machines. Feed 4 through both to produce 14.',
      'def first(x):\n    return ' +
        machines[x] +
        '\ndef second(x):\n    return ' +
        machines[y] +
        '\nprint(second(first(4)))',
      last,
      last === 14,
      'The output of first becomes the input to second. Try reversing the order.',
    ];
  }
  if (i === 3) {
    const coords = triples.filter((_, j) => a[j]);
    const ready = a.every((v, j) => !!v === (j % 4 === 1));
    const selection = ready
      ? 'a[:, 1]'
      : 'a[np.array(' + JSON.stringify([a.slice(0, 4), a.slice(4, 8), a.slice(8)]) + ', dtype=bool)]';
    return [
      'Paint the second column only. Watch the mask simplify to a slice. Sum the selected readings.',
      'import numpy as np\na = np.array([[2,7,4,1],[5,3,8,9],[6,4,2,8]])\nselected = ' +
        selection +
        '\nprint(int(selected.sum()))',
      coords.reduce((s, n) => s + n, 0),
      ready,
      'Count columns from zero. The colon in the first position includes every row.',
    ];
  }
  if (i === 4)
    return [
      'Draw the five heights for y = x × (4 − x), for x from 0 to 4. Check your prediction by running the plot.',
      'import matplotlib.pyplot as plt\nx = list(range(5))\ny = [t * (4-t) for t in x]\nplt.plot(x, y, marker="o")\nplt.xlabel("Time (s)")\nplt.ylabel("Height (m)")\nprint(*y)\nplt.show()',
      '0 3 4 3 0',
      a.join() === '0,3,4,3,0',
      'At two seconds the factors are equal. What happens on either side?',
    ];
  if (i === 5)
    return [
      'Build two bots. Start with equal charge and spend 3 on Astra alone. Finish with 4 and 7.',
      'class Bot:\n    def __init__(self, charge):\n        self.charge = charge\n    def drive(self, cost):\n        self.charge -= cost\nastra = Bot(' +
        x +
        ')\nnova = Bot(' +
        y +
        ')\nastra.drive(' +
        z +
        ')\nprint(astra.charge, nova.charge)',
      x - z + ' ' + y,
      x === 7 && y === 7 && z === 3,
      'Each constructor call creates a new object. Watch which bar changes when one bot moves.',
    ];
  const { safe } = storm(...a);
  return [
    'Simulate at least 3,000 trips with 30% storm risk. Compare seeds. The line shows the running percentage returned safely.',
    'state = ' +
      z +
      '\nsafe = 0\nfor trip in range(' +
      x +
      '):\n    state = state * 48271 % 2147483647\n    if state % 100 >= ' +
      y +
      ':\n        safe += 1\nprint(safe)',
    safe,
    x >= 3000 && y === 30,
    'Each pseudo-random draw from 0 to 99 models one trip. A finite sample can differ from the expected 70%.',
  ];
}
function graph(canvas, i, a) {
  const [x, y, z] = a;
  const c = canvas.getContext('2d');
  c.fillStyle = palette[0];
  c.fillRect(0, 0, 600, 252);
  const line = (from, to, k, width = 3) => {
    c.strokeStyle = palette[k];
    c.lineWidth = width;
    c.lineCap = 'round';
    c.beginPath();
    c.moveTo(...from);
    c.lineTo(...to);
    c.stroke();
  };
  const label = (s, u, v, k = 3) => {
    c.fillStyle = palette[k];
    c.textAlign = 'center';
    c.font = 'bold 18px system-ui';
    c.fillText(s, u, v);
  };
  const disc = (u, v, r, k = 4) => {
    c.fillStyle = palette[k];
    c.beginPath();
    c.arc(u, v, r, 0, Math.PI * 2);
    c.fill();
  };
  const path = (pts, k) => pts.slice(1).forEach((p, j) => line(pts[j], p, k, 5));
  let description;
  if (i === 1) {
    const loc = (u, v) => [50 + u * 62, 211 - v * 46];
    for (let u = 0; u <= 8; u++) for (let v = 0; v <= 4; v++) disc(...loc(u, v), 4, 1);
    const track = [
      [0, 0],
      [2, 0],
      [2, 2],
      [5, 2],
    ].map((p) => loc(...p));
    path(track, 5);
    const route = [
      [0, 0],
      [x, 0],
      [x, y],
      [x + z, y],
    ].map((p) => loc(...p));
    path(route, 4);
    route.forEach((p) => disc(...p, 8));
    disc(...route[3], 13, 3);
    label('DOCK', 360, 94);
    description =
      'Your route · (0, 0) → (' + x + ', 0) → (' + x + ', ' + y + ') → (' + (x + z) + ', ' + y + ')';
  } else if (i === 4 || i === 6) {
    const plot = i === 4,
      values = plot ? a : storm(...a).samples;
    const px = (j) => 50 + (500 * j) / (values.length - 1),
      py = (v) => 209 - (172 * v) / (plot ? 4 : 100);
    for (let j = 0; j <= 4; j++) {
      line([50, 37 + j * 43], [550, 37 + j * 43], 1);
      label(String((4 - j) * (plot ? 1 : 25)), 24, 43 + j * 43, 2);
      label(String(j * (plot ? 1 : x / 4)), 50 + j * 125, 237, 2);
    }
    if (!plot) line([50, py(100 - y)], [550, py(100 - y)], 4);
    const points = values.map((v, j) => [px(j), py(v)]);
    path(points, 5);
    if (plot) points.forEach((p) => disc(...p, 10));
    description = plot
      ? 'My predicted heights · ' + a.join(', ') + ' m'
      : storm(...a).safe +
        ' safe out of ' +
        x +
        ' · expected ' +
        (100 - y) +
        '% · observed ' +
        values.at(-1) +
        '%';
  } else {
    const values = i === 2 ? [4, transform(4, x), transform(transform(4, x), y)] : i === 5 ? [x - z, y] : a;
    const titles =
      i === 2 ? ['Input', machines[x], machines[y]] : i === 5 ? ['Astra', 'Nova'] : ['fuel', 'reserve'];
    values.forEach((v, j) => {
      const u = (600 / values.length) * (j + 0.5);
      if (j) label(i === 2 ? '→' : '·', u - 300 / values.length, 125, 2);
      label(titles[j], u, 48);
      if (i === 5) {
        c.fillStyle = palette[j ? 4 : 5];
        c.fillRect(u - 44, 72, 88, 65);
        c.fillStyle = palette[0];
        c.fillRect(u - 37, 81, 74, 31);
        for (const d of [-18, 18]) disc(u + d, 97, 7, 3);
        for (let k = 0; k < 9; k++) line([u - 67 + 16 * k, 160], [u - 67 + 16 * k, 173], k < v ? 5 : 1, 10);
      } else {
        disc(u, 130, 53, 1);
        disc(u, 130, 46, j ? 7 : 5);
        disc(u, 130, 41, 0);
      }
      label(String(v), u, i === 5 ? 210 : 137);
    });
    description = titles.map((s, j) => s + ' = ' + values[j]).join(' · ');
  }
  canvas.setAttribute('aria-label', description);
  return description;
}
export function hands(panel, ctx) {
  const { week: w, player, open, execute } = ctx;
  const lab = experimentFor(w);
  let active = lab;
  const stage = node('div', '', 'rover-stack');
  panel.append(
    field(
      'labTopic',
      'Make it move',
      experiments.map((title, i) => [i, title]),
      lab,
      (v) => {
        active = +v;
        load();
      },
    ),
    stage,
  );
  function load() {
    ctx.stop();
    const i = active,
      a = initial(i);
    const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
    canvas.width = 600;
    canvas.height = 252;
    canvas.setAttribute('role', 'img');
    const controls = box(),
      readout = note(''),
      feedback = status('labFeedback'),
      plot = node('img', '', 'rover-plot');
    plot.hidden = true;
    plot.alt = 'Python result · flight height versus time';
    const record = 'orbit-' + [1, 4, 3, 8, 9, 12, 13][i];
    const draft = () => (player.data[record] ??= {});
    const source = editor(
      'labSource',
      'Python from your design',
      player.data[record]?.code || '',
      (value) => {
        draft().code = value;
        player.save();
        edited = true;
        revision++;
        feedback.textContent = 'Your own experiment · load the design to replace this draft.';
      },
    );
    let edited = Boolean(source.value),
      revision = 0;
    const code = codeBlock('');
    const buttons = [];
    const goal = buildExample(i, a)[0];
    function refresh() {
      ctx.stop();
      revision++;
      const [, program] = buildExample(i, a);
      code.textContent = program;
      if (!edited) source.value = program;
      if (i === 3) {
        buttons.forEach((b, j) => {
          b.setAttribute('aria-pressed', String(!!a[j]));
          b.textContent = (a[j] ? '✓' : '') + triples[j];
          b.classList.toggle('active', !!a[j]);
        });
        readout.textContent = 'Selected · ' + (triples.filter((_, j) => a[j]).join(', ') || 'none');
      } else readout.textContent = graph(canvas, i, a);
      feedback.textContent = edited ? 'Your edit is preserved. Load the design to replace it.' : '';
      plot.hidden = true;
    }
    if (i === 0) {
      let held = 2;
      const cargo = [2, 4, 6].map((n) => {
        const b = action('cargo' + n, n + ' units', () => {
          held = n;
          cargo.forEach((k) => k.setAttribute('aria-pressed', String(k === b)));
        });
        b.draggable = true;
        b.ondragstart = (ev) => {
          ev.dataTransfer.setData('application/x-rover', String(n));
          b.click();
        };
        return b;
      });
      cargo[0].click();
      controls.append(
        note('Drag a value onto a slot, or choose a value and press a slot.'),
        group(...cargo),
        group(
          ...['fuel', 'reserve'].map((name, j) => {
            const b = action('store' + j, 'Store in ' + name, () => {
              a[j] = held;
              refresh();
            });
            b.ondragover = (ev) => ev.preventDefault();
            b.ondrop = (ev) => {
              ev.preventDefault();
              if (+ev.dataTransfer.getData('application/x-rover') === held) b.click();
            };
            return b;
          }),
        ),
      );
    } else if (i === 3) {
      controls.append(note('Rows run down. Columns run across. Tap cells to paint or erase.'));
      for (let r = 0; r < 3; r++) {
        const row = node('div', '', 'nd-row');
        for (let k = 0; k < 4; k++) {
          const j = r * 4 + k;
          const b = action('tile' + j, '', () => {
            a[j] = 1 - a[j];
            refresh();
          });
          b.classList.add('nd-btn-sm');
          b.setAttribute('aria-label', 'Row ' + r + ' column ' + k + ', value ' + triples[j]);
          row.append(b);
          buttons.push(b);
        }
        controls.append(row);
      }
    } else {
      const labels = {
        1: ['East', 'North', 'East again'],
        2: ['First machine', 'Second machine'],
        4: ['0 s', '1 s', '2 s', '3 s', '4 s'],
        5: ['Astra charge', 'Nova charge', 'Drive cost'],
        6: ['Trips', 'Risk (%)', 'Seed'],
      }[i];
      const fields = labels.map((name, j) => {
        const nums = (lo, hi) => Array.from({ length: hi - lo + 1 }, (_, k) => k + lo);
        const values =
          i === 1
            ? nums(0, 4)
            : i === 2
            ? machines
            : i === 4
            ? nums(0, 4)
            : i === 5
            ? j === 2
              ? nums(0, 4)
              : nums(4, 9)
            : [
                [100, 1000, 3000, 10000],
                [10, 20, 30, 40, 50],
                [17, 31, 53, 91],
              ][j];
        return field(
          'setLab' + j,
          name,
          values.map((v, k) => [i === 2 ? k : v, v]),
          a[j],
          (v) => {
            a[j] = +v;
            refresh();
          },
        );
      });
      controls.append(group(...fields));
      if (i === 4) {
        controls.prepend(note('Sketch on the graph or choose a height at each second.'));
        const ink = (ev) => {
          const r = canvas.getBoundingClientRect();
          const bound = (n) => Math.max(0, Math.min(4, Math.round(n)));
          const j = bound((((ev.clientX - r.left) * 600) / r.width - 50) / 125);
          a[j] = bound((209 - ((ev.clientY - r.top) * 252) / r.height) / 43);
          fields[j].querySelector('select').value = String(a[j]);
          refresh();
        };
        canvas.style.touchAction = 'none';
        canvas.onpointerdown = ink;
        canvas.onpointermove = (ev) => {
          if (ev.buttons === 1) ink(ev);
        };
      }
    }
    const run = action('runDesign', 'Test in Python', async () => {
      const before = revision;
      const [, program, expected, done, hint] = buildExample(i, a);
      run.disabled = true;
      const result = await execute(source.value, feedback);
      run.disabled = false;
      if (!result || before !== revision) return;
      if (result.image) {
        plot.hidden = false;
        plot.src = 'data:image/png;base64,' + result.image;
      }
      const matches = result.text.trim() === String(expected);
      if (done && matches && source.value === program) {
        const row = draft();
        row.medals = (row.medals || 0) | 1;
        player.save();
        cue();
        feedback.textContent = 'Design verified · ' + expected + ' · visual badge earned.';
      } else
        feedback.textContent =
          'Python printed ' +
          result.text.trim() +
          ' · ' +
          (source.value !== program
            ? 'Experiment recorded on screen. Load the design to check the visual challenge.'
            : hint);
    });
    const reload = action('refreshCode', 'Load design into editor', () => {
      if (
        edited &&
        source.value &&
        source.value !== code.textContent &&
        !confirm('Replace your Python draft with the current visual design?')
      )
        return;
      draft().code = '';
      player.save();
      edited = false;
      refresh();
    });
    const side = box(
      node('strong', 'Python from your design'),
      source,
      group(run, action('stopDesign', 'Stop', ctx.stop)),
      feedback,
      plot,
      disclose('Current design · compare with edits', code, reload),
    );
    const row = node('div', '', 'rover-grid');
    row.append(box(...(i === 3 ? [] : [canvas]), readout, controls), side);
    stage.replaceChildren(
      node('strong', experiments[i], 'rover-title'),
      note(goal),
      row,
      personalCoach(ctx),
      group(
        action('goMission', 'Try the week’s mission', () => ctx.mission(w)),
        action('handsReview', 'Paper practice', () => open('written', w)),
      ),
    );
    refresh();
  }
  load();
}
