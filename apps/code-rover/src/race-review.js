import { node, note, group, action, field, box, disclose } from './study-tools.js';
import { garages } from './festival.js';
import { limit, sensors } from './connected-games.js';

export function telemeter(e, heat, t, left, right) {
  const course = e.courses?.[heat];
  if (!course) return '';
  const safe = limit(course[t], heat);
  const [s, l, d] = sensors(course[t]);
  const row = e.history[heat];
  const average = (j) => row[j][t];
  const speed = (j) => Math.round(10 * (average(j) - (row[j][t - 1] || 0))) / 10;
  const gap = Math.round(10 * (average(left) - average(right))) / 10;
  return (
    'Slope ' +
    s +
    ' · load ' +
    l +
    ' · dust ' +
    d +
    ' · limit ' +
    safe +
    ' m/s. ' +
    garages[left] +
    ' ' +
    speed(left) +
    ' m/s · ' +
    garages[right] +
    ' ' +
    speed(right) +
    ' m/s. ' +
    (gap ? garages[gap > 0 ? left : right] + ' leads by ' + Math.abs(gap) + ' m.' : 'Level.')
  );
}
function chart(names, values, t) {
  const plot = node('canvas', '', 'nd-plot-canvas rover-plot');
  plot.width = 800;
  plot.height = 232;
  const c = plot.getContext('2d');
  const top = Math.max(5, ...values.flat());
  const x = (i) => 56 + i * 44,
    y = (n) => 182 - (132 * n) / top;
  c.fillStyle = '#10213d';
  c.fillRect(0, 0, 800, 232);
  c.font = 'bold 18px system-ui';
  c.fillStyle = '#eef6ff';
  c.fillText('DISTANCE  /  m', 18, 27);
  for (const n of [0, Math.round(top / 2), top]) {
    c.fillText(String(n), 9, y(n) + 5);
    c.fillStyle = '#536780';
    c.fillRect(52, y(n), 714, 1);
    c.fillStyle = '#eef6ff';
  }
  for (const i of [0, 4, 8, 12, 16]) c.fillText(i + 's', x(i) - 10, 214);
  c.fillStyle = '#8097b3';
  c.fillRect(x(t + 1), 41, 2, 147);
  for (const [i, line] of values.entries()) {
    c.fillStyle = c.strokeStyle = i ? '#ffd581' : '#6fedd7';
    c.lineWidth = i ? 4 : 6;
    c.setLineDash(i ? [8, 7] : []);
    c.fillText((i ? '-- ' : '━ ') + names[i] + '  ' + line[t] + ' m', 230 + i * 268, 27);
    c.beginPath();
    c.moveTo(x(0), y(0));
    line.forEach((v, j) => c.lineTo(x(j + 1), y(v)));
    c.stroke();
    c.beginPath();
    c.arc(x(t + 1), y(line[t]), i ? 5 : 8, 0, Math.PI * 2);
    c.fill();
  }
  plot.setAttribute('role', 'img');
  plot.setAttribute(
    'aria-label',
    names.map((n, i) => n + ' ' + values[i][t] + ' metres').join(', ') + ' after ' + (t + 1) + ' seconds',
  );
  return plot;
}
// Settled crew paths are means. No per-student trace or policy is projected.
export function duelPanel(e) {
  let a = 0,
    b = 1,
    heat = 0,
    t = 0;
  const dest = node('div'),
    detail = node('p'),
    options = garages.map((g, i) => [i, g]);
  const refresh = () => {
    if (a === b) {
      dest.replaceChildren();
      detail.textContent = 'Select two different crews.';
      return;
    }
    const [left, right] = [e.history[heat][a], e.history[heat][b]];
    dest.replaceChildren(chart([garages[a], garages[b]], [left, right], t));
    detail.textContent = telemeter(e, heat, t, a, b);
  };
  const panel = box(
    node('strong', 'Head to head · mean distance and speed'),
    group(
      field('watchFirst', 'Solid line', options, a, (id) => {
        a = +id;
        refresh();
      }),
      field('watchOther', 'Dashed line', options, b, (id) => {
        b = +id;
        refresh();
      }),
    ),
    dest,
    detail,
    note(
      'Each crew follows the same terrain. Changes in rounded distance approximate speed. The graph uses crew averages.',
    ),
  );
  return {
    panel,
    show(i, second) {
      heat = i;
      t = second;
      refresh();
    },
  };
}
export function privateDuel(current, prior) {
  const a = current.rows.map((r) => r[3]);
  const b = (prior || current).rows.map((r) => r[prior ? 3 : 4]);
  const names = ['This run', prior ? 'Last test' : 'Ideal run'];
  const title = prior ? 'Compare my last two tests' : 'Compare with the ideal run';
  return disclose(
    title,
    chart(names, [a, b], 15),
    ...a.map((v, i) =>
      note(
        i +
          1 +
          ' s · ' +
          v +
          ' m vs ' +
          b[i] +
          ' m · ' +
          (current.rows[i][1] > current.rows[i][2]
            ? 'over limit, stopped'
            : 'moved ' + (v - (a[i - 1] || 0)) + ' m'),
      ),
    ),
  );
}
export function playback(slider, show, period) {
  let timer;
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
    play.textContent = 'Play replay';
    play.setAttribute('aria-pressed', 'false');
  };
  const play = action('', 'Play replay', () => {
    if (timer) {
      stop();
      return;
    }
    if (slider.value === slider.max) {
      slider.value = slider.min;
      show();
    }
    play.textContent = 'Pause replay';
    play.setAttribute('aria-pressed', 'true');
    timer = setInterval(() => {
      if (!slider.isConnected || document.hidden || slider.closest('[inert],[hidden],details:not([open])')) {
        stop();
        return;
      }
      slider.stepUp();
      show();
      if (slider.value === slider.max) stop();
    }, period);
  });
  stop();
  slider.oninput = () => {
    stop();
    show();
  };
  return group(
    action('', 'Previous', () => {
      stop();
      slider.stepDown();
      show();
    }),
    play,
    action('', 'Next', () => {
      stop();
      slider.stepUp();
      show();
    }),
  );
}
