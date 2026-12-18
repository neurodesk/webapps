import { animation, palette } from './voyage-art.js';
import { node, group, action } from './study-tools.js';
import { garages } from './festival.js';
import { stations } from './interactive.js';
const colours = [2, 4, 5, 6];

export function matrixScene(demand, extent, stage = -1) {
  const [width, column, threshold, delta] = demand;
  const rows = Math.ceil(extent / width);
  const dx = 604 / width,
    dy = 188 / rows;
  const alt =
    rows +
    ' rows × ' +
    width +
    ' columns · ' +
    [
      'read left to right, cycling from 0 to 9',
      'column ' + column + ' selected in every row',
      'values greater than ' + threshold + ' selected',
      'add column index + ' + delta + ' to each reading',
    ][stage + 1];
  return animation(
    alt,
    ({ rect, text }, t) => {
      text(stage < 0 ? 'ARRAY  /  BEFORE' : ['SLICE', 'BOOLEAN MASK', 'BROADCAST'][stage], 38, 15, 2, 13);
      for (let r = 0; r < rows; r++)
        for (let c = 0; c < width; c++) {
          const value = (r * width + c) % 10;
          const on = r < rows * t && [c === column, value > threshold, true][stage];
          const x = 38 + dx * c,
            y = 33 + dy * r;
          rect(x, y, dx - 1, dy - 1, on ? [5, 4, 2][stage] : 1);
          if (dy >= 13 && dx >= 16)
            text(
              on && stage === 2 ? value + c + delta : value,
              x + dx / 2 - 5,
              y + dy / 2 + 4,
              on ? 0 : 3,
              Math.min(19, dy * 0.72, dx * 0.6),
            );
          if (!r && c % Math.ceil(width / 15) === 0) text(c, x + dx / 2 - 4, 29, 3, 10);
          if (!c && r % Math.ceil(rows / 10) === 0) text(r, 12, y + dy / 2 + 4, 3, 11);
        }
    },
    stage < 0 ? 0.01 : 2.2,
  ).panel;
}

export function marketChart(prices, description) {
  return animation(
    description,
    ({ text, line, circle }, t) => {
      text('ORE PRICE    /    ' + (prices.length - 1) + ' TICKS', 26, 26, 2);
      for (let p = 4; p <= 18; p += 2) {
        const y = 206 - (p - 4) * 11;
        line(54, y, 646, y, 1, 1);
        text(p, 20, y + 4, 2, 12);
      }
      const step = 585 / (prices.length - 1);
      const count = Math.floor((prices.length - 1) * t);
      for (let i = 1; i <= count; i++) {
        const x = 54 + i * step,
          y = 206 - (prices[i] - 4) * 11;
        line(x - step, 206 - (prices[i - 1] - 4) * 11, x, y, prices[i] < prices[i - 1] ? 6 : 5);
        circle(x, y, 4, 3);
      }
      text('t = ' + count + '    price ' + prices[count], 434, 26, 4);
    },
    4,
  ).panel;
}

export function factoryScene(rows, description) {
  return animation(
    description,
    ({ rect, text, circle, line }, t) => {
      text('INPUT', 22, 27, 3);
      stations.forEach((s, j) => text(s.toUpperCase(), 157 + 143 * j, 27, colours[j]));
      rows.forEach((path, j) => {
        const y = 53 + j * 30,
          progress = Math.max(0, Math.min(4, t * 5 - j * 0.18));
        rect(24, y - 9, 617, 18, 1);
        for (let i = 0; i < 47; i++) line(28 + 13 * i, y + 7, 32 + 13 * i, y - 7, 0, 2);
        for (let i = 0; i <= progress; i++) {
          const x = 45 + 143 * i;
          rect(x - 15, y - 13, 30, 26, i ? colours[i - 1] : 3);
          text(path[i], x - 5, y + 5, 0, 16);
        }
        if (progress % 1) circle(45 + 143 * progress, y, 8, 3);
      });
    },
    4,
  ).panel;
}

