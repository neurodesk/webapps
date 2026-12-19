import { node, box, action, field, group, note, status, codeBlock, disclose } from './study-tools.js';
import {personalReplay} from './control-review.js';
import { palette } from './voyage-art.js';
import {
  jobs,
  faults,
  options,
  worldStages,
  controlProgram,
  stormProfile,
  demandFor,
  policyText,
  targets,
  evaluatePlan,
  validControl,
  bonus,
  simulate,
} from './world.js';

const pick = (n) => Array.from({ length: n }, (_, i) => [i, i + 1]);
const items = (a) => a.map((s, i) => [i, s]);
const totals = (r) =>
  r.reliable +
  '/8 reliable hours · ' +
  r.energy +
  ' kWh · ' +
  r.cost +
  ' credits · ' +
  r.served +
  ' vehicles moved · ' +
  r.exposure +
  ' mm·h of water exposure';
const rules = () =>
  disclose(
    'How the systems interact',
    note(
      'Synthetic hourly model. Four permits give full capacity. Each trade moves one quarter of a desk’s capacity. Round adjusted levels to the nearest integer, halves up.',
    ),
    note(
      'The grid can use twice its level in solar power plus up to its level from the battery. Surplus solar recharges it. Each barrier uses 1 kWh to divert 1 mm. Then each pump uses 1 kWh to drain 2 mm.',
    ),
    note(
      'Transport gets the remaining power. Each kWh moves three vehicles. Above 4 mm the road allows two units, above 8 mm just one. A sensor fault biases the displayed reading only.',
    ),
    note(
      'Operating cost equals consumption plus grid level. A shortage doubles the consumption charge, drains two stored units and adds four arrivals. Each reliable hour ends with ≤8 mm and ≤12 waiting vehicles.',
    ),
    note(
      'A storm adds 6 mm per hour, a breakdown limits pumping to one unit and an outage stops generation. Each disruption lasts three hours.',
    ),
  );

