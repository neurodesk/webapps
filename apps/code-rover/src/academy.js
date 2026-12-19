import { settlementView } from './settlement-view.js';
import { node, group, box, note, action, field, status, disclose, codeBlock } from './study-tools.js';
import { notebookCell, award } from './practice-studio.js';
import {
  systems,
  careers,
  contract,
  capacity,
  correct,
  flightPlan,
  operations,
  blueprint,
} from './academy-data.js';
import {
  coordinates,
  freshWorld,
  tiles,
  tile,
  height,
  recipes,
  builderProgram,
  journey,
  personal,
} from './outpost.js';
import { vista } from './academy-art.js';
import { topic } from './study-bank.js';

const headline = (s) => node('strong', s, 'rover-title');
export function careerField(id, d, change) {
  return field(
    id,
    'Engineering path',
    careers.map(([title, site], i) => [i, title + ' · ' + site]),
    d,
    (v) => change(+v),
  );
}
export function career(panel, ctx) {
  const { player, week: w, open, execute, stop } = ctx;
  const settings = (player.data['academy-1'] ??= {});
  const d = settings.path || 0,
    key = 'job' + d + '-' + w;
  const row = (player.data[key] ??= {}),
    t = contract(w, d);
  const earned = systems.filter((_, i) => player.data['job' + d + '-' + (i + 1)]?.solved).length;
  const done = status('jobResult'),
    output = codeBlock('');
  const cell = notebookCell('jobCell', 'Engineering function', row.code ?? t.starter, (v) => {
    row.code = v;
    player.save();
  });
  async function run() {
    const code = cell.value;
    const result = await execute(code + t.runner, output);
    if (!result || code !== cell.value) return;
    if (!correct(result.samples, t.answer)) {
      const i = t.answer.findIndex((n, i) => n !== result.samples?.[i]);
      done.textContent =
        i < 0
          ? 'Return exactly four readings.'
          : 'Check solve(' + JSON.stringify(t.inputs[i]) + '). Expect ' + t.answer[i] + '.';
      return;
    }
    row.capacity = capacity(result.samples);
    row.labCode = code;
    done.textContent = systems[w - 1] + ' online · ' + row.capacity + ' flight units' + award(ctx, row);
    next.hidden = false;
  }
  const next = group(
    action('backWorld', 'Visit the settlement', () => open('world')),
    action('jobNext', w === 14 ? 'Return to flight school' : 'Next contract', () =>
      open('career', (w % 14) + 1),
    ),
  );
  next.hidden = !row.solved;
  panel.append(
    headline('Career mode · ' + t.title),
    group(
      careerField('careerPath', d, (v) => {
        settings.path = v;
        player.save();
        open('career');
      }),
      note(earned + ' of 14 contracts complete · 20 XP each'),
    ),
    box(
      node('strong', 'W' + w + ' / ' + topic(w) + ' · ' + systems[w - 1]),
      note(t.goal),
      note('Write solve(x). Test inputs ' + JSON.stringify(t.inputs) + ' → ' + JSON.stringify(t.answer)),
      cell,
      group(action('runToday', 'Test and install', run), action('jobStop', 'Stop', stop)),
      output,
      done,
      next,
      disclose(
        'Work through a solution',
        codeBlock(t.solution),
        note('Explain each line, then close the example and try again.'),
      ),
    ),
    note(
      'Fictional models for practice. Flight units are a game bonus from the four outputs. Each active module increases solar production. Your strongest design for each week counts.',
    ),
    action('jobNotes', 'Add a field note', () => open('notes')),
  );
}

