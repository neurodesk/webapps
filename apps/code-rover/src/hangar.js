import { collection, renderer } from './red-planet.js';
import { action, node, group, field, note, disclose } from './study-tools.js';
import { animation } from './voyage-art.js';

export function fleetLevel(data) {
  const wins = Array.from({ length: 14 }, (_, i) =>
    ['week', 'circuit', 'lap'].some((k) => data[k + '-' + (i + 1)]?.solved),
  ).filter(Boolean).length;
  return { wins, level: [1, 3, 7].filter((n) => wins >= n).length };
}

export function workshop(player) {
  const rig = [...(player.data['lap-1']?.rig || [0, 0, 0])];
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 880;
  canvas.height = 350;
  canvas.setAttribute('role', 'img');
  const draw = renderer(canvas),
    panel = disclose('Customise my rover'),
    selectors = group(),
    progress = note('');
  let angle = 0.6;
  function show() {
    const parts = [rig[0], Math.min(rig[1], 2), 1, 1, rig[2]];
    canvas.setAttribute(
      'aria-label',
      'Rover fitted with ' +
        [...selectors.querySelectorAll('select')].map((s) => s.selectedOptions[0]?.textContent).join(', '),
    );
    draw(0, collection(player.data), parts, [0, -2], angle, null);
  }
  function refresh() {
    const { wins, level } = fleetLevel(player.data);
    progress.textContent =
      wins +
      ' / 14 weeks · ' +
      (level === 3
        ? 'All parts unlocked.'
        : 'Complete a mission, a grid course or a telemetry repair in ' +
          [1, 3, 7][level] +
          ' different weeks to unlock the next kit.') +
      ' Parts change the look of your rover. Everyone races under the same rules.';
    const options = [
      ['Ember', 'Mint', 'Lilac', 'Solar'],
      ['Scout', 'Survey dome', 'Solar wings'],
      ['Solo', 'Orbiter', 'Seeker', 'Aurora'],
    ];
    selectors.replaceChildren(
      ...options.map((list, i) =>
        field(
          'rig' + i,
          ['Paint', 'Cab', 'Companion'][i],
          list.map((name, j) => [j, name]).filter(([j]) => j === rig[i] || j <= level + (i === 0 ? 1 : 0)),
          rig[i],
          (v) => {
            rig[i] = Number(v);
            (player.data['lap-1'] ??= {}).rig = rig.slice();
            player.save();
            show();
          },
        ),
      ),
    );
    show();
  }
  panel.append(
    progress,
    canvas,
    selectors,
    group(
      ...[-1, 1].map((dir) =>
        action('', dir < 0 ? 'Turn left' : 'Turn right', () => {
          angle += (dir * Math.PI) / 6;
          show();
        }),
      ),
    ),
  );
  panel.ontoggle = () => {
    if (panel.open) refresh();
  };
  return { panel, refresh };
}

export function departure(mask, previous) {
  const carried = previous & ~mask,
    missing = 16383 & ~(mask | previous);
  const card = Array.from({ length: 14 }, (_, i) => ({ w: i + 1, earned: true, quest: !!(mask & (1 << i)) }));
  const count = (n) => n.toString(2).replaceAll('0', '').length;
  const text =
    'Departure · ' +
    count(mask) +
    ' repaired today · ' +
    count(carried) +
    ' carried forward · ' +
    count(missing) +
    ' emergency backups. Backups let everyone get home and earn no repair credit.';
  let draw;
  return animation(
    text,
    ({ c }, t) => {
      draw ??= renderer(c.canvas);
      draw(t * 10, card, [1, 2, 1, 2, 1], [0, -1], 0.3, t);
    },
    9,
  ).panel;
}
