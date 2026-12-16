import { animation, palette } from './voyage-art.js';
import { action, box, group, node, note } from './study-tools.js';
import { roundNames } from './circuit.js';

function shape(c, col, ...v) {
  c.fillStyle = col;
  c.beginPath();
  c.moveTo(v[0], v[1]);
  for (let i = 2; i < v.length; i += 2) c.lineTo(v[i], v[i + 1]);
  c.closePath();
  c.fill();
}
function disk(c, x, y, r, color, h = r) {
  c.fillStyle = color;
  c.beginPath();
  c.ellipse(x, y, r, h, 0, 0, Math.PI * 2);
  c.fill();
}
function rover(c, x, y, r, accent, upgrade = 0) {
  c.save();
  c.translate(x, y);
  c.scale(r, r);
  disk(c, 0, 14, 26, '#131c3d88', 6);
  const amber = '#ffb957',
    light = '#fff0c9';
  for (const i of [-15, 0, 15]) {
    disk(c, i, 10, 8, '#101632');
    disk(c, i, 10, 5, upgrade === 1 ? amber : '#65708a');
    disk(c, i, 10, 2, '#16223a');
  }
  shape(c, accent, -23, -8, 22, -8, 17, 6, -18, 6);
  shape(c, light, -22, -8, -12, -16, 10, -16, 22, -8);
  shape(c, '#212b4d', -13, -17, -9, -26, 6, -26, 14, -17);
  disk(c, 4, -21, 3, accent);
  c.fillStyle = light;
  c.fillRect(-14, -33, 2, 20);
  disk(c, -13, -33, 3, amber);
  if (upgrade === 2) {
    c.fillStyle = accent;
    c.fillRect(17, -15, 5, 14);
    disk(c, 20, -15, 6, amber);
  }
  if (upgrade === 3) {
    c.fillStyle = '#4250a7';
    c.fillRect(-31, -23, 16, 16);
    c.fillStyle = light;
    c.fillRect(-31, -19, 16, 2);
  }
  c.restore();
}
export function stationArt(w, built = 0, route = 0, scene = 'ASTER STATION', rig) {
  const label = 'Week ' + w + ' · ' + scene + ' · ' + built + ' powered systems';
  return animation(
    label,
    ({ c, text, line }, t) => {
      const g = c.createLinearGradient(0, 0, 0, 220);
      g.addColorStop(0, '#101737');
      g.addColorStop(0.46, '#73486d');
      g.addColorStop(0.76, '#ef8962');
      g.addColorStop(1, '#2a2452');
      c.fillStyle = g;
      c.fillRect(0, 0, 680, 232);
      for (let i = 0; i < 89; i++)
        disk(c, (i * 139) % 680, (i * i * 41) % 134, i % 7 === 0 ? 1.2 : 0.55, palette[3]);
      const p = 1 - (1 - t) ** 3;
      if(rig?.[2]){
        const sx=192+76*p,sy=112+Math.sin(12*t)*5;
        disk(c,sx,sy,13,palette[rig[2]+2],9);
        disk(c,sx,sy,8,palette[0],5);
        disk(c,sx+2,sy,3,palette[5]);
        line(sx-20,sy-4,sx+20,sy-4,2,2);
      }
      disk(c, 514 + 6 * p, 82, 51, '#ffc994');
      disk(c, 502 + 6 * p, 72, 41, '#ffdfad');
      disk(c, 585, 41, 10, '#88bdd0');
      disk(c, 582, 39, 9, '#b0e5dc');
      for (let layer = 0; layer < 3; layer++) {
        const pts = [-10, 225];
        for (let i = -1; i < 37; i++)
          pts.push(
            i * 21 - p * (layer + 1) * 6,
            124 + 18 * layer + 12 * Math.sin(i * 0.6 + layer) + 19 * Math.cos(i * 0.87 + 5 * layer),
          );
        shape(c, ['#92506a', '#69395d', '#372954'][layer], ...pts, 690, 225);
      }
      for (let i = 0; i < 7; i++) {
        const x = 356 + i * 40,
          y = 146 + Math.sin(i * 3) * 6;
        c.fillStyle = '#192041';
        c.fillRect(x, y - 18, 38, 27);
        disk(c, x + 19, y - 18, 19, '#9ac7dc', 15);
        disk(c, x + 16, y - 20, 13, '#d5ebe3', 10);
        c.fillStyle = '#2a4260';
        c.fillRect(x - 1, y - 18, 40, 11);
        for (let j = 0; j < 3; j++) {
          c.fillStyle = i * 2 < built ? '#8dfbcb' : '#f8aa63';
          c.fillRect(x + 4 + 11 * j, y - 15, 6, 4);
        }
      }
      for (const i of [337, 642]) {
        line(i, 92, i, 158, 3);
        line(i - 11, 123, i + 11, 123, 3);
        disk(c, i, 92, 3, palette[5]);
        c.strokeStyle = palette[5];
        c.lineWidth = 2;
        c.beginPath();
        c.arc(i, 92, 4 + 16 * ((t * 3) % 1), 3.45, 5.93);
        c.stroke();
      }
      shape(c, '#1a2040', 0, 144, 132, 162, 285, 149, 463, 176, 680, 152, 680, 232, 0, 232);
      for (let i = 0; i < 20; i++) {
        const x = (i * 83 + 67) % 680;
        disk(c, x, 182 + ((i * 29) % 50), (i % 8) + 2, '#503859', (i % 4) + 1);
      }
      const x = 83 + p * (route === 2 ? 455 : 216);
      for (let i = 0; i < 9; i++)
        disk(c, x - 45 - i * 8, 188 + Math.sin(i + t * 7) * 3, Math.max(1, 7 - i * 0.7), '#db936750', 4);
      rover(c, x, 166 + Math.sin(24 * t) * 1.6, 1.62, rig?palette[[4,5,7,3][rig[0]]]:palette[5], rig?.[1]||Math.min(3, built));
      text('W' + String(w).padStart(2, '0') + '   /   ' + scene, 23, 37, 5, 17);
      text('MARS   ' + String(built).padStart(2, '0') + ' / 14', 23, 72, 3, 29);
      for (let i = 0; i < 14; i++) {
        c.fillStyle = i < built ? palette[5] : palette[1];
        c.fillRect(24 + i * 15, 88, 11, 6);
      }
    },
    5,
  );
}
const tileX = (i) => 96 + 68 * (i % 8) - Math.floor(i / 8) * 9;
const tileY = (i) => 43 + 39 * Math.floor(i / 8);
export function circuitArt(track, paths = [[0]], label = 'Course preview', module = 0, selected = -1) {
  const desc =
    label +
    ' · ' +
    paths
      .map(
        (path, i) =>
          (i ? 'Coral' : 'Blue') +
          ' path ' +
          path.map((q) => '(' + (q % 8) + ',' + Math.floor(q / 8) + ')').join(' → '),
      )
      .join(' · ');
  const length = Math.max(1, ...paths.map((path) => path.length - 1));
  const scene = animation(
    desc,
    ({ c, line, text }, t) => {
      text('01   /   GALE CIRCUIT', 21, 19, 5, 14);
      text('S  ·  0,0       DOCK  ·  7,4', 392, 19, 3, 14);
      for (let i = 0; i < 40; i++) {
        const x = tileX(i),
          y = tileY(i),
          v = track[i];
        shape(c, '#07132a', x - 31, y + 16, x + 31, y + 16, x + 31, y + 21, x - 31, y + 21);
        shape(
          c,
          i === selected
            ? '#7474c2'
            : v === '~'
            ? '#a3573f'
            : (i + Math.floor(i / 8)) % 2
            ? '#274063'
            : '#263958',
          x - 27,
          y - 17,
          x + 35,
          y - 17,
          x + 29,
          y + 16,
          x - 33,
          y + 16,
        );
        if (v === '#') {
          shape(c, '#776382', x - 21, y + 10, x - 11, y - 17, x + 8, y - 20, x + 21, y + 6, x + 2, y + 14);
          shape(c, '#b69298', x - 21, y + 10, x - 11, y - 17, x + 8, y - 20, x + 2, y + 4);
        } else if (v === '*') {
          const h = y - 3 + Math.sin(t * 13 + i) * 2;
          disk(c, x, y + 9, 9, '#101c36', 3);
          shape(c, '#ffad30', x - 10, h, x, h - 13, x + 10, h, x, h + 12);
          shape(c, '#fff4a8', x, h - 13, x - 10, h, x, h + 3);
        } else if (v === '~') text('≈≈', x - 12, y + 6, 4, 18);
        if (i === 39) text('DOCK', x - 19, y + 5, 5, 16);
        if (i % 8 === 0) text(String(i / 8), x - 50, y + 4, 2, 13);
      }
      paths.forEach((path, i) => {
        if (!path.length) return;
        const tick = Math.min(path.length - 1, t * length),
          j = Math.floor(tick),
          a = path[j],
          b = path[j + 1] ?? a,
          k = tick - j;
        for (let n = 1; n <= j; n++)
          line(
            tileX(path[n - 1]),
            tileY(path[n - 1]) + i * 6,
            tileX(path[n]),
            tileY(path[n]) + i * 6,
            i ? 6 : 5,
            2,
          );
        rover(
          c,
          tileX(a) + (tileX(b) - tileX(a)) * k + (i ? 11 : -4),
          tileY(a) + (tileY(b) - tileY(a)) * k + (i ? 7 : 0),
          0.72,
          palette[i ? 6 : 5],
          i ? 0 : module,
        );
      });
    },
    Math.max(2, length * 0.32),
  );
  if (paths.length === 1 && paths[0].length <= 1) {
    scene.stop();
    scene.seek(0);
    return scene.canvas;
  }
  const scrub = node('input');
  scrub.type = 'range';
  scrub.max = length;
  scrub.value = length;
  scrub.setAttribute('aria-label', 'Race turn');
  scrub.oninput = () => {
    scene.stop();
    scene.seek(+scrub.value / length);
  };
  scene.panel.append(scrub);
  return scene.panel;
}
export function podium(result, tracks) {
  const panel = box(
    node(
      'strong',
      result.champion ? 'Circuit champion · Rover ' + result.champion : 'No finisher this time',
      'rover-title',
    ),
  );
  const stage = node('div');
  const bracket = node('div', '', 'rover-routes');
  const groups = new Map();
  result.cards.forEach(({ round, a, b, points, winner, paths }, i) => {
    const title =
      roundNames[round] + ' · ' + a + (b ? ' vs ' + b + ' · ' + points.join(' – ') : ' · bye') + ' → ' + winner;
    if (!groups.has(round)) {
      const column = box(node('strong', roundNames[round]));
      bracket.append(column);
      groups.set(round, column);
    }
    const card = box(
      note('Rover ' + a + (b ? ' · ' + points[0] + ' pts' : ' · bye')),
      ...(b ? [note('Rover ' + b + ' · ' + points[1] + ' pts')] : []),
      node('strong', '→ Rover ' + winner),
    );
    groups.get(round).append(card);
    if (!b) return;
    const replay = () => stage.replaceChildren(circuitArt(tracks[round], paths, title));
    card.append(action('raceHeat' + i, 'Replay ' + a + ' vs ' + b, replay));
    if (i === result.cards.length - 1) replay();
  });
  panel.append(
    stage,
    bracket,
    note('Blue is listed first in each match. Ties favour the earlier bracket position.'),
  );
  return panel;
}