function scene(canvas, result, index, caption, mars) {
  const c = canvas.getContext('2d'),
    s = result.ticks[index];
  const rect = (x, y, w, h, i) => {
    c.fillStyle = palette[i];
    c.fillRect(x, y, w, h);
  };
  const label = (text, x, y, size = 16, col = 3) => {
    c.fillStyle = palette[col];
    c.font = 'bold ' + size + 'px monospace';
    c.fillText(text, x, y);
  };
  rect(0, 0, 640, 290, 0);
  label(caption + '   /   HOUR ' + (index + 1) + '   /   ' + faults[s.event], 18, 26, 17, 4);
  const disc = (x, y, r, k) => {
    c.fillStyle = palette[k];
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fill();
  };
  const sky = c.createLinearGradient(0, 38, 0, 150);
  sky.addColorStop(0, palette[0]);
  sky.addColorStop(1, palette[mars ? 6 : s.event === 1 ? 1 : 7]);
  c.fillStyle = sky;
  c.fillRect(0, 38, 640, 112);
  disc(62 + index * 68, 52 + Math.abs(index - 4) * 10, s.generation ? 15 : 9, mars ? 4 : 3);
  for (let i = 0; i < 36; i++) rect((i * 53) % 640, 45 + ((i * 29) % 58), 2, 2, 2);
  for (let i = 0; i < 11; i++) {
    const h = 22 + ((i * 37) % (mars ? 32 : 70));
    if (mars) disc(40 + 56 * i, 150 - h, 24, 1);
    rect(16 + 56 * i, 150 - h, 48, h, 1);
    rect(16 + 56 * i, 150 - h, 48, 3, 2);
    for (let w = 0; w < 3; w++)
      for (let j = 0; j < Math.floor(h / 16); j++)
        rect(22 + i * 56 + w * 12, 139 - j * 16, 6, 7, s.event === 3 ? 0 : (w + j + i) % 3 ? 2 : 4);
  }
  if (s.event === 1) {
    c.strokeStyle = palette[2];
    c.lineWidth = 2;
    for (let i = 0; i < 65; i++) {
      const x = (i * 71) % 640,
        y = 42 + ((i * 113 + index * 53) % 86);
      c.beginPath();
      c.moveTo(x, y);
      c.lineTo(x - 4, y + 10);
      c.stroke();
    }
  }
  rect(0, 150, 640, 29, 1);
  for (let i = 0; i < 18; i++) rect(10 + i * 36, 164, 19, 2, 3);
  for (let v = 0; v < Math.min(15, s.queue); v++) {
    rect(592 - 39 * v, 155, 31, 11, 4);
    rect(598 - 39 * v, 149, 16, 7, 4);
    for (const x of [596, 612]) rect(x - 39 * v, 165, 6, 5, 0);
  }
  c.globalAlpha = 0.76;
  rect(0, 179 - Math.min(94, s.water * 3), 640, Math.min(94, s.water * 3), 5);
  c.globalAlpha = 1;
  label(
    'Water ' +
      s.water +
      ' mm    Sensor ' +
      s.reading +
      ' mm    Battery ' +
      s.charge +
      ' kWh    Queue ' +
      s.queue,
    14,
    201,
    15,
  );
  result.ticks.forEach((p, i) => {
    const x = 17 + 77 * i;
    rect(x, 215, 68, 44, i === index ? 7 : 1);
    rect(x + 8, 255 - Math.min(38, p.water), 22, Math.min(38, p.water), 5);
    rect(x + 36, 255 - Math.min(38, p.queue), 22, Math.min(38, p.queue), 4);
    label(String(i + 1), x + 28, 278, 14);
  });
}
function movieRow() {
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot'),
    text = note('');
  canvas.width = 640;
  canvas.height = 290;
  canvas.setAttribute('aria-hidden', 'true');
  return {
    panel: box(canvas, text),
    paint(r, i, label, mars) {
      scene(canvas, r, i, label, mars);
      const t = r.ticks[i];
      text.textContent =
        label +
        ' · Hour ' +
        (i + 1) +
        ' · ' +
        t.water +
        ' mm actual, ' +
        t.reading +
        ' mm indicated · ' +
        t.charge +
        ' kWh stored · ' +
        t.queue +
        ' waiting · ' +
        totals(r);
    },
  };
}
export function replay(history) {
  const left = movieRow(),
    right = movieRow(),
    log = codeBlock('');
  let index = history.length - 1,
    tick = 2,
    value = 4,
    job = 0,
    hour = 7,
    timer;
  const stage = field('networkShift', 'Recorded shift', pick(history.length), index, (v) => {
    index = +v;
    paint();
  });
  const time = field('rewindHour', 'Change hour', pick(8), tick, (v) => {
    tick = +v;
    hour = tick;
    paint();
  });
  const role = field('rewindJob', 'Change one desk', items(jobs), job, (v) => {
    job = +v;
    paint();
  });
  const setting = field('rewindLevel', 'New level', items([0, 1, 2, 3, 4]), value, (v) => {
    value = +v;
    paint();
  });
  const slider = node('input');
  slider.type = 'range';
  slider.setAttribute('aria-label', 'View hour');
  slider.min = 1;
  slider.max = 8;
  slider.oninput = () => {
    stop();
    hour = Number(slider.value) - 1;
    paint();
  };
  const play = action('playNetwork', 'Play both futures', () => {
    if (timer) {
      stop();
      return;
    }
    hour = 0;
    paint();
    play.textContent = 'Pause';
    timer = setInterval(() => {
      if (!play.isConnected || document.hidden || play.closest('[hidden], [inert]') || hour === 7) {
        stop();
        return;
      }
      hour++;
      paint();
    }, 950);
  });
  function stop() {
    clearInterval(timer);
    timer = null;
    play.textContent = 'Play both futures';
  }
  function paint() {
    slider.value = hour + 1;
    if (slider.isConnected)
      slider.dispatchEvent(
        new CustomEvent('network-frame', { bubbles: true, detail: [index, tick, job, value, hour] }),
      );
    const record = history[index],
      a = simulate(record),
      b = simulate(record, { tick, job, value });
    left.paint(a, hour, 'Recorded', !!record.works);
    right.paint(b, hour, 'Alternative', !!record.works);
    log.textContent =
      'Hour | four levels | water A/B | charge A/B | queue A/B\n' +
      a.ticks
        .map((r, i) => {
          const q = b.ticks[i];
          return [
            i + 1,
            r.settings.join(' '),
            r.water + '/' + q.water,
            r.charge + '/' + q.charge,
            r.queue + '/' + q.queue,
          ].join(' | ');
        })
        .join('\n') +
      '\n' +
      jobs[job] +
      ' at hour ' +
      (tick + 1) +
      ' · ' +
      record.plans[job][tick] +
      ' → ' +
      value;
  }
  paint();
  const sides = node('div', '', 'nd-stat-grid');
  sides.append(left.panel, right.panel);
  const panel = box(
    node('strong', 'Rewind · same weather and trades'),
    group(stage, time, role, setting),
    sides,
    note('Hourly bars show water on the left and waiting vehicles on the right. Heights stop at 38.'),
    group(slider, play),
    disclose('Read the comparison table', log),
  );
  panel.currentFrame = () => [index, tick, job, value, hour];
  panel.dataset.worldReplay = '';
  panel.showFrame = (values) => {
    if (
      !Array.isArray(values) ||
      values.length !== 5 ||
      !values.every((v, i) => Number.isSafeInteger(v) && v >= 0 && v < [history.length, 8, 4, 5, 8][i])
    )
      return;
    stop();
    [index, tick, job, value, hour] = values;
    [stage, time, role, setting].forEach(
      (host, i) => (host.querySelector('select').value = String(values[i])),
    );
    paint();
    panel.scrollIntoView({ block: 'nearest' });
  };
  return panel;
}

