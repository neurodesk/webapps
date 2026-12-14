import { crewIcon } from './landscape.js';
import { chapters, courses } from './orbit-data.js';
import { node } from './study-tools.js';

// Original pixel landscape. Positions, speeds and lit buildings come from the run.
const ink = '#141932',
  stone = '#54416a',
  glow = '#67f3e5',
  snow = '#fff1d4',
  gold = '#ffcd54',
  red = '#ff7253';
const skies = [
  ['#120f30', '#382559', '#df6960', '#f9aa6a', '#783854', '#a94748', '#d76747'],
  ['#0d142e', '#194361', '#347c96', '#80d8cc', '#234063', '#335682', '#487798'],
  ['#181331', '#332454', '#77478b', '#e9819d', '#3b2850', '#594077', '#795894'],
];
const round = Math.round;
export function distance(speeds, tick) {
  let n = 0;
  for (const speed of speeds) {
    const cost = 12 / speed;
    if (tick < cost) return n + Math.max(0, tick) / cost;
    n++;
    tick -= cost;
  }
  return n;
}
export function diorama() {
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 560;
  canvas.height = 218;
  canvas.setAttribute('role', 'img');
  const ctx = canvas.getContext('2d');
  const sprites = Array.from({ length: 6 }, (_, i) => crewIcon(i));
  ctx.imageSmoothingEnabled = false;
  const rect = (x, y, w, h, c) => {
    ctx.fillStyle = c;
    ctx.fillRect(round(x), round(y), round(w), round(h));
  };
  function disk(x, y, r, c) {
    for (let i = -r; i <= r; i++) {
      const dx = Math.floor(Math.sqrt(r * r - i * i));
      rect(x - dx, y + i, dx * 2 + 1, 1, c);
    }
  }
  function label(text, x, y, c = snow) {
    ctx.font = 'bold 12px monospace';
    ctx.fillStyle = c;
    ctx.fillText(text, round(x), round(y));
  }
  function base(region, t) {
    const sky = skies[region] || skies[0];
    const grad = ctx.createLinearGradient(0, 0, 0, 112);
    sky.slice(0, 4).forEach((c, i) => grad.addColorStop(i / 3, c));
    rect(0, 0, 560, 218, grad);
    for (let i = 0; i < 95; i++) {
      const x = (i * 197) % 560,
        y = (i * i * 17 + 13) % 79;
      rect(x, y, 1, 1, snow);
      if ((i + Math.floor(t * 2)) % 22 === 0) rect(x - 1, y, 3, 1, gold);
    }
    disk(442, 53, 33, sky[3]);
    disk(442, 52, 28, snow);
    for (let i = 0; i < 4; i++) rect(411, 55 + i * 6, 62, i + 1, sky[3]);
    disk(362, 31, 8, sky[3]);
    disk(366, 27, 7, sky[1]);
    for (let j = 0; j < 3; j++) {
      for (let x = 0; x < 560; x += 2) {
        const high = 79 + 21 * j + Math.sin(x / 37 + j) * 12 + Math.sin(x / 15 + 2 * j) * 6 + 2 * Math.sin(x / 4);
        rect(x, high, 2, 220 - high, sky[4 + j]);
        if (j < 2) rect(x, high, 2, 2, sky[3]);
      }
    }
    for (let i = 0; i < 112; i++) rect((i * 211) % 560, 126 + ((i * i * 7) % 91), 2 + (i % 6), 1, sky[5]);
  }
  function building(x, y, i, on, t) {
    const tone = on ? snow : stone;
    const light = on ? glow : ink;
    const mid = on ? '#79a9ce' : '#62506f';
    rect(x - 18, y, 42, 3, stone);
    rect(x - 15, y - 3, 31, 4, ink);
    if (i % 5 === 0) {
      rect(x - 2, y - 30, 4, 28, tone);
      rect(x - 6, y - 25, 12, 5, mid);
      rect(x - 15, y - 31, 29, 4, ink);
      rect(x - 13, y - 30, 25, 2, on ? gold : mid);
      rect(x, y - 36, 1, 5, tone);
      rect(x - 1, y - 38, 3, 3, on && Math.sin(5 * t) > 0 ? red : light);
    } else if (i % 5 === 1) {
      rect(x - 12, y - 26, 24, 24, ink);
      rect(x - 10, y - 26, 20, 21, tone);
      rect(x - 10, y - 29, 20, 5, mid);
      rect(x + 4, y - 25, 5, 20, mid);
      for (let j = 0; j < 3; j++) rect(x - 8, y - 22 + j * 6, 9, 3, j === 1 ? light : stone);
      rect(x - 5, y - 32, 10, 4, tone);
    } else if (i % 5 === 2) {
      rect(x - 2, y - 18, 4, 16, tone);
      for (let j = 0; j < 4; j++) {
        rect(x - 19 + j, y - 22 + j * 4, 36, 4, ink);
        for (let k = 0; k < 5; k++)
          rect(
            x - 18 + j + k * 7,
            y - 21 + j * 4,
            6,
            3,
            on ? (k === Math.floor(t * 2) % 5 ? glow : '#388ad3') : mid,
          );
      }
    } else {
      const r = i === 13 ? 20 : 15;
      disk(x, y - 6, r, ink);
      disk(x, y - 6, r - 2, mid);
      rect(x - r - 1, y - 5, 2 * r + 2, r, skies[region][6]);
      rect(x - r, y - 9, r * 2, 9, tone);
      rect(x - r, y - 8, r * 2, 4, stone);
      for (let k = -r + 3; k < r - 3; k += 7) rect(x + k, y - 7, 4, 2, light);
      rect(x - 4, y - 11, 8, 11, ink);
      rect(x - 2, y - 9, 4, 9, on ? gold : stone);
      rect(x - r + 6, y - 15, 5, 3, tone);
      if (on) rect(x - 5, y - 6 - r, 10, 2, glow);
    }
    rect(x - 10, y + 4, 20, 13, ink);
    label(String(i + 1).padStart(2, '0'), x - 7, y + 15, on ? glow : '#c7bfd6');
  }
  function bot(x, y, sprite, gear = []) {
    rect(x + 2, y - 1, 26, 3, ink);
    ctx.drawImage(sprites[sprite] || sprites[0], round(x), round(y) - 21);
    if (gear[0]) rect(x + 2, y - 22, gear[0] * 4, 3, gold);
    if (gear[1]) rect(x + 19, y - 16, 5, 2, glow);
    if (gear[2]) rect(x - 2, y - 8, 4, 3, red);
    if (gear[3]) rect(x + 8, y - 26, 2, 6, glow);
  }
  let region = 0,
    frame,
    start;
  function colony(s, t) {
    const built = s.built || [];
    const n = built.filter(Boolean).length;
    rect(10, 9, 202, 24, ink);
    label('ARES  /  ' + n + ' OF 14 ONLINE', 20, 25, glow);
    for (let i = 0; i < 14; i++) {
      const x = 48 + (i % 7) * 74 + (i >= 7 ? 17 : 0),
        y = i < 7 ? 111 : 162;
      if (i % 7) rect(x - 70, y - 2, 68, 2, built[i] && built[i - 1] ? gold : stone);
      if (s.week === i + 1) {
        rect(x - 2, y - 50, 5, 4, gold);
        rect(x - 1, y - 46, 3, 2, gold);
      }
      building(x, y, i, built[i], t);
    }
    rect(0, 200, 560, 18, ink);
    for (let x = 0; x < 600; x += 19) rect(x, 205, 9, 2, stone);
    const x = 30 + (1 - Math.cos(t * 0.6)) * 229;
    bot(x, 198, s.paint, s.gear);
    // Two little surveyors, with walking feet and helmet visors.
    for (let i = 0; i < 2; i++) {
      const p = 175 + i * 164 + round(9 * Math.sin(t + i));
      rect(p, 183, 10, 8, snow);
      rect(p + 2, 185, 8, 4, ink);
      rect(p + 5, 185, 4, 2, glow);
      rect(p + 1, 191, 8, 5, i ? gold : red);
      rect(p + 1, 196, 3, 2 + (Math.floor(t * 5) % 2), ink);
      rect(p + 6, 196, 3, 3 - (Math.floor(t * 5) % 2), ink);
    }
    if (s.storm)
      for (let j = 0; j < 70; j++)
        rect(((j * 157 + ((t * (120 + j)) % 600)) % 600) - 20, 34 + ((j * 31) % 165), 5 + (j % 15), 1, gold);
    label(s.caption || 'WEEK ' + s.week + '   /   ' + chapters[s.week - 1][1].toUpperCase(), 12, 215);
  }
  function race(s, t) {
    const lanes = [s.speeds, s.ghost, s.rival];
    const duration = Math.max(...lanes.filter(Boolean).map((a) => a.reduce((n, v) => n + 12 / v, 0)), 1);
    const tick = Math.min(duration, (t * duration) / 8);
    rect(10, 9, 285, 24, ink);
    label('RED DUNE RALLY   /   ' + round(tick) + ' TICKS', 19, 25, glow);
    const limits = courses(s.seed).flat();
    for (let j = 0; j < 3; j++) {
      const y = 89 + j * 50;
      rect(0, y - 29, 560, 36, ink);
      rect(0, y, 560, 3, stone);
      const speeds = lanes[j];
      label(
        (s.spectator ? ['LEADER', 'CLASS', 'RIVAL'] : ['YOU', 'GHOST', 'RIVAL'])[j],
        9,
        y - 10,
        [gold, glow, snow][j],
      );
      if (!speeds) {
        label(s.spectator ? 'Top run so far' : 'Set a first time to record a ghost', 85, y - 10);
        continue;
      }
      for (let i = 0; i < 24; i++) {
        rect(58 + i * 20, y, 19, 2, [red, gold, glow, snow][limits[i] - 1]);
        if (i % 8 === 0) rect(58 + i * 20, y - 27, 1, 27, stone);
      }
      for (let k = 0; k < 6; k++) rect(536 + (k % 2) * 4, y - 25 + k * 4, 4, 4, snow);
      bot(48 + 20 * distance(speeds, tick), y - 1, j ? j * 2 : s.paint, s.gear);
    }
    label('TRACK 1                     2                      3', 58, 212);
  }
  function stop() {
    cancelAnimationFrame(frame);
  }
  function show(s, animate = true) {
    stop();
    region = s.region || 0;
    canvas.setAttribute(
      'aria-label',
      s.speeds
        ? s.description
        : 'Mars colony. Online · ' +
            (chapters
              .filter((_, i) => s.built?.[i])
              .map((c) => c[1])
              .join(', ') || 'none yet'),
    );
    const motion = animate && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    start = performance.now();
    function draw(now) {
      const t = motion ? (now - start) / 1000 : 8;
      base(region, t);
      if (s.speeds) race(s, t);
      else colony(s, t);
      if (motion && t < 8 && canvas.isConnected) frame = requestAnimationFrame(draw);
    }
    draw(start);
  }
  return { canvas, show, stop };
}

export function soundtrack() {
  let audio,
    loop,
    beat = 0;
  function note(hz, seconds) {
    if (!audio) return;
    const tone = audio.createOscillator(),
      gain = audio.createGain();
    const now = audio.currentTime;
    tone.frequency.value = hz;
    tone.type = 'triangle';
    gain.gain.setValueAtTime(0.04, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + seconds);
    tone.connect(gain).connect(audio.destination);
    tone.start(now);
    tone.stop(now + seconds);
  }
  function stop() {
    clearInterval(loop);
    audio?.close();
    audio = null;
  }
  return {
    start() {
      stop();
      audio = new AudioContext();
      audio.resume();
      loop = setInterval(() => note([196, 247, 294, 370, 330, 294, 247, 220][beat++ % 8], 0.35), 420);
      note(523, 0.24);
    },
    finish(ok) {
      note(ok ? 784 : 165, 0.5);
    },
    stop,
  };
}
