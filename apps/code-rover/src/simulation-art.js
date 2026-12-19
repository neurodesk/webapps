import { renderer } from './red-planet.js';
import { palette } from './voyage-art.js';
import { inputs, isRace, speedLimit } from './simulator.js';

const { sin, cos, PI } = Math;
const colours = ['#59c5ff', '#ffbd56', '#43efd1', '#ff7368'];
const [ink, steel, ice, white, gold, mint, alarm] = palette;

// Build a continuous banked loop from this course's slope and turn samples.
// Linear drift removal joins the elevation at the timing line on every circuit.
function terrain(e) {
  const hills = [0],
    bends = [];
  let length = 0;
  for (let i = 0; i < 12; i++) {
    const [, grade, bend, weather] = inputs(e, i);
    hills.push(hills[i] + grade);
    bends.push(bend);
    length += speedLimit(grade, bend, weather) * 10;
  }
  function point(u, lane = 0) {
    const v = (((u % 1) + 1) % 1) * 12;
    const i = Math.min(11, Math.floor(v)),
      t = v - i,
      mix = t * t * (3 - 2 * t);
    const angle = (v * PI) / 6;
    const bend = bends[i] * (1 - mix) + bends[(i + 1) % 12] * mix;
    const rise = hills[i] + (hills[i + 1] - hills[i]) * mix - (hills[12] * v) / 12;
    const r = 8.3 + bend * 0.91 + lane;
    return [1.24 * r * cos(angle), 1.45 + rise * 0.53 + lane * bend * 0.09, r * sin(angle) * 0.84];
  }
  return { length, point };
}
function vehicle(prism, p, yaw, colour, size = 1) {
  const [x, y, z] = p;
  const part = (u, v, h, a, b, d, c, n = 4, taper = 1) =>
    prism(
      x + size * (cos(yaw) * u - sin(yaw) * v),
      y + size * h,
      z + size * (sin(yaw) * u + cos(yaw) * v),
      size * a,
      size * b,
      size * d,
      c,
      n,
      taper,
      yaw + PI / 4,
    );
  for (const side of [-1, 1])
    for (const axle of [-1, 1]) {
      part(axle * 0.34, side * 0.32, 0.02, 0.21, 0.15, 0.26, ink, 6);
      part(axle * 0.34, side * 0.32, 0.27, 0.12, 0.09, 0.04, steel, 6);
    }
  part(0, 0, 0.13, 0.77, 0.39, 0.24, colour);
  part(-0.06, 0, 0.37, 0.38, 0.32, 0.19, ice, 4, 0.65);
  part(-0.44, 0, 0.29, 0.1, 0.64, 0.12, ink);
  for (const s of [-1, 1]) part(0.51, s * 0.16, 0.26, 0.07, 0.08, 0.1, white);
  part(-0.24, 0, 0.5, 0.025, 0.025, 0.29, ink);
  part(-0.24, 0, 0.79, 0.072, 0.072, 0.065, colour);
}
// Public city paths contain mean cumulative jobs, never private controller settings.
// Each crew builds one tower and moves a tram toward the full forecast target.
function cityProgress(prism, shadow, strip, values, total) {
  strip(0, 0, 23, 1.3, ink);
  for (let j = 0; j < 8; j++) {
    const x = j * 3 - 10.5;
    prism(x, 0, 6.5, 1.7, 1.6, 1.3 + ((j * 7) % 5) * 0.49, steel, 4, 0.83);
  }
  values.forEach((value, i) => {
    const x = -8.1 + i * 5.4;
    const ratio = value / total;
    const level = ratio * 6;
    const colour = colours[i];
    shadow(x, 2, 2.2, 1.8);
    prism(x, 0, 2, 2, 1.8, 0.6, ink, 8);
    for (let j = 0; j < 8; j++) {
      const y = 0.6 + j * 0.75;
      prism(x, y, 2, 1.52, 1.35, 0.7, steel, 8);
      if (level > j * 0.75) prism(x, y, 2, 1.56, 1.4, Math.min(0.68, level - j * 0.75), colour, 8);
    }
    prism(x, 6.6, 2, 1.72, 1.5, 0.15, white, 8);
    prism(x, 6.75, 2, 0.53, 0.53, 0.36, colour, 8);
    strip(x, -4.2, 1.5, 7.6, ink);
    for (const side of [-1, 1]) strip(x + side * 0.5, -4.2, 0.08, 7.6, ice);
    const z = -7.5 + 6.4 * ratio;
    strip(x, -7.5 + 3.2 * ratio, 0.66, 6.4 * ratio, colour);
    prism(x, 0.07, z, 0.87, 1.08, 0.6, colour);
    prism(x, 0.67, z, 0.69, 0.8, 0.16, white);
  });
}
export function scene(canvas, e) {
  const draw = renderer(canvas);
  if (!isRace(e)) {
    const total = e.prompt.demand.reduce((sum, _, i) => {
      const [, , water, trips, calls] = inputs(e, i);
      return sum + water + trips + calls;
    }, 0);
    return (time, index, values, camera, stats) => {
      const powered = stats?.available > 0;
      const health = [
        powered,
        stats?.clean === inputs(e, index)[2],
        stats?.delivered === inputs(e, index)[3],
        stats?.backlog === 0,
      ];
      const paint = (prism, shadow, strip) => {
        if (!stats) return cityProgress(prism, shadow, strip, values, total);
        for (const side of [-1, 1]) {
          strip(0, side * 4, 16, 1.4, ink);
          strip(side * 7, 0, 1.4, 9, ink);
          strip(0, side * 4, 16, 0.09, ice);
          for (let j = 0; j < 4; j++)
            prism(-6 + j * 4, 0, side * 7, 2, 1.3, 1 + ((j + side + 7) % 3) * 0.7, steel, 4, 0.85);
        }
        // Generation, water tank, station, emergency mast.
        for (let i = 0; i < 4; i++) {
          const x = (i % 2 ? 1 : -1) * 5,
            z = i > 1 ? 2 : -2;
          const signal = health[i] ? mint : alarm;
          shadow(x, z, 1.9, 1.6);
          prism(x, 0, z, 1.9, 1.55, 0.42, ink, 8);
          prism(x, 0.42, z, 1.6, 1.35, 1.6, white, i % 2 ? 10 : 4, 0.85);
          prism(x, 2.02, z, 1.45, 1.18, 0.23, signal, i % 2 ? 10 : 4);
          if (i === 0) for (let n = 0; n < 3; n++) prism(x - 0.8 + n * 0.8, 2.25, z, 0.42, 0.94, 0.21, steel);
          if (i === 1) prism(x, 2.25, z, 0.95, 0.95, 0.5 + (stats?.clean || 0) * 0.28, ice, 12, 0.8);
          if (i === 3) {
            prism(x, 2.25, z, 0.38, 0.38, 3, steel, 4, 0.17);
            prism(x, 5.25, z, 0.24, 0.24, 0.32, signal, 6);
          }
          for (let n = 1; n <= 6; n++) prism((x * n) / 7, 0.04, (z * n) / 7, 0.22, 0.22, 0.12, signal);
        }
        prism(0, 0, 0, 1.8, 1.8, 2, steel, 8);
        for (let i = 0; i < 6; i++)
          prism(0, 2 + i * 0.27, 0, 1.18, 1.18, 0.18, i < (stats?.charge || 0) ? mint : ink, 8);
        const progress = stats?.delivered ? time % 8 : 0;
        for (let i = 0; i < 3; i++)
          prism(-5 + progress - 1.1 * i, 0.12, 4, 0.7, 0.52, 0.65, i ? white : gold);
      };
      draw(time, 0, [], [0, 0], -0.32, null, {
        paint,
        hideRover: true,
        camera,
        weather: inputs(e, index)[1] === 0 ? 2 : 0,
      });
    };
  }
  const { length, point } = terrain(e);
  return (time, index, values, camera) => {
    const photo = camera === 3;
    const max = Math.max(...values);
    const focus = point(values[0] / length);
    const paint = (prism, shadow, strip, face) => {
      if (photo) {
        strip(0, 0, 23, 11, ink);
        for (let n = -2; n <= 2; n++) strip(0, n * 2.2, 23, 0.08, white);
        strip(8, 0, 0.14, 11, gold);
        const scale = Math.min(1.6, 16 / Math.max(1, max - Math.min(...values)));
        values.forEach((d, j) =>
          vehicle(
            prism,
            [8 + (d - max) * scale, 0.03, (j - (values.length - 1) / 2) * 2.2],
            0,
            colours[j],
            1.65,
          ),
        );
        return;
      }
      for (let i = 0; i < 96; i++) {
        const a = i / 96,
          b = (i + 1) / 96;
        const band = (u, v, c) => face([point(a, u), point(b, u), point(b, v), point(a, v)], c);
        band(-2.2, 2.2, ink);
        for (const side of [-1, 1]) band(side * 2.2, side * 2.43, i % 4 < 2 ? white : alarm);
        if (i % 3 === 0) band(-0.047, 0.047, ice);
        if (i % 8 === 0) {
          const [x, y, z] = point(a, 2.36);
          prism(x, -1, z, 0.15, 0.15, y + 1.8, steel);
          prism(x, y + 0.8, z, 0.22, 0.22, 0.18, i ? gold : mint);
        }
      }
      const [x, y, z] = point(0);
      for (const s of [-1, 1]) prism(x + s * 3, y - 0.3, z, 0.26, 0.28, 3, white);
      prism(x, y + 2.7, z, 4.65, 0.26, 0.37, steel);
      for (let i = 0; i < 11; i++)
        prism(x - 2.7 + i * 0.54, y + 2.8, z - 0.19, 0.34, 0.14, 0.25, i % 2 ? white : ink);
      for (let i = 0; i < 3; i++)
        prism(-2 + i * 1.8, 0, -0.6, 1, 1, 1.8 + i * 0.62, i === 1 ? white : steel, 8, 0.75);
      values.forEach((d, j) => {
        const u = d / length,
          lane = (j - (values.length - 1) / 2) * 0.94;
        const p = point(u, lane),
          q = point(u + 0.002, lane);
        vehicle(prism, p, Math.atan2(q[2] - p[2], q[0] - p[0]), colours[j]);
      });
    };
    const weather = inputs(e, index)[3];
    draw(
      time,
      0,
      [],
      [focus[0], focus[2]],
      camera === 1 ? PI - (values[0] / length) * PI * 2 : photo ? 0 : 0.34,
      null,
      { paint, camera: photo ? 0 : camera, hideRover: true, circuit: true, weather },
    );
    if (weather === 2 && !photo) {
      const ctx = canvas.getContext('2d');
      ctx.strokeStyle = ice;
      ctx.globalAlpha = 0.44;
      ctx.beginPath();
      for (let i = 0; i < 110; i++) {
        const x = (i * 167 + time * 140) % canvas.width,
          y = (i * 83 + time * 400) % canvas.height;
        ctx.moveTo(x, y);
        ctx.lineTo(x - 4, y + 10);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  };
}
