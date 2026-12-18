import { animation } from './voyage-art.js';
import { plants } from './dispatch.js';
import { node, box, note, disclose } from './study-tools.js';

export function outputPanel(e) {
  const { plant, history } = e.dispatch;
  const [title, unit, ...labels] = plants[plant];
  const recent = history.at(-1);
  if (!recent) return note('Three rotating desks · ' + labels.slice(0, 3).join(' → '));
  const [fault, demand, delivered, reserve] = recent;
  const format = ([id, d, n, r], i) =>
    'Shift ' +
    (i + 1) +
    ' · ' +
    (id ? labels[id + 2] : 'routine') +
    ' · ' +
    n +
    ' of ' +
    d +
    ' ' +
    unit +
    ' supplied · reserve ' +
    r;
  const description = history.map(format).join('. ');
  const chart = animation(
    description,
    ({ text, rect, circle, line }, t) => {
      text(title.toUpperCase(), 23, 31, 3, 21);
      text(fault ? labels[fault + 2] : 'routine', 450, 31, fault ? 4 : 5);
      labels.slice(0, 3).forEach((name, j) => {
        const x = 23 + j * 225;
        rect(x, 52, 179, 93, 1);
        text(name, x + 10, 76);
        for (let b = 0; b < 12; b++)
          rect(x + 12 + b * 13, 93, 10, 35, b < (12 * t * delivered) / demand ? 5 : 0);
        if (j < 2) {
          line(x + 180, 106, x + 224, 106, 2);
          circle(x + 180 + 43 * ((4 * t) % 1), 106, 5, 5);
        }
      });
      text('SUPPLY ' + delivered + ' / ' + demand + ' ' + unit, 23, 185, delivered >= demand ? 5 : 4, 21);
      text('RESERVE ' + reserve, 480, 185, 3, 18);
      rect(23, 205, 630, 7, 1);
      rect(23, 205, (630 * t * delivered) / demand, 7, 5);
    },
    3,
  );
  return e.closed ? chart.panel : disclose('Review the last shift', chart.panel);
}

export function homecoming(e) {
  const { prior, repairs: restored } = e.dispatch;
  const has = (n, j) => !!(n & (1 << j));
  const heritage = Array.from({ length: 14 }, (_, i) => i).filter((i) => has(prior, i));
  const secured = heritage.filter((i) => !has(restored, i)).length;
  const list = Array.from(
    { length: 14 },
    (_, i) =>
      'W' +
      (i + 1) +
      ' · ' +
      (has(restored, i) ? 'repaired in flight' : has(prior, i) ? 'semester spare' : 'reserve'),
  );
  const backup = 14 - secured - list.filter((_, i) => has(restored, i)).length;
  if (!e.closed)
    return note(
      heritage.length +
        ' semester spares from earlier relay stations, beacons and city links. Fresh repairs take priority.',
    );
  const title = backup ? 'Reserve-assisted docking' : 'All systems under class power';
  const scene = animation(
    title + '. ' + list.join('. '),
    ({ circle, rect, line, text, c }, t) => {
      for (let n = 1; n < 96; n++)
        circle(
          (n * 181 + 680 - 140 * t * (1 + (n % 3))) % 680,
          10 + ((n * n * 11) % 153),
          0.6 + (n % 3) * 0.38,
          (n % 2) + 1,
        );
      circle(578, 94, 72, 2);
      circle(580, 95, 70, 7);
      for (let j = 0; j < 8; j++) {
        const y = 57 + 10 * j;
        line(555 + 9 * Math.sin(j), y, 596 + 8 * Math.cos(j), y, 5, 7);
      }
      const a = Math.min(1, t * 1.32);
      const u = a * a * (3 - 2 * a);
      const x = 70 + 399 * u;
      const y = 94 - 40 * Math.sin(Math.PI * u);
      c.save();
      c.translate(x, y);
      c.rotate(-0.29 * Math.cos(Math.PI * u) * (1 - a));
      for (let side of [-1, 1]) {
        rect(-19, side * 21 - 6, 22, 12, 4);
        line(-24, side * 21, -58 + 25 * a, side * 21, 4, 6 * (1 - a) + 1);
        rect(-16, side * 13 - 5, 30, 9, 1);
      }
      rect(-28, -11, 60, 22, 3);
      circle(29, 0, 11, 3);
      circle(26, 0, 6, 7);
      rect(-33, -8, 7, 16, 6);
      c.restore();
      rect(505, 59, 7, 70, 3);
      text(t < 0.25 ? 'DEPARTURE' : t < 0.75 ? 'APPROACH' : 'DOCKED', 20, 28, 5, 18);
      for (let i = 0; i < 14; i++) {
        const ready = t * 19 >= i;
        const k = has(restored, i) ? 5 : has(prior, i) ? 2 : 4;
        rect(18 + 46 * i, 180, 40, 35, ready ? k : 1);
        text(String(i + 1), 28 + 46 * i, 203, ready ? 0 : 3);
      }
    },
    8,
  );
  return box(
    node('strong', title),
    note(
      secured +
        ' semester spares engaged · ' +
        backup +
        ' reserve systems. Green marks live repairs, blue marks stored spares and amber marks reserve.',
    ),
    scene.panel,
  );
}