export function worldBoard(e) {
  const w = e.world;
  const panel = box(node('strong', worldStages[e.kind][e.stage], 'rover-title'));
  if (e.reveal) panel.append(node('strong', e.reveal));
  if (!e.closed) {
    panel.append(node('p', e.prompt.title));
    if (e.prompt.code) panel.append(codeBlock(e.prompt.code));
    if (e.prompt.choices) panel.append(codeBlock(e.prompt.choices.join('\n')));
  }
  if (e.kind === 'marsWorks')
    panel.append(
      note(
        'Mars · ' +
          bonus(w.works) +
          ' upgrades. Three upgrades add 1 kWh to next mission’s starting charge and storage limit.',
      ),
    );
  if (w.weather)
    panel.append(
      note(
        'Carry-over · ' + w.start.map((x, i) => x + [' mm water', ' kWh stored', ' waiting'][i]).join(' · '),
      ),
      rules(),
    );
  if (w.history.length) {
    const last = w.history.at(-1);
    panel.append(
      note(
        last.trades
          .map(
            ([a, b, n, p]) =>
              jobs[a] + ' → ' + jobs[b] + ' · ' + n + (n === 1 ? ' permit at ' : ' permits at ') + p,
          )
          .join(' / ') || 'No matched bids this shift.',
      ),
    );
    panel.append(
      note(
        jobs
          .map((j, i) => j + ' · ' + w.credits[i] + ' cr' + (last.automatic.includes(i) ? ' (backup)' : ''))
          .join(' / '),
      ),
    );
    if (e.closed) panel.append(node('strong', e.ending), replay(w.history));
    else panel.append(disclose('Replay and change one decision', replay(w.history)));
  }
  return panel;
}

export function worldControls(e, parent) {
  if (e.kind === 'designStorm') {
    if (e.stage) return { payload: () => ({}) };
    parent.append(
      note('Open the private lecturer desk to approve designs, or continue with two stock scenarios.'),
    );
    const panel = box(node('strong', 'Storm proposals · select up to four for the vote'));
    const picks = new Map();
    return {
      review(ids) {
        for (const id of ids || [])
          if (!picks.has(id)) {
            const c = node('input');
            c.type = 'checkbox';
            c.id = 'approveStorm' + id;
            const label = node('label', options[id][1]);
            label.prepend(c);
            panel.append(label);
            picks.set(id, c);
          }
        return panel;
      },
      payload() {
        const approve = [...picks].filter(([, v]) => v.checked).map(([k]) => k);
        if (approve.length > 4) {
          alert('Select up to four scenarios.');
          return null;
        }
        if (!approve.length && !confirm('Continue with stock scenarios and discard all pending designs?'))
          return null;
        return { approve };
      },
    };
  }
  let event = [0, 1, 3][e.stage];
  parent.append(
    field(
      'networkEvent',
      'Apply to this shift when entries close',
      items(faults),
      event,
      (v) => (event = +v),
    ),
  );
  return { payload: () => ({ event }) };
}

