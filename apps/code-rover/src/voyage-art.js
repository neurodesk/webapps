import { node, action, group, note } from './study-tools.js';
// All drawings also have a static final frame and a text description.
export const palette = ['#132341', '#344669', '#a0c9df', '#f6f1ce', '#ffb55b', '#5eebc4', '#ec6b5f', '#6171b4'];
export function animation(description, draw, seconds = 5) {
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 680;
  canvas.height = 232;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', description);
  const c = canvas.getContext('2d');
  const rect = (x, y, w, h, k) => {
    c.fillStyle = palette[k];
    c.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  };
  const circle = (x, y, r, k) => {
    c.beginPath();
    c.fillStyle = palette[k];
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fill();
  };
  const text = (s, x, y, k = 3, font = 15) => {
    c.fillStyle = palette[k];
    c.font = 'bold ' + font + 'px monospace';
    c.fillText(s, x, y);
  };
  const line = (x, y, u, v, k, width = 3) => {
    c.strokeStyle = palette[k];
    c.lineWidth = width;
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(u, v);
    c.stroke();
  };
  const tools = { c, rect, circle, text, line };
  let frame;
  const stop = () => cancelAnimationFrame(frame);
  function play() {
    stop();
    const start = performance.now();
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const run = (now) => {
      const t = reduce ? 1 : Math.max(0, Math.min(1, (now - start) / 1000 / seconds));
      rect(0, 0, 680, 232, 0);
      draw(tools, t);
      if (t < 1 && canvas.isConnected) frame = requestAnimationFrame(run);
    };
    run(start + 1000 * seconds);
    if (!reduce) frame = requestAnimationFrame(run);
  }
  const panel = node('div', '', 'rover-stack');
  panel.append(
    canvas,
    group(action('', 'Replay scene', play), action('', 'Pause scene', stop)),
    note(description),
  );
  play();
  return {
    canvas,
    panel,
    stop,
    play,
    seek(p) {
      rect(0, 0, 680, 232, 0);
      draw(tools, p + 1e-8);
    },
  };
}
function stars({ rect }, t) {
  for (let i = 0; i < 70; i++)
    rect(
      (i * 419 + 700 - Math.round(20 * t)) % 680,
      (i * i * 17) % 162,
      i % 5 === 0 ? 3 : 1,
      2,
      i % 5 === 0 ? 3 : 2,
    );
}
export function pip({ rect: r, circle: d, line }, x, y, t, mood, gear) {
  const h = Math.round(4 * Math.sin(8 * Math.PI * t));
  y += h;
  const lift = mood === 'win' ? Math.round(22 * (1 + Math.sin(8 * Math.PI * t))) : 0;
  line(x - 27, y + 1, x - 44, y + 15 - lift, 2, 8);
  line(x + 27, y + 1, x + 44, y + 15 - lift, 2, 8);
  d(x - 44, y + 15 - lift, 6, 4);
  d(x + 44, y + 15 - lift, 6, 4);
  r(x - 21, y - 12, 42, 39, 2);
  r(x - 14, y + 7, 28, 15, 1);
  r(x - 10, y + 11, gear ? 20 : 10, 6, gear ? 5 : 4);
  r(x - 4, y - 61, 6, 16, 2);
  d(x - 1, y - 61, 6, gear ? 5 : 4);
  r(x - 32, y - 48, 64, 48, 3);
  r(x - 38, y - 36, 7, 21, 4);
  r(x + 31, y - 36, 7, 21, 4);
  r(x - 26, y - 41, 52, 32, 0);
  for (const dx of [-14, 12]) {
    if (mood === 'win') {
      line(x + dx - 5, y - 22, x + dx, y - 30, 5);
      line(x + dx, y - 30, x + dx + 4, y - 22, 5);
    } else r(x + dx - 3, y - 30, 7, t > 0.48 && t < 0.54 ? 2 : 12, mood === 'think' ? 4 : 5);
  }
  if (mood === 'think') line(x - 21, y - 36, x - 7, y - 32, 4, 3);
  r(x - 25, y + 26, 50, 11, 1);
  d(x - 15, y + 33, 9, 2);
  d(x + 15, y + 33, 9, 2);
  if (gear) {
    const tint = gear % 2 ? 5 : 4;
    r(x - 33, y - 50, 65, 5, tint);
    r(x + 31, y - 50, 14, 4, tint);
    if (gear >= 2) {
      r(x - 40, y - 31, 9, 20, 4);
      r(x + 31, y - 31, 9, 20, 4);
    }
    if (gear >= 4) {
      line(x - 16, y - 51, x - 26, y - 68, 3, 3);
      d(x - 26, y - 68, 5, 4);
    }
    if (gear >= 7) {
      line(x + 18, y - 51, x + 29, y - 74, 3, 3);
      r(x + 27, y - 78, 21, 12, 6);
    }
    if (gear >= 10) {
      r(x - 20, y - 56, 40, 6, 3);
      r(x - 16, y - 64, 32, 9, tint);
    }
    if (gear >= 12) {
      d(x, y + 15, 9, 5);
      d(x, y + 15, 6, 7);
    }
    if (gear >= 14) {
      for (let i = 0; i < 5; i++) r(x - 20 + i * 9, y - 62 - ((i + 1) % 2) * 8, 5, 14, 4);
    }
  }
}
export function panorama(week, mood, gear, lights = 0) {
  const arrived = lights === 8191;
  const count = lights.toString(2).replaceAll('0', '').length;
  return animation(
    arrived
      ? 'All 13 systems online. Pip and the crew are home.'
      : 'Pip · ' +
          (mood === 'think' ? 'checking a clue' : mood === 'win' ? 'celebrating' : 'ready for orders') +
          ' · ' +
          gear +
          ' discoveries · ' +
          count +
          ' / 13 return systems.',
    (g, t) => {
      const { rect: r, circle: d, line: l, text } = g;
      stars(g, t);
      const x = 570,
        y = 80;
      d(x, y, 49, 2);
      d(x, y, 46, 7);
      for (const [a, b, w] of [
        [-30, -20, 34],
        [-35, -13, 28],
        [-23, -6, 23],
        [-16, 1, 14],
        [-10, 8, 23],
        [-8, 15, 13],
        [-4, 22, 7],
        [20, -5, 19],
        [16, 2, 16],
        [20, 9, 12],
      ])
        r(x + a, y + b, w, 8, 5);
      r(547, 39, 42, 4, 3);
      r(569, 47, 29, 4, 3);
      for (let j = 0; j < 68; j++) {
        const h = Math.round(137 + 15 * Math.sin(j * 0.45) + 9 * Math.sin(j * 0.18));
        r(j * 10, h, 10, 232 - h, 1);
      }
      r(0, 173, 680, 59, 6);
      r(0, 170, 680, 5, 4);
      for (let i = 0; i < 35; i++) r((i * 63) % 670, 181 + ((i * 41) % 48), 12, 3, 4);
      for (let i = 0; i < 13; i++) {
        const a = 165 + i * 22;
        const high = 13 + ((i * 27) % 43);
        r(a, 169 - high, 19, high, 2);
        r(a + 3, 174 - high, 13, 7, lights & (1 << i) ? 5 : 0);
        r(a, 166, 19, 4, 1);
      }
      const angle = arrived ? t : 0;
      const rx = 471 + Math.round(67 * angle ** 2),
        ry = 128 - Math.round(104 * angle ** 2);
      if (arrived) r(rx + 2, ry + 33, 11, 9 + Math.round(16 * Math.abs(Math.sin(44 * t))), 4);
      r(rx, ry, 15, 35, 3);
      r(rx + 4, ry - 6, 7, 7, 6);
      d(rx + 7, ry + 10, 5, 7);
      r(rx - 5, ry + 22, 5, 13, 4);
      r(rx + 15, ry + 22, 5, 13, 4);
      pip(g, 89 + Math.round(8 * Math.sin(t * Math.PI)), 134, t, arrived ? 'win' : mood, gear);
      l(29, 38, 178, 38, 5, 2);
      text('MISSION  ' + String(week).padStart(2, '0') + '  /  14', 28, 30, 3);
      r(156, 188, 315, 29, 0);
      text(
        arrived ? 'HOME  •  EARTH IN SIGHT' : 'RETURN SYSTEMS    ' + String(count).padStart(2, '0') + ' / 13',
        171,
        208,
        5,
        16,
      );
    },
    3,
  );
}
export function raceReplay(data) {
  const leaders = data.leaders;
  return animation(
    'Science delivered · ' + leaders.map((s) => s.name + ' ' + s.score).join(' · '),
    (g, t) => {
      const { text, rect: r, circle: d } = g;
      stars(g, t);
      const k = Math.min(35, Math.floor(36 * t));
      text(
        'STREAM ' +
          (1 + Math.floor(k / 12)) +
          '    SLOT ' +
          (1 + (k % 12)) +
          '     SIGNAL ' +
          data.waves[Math.floor(k / 12)][k % 12],
        18,
        24,
        4,
      );
      const scale = 390 / Math.max(1, leaders[0].score);
      leaders.forEach((s, i) => {
        const y = 56 + i * 37,
          score = s.trail[k],
          x = 150 + score * scale;
        text(s.name, 16, y);
        r(146, y - 9, 400, 8, 1);
        r(146, y - 9, Math.round(score * scale), 8, [5, 4, 2, 6, 7][i]);
        r(x - 7, y - 13, 23, 15, 3);
        r(x - 2, y - 19, 12, 7, 4);
        d(x - 2, y + 1, 5, 7);
        d(x + 12, y + 1, 5, 7);
        text(score, 594, y, 5, 18);
      });
    },
    8,
  );
}
