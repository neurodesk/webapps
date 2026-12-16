import { renderer } from './red-planet.js';
import { palette } from './voyage-art.js';
import { node, note, action, group, box } from './study-tools.js';

// A second camera on the same 41 interpolated readings as the graph.
// Scale to the larger of the reference and model peaks, never to room data.
export function modelBench(id, unit, preview) {
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.id = 'modelBench';
  canvas.setAttribute('role', 'img');
  canvas.width = 780;
  canvas.height = 330;
  const draw = renderer(canvas);
  const [ink, steel, blue, ivory, amber, mint, red] = palette;
  const title = [
    'Moving load',
    'Battery tower',
    'Traffic queue',
    'Suspended mass',
    'Water tower',
    'Signal history',
  ][id];
  const caption = note('');
  let angle = 0.5,
    last;
  function render(t, h, value, values, peak) {
    last = [t, h, value, values, peak];
    const scale = Math.max(0, h),
      fill = h < 0 ? red : mint;
    function paint(p, shadow) {
      const block = (x, y, z, a, b, d, col) => p(x, y, z, a * Math.SQRT2, b * Math.SQRT2, d, col);
      shadow(0, 0, 10, 4);
      block(0, 0, 0, 5.2, 2, 0.18, ink);
      if (id === 0) {
        for (const x of [-4.45, 4.45]) block(x, 0.16, 0, 0.38, 1, 2, steel);
        for (let j = 0; j < 21; j++) {
          const a = j / 20;
          block((a - 0.5) * 9, 2.15 - 1.3 * h * 4 * a * (1 - a), 0, 0.218, 1, 0.22, j % 2 ? ivory : blue);
        }
        block((t - 0.5) * 9, 2.37 - 1.3 * h * 4 * t * (1 - t), 0, 0.56, 0.64, 0.59, amber);
      } else if (id === 1 || id === 4) {
        for (const x of [-2.15, 2.15]) {
          const r = x < 0 ? 1.24 : 1.48;
          p(x, 0.15, 0, r + 0.2, r + 0.2, 0.28, steel, 12);
          p(x, 0.43, 0, r, r, Math.max(0.02, 3.45 * scale), id === 1 ? mint : blue, id === 1 ? 4 : 12);
          for (const d of [-1, 1]) block(x + d * (r + 0.11), 0.43, 0, 0.045, 0.05, 3.6, ivory);
          p(x, 4, 0, r + 0.22, r + 0.22, 0.13, steel, 12);
        }
      } else if (id === 2) {
        for (let i = 0; i < Math.ceil(scale * 18); i++) {
          const x = 4 - (i % 9),
            z = i < 9 ? -1 : 1;
          block(x, 0.19, z, 0.4, 0.47, 0.36, i % 3 ? mint : amber);
          block(x - 0.07, 0.55, z, 0.22, 0.4, 0.22, ivory);
        }
      } else if (id === 3) {
        for (const x of [-2, 2]) block(x, 0.18, 0, 0.14, 0.3, 4.3, steel);
        block(0, 4.45, 0, 2.3, 0.34, 0.17, ivory);
        const y = 1.9 - h * 1.25;
        for (let j = 0; j < 10; j++) p(0, 4.35 - ((4 - y) * j) / 10, 0, 0.55, 0.55, 0.07, amber, 10);
        p(0, y - 0.4, 0, 0.85, 0.85, 0.82, mint, 8);
      } else {
        block(0, 1.99, 0, 4.8, 0.82, 0.05, blue);
        for (let i = 0; i <= Math.floor(t * 40); i++) {
          const val = (values[i] / peak) * 1.82;
          block(
            (i - 20) * 0.22,
            2 + Math.min(0, val),
            0,
            0.087,
            0.42,
            Math.max(0.02, Math.abs(val)),
            val < 0 ? red : fill,
          );
        }
      }
    }
    draw(t, [], [1, 1, 1, 1, 1], [0, 0], angle, null, { close: true, hideRover: true, paint });
    const label =
      (preview ? 'Reference' : 'Python') +
      ' · ' +
      title +
      ' · tick ' +
      Math.round(t * 40) +
      ' · ' +
      Number(value.toFixed(2)) +
      ' ' +
      unit;
    if (caption.textContent !== label) {
      caption.textContent = label;
      canvas.setAttribute('aria-label', '3D · ' + label);
    }
  }
  const panel = box(
    canvas,
    caption,
    group(
      ...[-1, 1].map((d) =>
        action('', d < 0 ? 'Orbit left' : 'Orbit right', () => {
          angle += (d * Math.PI) / 6;
          render(...last);
        }),
      ),
    ),
    note(
      'Illustrative 3D model. Motion and fill use a shared scale for this comparison. Read exact values in the table.',
    ),
  );
  return { panel, render };
}
