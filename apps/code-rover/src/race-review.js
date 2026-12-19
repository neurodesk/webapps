import { commentary } from './race-call.js';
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
  const x = (i) => 56 + i * (704/values[0].length),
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
  for (const i of [0, 1, 2, 3, 4].map(q=>q*values[0].length/4)) c.fillText(i + 's', x(i) - 10, 214);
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
export function duelPanel(e, jump,changed) {
  let a = 0,
    b = 1,
    heat = 0,
    t = 0;
  const dest = node('div'),
    detail = node('p'),
    options = garages.map((g, i) => [i, g]);
  const call=node('strong','','rover-title'),summary=note('');
  const pass=action('jumpPass','Next overtake',()=>seek(true));
  const turning=action('jumpGain','Largest change in gap',()=>seek(false));
  let analysis;
  function seek(overtake){
    if(!analysis||!jump)return;
    if(!overtake)return jump(heat,analysis.pivot);
    const target=analysis.rows.findIndex((row,i)=>row.pass&&i>t);
    jump(heat,target>=0?target:analysis.rows.findIndex(row=>row.pass));
  }
  const refresh = () => {
    pass.disabled=turning.disabled=true;
    call.textContent=summary.textContent='';
    if (a === b) {
      dest.replaceChildren();
      detail.textContent = 'Select two different crews.';
      return;
    }
    const [left, right] = [e.history[heat][a], e.history[heat][b]];
    dest.replaceChildren(chart([garages[a], garages[b]], [left, right], t));
    detail.textContent = telemeter(e, heat, t, a, b);
    if(!e.courses?.[heat])return;
    analysis=commentary(e.courses[heat],heat,[left,right],[garages[a],garages[b]]);
    call.textContent=analysis.rows[t].line;
    summary.textContent='Heat summary · '+analysis.margin+' Overtakes · '+analysis.passes+'.';
    pass.disabled=!analysis.passes;
    turning.disabled=!analysis.rows[analysis.pivot].gain;
  };
  const panel = box(
    node('strong', 'Head to head · mean distance and speed'),
    group(
      field('watchFirst', 'Solid line', options, a, (id) => {
        a = +id;
        refresh();
        changed?.();
      }),
      field('watchOther', 'Dashed line', options, b, (id) => {
        b = +id;
        refresh();
        changed?.();
      }),
    ),
    call, dest, detail, group(pass,turning),summary,
    note(
      'Each crew follows the same terrain. Changes in rounded distance approximate speed. The graph uses crew averages.',
    ),
  );
  return {
    panel,
    pair:()=>[a,b],
    select(first,other) {
      a=first;b=other;
      panel.querySelector('#watchFirst').value=String(a);
      panel.querySelector('#watchOther').value=String(b);
    },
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
  const duel=commentary(current.rows.map(r=>r[0]),current.heat,[a,b],names);
  const title = prior ? 'Compare my last two tests' : 'Compare with the ideal run';
  return disclose(
    title,
    chart(names, [a, b], a.length-1),
    node('strong',duel.margin),
    ...duel.rows.map((r,i)=>[r,i]).filter(([r,i])=>r.pass||i===duel.pivot&&r.gain).map(([r,i])=>{
      const [,requested,safe]=current.rows[i];
      return note(r.line+' You requested '+requested+' m/s. '+(current.rows[i][5]?'Recovery stop after overspeed.':requested>safe?'Over the limit, so you lost the whole second.':'You moved '+requested+' m.')+(prior?' Earlier request '+prior.rows[i][1]+' m/s.':''));
    }),
    ...a.map((v, i) =>
      note(
        i +
          1 +
          ' s · ' +
          v +
          ' m vs ' +
          b[i] +
          ' m · ' +
          (current.rows[i][5]?'recovery stop':current.rows[i][1] > current.rows[i][2]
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
