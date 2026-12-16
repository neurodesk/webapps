import {condition} from './mission-control.js';
import { action, box, disclose, note, group, node, codeBlock } from './study-tools.js';
import { tiles, tile, height } from './outpost.js';
import { vista } from './academy-art.js';
import {
  crews,
  layerLimit,
  events,
  eventTask,
  eventPoints,
  terrain,
  dispatch,
  roverProgram,
  exampleTrip,
  routes,
  branchCard,
  aim,
} from './mission-control.js';

export function controlLine(e) {
  const shift =
    e.kind === 'medley'
      ? events[e.stage] + ' · ' + (e.stage + 1) + '/4'
      : e.kind === 'commons'
      ? 'Shift ' + (e.stage + 1) + '/3'
      : routes[e.track];
  return shift + ' · ' + e.entries + ' submitted' + (e.closed ? ' · closed' : '');
}
export function sharedMap(atlas, week) {
  const map = terrain(atlas),
    count = atlas.replaceAll('0', '').length;
  const scene = vista(
    [map],
    [],
    count + ' / 35 plots explored · ' + map.slice(4).filter(Boolean).length + ' structures',
    false,
    true,
  );
  scene.stop();
  const rows = Array.from({ length: 5 }, (_, y) =>
    note(
      'y=' +
        y +
        ' · ' +
        Array.from({ length: 7 }, (_, x) => {
          const i = y * 7 + x,
            block = map[i + 4];
          return (
            'x' +
            x +
            ' ' +
            (atlas[i] === '0' ? '?' : !block ? 'plain' : tiles[tile(block)] + ' ×' + height(block)) +
            (week ? ' (limit ' + layerLimit(week, i) + ')' : '')
          );
        }).join(' / '),
    ),
  );
  return box(
    scene.canvas,
    note(count + ' / 35 plots explored · ' + map.slice(4).filter(Boolean).length + ' structures'),
    disclose('Grid coordinates · ? is unexplored', ...rows),
  );
}
export function controlBoard(e) {
  if (e.kind === 'commons') {
    const map = sharedMap(e.atlas, e.week);
    map.append(
      ...(e.sites?[node('strong',condition(e)[0]+' · '+condition(e)[1]+' starting power'),note('Latest crew destinations · '+crews.map((name,i)=>name+' ('+(e.sites[i]%7)+', '+Math.floor(e.sites[i]/7)+')').join(' · '))]:[]),
      note('Ore shipped this shift · ' + crews.map((name, i) => name + ' ' + e.cargo[i]).join(' / ')),
      note(
        e.closed
          ? 'The city stays in your lecturer’s semester backup. Remaining cargo waits for the next expedition in this room.'
          : 'Build on the map from the start of the shift. Check grid coordinates for this week’s height limits. Higher stacks win a plot. At equal height a factory beats a mine, then a panel.',
      ),
    );
    return map;
  }
  if (e.kind === 'detour') {
    const { q, explanation } = branchCard(e);
    return box(
      node('strong', aim(e.week)),
      note(explanation),
      codeBlock(q.code),
      note(e.closed ? 'Python prints ' + q.answer + ' · ' + q.steps.at(-1)[1] : 'What will Python print?'),
    );
  }
  if (!e.closed) {
    const q = eventTask(e);
    return box(
      node('strong', events[e.stage]),
      note(q.goal),
      ...(q.code ? [codeBlock(q.code)] : []),
      note(
        'One entry each. Each event divides points by starting crew size or number of entries, whichever is larger. Small crews may reveal individual outcomes after closing.',
      ),
    );
  }
  const order = crews
    .map((name, i) => ({ name, points: e.results.map((r) => r[i]) }))
    .map((r) => ({ ...r, total: r.points.reduce((a, b) => a + b, 0) }))
    .sort((a, b) => b.total - a.total);
  return box(
    node('strong', 'Final results · ' + events.join(' / ')),
    ...order.map((r) =>
      note(
        (r.total === order[0].total && r.total ? '★ ' : '') +
          r.name +
          ' · ' +
          r.points.join(' / ') +
          ' · ' +
          r.total +
          ' of 400',
      ),
    ),
    disclose(
      'Review all four events',
      ...events.map((title, stage) => {
        const q = eventTask({ ...e, stage });
        return box(
          node('strong', title),
          note(q.goal),
          codeBlock(q.code || q.starter),
          note('One answer'),
          codeBlock(q.solution),
        );
      }),
    ),
  );
}
export function controlEntry({ e, me, entry, area, output, run, stop, submit, contribute }) {
  const crew = (me.id - 1) % 4,
    trip = e.kind === 'commons';
  if (e.kind !== 'detour') entry.append(node('strong', 'Crew ' + (crew + 1) + ' · ' + crews[crew]));
  if (e.kind === 'detour' || (!trip && !e.stage)) {
    const answer = node('input');
    answer.id = 'controlAnswer';
    answer.maxLength = 50;
    answer.setAttribute('aria-label', 'Printed output');
    answer.placeholder = 'Printed output';
    submit.disabled = true;
    answer.oninput = () => (submit.disabled = !answer.value.trim());
    submit.onclick = () => contribute({ answer: answer.value.trim() });
    entry.append(answer);
    return;
  }
  const cell = area('campaignPython', 'Activity code'),
    preview = box();
  const task = trip ? null : eventTask(e);
  let values;
  if (trip) {
    entry.append(
      note(
        'Start at (0, 2) with '+condition(e)[1]+' power and ' +
          (4 + e.bonus[crew]) +
          ' ore. Replace None with the column calculation or write your own route. Submit once per shift.',
      ),
      disclose(
        'Program your rover',
        note(
          'drive(x,y) · x 0–6, y 0–4. build(1) stacks solar, build(2) a mine, build(3) a factory. Mines and factories cost two ore. Stack up to three blocks of one type.',
        ),
        note(
          'work() gathers one ore on bare ground, charges panels or operates a mine or factory. Each mine layer turns two power into three ore. Each factory layer uses two power and one ore per part.',
        ),
        note(
          'trade(team) exchanges two ore for six power. The other crew shares your ore next shift, up to eight extra per rover. Leftover and excess ore are discarded.',
        ),
        note(crews.map((c, i) => i + 1 + ' ' + c).join(' · ')),
        note(
          'Up to 40 commands. Everyone starts from the same snapshot. Only a submitted trip affects the world.',
        ),
      ),
    );
  }
  cell.value = trip ? exampleTrip(e, me.id) : task.starter;
  submit.disabled = true;
  cell.oninput = () => {
    stop();
    values = null;
    submit.disabled = true;
    output.textContent = '';
    preview.replaceChildren();
  };
  const test = action('runCampaign', trip ? 'Preview expedition' : 'Run Python', async () => {
    const source = cell.value;
    submit.disabled = true;
    values = null;
    const r = await run(trip ? roverProgram(e, crew, source) : source + task.suffix, output);
    if (!cell.isConnected || source !== cell.value || !r) return;
    if (trip) {
      if (!r.samples?.length) {
        output.textContent =
          'No commands yet. Use the % operator to get the remainder when dividing the plot number by 7.';
        return;
      }
      const result = dispatch(e, crew, r.samples);
      if (result.error) {
        output.textContent = result.error;
        return;
      }
      const end = result.steps.at(-1);
      const label =
        'Trip ready · ' +
        end[1] +
        ' power · ' +
        end[2] +
        ' ore · ' +
        end[3] +
        ' parts · ' +
        result.donated.reduce((s, n) => s + n, 0) +
        ' ore shipped';
      preview.replaceChildren(vista(result.steps, [], label, false, true).panel);
      output.textContent = label;
    } else {
      if (eventPoints(e, { values: r.samples }) == null) {
        output.textContent = 'Return four integers from 0 to 60 in samples.';
        return;
      }
      output.textContent = 'Your readings · ' + r.samples.join(', ') + ' · submit when ready.';
    }
    values = r.samples;
    submit.disabled = false;
  });
  submit.onclick = () => {
    if (values) contribute({ values });
  };
  entry.append(cell, group(test, action('stopTrip', 'Stop', stop)), preview);
}
