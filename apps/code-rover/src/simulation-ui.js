import { action, box, codeBlock, disclose, field, group, node, note, status } from './study-tools.js';
import { sheetPanel } from './field-sheet.js';
import {
  simulations,
  scenario,
  comparePlans,
  simulate,
  controller,
  sampleCode,
  inputs,
  isRace,
  sky,
  stride,
} from './simulator.js';
import { garages } from './festival.js';
import { scene } from './simulation-art.js';

const weather = (e, i) => sky[inputs(e, i)[3]];
const unit = (e) => (isRace(e) ? ' m' : ' jobs');
const value = (e, n) => (isRace(e) ? (n / 10).toFixed(2) : Number(n.toFixed(1)));
const label = (e, i) => (isRace(e) ? 'Turn ' + (i + 1) + ' · ' + weather(e, i) : 'Hour ' + (i + 1));
const policy = (e, v, i) => v.slice(i * stride(e), (i + 1) * stride(e)).join(', ');
function readout(e, r) {
  return isRace(e)
    ? r.event + ' · ' + r.energy + ' charge · limit ' + r.safe + ' m/s · ' + r.distance / 10 + ' m'
    : r.charge +
        ' stored · ' +
        r.clean +
        ' water · ' +
        r.delivered +
        ' trips · ' +
        r.teams +
        ' calls · ' +
        r.backlog +
        ' waiting';
}
function result(e, r) {
  const end = r.frames.at(-1);
  return (
    r.points +
    ' / 100 · ' +
    (isRace(e)
      ? end.distance / 10 + ' m · ' + end.energy + ' charge left'
      : end.reliability +
        '% on time · ' +
        end.fuel +
        ' fuel · ' +
        (end.fuel
          ? (end.supplied / end.fuel).toFixed(1) + ' jobs per fuel unit'
          : 'solar and stored power only') +
        ' · ' +
        end.spill +
        ' wasted units · ' +
        end.backlog +
        ' waiting')
  );
}
function rules(e) {
  const race = isRace(e);
  return disclose(
    'Controller rules and forecast',
    note(
      race
        ? 'Return speed 0–5, attack 0 or 1, pit 0 or 1. Turn numbers start at 1.'
        : 'Return generator 0–5, pumps, trains and rescue teams 0–3 each.',
    ),
    ...(race
      ? [
          note('Speed limit = 5 − uphill − absolute bend − 1 in dust or rain. Downhill gives no bonus.'),
          note(
            'Spend speed + uphill + attack each turn, even on a skid. A pit stop replaces the move and refills to 76.',
          ),
          note(
            'Overspeed or insufficient charge stops motion. The pace rover starts 0.5 m ahead and goes 0.5 m/s below the limit.',
          ),
          note('An attack lets you pass. Otherwise you stop alongside. Score = percentage of ideal metres.'),
          note(
            'Each turn samples the next road conditions. The final repeats the circuit with fresh weather.',
          ),
        ]
      : [
          note(
            'Start with 2 stored. Add solar plus twice the generator setting. Each pump, train or rescue spends 1.',
          ),
          note('Pumps run first. A water shortage limits trains to 1. Missed trips limit rescue teams to 1.'),
          note('Rescue serves the oldest calls first. Unanswered calls carry over. Store up to 6 energy.'),
          note(
            'Score = on-time percentage minus one third of fuel rounded up, excess pumping and trains, and overflow.',
          ),
        ]),
    codeBlock(
      (race ? 'turn, rise, bend, weather (0 clear, 1 dust, 2 rain)' : 'hour, solar, water, trips, calls') +
        '\n' +
        e.prompt.demand.map((_, i) => inputs(e, i).join(', ')).join('\n'),
    ),
  );
}
function shots(e, paths, names, frames, initial = 0, shared = false) {
  const race = isRace(e);
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 944;
  canvas.height = 460;
  canvas.setAttribute('role', 'img');
  const draw = scene(canvas, e),
    root = box(),
    last = e.prompt.demand.length - 1;
  const slider = node('input'),
    line = node('strong'),
    detail = node('div', '', 'rover-meta');
  slider.type = 'range';
  slider.min = 0;
  slider.max = last;
  slider.setAttribute('aria-label', 'Replay moment');
  let i = initial,
    camera = 0,
    handle = 0,
    clock = 0;
  const play = action('', 'Play replay', () => {
    if (handle) return pause();
    if (i === last) i = 0;
    play.textContent = 'Pause replay';
    const base = performance.now() - i * 900;
    function tick(now) {
      if (!root.isConnected || !root.getClientRects().length || document.hidden) return pause();
      const pos = Math.min(last, (now - base) / 900);
      const j = Math.floor(pos);
      if (j !== i) {
        i = j;
        refresh(true);
      }
      if (pos === last) return pause();
      if (now - clock > 45 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        clock = now;
        paint(pos);
      }
      handle = requestAnimationFrame(tick);
    }
    refresh(true);
    handle = requestAnimationFrame(tick);
  });
  function pause() {
    cancelAnimationFrame(handle);
    handle = 0;
    play.textContent = 'Play replay';
  }
  function paint(pos) {
    const j = Math.floor(pos),
      t = pos - j;
    const values = paths.map((row) => row[j] + ((row[j + 1] ?? row[j]) - row[j]) * t);
    draw(pos, j, values, camera, frames?.[j]);
  }
  const order = (j) => paths.map((path, k) => ({ n: names[k], v: path[j] })).sort((a, b) => b.v - a.v);
  function call(j) {
    const ranks = order(j),
      winner = ranks[0];
    const title = ranks
      .filter((a) => a.v === winner.v)
      .map((a) => a.n)
      .join(' + ');
    const gap = winner.v - ranks[1].v;
    const changed =
      j > 0 && winner.n !== order(j - 1)[0].n && order(j - 1)[0].v > paths[names.indexOf(winner.n)][j - 1];
    return (
      label(e, j) +
      ' · ' +
      (j === last ? (race ? 'Photo finish · ' : 'Final service · ') : '') +
      title +
      (gap ? (changed ? ' takes the lead by ' : ' leads by ') + value(e, gap) + unit(e) : ' tied')
    );
  }
  function refresh(notify = false) {
    slider.value = i;
    line.textContent = call(i);
    detail.textContent =
      paths.map((row, k) => names[k] + ' ' + value(e, row[i]) + unit(e)).join(' · ') +
      (frames ? ' · ' + readout(e, frames[i]) : '');
    canvas.setAttribute('aria-label', line.textContent + ' · ' + detail.textContent);
    paint(i);
    if (shared && notify)
      root.dispatchEvent(new CustomEvent('sim-frame', { bubbles: true, detail: [i, camera] }));
  }
  function go(j) {
    pause();
    i = Math.max(0, Math.min(last, j));
    refresh(true);
  }
  slider.oninput = () => go(+slider.value);
  const buttons = group(
    action('', 'Back', () => go(i - 1)),
    play,
    action('', 'Step', () => go(i + 1)),
  );
  if (race)
    ['Circuit', 'Chase', 'Overhead', 'Photo finish'].forEach((name, j) => {
      buttons.append(
        action('', name, () => {
          camera = j;
          go(j === 3 ? last : i);
        }),
      );
    });
  const text = e.prompt.demand
    .map(
      (_, j) =>
        call(j) +
        '\n' +
        paths.map((p, k) => names[k] + ' ' + value(e, p[j]) + unit(e)).join(' · ') +
        (frames ? '\n' + readout(e, frames[j]) : ''),
    )
    .join('\n');
  root.append(
    line,
    canvas,
    detail,
    slider,
    buttons,
    disclose('Text commentary · every step', codeBlock(text)),
  );
  if (shared) {
    root.dataset.simReplay = '';
    root.currentSim = () => [i, camera];
    root.setSim = (frame) => {
      if (!validFrame(e, frame)) return;
      pause();
      [i, camera] = frame;
      refresh();
    };
  }
  refresh();
  return root;
}
export function validFrame(e, v) {
  return (
    e?.closed &&
    e.finish &&
    Array.isArray(v) &&
    v.length === 2 &&
    v.every(Number.isInteger) &&
    v[0] >= 0 &&
    v[0] < e.prompt.demand.length &&
    v[1] >= 0 &&
    v[1] <= (isRace(e) ? 3 : 0)
  );
}
export function simulationBoard(e) {
  const card = box(
    node('strong', (e.closed ? 'Results' : e.stage + 1 + ' / 3') + ' · ' + e.prompt.title, 'rover-title'),
  );
  if (e.reveal) card.append(node('strong', e.reveal));
  if (e.board) card.append(node('strong', e.board.map((r) => garages[r.club] + ' ' + r.points).join(' · ')));
  if (!e.closed) card.append(node('p', e.prompt.code), rules(e));
  if (e.closed) card.append(node('strong', e.ending));
  if (e.finish) {
    card.append(
      note('Final round · mean progress per crew. The championship uses points from all three rounds.'),
      ...(!isRace(e)
        ? [
            note(
              'Towers from left to right · ' +
                garages.join(' · ') +
                '. Lit floors and tram positions show jobs served against the full eight-hour demand.',
            ),
          ]
        : []),
      shots(e, e.finish, garages, null, e.prompt.demand.length - 1, true),
    );
  }
  return card;
}
function comparison(e, a, b) {
  const { left, right, first, effect, splits } = comparePlans(e, a, b);
  const start = first < 0 ? 0 : first;
  const delta = right.points - left.points;
  const previous = node('strong', 'A · ' + result(e, left)),
    current = node('strong', 'B · ' + result(e, right));
  const message =
    first < 0
      ? 'Both plans make the same decisions.'
      : label(e, first) + ' · A (' + policy(e, a, first) + ') → B (' + policy(e, b, first) + ')';
  const rows = left.frames.map(
    (f, i) =>
      label(e, i) +
      ' · B minus A ' +
      value(e, splits[i]) +
      unit(e) +
      '\nA ' +
      readout(e, f) +
      '\nB ' +
      readout(e, right.frames[i]),
  );
  return box(
    previous,
    current,
    node('strong', 'First different decision'),
    note(message),
    note(
      (effect < 0 ? 'Equal progress throughout.' : 'First progress gap at ' + label(e, effect) + '.') +
        ' Score change ' +
        (delta > 0 ? '+' : '') +
        delta +
        '.',
    ),
    shots(
      e,
      [left.frames.map((r) => r.value), right.frames.map((r) => r.value)],
      ['A', 'B'],
      right.frames,
      start,
    ),
    disclose('A and B · exact differences', codeBlock(rows.join('\n'))),
  );
}
export function simEntry({ e, entry, area, output, run, stop, submit, contribute }) {
  const race = isRace(e);
  const cell = area('campaignPython', 'Python controller'),
    review = node('div'),
    info = status(submit ? 'liveSimStatus' : 'simStatus');
  cell.value = controller(e);
  let version = 0,
    baseline,
    values;
  const save = action(submit ? 'liveSimPin' : 'simPin', 'Keep this run as A', () => {
    if (!values) return;
    baseline = values.slice();
    info.textContent = 'A saved for this comparison. Change one decision and run again.';
  });
  function reset() {
    version++;
    stop();
    values = null;
    if (submit) submit.disabled = true;
    test.disabled = false;
    save.disabled = true;
    info.textContent = output.textContent = '';
    review.replaceChildren();
  }
  const test = action(submit ? 'runCampaign' : 'trySimulation', 'Test controller', async () => {
    reset();
    const v = version,
      source = cell.value;
    test.disabled = true;
    const out = await run(sampleCode(e, source), output);
    if (v !== version || !cell.isConnected || cell.value !== source) return;
    test.disabled = false;
    if (!out) return;
    const trial = simulate(e, out.samples);
    if (!trial) {
      info.textContent = race
        ? 'Check speed 0–5 and use 0 or 1 for attack and pit.'
        : 'Check all four integers per hour. Generator 0–5, other services 0–3.';
      return;
    }
    values = out.samples;
    save.disabled = false;
    if (submit) submit.disabled = false;
    info.textContent = result(e, trial) + (trial.ok ? ' · Target met' : ' · Below target');
    if (baseline) review.append(comparison(e, baseline, values));
    else {
      const rows = trial.frames;
      const reference = race ? rows.map((r) => r.pace) : rows.map((r) => r.demand);
      review.append(
        shots(
          e,
          [rows.map((r) => r.value), reference],
          race ? ['Your rover', 'Pace'] : ['Served', 'Requested'],
          rows,
        ),
      );
    }
  });
  cell.oninput = reset;
  save.disabled = true;
  const controls = group(test, action('', 'Stop', reset), save);
  if (submit) {
    submit.textContent = 'Send controller decisions';
    submit.disabled = true;
    submit.onclick = () => {
      if (values && !submit.disabled && contribute({ values })) submit.disabled = true;
    };
  } else
    controls.append(
      action('simReference', 'Load a worked controller', () => {
        reset();
        cell.value = controller(e, true);
      }),
    );
  entry.append(
    note(
      e.week < 3
        ? 'Fill one flat list in forecast order.'
        : 'Change one output and compare runs on the same forecast.',
    ),
    rules(e),
    cell,
    controls,
    info,
    review,
    sheetPanel(e, submit ? 'saveLiveSheet' : 'saveFieldSheet'),
  );
  if (submit)
    entry.append(note('Only numbers travel. Crew standings require three entries per crew in every round.'));
}
export function simulationLab(panel, { week, execute, stop }) {
  const body = node('div');
  let kind = 'cityGrid',
    stage = 2,
    route = 0;
  const drafts = new Map();
  let save;
  function show() {
    stop();
    const e = { kind, stage, week, prompt: scenario(kind, stage, week * 79 + route) };
    const key = [kind, stage, route].join('-');
    const entry = box(node('strong', e.prompt.title), node('p', e.prompt.code));
    const out = status('simOutput');
    const area = (_, label) => {
      const el = node('textarea', '', 'rover-notes');
      el.setAttribute('aria-label', label);
      el.id = 'simPython';
      el.rows = 7;
      el.maxLength = 3200;
      return el;
    };
    simEntry({ e, entry, area, run: execute, output: out, stop });
    const editor = entry.querySelector('textarea');
    if (drafts.has(key)) editor.value = drafts.get(key);
    save = () => drafts.set(key, editor.value);
    entry.append(out);
    body.replaceChildren(entry);
  }
  const menu = field('simModel', 'Model', simulations, kind, (id) => {
    save();
    kind = id;
    show();
  });
  const round = field(
    'simRound',
    'Scenario',
    [
      [0, 'First'],
      [1, 'Second'],
      [2, 'Final'],
    ],
    stage,
    (n) => {
      save();
      stage = +n;
      show();
    },
  );
  const version = field(
    'simRoute',
    'Conditions',
    Array.from({ length: 8 }, (_, i) => [i, 'Set ' + (i + 1)]),
    route,
    (n) => {
      save();
      route = +n;
      show();
    },
  );
  panel.append(
    node('h3', 'Simulation studio'),
    note('Test a plan, keep it as A and change your Python. Comparisons stay in this view.'),
    group(menu, round, version),
    body,
  );
  show();
}