export function world(panel, ctx) {
  const { player, open, week: w, execute, stop } = ctx;
  const rec = (player.data['academy-1'] ??= {});
  const modules = personal(player.data);
  const plan = flightPlan(modules);
  const home = () => rec.world || freshWorld();
  const city = settlementView(home());
  const inspect = disclose("Orbit and explore in 3D",city.panel);
  const sky = node('div'),
    stats = node('div', '', 'rover-reward'),
    message = status('worldResult'),
    output = codeBlock('');
  const layout = node('div', '', 'rover-grid');
  let scene;
  const editor = notebookCell('builderCell', 'Rover program', rec.code ?? recipes[0][1], (text) => {
    rec.code = text;
    player.save();
  });
  const hints = node('div', '', 'rover-meta');
  const line = () => {
    const a = home();
    return (
      'Rover (' +
      (a[0] % 7) +
      ', ' +
      Math.floor(a[0] / 7) +
      ') · Power ' +
      a[1] +
      ' · Ore ' +
      a[2] +
      ' · Parts ' +
      a[3]
    );
  };
  function draw(frames, launch = false) {
    scene?.stop();
    stats.textContent = line();
    const a = home();
    const blocks = a
      .slice(4)
      .flatMap((n, i) =>
        n ? ['(' + (i % 7) + ', ' + Math.floor(i / 7) + ') ' + tiles[tile(n)] + ' × ' + height(n)] : [],
      );
    hints.textContent = blocks.join(' · ') || 'Open ground. Run the first factory to get started.';
    scene = vista(
      frames,
      modules,
      launch
        ? 'Spacecraft in flight · range ' + plan.range + ' km'
        : 'Click a plot or use the controls. ' + tiles[tile(a[4 + a[0]])] + ' at the rover.',
      launch,
    );
    scene.canvas.id = 'academyMap';
    scene.canvas.onclick = (event) => {
      const r = scene.canvas.getBoundingClientRect(),
        x = (680 * (event.clientX - r.left)) / r.width,
        y = (232 * (event.clientY - r.top)) / r.height;
      let pick,
        score = 1;
      for (let i = 0; i < 35; i++) {
        const [u, v] = coordinates(i),
          dist = ((x - u) / 33) ** 2 + ((y - v) / 15) ** 2;
        if (dist < score) {
          pick = i;
          score = dist;
        }
      }
      if (pick != null) apply([1, pick % 7, Math.floor(pick / 7)]);
    };
    city.update(a);
    sky.replaceChildren(scene.panel,inspect);
  }
  function apply(commands) {
    const trip = journey(home(), commands, modules);
    if (trip.error) {
      message.textContent = trip.error + ' No changes made.';
      return;
    }
    rec.world = trip.steps.at(-1);
    const parts = rec.world[3];
    message.textContent =
      parts >= 10
        ? 'Foundry online · 10-part milestone' + award(ctx, rec)
        : 'Supply order · ' + parts + ' / 10 parts';
    player.save();
    draw(trip.steps);
  }
  function move(dx, dy) {
    apply([1, (home()[0] % 7) + dx, Math.floor(home()[0] / 7) + dy]);
  }
  async function run() {
    const old = home(),
      code = editor.value;
    const result = await execute(builderProgram(code, old), output);
    if (!result) return;
    if (code !== editor.value || JSON.stringify(old) !== JSON.stringify(home())) {
      message.textContent = 'The plot or program changed. Run again.';
      return;
    }
    apply(result.samples);
  }
  const controls = group(
    ...[
      ['West', -1, 0],
      ['North', 0, -1],
      ['South', 0, 1],
      ['East', 1, 0],
    ].map(([s, dx, dy]) => action('', s, () => move(dx, dy))),
    action('operate', 'Work', () => apply([3, 0, 0])),
  );
  const track = box(
    node('strong', 'Launch manifest · ' + (14 - plan.missing.length) + '/14'),
    note(
      plan.missing.length
        ? 'Install one design each week to unlock launch.'
        : 'Ready · ' + plan.range + ' km range',
    ),
    group(
      ...systems.map((s, i) =>
        action('', (modules[i] ? '✓ ' : '') + (i + 1) + ' ' + s, () => open('career', i + 1)),
      ),
    ),
  );
  if (!plan.missing.length)
    track.prepend(
      action('launchSolo', 'Launch spacecraft', () => {
        draw([home()], true);
        sky.scrollIntoView({ block: 'nearest' });
      }),
    );
  const guide = disclose(
    'Builder guide · loops, functions and classes',
    note(
      'drive(x,y) moves to columns 0–6 and rows 0–4. x, y, power, ore and parts describe the start. build(1) places a free panel, build(2) a mine and build(3) a fabricator. Each non-solar block costs 2 ore. Stack three identical blocks. clear() reclaims a plot.',
    ),
    note(
      'work() on bare ground collects one ore. Each solar layer supplies 5 power plus one per installed system. Mine layers cost 2 power for 3 ore. Fabricators spend 2 power and 1 ore per layer to make parts. W8 and W10 boost mining and fabrication. Storage caps at 99 power, 99 ore and 9,999 parts.',
    ),
    ...recipes.map(([label, text], i) =>
      group(
        action('loadRecipe' + i, label, () => {
          if (editor.value !== text && editor.value && !confirm('Replace the rover program with this example?'))
            return;
          editor.value = rec.code = text;
          player.save();
          editor.focus();
        }),
      ),
    ),
  );
  layout.append(
    box(
      stats,
      sky,
      controls,
      hints,
      action('installSystem', 'Program W' + w + ' · ' + systems[w - 1], () => open('career')),
    ),
    box(
      node('strong', 'Python block builder'),
      note('Make 10 parts. Run the first factory once, then try Factory loop. Up to 40 commands per trip.'),
      editor,
      group(action('runToday', 'Run rover', run), action('stopBuild', 'Stop', stop)),
      message,
      output,
      guide,
    ),
  );
  panel.append(
    headline('Mars · Aurora Valley'),
    layout,
    track,
    disclose(
      'Settlement controls',
      action('resetWorld', 'Reset plots and inventory', () => {
        if (confirm('Clear all buildings and resources? Your code and installed systems stay.')) {
          rec.world = freshWorld();
          player.save();
          message.textContent = 'Ready to build.';
          draw([home()]);
        }
      }),
    ),
  );
  draw([home()]);
  return () => scene?.stop();
}

