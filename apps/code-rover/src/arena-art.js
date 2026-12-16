import { animation } from './voyage-art.js';
import { node } from './study-tools.js';

function replay(scene) {
  const step = node('input');
  step.setAttribute('aria-label', 'Scrub replay');
  step.type = 'range';
  step.max = 1000;
  step.value = 0;
  step.oninput = () => {
    scene.stop();
    scene.seek(+step.value / 1000);
  };
  scene.panel.append(step);
  return scene;
}
export function stadium(result) {
  const { goals, frames, touches } = result;
  const label =
    'Blue ' +
    goals[0] +
    ' – ' +
    goals[1] +
    ' Coral · ' +
    touches[0] +
    ' blue touches · ' +
    result.points +
    ' / 100 points';
  return replay(
    animation(
      label,
      ({ c, circle, rect, line, text }, t) => {
        const index = Math.min(frames.length - 1, Math.floor(t * frames.length));
        const frame = frames[index];
        const x = (a) => 166 + a * 3.48,
          y = (b) => 26 + b * 3.24;
        for (const side of [0, 1]) {
          for (let i = 0; i < 90; i++)
            circle(
              7 + side * 538 + (i % 10) * 14,
              48 + Math.floor(i / 10) * 20 + 2 * Math.sin(t * 18 + i),
              4,
              [1, 2, side ? 6 : 5, 1][i % 4],
            );
          rect(side ? 536 : 7, 6, 136, 34, 1);
          text((side ? 'CORAL   ' : 'BLUE    ') + frame.goals[side], side ? 545 : 17, 29, side ? 6 : 5, 20);
        }
        for (let i = 0; i < 10; i++) {
          c.fillStyle = i % 2 ? '#0c594c' : '#095047';
          c.fillRect(x(i * 10), 26, 35, 194);
        }
        c.lineWidth = 1.5;
        c.strokeStyle = '#a1dacc';
        c.strokeRect(166, 26, 348, 194);
        line(340, 26, 340, 220, 3, 1);
        c.beginPath();
        c.arc(340, 123, 32, 0, Math.PI * 2);
        c.stroke();
        for (const d of [1, -1]) {
          const u = d > 0 ? 166 : 514;
          c.strokeRect(u, 72, 43 * d, 102);
          c.strokeRect(u, 88, -13 * d, 70);
          for (let i = 0; i < 6; i++) line(u, 88 + i * 14, u - d * 13, 88 + i * 14, 2, 1);
        }
        for (let i = Math.max(0, index - 9); i < index; i++) {
          const f = frames[i];
          circle(x(f.x), y(f.y), 1.8, 4);
        }
        frame.bots.forEach(([a, b], i) => {
          const u = x(a),
            v = y(b),
            d = i < 2 ? 1 : -1;
          circle(u, v + 3, 12, 0);
          for (const j of [-1, 1]) rect(u - 9, v + j * 8 - 3, 18, 6, 1);
          circle(u, v, 10, i < 2 ? 5 : 6);
          circle(u + 3 * d, v, 5, 0);
          circle(u + 5 * d, v, 2, 3);
          if (i % 2 === 0) rect(u - 3 - 6 * d, v - 4, 4, 8, 3);
        });
        circle(x(frame.x), y(frame.y), 6, 0);
        circle(x(frame.x), y(frame.y), 5, 3);
        circle(x(frame.x), y(frame.y), 2, 4);
        const goal = frames.slice(Math.max(0, index - 13), index + 1).find((f) => f.scored !== -1);
        text(
          goal
            ? goal.scored
              ? 'CORAL SCORES!'
              : 'BLUE SCORES!'
            : t >= 1
            ? 'FULL TIME'
            : 'HALF ' + (frame.half + 1) + '  /  2',
          284,
          19,
          goal ? 4 : 3,
        );
      },
      10,
    ),
  );
}

