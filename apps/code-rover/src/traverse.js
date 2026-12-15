import { action, box, group, note, disclose, node, field, codeBlock, status } from './study-tools.js';
import { topic, traceCard } from './study-bank.js';
import { createEditor } from './editor.js';
import { palette } from './voyage-art.js';

export const stations = [
  [3, 6],
  [5, 3],
  [8, 2],
  [12, 3],
  [16, 2],
  [20, 3],
  [21, 6],
  [19, 9],
  [15, 10],
  [12, 8],
  [9, 10],
  [5, 9],
  [8, 6],
  [14, 5],
];
export const vaults = [
  [1, 1],
  [22, 10],
  [11, 5],
];
const skins = ['Lunar ivory', 'Solar gold', 'Aurora mint', 'Ember red'];
const paints = [3, 4, 5, 6];
const offset = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];
const point = (index) => [index % 24, Math.floor(index / 24)];
const cell = ([x, y]) => x + 24 * y;
const distance = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);
export function drivePath(start, commands) {
  if (!Array.isArray(commands) || !commands.length || commands.length > 60) return null;
  const path = [start];
  for (const id of commands) {
    if (!Number.isInteger(id) || id < 0 || id > 3) return null;
    const [dx, dy] = offset[id],
      [x, y] = path.at(-1);
    if (x + dx < 0 || x + dx >= 24 || y + dy < 0 || y + dy >= 12) return null;
    path.push([x + dx, y + dy]);
  }
  return path;
}
export const autoPath = ([x, y], [a, b]) => [
  ...Array(Math.abs(a - x)).fill(a < x ? 2 : 0),
  ...Array(Math.abs(b - y)).fill(b < y ? 3 : 1),
];
export const robotStarter =
  '# 0 east, 1 south, 2 west, 3 north\n# dx and dy are signed distances to your target\ndef plan(dx, dy):\n    steps = [0 if dx > 0 else 2] * abs(dx)\n    # Add the vertical moves here\n    return steps\n\nsamples = plan(dx, dy)';
export const robotModel = robotStarter.replace(
  '# Add the vertical moves here',
  'steps += [1 if dy > 0 else 3] * abs(dy)',
);
export function programFor(origin, goal, code) {
  return 'dx = ' + (goal[0] - origin[0]) + '\ndy = ' + (goal[1] - origin[1]) + '\n' + code;
}
const sx = (x) => 36 + x * 36,
  sy = (y) => 112 + y * 27;