// A perspective projection of the ground, goal frames and rover bodies. Only
// quantised positions from a settled server fixture are needed by this renderer.
export function footballFilm(film, ids, label) {
  const data = Array.from(film, (c) => c.charCodeAt(0) - 160);
  const frames = data.length / 10;
  let angle = 0;
  const render = ({ c, circle, text }, t) => {
    const f = Math.min(frames - 1, t * (frames - 1)),
      i = Math.floor(f);
    const position = (j) =>
      data[10 * i + j] * (1 - f + i) + data[10 * Math.min(frames - 1, i + 1) + j] * (f - i);
    const cos = Math.cos(angle),
      sin = Math.sin(angle);
    const project = (x, y, z = 0) => {
      const a = (x - 50) * cos - (y - 30) * sin,
        b = (x - 50) * sin + (y - 30) * cos;
      const k = 530 / (128 - b);
      return [340 + a * k, 103 + b * 0.53 * k - z * k, k];
    };
    const face = (pts, colour, stroke = false, thickness = 1.6) => {
      c.beginPath();
      pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
      if (stroke) {
        c.strokeStyle = palette[colour];
        c.lineWidth = thickness;
        c.stroke();
      } else {
        c.closePath();
        c.fillStyle = palette[colour];
        c.fill();
      }
    };
    const surface = (x, y, x2, y2, z) =>
      [
        [x, y],
        [x2, y],
        [x2, y2],
        [x, y2],
      ].map(([u, v]) => project(u, v, z));
    face(surface(-2, -2, 102, 62, -1), 1);
    c.fillStyle = '#125466';
    c.beginPath();
    surface(0, 0, 100, 60, 0).forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
    c.fill();
    for (let j = 0; j < 100; j += 20) {
      c.globalAlpha = 0.22;
      face(surface(j, 0, j + 10, 60, 0), 5);
      c.globalAlpha = 1;
    }
    const border = surface(0, 0, 100, 60, 0);
    face([...border, border[0]], 3, true);
    face([project(50, 0), project(50, 60)], 3, true);
    face(
      Array.from({ length: 51 }, (_, j) =>
        project(50 + 8 * Math.cos((j * Math.PI) / 25), 30 + 8 * Math.sin((j * Math.PI) / 25)),
      ),
      3,
      true,
    );
    for (const x of [0, 100])
      face([project(x, 20), project(x, 20, 5), project(x, 40, 5), project(x, 40)], 3, true, 3);
    const players = Array.from({ length: 4 }, (_, j) => ({ x: position(j * 2), y: position(j * 2 + 1), j }));
    players.sort((a, b) => project(a.x, a.y)[2] - project(b.x, b.y)[2]);
    for (const { x, y, j } of players) {
      const colour = colours[ids[Math.floor(j / 2)]];
      const base = surface(x - 2.6, y - 2, x + 2.6, y + 2, 0.6),
        top = surface(x - 2.6, y - 2, x + 2.6, y + 2, 3.2);
      face([base[3], base[2], top[2], top[3]], 0);
      face(top, colour);
      for (const dx of [-2, 2])
        for (const dy of [-2, 2]) {
          const [u, v, k] = project(x + dx, y + dy, 1);
          circle(u, v, k * 0.77, 0);
        }
      const [u, v, k] = project(x, y, 4);
      circle(u, v, k * 1.55, colour);
      circle(u, v, k * 0.8, 0);
      text(j % 2 ? 'S' : 'K', u - 4, v - 10, 3, 12);
    }
    const [x, y, k] = project(position(8), position(9), 1);
    circle(x, y, k * 1.55, 0);
    circle(x, y, k * 1.15, 3);
    text(garages[ids[0]] + ' →', 16, 22, colours[ids[0]]);
    text('← ' + garages[ids[1]], 562, 22, colours[ids[1]]);
  };
  const view = animation(label, render, 9);
  view.panel.append(
    group(
      ...[-0.26, 0, 0.26].map((v, i) =>
        action('', ['West camera', 'Centre camera', 'East camera'][i], () => {
          angle = v;
          view.play();
        }),
      ),
    ),
  );
  return view.panel;
}
export function matches(r) {
  const panel = node('div', '', 'rover-stack'),
    stage = node('div');
  const show = (j) => {
    const [a, b, x, y] = r.values.slice(4 * j, 4 * j + 4);
    const current = footballFilm(
      r.frames[j],
      [a, b],
      garages[a] +
        ' ' +
        x +
        ' – ' +
        y +
        ' ' +
        garages[b] +
        ' · K keeper, S striker. Replay samples the two halves.',
    );
    stage.replaceChildren(current);
  };
  panel.append(group(...r.frames.map((_, j) => action('', 'Match ' + (j + 1), () => show(j)))), stage);
  show(0);
  return panel;
}
export function launchFilm(r) {
  return animation(
    r.text,
    ({ rect, circle, line, text, c }, t) => {
      for (let i = 0; i < 85; i++)
        circle((i * 183) % 680, (37 * i + Math.floor(t * 68)) % 230, i % 3 ? 1 : 1.5, 2);
      circle(553, 114, 83, 1);
      circle(562, 106, 79, 2);
      for (let i = 0; i < 14; i++) {
        const x = 20 + (i % 7) * 53,
          y = i < 7 ? 44 : 103;
        rect(x, y, 45, 44, [1, 4, 5][r.values[i]] ?? 0);
        text('W' + (i + 1), x + 8, y + 28, r.values[i] ? 0 : 2, 14);
      }
      text('WEEKLY FLIGHT SYSTEMS', 20, 25, 3);
      text('Mint restored   Amber reserve   Blue backup', 20, 177, 3, 13);
      const hold = r.values.filter((v) => v === 1).length;
      const restored = r.values.filter((v) => v === 2).length;
      const training = restored + hold === 0;
      const cleared = training || hold < restored;
      const y = 159 - (r.stage === 2 && cleared ? 117 * t * t : 0);
      if (r.stage === 2)
        text(training ? 'TRAINING LAUNCH' : cleared ? 'LIFTOFF' : 'LAUNCH HOLD', 20, 209, cleared ? 5 : 4);
      line(457, y + 28, 457, y + 50 + 12 * Math.sin(60 * t), 4, 14);
      c.beginPath();
      c.moveTo(427, y + 29);
      c.lineTo(457, y - 41);
      c.lineTo(487, y + 29);
      c.fillStyle = palette[3];
      c.fill();
      circle(457, y, 10, 0);
      circle(457, y, 6, 5);
    },
    4,
  ).panel;
}