const moves = ['Rest', 'Gather', 'Eat', 'Shelter'];
export function habitat(result, level) {
  const { days, harvest, charge, safe } = result;
  const scene = replay(
    animation(
      'Pip’s moon fox · ' +
        harvest +
        ' berries picked · ' +
        safe +
        ' storms sheltered · ' +
        charge +
        ' energy left',
      ({ circle, rect, line, text }, t) => {
        const n = Math.min(19, Math.floor(t * 20)),
          d = days[n],
          phase = (t * 20) % 1;
        const jump = Math.sin(Math.PI * phase),
          shelter = d.op === 3;
        circle(514, 74, 55, d.storm ? 1 : 4);
        for (let i = 0; i < 7; i++) circle(i * 127, 206, 87 + (i % 3) * 15, 1);
        rect(0, 180, 680, 52, 7);
        for (let i = 0; i < 16; i++) rect(i * 47, 193 + (i % 3) * 12, 20, 4, 1);
        if (d.storm)
          for (let i = 0; i < 28; i++) {
            const a = ((i * 71 + phase * 800) % 780) - 80,
              b = 30 + ((i * 27) % 144);
            line(a, b, a + 44, b + 10, 4, 2);
          }
        if (d.berry)
          for (let j = 0; j < 3; j++) {
            const u = 411 + j * 15;
            line(u, 180, u, 155 - 6 * (j % 2), 5, 4);
            if (d.op !== 1 || phase < 0.6) circle(u, 150 - 6 * (j % 2), 9, 6);
          }
        const x = 290 + (d.op === 1 ? jump * 74 : 0),
          y = (shelter ? 159 : 140) - jump * (d.op === 1 ? 32 : 4),
          k = [4, 5, 2, 3][level];
        for (let i = 0; i < 7; i++)
          circle(x - 25 - i * 8, y + 10 - i * 4 + 7 * Math.sin(phase * 6 + i * 0.4), 13, i === 6 ? 3 : k);
        for (const side of [-1, 1]) {
          circle(x + side * 18, y + 24, 10, 0);
          circle(x + 25 + side * 17, y - 38, 11 + level * 2, k);
          circle(x + 25 + side * 17, y - 38, 6, 6);
        }
        circle(x, y, 31, k);
        circle(x + 2, y + 5, 19, 3);
        circle(x + 25, y - 12, 31, k);
        rect(x + 9, y - 22, 41, 21, 0);
        for (const eye of [19, 39]) rect(x + eye, y - 17, 5, shelter ? 2 : 10, 5);
        if (shelter) {
          rect(192, 93, 192, 9, 2);
          for (const u of [198, 369]) rect(u, 102, 6, 82, 1);
        }
        if (d.op === 2) circle(x + 65 - 13 * jump, y, 8, 6);
        text('DAY ' + (n + 1) + '   ' + (d.storm ? 'DUST STORM' : d.berry ? 'FRUIT' : 'CLEAR'), 17, 29);
        text(moves[d.op].toUpperCase(), 555, 29, 5, 19);
        for (let i = 0; i < 9; i++) rect(17 + 15 * i, 44, 12, 14, i < d.charge ? 5 : 1);
        text('IN BAG ' + d.food + '     HARVEST ' + d.harvest, 418, 218);
      },
      10,
    ),
  );
  scene.panel.append(
    node(
      'div',
      days.map((d, i) => i + 1 + ' ' + moves[d.op] + ' (' + d.charge + ')').join(' · '),
      'rover-meta',
    ),
  );
  return scene;
}
export function responseScene(w, pass, label) {
  return animation(
    label,
    ({ rect, circle, text, line }, t) => {
      const h = [2, 4, 8, 13].includes(w),
        grid = [1, 6, 9, 10, 14].includes(w);
      const progress = (t * pass) / 4;
      circle(560, 66, 47, h ? 2 : 4);
      for (let i = 0; i < 14; i++) {
        const x = i * 56,
          top = 115 - 19 * Math.sin(i * 1.4);
        rect(x, top, 52, 119, 1);
        for (let j = 0; j < 3; j++)
          for (let l = 0; l < 3; l++) rect(x + 7 + l * 14, top + 8 + j * 20, 9, 12, i / 14 < progress ? 5 : 0);
      }
      rect(0, 178, 680, 54, 7);
      if (h) {
        for (let i = 0; i < 40; i++) rect(17 * i, 130 + progress * 80 + 6 * Math.sin(i + t * 28), 17, 110, 2);
      } else if (grid) {
        for (let i = 0; i < 8; i++) {
          line(36 + i * 88, 99, 36 + i * 88, 186, 0, 6);
          line(9 + i * 88, 93, 64 + i * 88, 103, 2, 9);
          if (i / 8 < progress) circle(37 + i * 88, 96, 5, 5);
        }
      } else {
        const x = 30 + 522 * progress;
        rect(x, 141, 83, 41, 4);
        rect(x + 74, 155, 27, 27, 3);
        for (let i = 0; i < 3; i++) circle(x + 16 + i * 35, 181, 10, 0);
      }
      text(
        (h ? 'FLOOD CONTROL' : grid ? 'GRID RESTART' : 'SUPPLY RUN') + '   /   ' + pass + ' OF 4 CASES',
        22,
        34,
        3,
        19,
      );
    },
    3,
  );
}