const colours = palette;
export function worldCanvas() {
  const c = node('canvas', '', 'nd-plot-canvas rover-plot');
  c.width = 900;
  c.height = 450;
  c.setAttribute('role', 'img');
  return c;
}
// The landscape is drawn once, then reused while the rover and its scout travel.
function terrain() {
  const img = worldCanvas(),
    c = img.getContext('2d');
  const grad = c.createLinearGradient(0, 0, 0, 450);
  for (const [v, k] of [
    [0, 0],
    [0.17, 1],
    [0.22, 7],
    [0.67, 1],
    [1, 0],
  ])
    grad.addColorStop(v, colours[k]);
  c.fillStyle = grad;
  c.fillRect(0, 0, 900, 450);
  let seed = 236;
  const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
  for (let i = 0; i < 157; i++) {
    c.fillStyle = colours[i % 2 ? 2 : 3];
    c.fillRect(random() * 900, random() * 95, i % 4 ? 1 : 2, 1);
  }
  function disk(x, y, w, h, col) {
    c.fillStyle = colours[col];
    c.beginPath();
    c.ellipse(x, y, w, h, 0, 0, Math.PI * 2);
    c.fill();
  }
  disk(732, 65, 43, 43, 4);
  disk(732, 65, 39, 39, 3);
  for (let j = 0; j < 3; j++) {
    c.beginPath();
    c.moveTo(0, 108);
    for (let x = 0; x < 960; x += 21) c.lineTo(x, 71 + j * 13 - random() * 24 + Math.sin(x / 45 + j) * 9);
    c.lineTo(930, 115);
    c.fillStyle = colours[[6, 7, 1][j]];
    c.fill();
  }
  for (let i = 0; i < 380; i++) {
    const x = random() * 900,
      y = 113 + random() * 323,
      r = 2 + random() ** 4 * 24;
    c.globalAlpha = 0.33;
    disk(x, y, r, r * 0.34, 7);
    disk(x, y - 2, r, r * 0.34, 0);
  }
  c.globalAlpha = 1;
  for (let i = 0; i < 288; i++) {
    const [x, y] = point(i);
    disk(sx(x), sy(y), 1.6, 1.6, 2);
  }
  for (let i = 0; i < 18; i++) {
    const x = 25 + random() * 845,
      y = 103 + random() * 295;
    if (stations.some(([a, b]) => Math.abs(sx(a) - x) < 39 && Math.abs(sy(b) - y) < 35)) continue;
    for (let j = 0; j < 3; j++) {
      const h = 7 + random() * 15,
        u = x + 12 * j;
      disk(u + 3, y + 5, 13, 4, 0);
      c.beginPath();
      c.moveTo(u - 10, y + 3);
      c.lineTo(u - 4, y - h);
      c.lineTo(u + 5, y - h - 4);
      c.lineTo(u + 12, y);
      c.fillStyle = colours[7];
      c.fill();
      c.beginPath();
      c.moveTo(u - 10, y + 3);
      c.lineTo(u - 4, y - h);
      c.lineTo(u + 5, y - h - 4);
      c.lineTo(u, y);
      c.fillStyle = colours[2];
      c.fill();
    }
  }
  return img;
}
let background;
export function drawWorld(canvas, player, rover, scout, goal, track = [], title = 'CANDOR VALLEY') {
  const c = canvas.getContext('2d'),
    d = player.data,
    row = d['trail-1'] || {};
  const rect = (x, y, w, h, k) => {
    c.fillStyle = colours[k];
    c.fillRect(Math.round(x), Math.round(y), w, h);
  };
  const disk = (x, y, w, h, k) => {
    c.fillStyle = colours[k];
    c.beginPath();
    c.ellipse(x, y, w, h, 0, 0, Math.PI * 2);
    c.fill();
  };
  const text = (t, x, y, k = 3) => {
    c.fillStyle = colours[k];
    c.font = 'bold 16px monospace';
    c.fillText(t, x, y);
  };
  background ??= terrain();
  c.drawImage(background, 0, 0);
  c.beginPath();
  for (const [a, b] of stations) c.lineTo(sx(a), sy(b));
  c.lineWidth = 2;
  c.setLineDash([5, 6]);
  c.strokeStyle = colours[2];
  c.stroke();
  c.setLineDash([]);
  for (const [x, y] of track) disk(sx(x), sy(y), 3, 3, 5);
  stations.forEach(([a, b], i) => {
    const x = sx(a),
      y = sy(b),
      solved = d['week-' + (i + 1)]?.solved;
    const k = solved ? 5 : 4;
    if (goal && distance(goal, [a, b]) === 0) {
      disk(x, y, 26, 18, 5);
      disk(x, y, 24, 16, 0);
    }
    disk(x, y, 20, 8, 0);
    if (i % 3 === 0) {
      disk(x, y - 5, 15, 14, 2);
      rect(x - 14, y - 6, 28, 9, 1);
      rect(x - 11, y - 12, 22, 4, k);
    }
    if (i % 3 === 1) {
      rect(x - 8, y - 21, 16, 23, 7);
      rect(x - 5, y - 24, 10, 25, 2);
      rect(x - 3, y - 30, 5, 8, k);
      rect(x - 10, y - 17, 20, 5, 1);
    }
    if (i % 3 === 2) {
      rect(x - 2, y - 23, 4, 24, 3);
      for (let n = -1; n <= 1; n += 2) {
        rect(x + n * 10 - 7, y - 20, 14, 15, 2);
        rect(x + n * 10 - 6, y - 19, 11, 12, 7);
      }
    }
    rect(x - 11, y - 4, 23, 18, 0);
    text(String(i + 1).padStart(2, '0'), x - 10, y + 10, k);
  });
  vaults.forEach(([a, b], i) => {
    if (distance(rover, [a, b]) <= 3 || row.cache & (1 << i)) {
      disk(sx(a), sy(b), 12, 12, 5);
      text(row.cache & (1 << i) ? '★' : '?', sx(a) - 5, sy(b) + 5, 0);
    }
  });
  const x = sx(rover[0]),
    y = sy(rover[1]),
    paint = paints[row.finish || 0];
  disk(x, y + 5, 23, 7, 0);
  rect(x - 17, y - 17, 33, 16, paint);
  rect(x - 11, y - 25, 21, 10, paint);
  rect(x - 7, y - 23, 16, 7, 0);
  rect(x - 17, y - 33, 2, 18, 2);
  disk(x - 16, y - 34, 3, 3, 6);
  for (const h of [-12, 0, 12]) {
    disk(x + h, y, 6, 6, 0);
    disk(x + h, y, 3, 3, 2);
  }
  const u = sx(scout[0]) + 15,
    v = sy(scout[1]) - 15;
  disk(u, v + 15, 9, 4, 0);
  rect(u - 9, v - 7, 18, 13, 5);
  rect(u - 6, v - 4, 12, 6, 0);
  rect(u + 1, v - 3, 3, 3, 3);
  rect(u - 12, v - 1, 3, 6, 4);
  rect(u + 9, v - 1, 3, 6, 4);
  if (row.crew) {
    disk(u, v - 12, 6, 3, row.crew === 2 ? 4 : 5);
    rect(u - 1, v - 12, 2, 5, 3);
  }
  if (row.crew === 2) for (const h of [-15, 15]) disk(u + h, v, 3, 4, 4);
  rect(11, 5, Math.max(168, 11 * title.length + 16), 74, 0);
  text(title, 21, 26, 5);
  text('ROVER  ' + rover.map(Math.round).join(' / '), 21, 49);
  text('SCOUT  ' + scout.map(Math.round).join(' / '), 21, 71, 2);
  text('14 STATIONS', 758, 438, 3);
  canvas.setAttribute(
    'aria-label',
    title + ' · rover at ' + rover.map(Math.round).join(', ') + ' · scout at ' + scout.map(Math.round).join(', '),
  );
}
export function traverse(panel, { player, mission, week, execute, stop }) {
  const row = (player.data['trail-1'] ??= {});
  let pos = point(row.location ?? cell([2, 6])),
    scout = [...pos],
    target = week - 1,
    frame,
    moving = false,
    version = 0;
  const map = worldCanvas();
  map.id = 'valley';
  map.tabIndex = 0;
  const signal = status('proximity'),
    dock = box(),
    paint = node('div'),
    cellUI = box(),
    report = status('scoutResult');
  cellUI.id = 'robotProgram';
  const editor = createEditor(cellUI, run, (code) => {
    row.code = code;
    version++;
    player.save();
  });
  editor.open(row.code ?? robotStarter);
  const redraw = () => drawWorld(map, player, pos, scout, stations[target]);
  function reveal() {
    dock.replaceChildren();
    const i = stations.findIndex((p) => !distance(p, pos)),
      near = vaults.map((p) => distance(p, pos));
    const j = near.indexOf(0);
    const found = near
      .map((n, k) => [n, k])
      .filter(([, k]) => !(row.cache & (1 << k)))
      .sort(([a], [b]) => a - b)[0];
    const dir =
      found &&
      vaults[found[1]]
        .map((v, k) =>
          v === pos[k]
            ? ''
            : Math.abs(v - pos[k]) + ' ' + (v > pos[k] ? ['east', 'south'][k] : ['west', 'north'][k]),
        )
        .filter(Boolean)
        .join(' and ');
    signal.textContent =
      'Rover ' + pos.join(', ') + ' · ' + (found ? 'Signal · ' + (dir || 'here') : 'All three caches recovered');
    if (i >= 0)
      dock.append(action('enterStation', 'Week ' + (i + 1) + ' · ' + topic(i + 1), () => mission(i + 1)));
    if (j >= 0 && !(row.cache & (1 << j))) {
      const q = traceCard([4, 8, 12][j], 2 + j),
        answer = node('input'),
        out = status('vaultFeedback');
      answer.setAttribute('aria-label', 'Signal lock output');
      dock.append(
        node('strong', 'Hidden relay · Predict the output to unlock ' + skins[j + 1]),
        codeBlock(q.code),
        answer,
        action('unlockCache', 'Decode signal', () => {
          if (answer.value.trim() !== q.answer) {
            out.textContent = q.steps.at(-2)[1];
            return;
          }
          row.cache = (row.cache || 0) | (1 << j);
          row.finish = j + 1;
          player.save();
          finish();
          redraw();
          reveal();
        }),
        out,
      );
    } else if (i < 0)
      dock.append(
        note(
          j >= 0
            ? 'Cache recovered · ' + skins[j + 1]
            : 'Drive to a numbered outpost or follow the hidden signal.',
        ),
      );
  }
  function finish() {
    paint.replaceChildren(
      field(
        'livery',
        'Rover paint',
        skins.flatMap((n, i) => (!i || row.cache & (1 << (i - 1)) ? [[i, n]] : [])),
        row.finish || 0,
        (v) => {
          row.finish = +v;
          player.save();
          redraw();
        },
      ),
    );
  }
  function travel(path, bot) {
    if (!path || moving) return;
    moving = true;
    version++;
    const begin = performance.now(),
      reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    function step(t) {
      const done = path.length - 1,
        at = reduced ? done : Math.min(done, Math.max(0, (t - begin) / 105)),
        i = Math.floor(at);
      const a = path[i],
        b = path[Math.min(done, i + 1)],
        here = a.map((v, k) => v + (b[k] - v) * (at - i));
      drawWorld(map, player, bot ? pos : here, bot ? here : scout, stations[target], path.slice(0, i + 1));
      if (at < done) {
        frame = requestAnimationFrame(step);
        return;
      }
      moving = false;
      if (bot) {
        scout = path.at(-1);
        const hit = !distance(scout, stations[target]);
        report.textContent =
          'Scout at ' +
          scout.join(', ') +
          ' · ' +
          done +
          ' steps · ' +
          (hit ? 'Beacon reached!' : 'Try again from the rover. Target ' + stations[target].join(', '));
        if (hit) {
          const skill = done > distance(path[0], scout) ? 2 : 1;
          if (skill > (row.crew || 0)) {
            row.crew = skill;
            report.textContent +=
              skill === 2
                ? ' Survey detour · golden scout fins unlocked!'
                : 'Scout antenna unlocked! Try a scenic route to earn fins.';
          }
          (player.data['trail-' + (target + 1)] ??= {}).solved = true;
          player.save();
          redraw();
        }
      } else {
        pos = path.at(-1);
        row.location = cell(pos);
        player.save();
        reveal();
      }
    }
    step(begin);
  }
  const move = (i) => {
    if (!moving) travel(drivePath(pos, [i]), false);
  };
  map.onkeydown = (e) => {
    const key = e.key.toLowerCase(),
      i = ['arrowright', 'arrowdown', 'arrowleft', 'arrowup'].indexOf(key);
    const id = i < 0 ? ['d', 's', 'a', 'w'].indexOf(key) : i;
    if (id < 0) return;
    e.preventDefault();
    move(id);
  };
  const go = (p) => {
    if (!distance(pos, p)) return reveal();
    travel(drivePath(pos, autoPath(pos, p)), false);
  };
  map.onclick = (e) => {
    const b = map.getBoundingClientRect(),
      x = Math.round((((e.clientX - b.left) * 900) / b.width - 36) / 36),
      y = Math.round((((e.clientY - b.top) * 450) / b.height - 112) / 27);
    if (x >= 0 && x < 24 && y >= 0 && y < 12) go([x, y]);
  };
  async function run() {
    if (moving) return;
    const origin = distance(pos, stations[target]) ? pos : [2, 6],
      seq = version,
      goal = stations[target];
    const reply = await execute(programFor(origin, goal, editor.read()), report);
    if (!reply || version !== seq || !panel.isConnected) return;
    const path = drivePath(origin, reply.samples);
    if (!path) {
      report.textContent = 'Use 1–60 steps numbered 0 through 3. Stay within the map.';
      return;
    }
    travel(path, true);
  }
  const destination = field(
    'beacon',
    'Navigation target',
    stations.map(([x, y], i) => [i, 'W' + (i + 1) + ' · ' + topic(i + 1) + ' (' + x + ', ' + y + ')']),
    target,
    (v) => {
      if (moving) {
        destination.querySelector('select').value = String(target);
        return;
      }
      version++;
      target = +v;
      redraw();
    },
  );
  panel.append(
    node('strong', 'Candor Valley · free drive', 'rover-title'),
    map,
    signal,
    group(...['East →', 'South ↓', 'West ←', 'North ↑'].map((n, i) => action('drive' + i, n, () => move(i)))),
    group(
      destination,
      action('autoDrive', 'Drive to target', () => go(stations[target])),
      paint,
    ),
    note('Tap the map or focus it and drive with arrows or WASD. North decreases y.'),
    dock,
    box(
      node('strong', 'Program your scout'),
      note('Write a route to the target. Start at your rover, or at base (2, 6) if already there.'),
      cellUI,
      group(
        action('scoutRun', 'Run scout', run),
        action('scoutStop', 'Stop Python', stop),
        action('scoutReset', 'Reset program', () => editor.reset(robotStarter)),
      ),
      report,
      disclose(
        'Route hint',
        note('Move south for positive dy, north for negative dy. Use abs(dy) steps.'),
        codeBlock(robotModel),
      ),
    ),
  );
  finish();
  reveal();
  redraw();
  return () => {
    version++;
    cancelAnimationFrame(frame);
    editor.destroy();
  };
}
