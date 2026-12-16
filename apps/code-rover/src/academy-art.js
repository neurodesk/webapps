import { animation } from './voyage-art.js';
import { coordinates, tile, height } from './outpost.js';

// Hand-drawn terraces share their transform with the map's hit testing.
export function vista(frames, modules, description, launch = false, shared = false) {
  return animation(
    description,
    ({ c, rect, circle, line, text }, t) => {
      const sky = c.createLinearGradient(0, 0, 0, 165);
      for (const [at, color] of [
        [0, '#111e42'],
        [0.38, '#594477'],
        [0.67, '#ed7351'],
        [1, '#ffce72'],
      ])
        sky.addColorStop(at, color);
      c.fillStyle = sky;
      c.fillRect(0, 0, 680, 232);
      const poly = (fill, ...p) => {
        c.fillStyle = fill;
        c.beginPath();
        for (let j = 0; j < p.length; j += 2) c.lineTo(p[j], p[j + 1]);
        c.closePath();
        c.fill();
      };
      for (let j = 1; j < 86; j++) rect((j * 237) % 680, (j * 43) % 77, 1 + (j % 2), 1, j % 5 ? 2 : 3);
      circle(90, 63, 34, 4);
      circle(90, 63, 28, 3);
      for (let y = 62; y < 94; y += 6) rect(50, y, 78, 2, 4);
      circle(583, 25, 12, 2);
      circle(578, 22, 11, 1);
      for (let j = 0; j < 3; j++)
        for (let x = 0; x < 680; x += 5) {
          const y =
            87 +
            j * 43 +
            10 * Math.sin(x * 0.052 + j) +
            14 * Math.sin(x * 0.019 + j * 2) +
            Math.sin(x * 0.17) * 3;
          c.fillStyle = ['#ad5260', '#823c50', '#442c49'][j];
          c.fillRect(x, Math.floor(y), 5, 232 - y + 1);
        }
      for (let i = 0; i < 65; i++) rect((i * 131) % 678, 181 + ((i * 39) % 49), 2 + (i % 6), 2, 1);
      const state = frames[Math.min(frames.length - 1, Math.floor(t * frames.length))];
      const block = (x, y, h, top, light, dark, z = 1) => {
        const x1 = 29 * z,
          x2 = 11 * z;
        poly(
          dark,
          x + x1 + x2,
          y - 10 * z,
          x + x1 - x2,
          y + 15 * z,
          x + x1 - x2,
          y + 15 * z + h,
          x + x1 + x2,
          y - 10 * z + h,
        );
        poly(
          light,
          x - x1 - x2,
          y + 10 * z,
          x + x1 - x2,
          y + 15 * z,
          x + x1 - x2,
          y + 15 * z + h,
          x - x1 - x2,
          y + 10 * z + h,
        );
        poly(
          top,
          x - x1 + x2,
          y - 15 * z,
          x + x1 + x2,
          y - 10 * z,
          x + x1 - x2,
          y + 15 * z,
          x - x1 - x2,
          y + 10 * z,
        );
      };
      for (let i = 0; i < 35; i++) {
        const [x, y] = coordinates(i);
        const n = state[i + 4],
          type = tile(n);
        block(x, y, 8, i === state[0] ? '#74ebcc' : i % 2 ? '#de875b' : '#f4a967', '#b25441', '#71354b', 0.965);
        if (!type && i !== state[0]) {
          rect(x - 15, y + 4, 6, 2, 4);
          if (i % 4 === 2) {
            circle(x + 6, y - 3, 4, 1);
            rect(x + 2, y - 7, 7, 2, 2);
          }
        }
        for (let h = 0; h < height(n); h++) {
          const u = y - h * 12;
          block(x, u - 11, 11, ['', '#428bb5', '#fbd25a', '#c9f5df'][type], '#4c668c', '#263654', 0.64);
          if (type === 1)
            for (let k = -1; k <= 1; k++) line(x + k * 10 - 6, u - 4, x + k * 10 + 6, u - 18, 2, 1);
          if (type === 2) {
            line(x - 13, u - 7, x + 9, u - 25, 1, 4);
            rect(x + 8, u - 27, 7, 5, 4);
          }
          if (type === 3) {
            rect(x - 9, u - 27, 6, 14, 1);
            rect(x - 10, u - 27, 8, 3, 6);
            rect(x + 1, u - 9, 7, 3, 5);
          }
        }
      }
      if (!shared) {
        line(216, 55, 544, 83, 0, 5);
        line(216, 54, 544, 82, 2, 2);
        for (let i = 0; i < 14; i++) {
          const x = 221 + 23 * i,
            y = 55 + Math.floor(i * 1.95),
            h = modules[i] ? 12 + modules[i] * 2 : 6;
          rect(x - 3, y - h, 17, h, 1);
          rect(x - 3, y - h, 14, h, modules[i] ? 2 : 7);
          rect(x - 4, y - h, 17, 3, modules[i] ? 5 : 0);
          for (let k = 5; k < h; k += 6) rect(x, y - h + k, 7, 3, 0);
          if (modules[i]) line(x + 4, y - h, x + 4, y - h - 4, 4, 2);
        }
      }
      const p = t * (frames.length - 1),
        k = Math.floor(p),
        from = coordinates(frames[k][0]),
        to = coordinates(frames[Math.min(k + 1, frames.length - 1)][0]);
      const x = from[0] + (to[0] - from[0]) * (p - k),
        y = from[1] + (to[1] - from[1]) * (p - k) - 3 - height(state[state[0] + 4]) * 12;
      rect(x - 15, y - 10, 30, 12, 0);
      rect(x - 14, y - 11, 28, 9, 3);
      rect(x - 9, y - 20, 17, 10, 3);
      rect(x - 5, y - 18, 12, 6, 1);
      rect(x - 12, y - 27, 2, 19, 3);
      circle(x - 11, y - 27, 3, 6);
      for (let j = -1; j <= 1; j++) {
        circle(x + j * 11, y + 2, 5, 0);
        circle(x + j * 11, y + 2, 2, 2);
      }
      const dx = 606 + (launch ? 36 * t * t : 0),
        dy = 180 - (launch ? 109 * t * t : 0);
      rect(573, 185, 70, 6, 0);
      rect(579, 180, 54, 5, 2);
      if (launch) {
        poly('#ffab5f', dx - 8, dy, dx, dy + 40 + 9 * Math.sin(t * 58), dx + 8, dy);
        circle(dx, dy + 5, 7, 3);
      }
      poly('#ff7561', dx - 19, dy, dx, dy - 45, dx + 19, dy);
      rect(dx - 10, dy - 42, 20, 38, 3);
      rect(dx + 5, dy - 42, 5, 38, 2);
      rect(dx - 10, dy - 15, 20, 5, 6);
      poly('#ee604a', dx - 10, dy - 42, dx, dy - 62, dx + 10, dy - 42);
      circle(dx, dy - 31, 7, 0);
      circle(dx, dy - 31, 4, 5);
      rect(0, 0, 137, 23, 0);
      text(
        shared ? 'SHARED MARS' : 'MARS / ' + String(modules.filter(Boolean).length).padStart(2, '0') + ' OF 14',
        9,
        16,
        5,
        13,
      );
      if (launch) text('LIFT OFF', 570, 211, 3, 17);
    },
    launch ? 5 : Math.min(8, Math.max(1, frames.length * 0.42)),
  );
}
