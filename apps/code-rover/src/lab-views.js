import { createNiftiFromVolume, downloadFile } from '@neurodesk/webapp-components/file-io';
const experimentsLink = 'https://webapps.neurodesk.org/niimath/';
import { animation } from './voyage-art.js';
import { scan, labs } from './workshops.js';
import { node, action, group, codeBlock, disclose } from './study-tools.js';

export function phantom() {
  return createNiftiFromVolume({ dims: [24, 24, 9], pixDims: [1, 1, 1], img: scan() });
}
export function volumeTools() {
  const open = node('a', 'Open Neurodesk NiiMath');
  open.href = experimentsLink;
  open.target = '_blank';
  open.rel = 'noopener noreferrer';
  return group(
    action('downloadPhantom', 'Download synthetic scan (.nii)', () =>
      downloadFile(new File([phantom()], 'Pip-synthetic.nii')),
    ),
    open,
  );
}
export function labView(i, out) {
  const { frames: f, data } = out;
  if (!f.length) return codeBlock(out.message);
  const describe = ({ slice, ...rest }, n) =>
    [n + 1, ...Object.entries(rest).map(([k, v]) => k + ' ' + (typeof v === 'number' ? +v.toFixed(2) : v))].join(
      ' · ',
    );
  const draw = ({ rect: r, circle: d, text: t, line: l, c }, p) => {
    const k = Math.min(f.length - 1, Math.floor(p * f.length));
    const x = f[k];
    t(labs[i].toUpperCase(), 18, 26, 5, 17);
    t(k + 1 + ' / ' + f.length, 588, 26, 3, 16);
    if (i === 0) {
      r(0, 182, 680, 50, 7);
      r(40, 121, 45, 98, 2);
      r(595, 121, 45, 98, 2);
      const pos = x.load * 90 + 70;
      x.blocks.forEach((v, j) => {
        const bad = data.loads[j] > v;
        const u = 70 + (j + 0.5) * 90;
        r(u, 116, 88, Math.min(52, v * 5), bad ? 6 : 5);
        t(v + '', u + 36, 110, bad ? 6 : 3);
      });
      l(66, 116, 613, 116, 3);
      r(pos - 21, 60, 42, 21, 4);
      d(pos - 11, 83, 6, 2);
      d(pos + 11, 83, 6, 2);
      l(pos, 88, pos, 119, 4, 4);
      t('R1 ' + x.left.toFixed(2), 12, 174);
      t('R2 ' + x.right.toFixed(2), 575, 174);
      t('Load / capacity ' + x.ratio.toFixed(2), 214, 213, 3);
    } else if (i === 1 || i === 4) {
      t(i === 1 ? 'Battery reserve' : 'Basin level', 25, 57, 2);
      const peak = Math.max(13, ...f.map((y) => y.balance));
      for (let j = 0; j <= k; j++) {
        const z = f[j];
        const h = Math.round((123 * Math.max(0, z.balance)) / peak);
        r(47 + 59 * j, 191 - h, 40, h, z.balance < 0 ? 6 : i === 1 ? 5 : 7);
        t(String(z.balance), 55 + 59 * j, 184 - h, z.balance < 0 ? 6 : 3);
        t(String(j + 1), 56 + 59 * j, 213, 2);
      }
      l(26, 191, 525, 191, 2);
      t('In   +' + x.inflow, 562, 89, 5);
      t('Out  −' + x.out, 562, 116, 4);
      if (i === 4) l(26, 191 - (11 * 123) / peak, 525, 191 - (11 * 123) / peak, 6, 2);
    } else if (i === 2) {
      r(0, 98, 680, 54, 1);
      r(365, 0, 60, 232, 1);
      for (let j = 0; j < x.east; j++) r(330 - 27 * j, 116, 20, 14, 4);
      for (let j = 0; j < x.north; j++) r(381 + (j % 3) * 14, 159 + Math.floor(j / 3) * 16, 9, 13, 2);
      d(341, 83, 9, x.green === 0 ? 5 : 6);
      d(448, 165, 9, x.green === 1 ? 5 : 6);
      t('East ' + x.east, 24, 87);
      t('North ' + x.north, 470, 192);
      t(x.green ? '↑ NORTH' : '→ EAST', 470, 68, 5);
    } else if (i === 3) {
      for (let n = 0; n < x.slice.length; n++) {
        const v = x.slice[n];
        c.fillStyle = v >= data.threshold ? '#64edc1' : 'rgb(' + v + ',' + v + ',' + v + ')';
        c.fillRect(112 + (n % 24) * 8, 33 + Math.floor(n / 24) * 8, 8, 8);
      }
      t('AXIAL SLICE ' + (k + 1), 356, 73, 5, 17);
      t('Intensity ≥ ' + data.threshold, 356, 103);
      t('Your count  ' + x.guess, 356, 132, 4);
      t('Mask count  ' + x.actual, 356, 161, 2);
      t('Synthetic data', 356, 194);
    } else {
      for (let y = 0; y < 5; y++)
        for (let j = 0; j < 7; j++) r(203 + j * 40, 39 + y * 37, 36, 33, data.maze[y][j] === '#' ? 6 : 1);
      for (const y of f.slice(0, k + 1)) d(221 + y.x * 40, 55 + y.y * 37, 4, 5);
      t('★', 455, 210, 4, 21);
      d(221 + x.x * 40, 55 + x.y * 37, 12, 3);
      r(214 + x.x * 40, 52 + x.y * 37, 14, 7, 0);
      t('x ' + x.x + '   y ' + x.y, 505, 118);
      t('Target (6,4)', 505, 146, 5);
    }
  };
  const scene = animation(out.message, draw, 4.5);
  const slider = node('input');
  slider.type = 'range';
  slider.min = '1';
  slider.max = String(f.length);
  slider.value = String(f.length);
  slider.setAttribute('aria-label', 'Inspect simulation step');
  const raw = node('div', '', 'rover-stack');
  const description = node('span', describe(f.at(-1), f.length - 1));
  raw.append(slider, description, disclose('All simulation values', codeBlock(f.map(describe).join('\n'))));
  slider.oninput = () => {
    scene.stop();
    scene.seek((Number(slider.value) - 1) / f.length);
    description.textContent = describe(f[Number(slider.value) - 1], Number(slider.value) - 1);
  };
  scene.panel.append(raw);
  return scene.panel;
}
