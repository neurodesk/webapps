import { action, node, field, disclose, group } from './study-tools.js';
import { cue } from './crew-audio.js';
import { names } from './recall.js';
import { palette } from './voyage-art.js';
import { workshop } from './hangar.js';
import { topic } from './study-bank.js';

const planets = Array.from({ length: 14 }, (_, i) => [
  312 + (i < 7 ? i : 13 - i) * 98,
  (i < 7 ? 84 : 224) + 17 * Math.sin(i * 1.32),
]);
const colours = [5, 4, 7, 6];
// The canvas and the keyboard route list share the same 14 destinations.
export function headquarters(ctx) {
  const { week, player, open, mission } = ctx;
  const suit = [...(player.data['orbit-1']?.suit || [1, 0, 0])];
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 1920;
  canvas.height = 624;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute(
    'aria-label',
    'Solar system · selected Week ' + week + '. Pick a planet or use the numbered destinations.',
  );
  const c = canvas.getContext('2d');
  c.scale(2, 2);
  const disk = (x, y, r, colour) => {
    c.beginPath();
    c.arc(x, y, r, 0, 2 * Math.PI);
    c.fillStyle = colour;
    c.fill();
  };
  const oval = (x, y, w, h, k) => {
    c.beginPath();
    c.roundRect(x, y, w, h, Math.min(9, h / 2));
    c.fillStyle = palette[k];
    c.fill();
  };
  const label = (s, x, y, size, k = 3) => {
    c.font = 'bold ' + size + 'px system-ui';
    c.fillStyle = palette[k];
    c.fillText(s, x, y);
  };
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let frame;
  function draw(t) {
    const [ink, visor, pet] = suit.map((i) => colours[i]);
    const [paint, top, buddy] = player.data['lap-1']?.rig || [0, 0, 0];
    const sky = c.createLinearGradient(0, 20, 820, 380);
    sky.addColorStop(0, palette[1]);
    sky.addColorStop(0.56, palette[0]);
    sky.addColorStop(1, palette[1]);
    c.fillStyle = sky;
    c.fillRect(0, 0, 960, 312);
    c.textAlign = 'center';
    for (let i = 0; i < 206; i++) {
      c.globalAlpha = 0.48 + 0.31 * Math.sin(i + t * 5);
      disk((i * 173) % 963, (i * i * 19 + i) % 314, i % 7 ? 1 : 1.9, palette[3]);
    }
    c.globalAlpha = 1;
    // Signed route, shaded globes and orbital rings.
    c.lineWidth = 2;
    c.strokeStyle = palette[2];
    c.beginPath();
    planets.forEach(([x, y]) => c.lineTo(x, y));
    c.setLineDash([6, 7]);
    c.lineDashOffset = -t * 34;
    c.stroke();
    c.setLineDash([]);
    planets.forEach(([x, y], i) => {
      const done = player.data['week-' + (i + 1)]?.solved;
      const r = 21 + (i % 4) * 2;
      const hue = palette[colours[(i * 3 + 2) % 4]];
      const grad = c.createRadialGradient(x - r * 0.45, y - r * 0.55, 2, x, y, r * 1.18);
      grad.addColorStop(0, palette[3]);
      grad.addColorStop(0.46, hue);
      grad.addColorStop(1, palette[0]);
      disk(x, y, r + 5, palette[0]);
      disk(x, y, r, grad);
      if (i % 3 === 2) {
        c.strokeStyle = hue;
        c.beginPath();
        c.ellipse(x, y, r * 1.38, r * 0.34, -0.38, 0, Math.PI);
        c.stroke();
      }
      if (week === i + 1 || done) {
        c.strokeStyle = palette[done ? 5 : 3];
        c.lineWidth = week === i + 1 ? 3 : 1.6;
        c.beginPath();
        c.arc(x, y, r + 7, 0, Math.PI * 2);
        c.stroke();
      }
      if (week === i + 1) disk(x + (r + 7) * Math.cos(t * 3), y + (r + 7) * Math.sin(t * 3), 5, palette[4]);
      label((done ? '✓ ' : '') + (i + 1), x, y + 52, 18, done ? 5 : 3);
    });
    label('FLIGHT   /   ' + String(week).padStart(2, '0'), 128, 42, 18, 5);
    // Pilot, Pip, and custom rover on the flight deck.
    oval(23, 246, 214, 8, 2);
    for (const x of [62, 99]) {
      oval(x, 182, 24, 65, 3);
      oval(x - 3, 231, 31, 15, ink);
    }
    oval(51, 136, 82, 67, 1);
    oval(58, 131, 67, 78, 3);
    oval(63, 157, 57, 34, ink);
    oval(76, 164, 30, 18, 0);
    for (const x of [35, 123]) {
      oval(x, 145, 22, 60, 3);
      oval(x, 188, 22, 19, ink);
    }
    disk(91, 111, 48, palette[ink]);
    disk(91, 111, 43, palette[3]);
    oval(56, 90, 70, 42, 0);
    oval(63, 95, 54, 9, visor);
    oval(72, 111, 7, 10, 3);
    oval(104, 111, 7, 10, 3);
    const py = 110 + 9 * Math.sin(t * 3);
    oval(163, py, 54, 35, pet);
    oval(168, py + 6, 44, 22, 0);
    disk(179, py + 17, 4, palette[3]);
    disk(201, py + 17, 4, palette[3]);
    for (const xx of [157, 216]) oval(xx, py + 5, 7, 22, 3);
    oval(188, py - 11, 4, 11, 3);
    disk(190, py - 12, 4 + buddy, palette[4]);
    oval(154, 202, 79, 26, colours[paint]);
    oval(168, 187 - top * 6, 42, 17 + top * 6, 3);
    for (const x of [166, 194, 222]) {
      disk(x, 233, 13, palette[0]);
      disk(x, 233, 6, palette[2]);
    }
    label('ASTER STATION', 126, 285, 16);
  }
  const stop = () => cancelAnimationFrame(frame);
  function move() {
    stop();
    const start = performance.now();
    function tick(now) {
      const t = motion.matches ? 4 : Math.min(4, (now - start) / 1000);
      draw(t);
      if (t < 4 && !document.hidden && (t === 0 || canvas.isConnected)) frame = requestAnimationFrame(tick);
    }
    tick(start);
  }
  move();
  function go(w) {
    cue();
    open('campus', w);
    const next = document.getElementById('planet' + w);
    if (next && next.closest('details')) next.closest('details').open = true;
    next?.focus({ preventScroll: true });
  }
  canvas.onclick = (ev) => {
    const rect = canvas.getBoundingClientRect();
    const i = planets.findIndex(
      ([x, y]) =>
        Math.hypot(
          x - ((ev.clientX - rect.left) * 960) / rect.width,
          y - ((ev.clientY - rect.top) * 312) / rect.height,
        ) < 46,
    );
    if (i >= 0) go(i + 1);
  };
  const route = group(
    ...names.map(([w, title]) => {
      const done = player.data['week-' + w]?.solved;
      const button = action('planet' + w, (done ? '✓ ' : '') + w, () => go(w));
      button.setAttribute('aria-label', title + (done ? ' · passed' : ''));
      button.title = title;
      if (week === w) button.setAttribute('aria-current', 'step');
      return button;
    }),
  );
  const bay = workshop(player);
  bay.panel.addEventListener('change', move);
  const choices = group(
    ...['Space suit', 'Visor', 'Pip shell'].map((title, i) =>
      field(
        'pilotKit' + i,
        title,
        ['Aurora', 'Sunrise', 'Dusk', 'Flare'].map((n, j) => [j, n]),
        suit[i],
        (v) => {
          suit[i] = Number(v);
          (player.data['orbit-1'] ??= {}).suit = [...suit];
          player.save();
          move();
          cue();
        },
      ),
    ),
  );
  const controls = disclose('Outfit the crew', choices, bay.panel);
  const expand = action('expandHQ', 'Full screen', async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else
        await (matchMedia('(max-width: 780px)').matches
          ? document.documentElement
          : document.getElementById('viewer')
        ).requestFullscreen();
    } catch {
      expand.textContent = 'Use your browser’s full-screen controls';
    }
  });
  const title = node('strong', 'Week ' + week + ' · ' + topic(week), 'rover-title');
  title.id = 'asterTitle';
  const sync = () => {
    expand.textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen';
  };
  sync();
  document.addEventListener('fullscreenchange', sync);
  expand.hidden = !document.fullscreenEnabled;
  const extras = group(
    action('flyHere', 'Mission ' + week, () => mission(week)),
    action('manipulate', 'Build visually', () => open('hands', week)),
    expand,
  );
  return {
    canvas,
    title,
    controls,
    route,
    extras,
    stop: () => {
      stop();
      document.removeEventListener('fullscreenchange', sync);
      if (document.fullscreenElement?.id === 'viewer') document.exitFullscreen().catch(() => {});
    },
  };
}