export function creator(panel, { player, week: w, execute, view, stop }) {
  const row = (player.data['maker-' + w] ??= {});
  const values = row.parts?.slice() || [2, 3, 0, 2, 4];
  const menu = node('div', '', 'rover-routes'),
    brief = note(''),
    output = codeBlock(''),
    result = status('creatorResult');
  const cell = notebookCell(
    'makerCode',
    'Challenge solution',
    row.code ?? 'def solve(x):\n    return 0',
    (v) => {
      row.code = v;
      changed();
    },
  );
  function changed() {
    const t = blueprint({ parts: values });
    brief.textContent = t
      ? t.goal + ' Try ' + t.inputs.join(', ') + ' → ' + t.answer.join(', ')
      : 'Those inputs all give the same output. Change a step.';
    row.parts = [...values];
    row.tested = false;
    result.textContent = '';
    player.save();
  }
  ['First operation', 'First number', 'Second operation', 'Second number', 'First test input'].forEach(
    (s, i) => {
      const ops = operations.map((s, j) => [j, s]),
        numbers = Array.from({ length: i === 4 ? 20 : 8 }, (_, j) => [
          j + (i === 4 ? 1 : 2),
          String(j + (i === 4 ? 1 : 2)),
        ]);
      menu.append(
        field('part' + i, s, i === 0 || i === 2 ? ops : numbers, values[i], (v) => {
          values[i] = +v;
          changed();
        }),
      );
    },
  );
  const t = blueprint({ parts: values });
  brief.textContent = t
    ? t.goal + ' Try ' + t.inputs.join(', ') + ' → ' + t.answer.join(', ')
    : 'Choose a non-constant challenge.';
  const ready =
    'Tests passed. Select Join class, then offer this design in Student challenges · Week ' +
    w +
    '. The lecturer chooses what to publish.';
  if (row.tested) result.textContent = ready;
  panel.append(
    headline('Student challenge creator'),
    note(
      'Build a two-step puzzle and test your own solution. Only the operations and numbers can be offered for publication. Your Python stays here.',
    ),
    menu,
    box(
      brief,
      cell,
      group(
        action('runToday', 'Test my challenge', async () => {
          const t = blueprint({ parts: values });
          if (!t) return;
          const code = cell.value;
          const out = await execute(code + t.runner, output);
          if (!out || code !== cell.value || values.join() !== t.parts.join()) return;
          row.tested = correct(out.samples, t.answer);
          result.textContent = row.tested
            ? ready
            : 'One or more results differ. Check the order of operations.';
          player.save();
        }),
        action('stopMaker', 'Stop', stop),
        action('creatorJoin', 'Join class', () => view('live')),
      ),
      output,
      result,
    ),
  );
}