export function worldEntry({ e, me, entry, area, output, run, stop, submit, contribute, player }) {
  if (e.kind === 'designStorm' && e.stage < 2) {
    let choice = 0,
      intensity = 0;
    entry.append(
      field(
        'stormChoice',
        e.stage ? 'Vote for a scenario' : 'My disruption and timing',
        e.stage ? items(e.prompt.choices) : options.slice(0, 10).map(([id, s]) => [id, s.split(' · +')[0]]),
        choice,
        (v) => (choice = +v),
      ),
    );
    const consent = node('input');
    if (!e.stage) {
      const label = node('label', 'Share this anonymous design for lecturer approval and the class vote.');
      consent.type = 'checkbox';
      consent.id = 'consentStorm';
      label.prepend(consent);
      entry.append(
        field('stormTraffic', 'Additional vehicles per hour', items([0, 1, 2]), 0, (v) => (intensity = +v)),
        label,
      );
      submit.disabled = true;
      consent.onchange = () => (submit.disabled = !consent.checked);
    }
    submit.textContent = e.stage ? 'Cast vote' : 'Offer my design';
    submit.onclick = () => {
      if (e.stage || consent.checked)
        contribute({ values: [choice + 10 * intensity], ...(!e.stage ? { consent: true } : {}) });
    };
    return;
  }
  const j = (me.id - 1) % 4,
    w = e.world,
    cell = area('campaignPython', 'Python controller for ' + jobs[j]),
    summary = status('controllerSummary'), comparison=node('div');
  cell.value = policyText(w.weather, j, e.week);
  const target = targets(w.weather, j);
  let amount = 0,
    price = 2,
    plan,
    serial = 0;
  const market = disclose(
    'Capacity exchange · ' + w.credits[j] + ' credits',
    note(
      'Trade one-shift permits with other desks. Agree terms aloud, then submit a signed order and a limit price.',
    ),
    field(
      'orderUnits',
      'Order',
      [
        [-2, 'Sell two'],
        [-1, 'Sell one'],
        [0, 'Keep four'],
        [1, 'Buy one'],
        [2, 'Buy two'],
      ],
      0,
      (v) => (amount = +v),
    ),
    field('orderPrice', 'Price per permit', items([0, 1, 2, 3, 4]).slice(1), 2, (v) => (price = +v)),
    note(
      'The desk averages signed quantities, rounding exact halves away from zero. Trading needs three orders in the resulting direction. Buyers use the lowest buy limit and sellers the highest sell limit. Highest bids meet lowest asks at the asking price. Ties rotate. Purchases stop at available credit.',
    ),
  );
  const test = action('runCampaign', 'Test controller', async () => {
    comparison.replaceChildren();
    const request = ++serial;
    plan = null;
    submit.disabled = test.disabled = true;
    const result = await run(controlProgram(cell.value), output);
    if (request !== serial || !cell.isConnected) return;
    test.disabled = false;
    if (!result) return;
    if (!validControl(result.samples)) {
      summary.textContent = 'Assign eight whole levels from 0 to 4 to plan.';
      return;
    }
    plan = result.samples;
    const check = evaluatePlan(plan, w.weather, j);
    const plans = jobs.map((_, i) => (i === j ? plan : targets(w.weather, i)));
    const trial = simulate({
      rows: w.weather,
      plans,
      initial: w.start,
      ...(e.kind === 'designStorm' ? stormProfile(w.challenge) : {}),
      works: e.kind === 'marsWorks' ? w.works : undefined,
    });
    comparison.append(personalReplay(player,e.week,trial.ticks.map((tick,h)=>[2,j,demandFor(w.weather[h],j),plan[h],target[h],'Hour '+(h+1)+' · water '+tick.water+' · charge '+tick.charge+' · queue '+tick.queue])));
    summary.textContent =
      (e.kind === 'designStorm'
        ? 'Trial · ' + options[w.challenge][1] + ' · '
        : 'Trial with reference partners · ') +
      totals(trial) +
      ' · Total level error ' +
      check.deviation +
      (check.ok
        ? ' · target met.'
        : ' · first difference at hour ' + (check.first + 1) + ', expected ' + target[check.first] + '.');
    submit.disabled = false;
  });
  cell.oninput = () => {
    serial++;
    stop();
    summary.textContent = output.textContent = '';
    comparison.replaceChildren();
    plan = null;
    submit.disabled = true;
    test.disabled = false;
  };
  submit.disabled = true;
  submit.textContent = 'Send levels and order';
  submit.onclick = () => {
    if (plan) contribute({ values: [...plan, amount, price] });
  };
  entry.append(
    node('strong', 'Your desk · ' + jobs[j]),
    note(
      'Target total absolute level error ≤5. Team results also depend on surprise events and other desks.',
    ),
    note(
      'Only numbers travel. Fewer than three entries at a desk triggers a backup controller. Group averages can reveal identical choices.',
    ),
    cell,
  );
  const saved = Array.from({ length: 7 }, (_, i) => player.data['lens-' + (i + 1)]?.schedule);
  if (saved.some(Boolean))
    entry.append(
      group(
        ...saved.flatMap((s, i) =>
          s
            ? [
                action('useField' + i, 'Use lab ' + (i + 1) + ' levels', () => {
                  if (
                    cell.value !== policyText(w.weather, j, e.week) &&
                    !confirm('Replace this controller with saved levels?')
                  )
                    return;
                  cell.value = 'plan = ' + JSON.stringify(s);
                  cell.dispatchEvent(new Event('input'));
                }),
              ]
            : [],
        ),
      ),
    );
  entry.append(market, group(test, action('cancelController', 'Stop test', stop)), summary, comparison);
}
