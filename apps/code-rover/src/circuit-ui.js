import { notebookCell, award } from './practice-studio.js';
import { action, box, node, group, field, status, note, codeBlock, disclose } from './study-tools.js';
import { circuitArt, podium } from './station-art.js';
import {
  rows,
  modules,
  race,
  unlocked,
  validTrack,
  stock,
  policyOK,
  trackProgram,
  driveAll,
  steering,
  courseGuide,
  routeExample,
  fleetRunner,
  programs,
  decode,
  roundNames,
} from './circuit.js';

const heading = (s) => node('strong', s, 'rover-title');
const legend = '· floor (.)   ◆ crystal (*)   ≈ sand (~)   ▲ rock (#)';
function terrain(t, canvas) {
  return box(canvas || circuitArt(t), codeBlock(rows(t).join('\n')), note(legend));
}
export function worldEditor(w, initial, onChange) {
  const panel = node('div', '', 'rover-stack'),
    view = node('div'),
    feedback = status('courseCheck');
  let track = initial || stock(w),
    tile = 1;
  const picker = field(
    'courseSquare',
    'Grid cell · x, y',
    Array.from({ length: 38 }, (_, i) => [i + 1, ((i + 1) % 8) + ', ' + Math.floor((i + 1) / 8)]),
    tile,
    (v) => {
      tile = +v;
      show();
    },
  );
  const select = picker.querySelector('select');
  function show() {
    const c = circuitArt(track, [[0]], 'Design · cell ' + (tile % 8) + ', ' + Math.floor(tile / 8), 0, tile);
    c.onpointerdown = (e) => {
      const r = c.getBoundingClientRect(),
        x = ((e.clientX - r.left) * 680) / r.width,
        y = ((e.clientY - r.top) * 232) / r.height;
      const j = Math.round((y - 43) / 39),
        i = Math.round((x - 96 + j * 9) / 68),
        at = i + j * 8;
      if (i < 0 || i > 7 || at < 1 || at >= 39) return;
      tile = at;
      select.value = String(tile);
      show();
    };
    view.replaceChildren(c, codeBlock(rows(track).join('\n')));
    const valid = validTrack(track);
    const crystals = track.split('*').length - 1;
    feedback.textContent = valid
      ? 'Ready · ' +
        crystals +
        ' crystals · reachable using ' +
        modules
          .filter((m, i) => validTrack(track, i))
          .map((m) => m.split(' · ')[0])
          .join(', ')
      : crystals < 1 || crystals > 6
      ? 'Use one to six crystals.'
      : 'Make a clear Scout route costing at most 20.';
    onChange(track, valid);
  }
  const tools = group();
  for (const [i, type] of ['Clear', 'Rock', 'Sand', 'Crystal'].entries()) {
    tools.append(
      action('tile' + i, type, () => {
        track = track.slice(0, tile) + '.#~*'[i] + track.slice(tile + 1);
        show();
      }),
    );
  }
  tools.append(
    action('resetTrack', 'Original course', () => {
      track = stock(w);
      show();
    }),
  );
  panel.append(
    note('Tap a tile or choose its coordinates, then paint. Start and dock stay fixed.'),
    view,
    note(legend),
    picker,
    tools,
    feedback,
  );
  show();
  return panel;
}
const guidance =
  'Return one direction per square. Python runs your function on each coordinate, then the rover follows those decisions from the start.';
const results = (r) =>
  r.why +
  ' · ' +
  (r.path.length - 1) +
  ' moves · ' +
  r.charge.at(-1) +
  ' charge · ' +
  r.collect.at(-1) +
  ' crystals · ' +
  r.score +
  ' points';
function buildGuide() {
  return disclose(
    'Study a route for Course 1',
    note('Follow the top edge east and then head south. Edit the conditions for another world.'),
    codeBlock(routeExample),
  );
}
export function garage(panel, ctx) {
  const { player, week: w } = ctx;
  const row = (player.data['circuit-' + w] ??= {});
  let track = row.track || stock(w),
    mod = Math.min(row.module || 0, unlocked(player.data)),
    revision = 0;
  const scene = node('div', '', 'rover-stack'),
    setup = codeBlock(''),
    output = status('trialLog');
  const reset = () => {
    revision++;
    setup.textContent = trackProgram(track);
    scene.replaceChildren(circuitArt(track, [[0]], 'Ready on the start pad', mod));
    output.textContent = '';
  };
  const cell = notebookCell(
    'steerBot',
    'Rover steering program',
    row.code ?? steering,
    (v) => {
      row.code = v;
      player.save();
      reset();
    },
    9,
  );
  const editor = worldEditor(w, track, (next, valid) => {
    if (track !== next) {
      track = next;
      reset();
    }
    if (valid && next !== row.track) {
      row.track = next;
      player.save();
    }
  });
  const gear = node('div', '', 'rover-stack');
  function equipment() {
    const owned = unlocked(player.data);
    gear.replaceChildren(
      field(
        'loadout',
        'Fit equipment',
        modules.slice(0, owned + 1).map((s, i) => [i, s]),
        mod,
        (v) => {
          row.module = mod = +v;
          player.save();
          reset();
        },
      ),
      note(
        owned < 3
          ? 'Earn another part with a first pass in a mission, drill, rescue, Teach Pip or circuit. Next · ' +
              modules[owned + 1]
          : 'All modules unlocked · try another build.',
      ),
    );
  }
  equipment();
  reset();
  const start = action('driveBot', 'Run course', async () => {
    if (!validTrack(track)) {
      output.textContent = 'Check your course in the designer.';
      return;
    }
    if (!validTrack(track, mod)) {
      output.textContent = 'This module cannot finish this course. Change equipment.';
      return;
    }
    const stamp = revision;
    const r = await ctx.execute(trackProgram(track) + cell.value + driveAll, output);
    if (!r || !cell.isConnected || revision !== stamp) return;
    if (!policyOK(r.samples)) {
      output.textContent = 'Return one direction from 0 to 3 per square.';
      return;
    }
    const run = race(track, r.samples, mod);
    scene.replaceChildren(circuitArt(track, [run.path], results(run), mod));
    if (run.win) {
      row.best = Math.max(run.score, row.best || 0);
      output.textContent = 'Docked · personal best ' + row.best + award(ctx, row);
      equipment();
    } else
      output.textContent =
        run.why +
        ' · change the decision at (' +
        (run.path.at(-1) % 8) +
        ', ' +
        Math.floor(run.path.at(-1) / 8) +
        ').';
  });
  start.className = 'nd-btn nd-btn-primary';
  const grid = node('div', '', 'rover-grid');
  grid.append(
    box(
      scene,
      gear,
      disclose(
        'Design a course',
        editor,
        note('The last valid course is saved. In a live championship, offer it for lecturer review.'),
      ),
    ),
    box(setup, cell, group(start, action('stopDrive', 'Stop Python', ctx.stop)), output, buildGuide()),
  );
  panel.append(
    heading('Gale Circuit · robot workshop'),
    note(courseGuide),
    note(guidance),
    grid,
    action('raceLive', 'Join a live championship', () => ctx.view('live')),
  );
}
function checkbox(id, label, fn) {
  const el = node('input');
  el.type = 'checkbox';
  el.id = id;
  el.onchange = fn;
  const root = node('label', '', 'nd-check');
  root.append(el, node('span', label));
  return { root, el };
}
export function circuitBoard(e) {
  if (e.version !== 1) return note('Reload Code Rover for this simulator version.');
  if (!e.stage)
    return box(
      heading('Design the qualifier'),
      note(
        'Submit a map for lecturer review, or wait for the race. The first accepted map becomes the qualifying course.',
      ),
      circuitArt(stock(e.week)),
    );
  if (e.closed) return podium(e.result, e.tracks);
  return box(
    heading('Qualifying · top eight advance'),
    circuitArt(e.tracks[0]),
    note(courseGuide),
    disclose(
      'All four courses and scoring',
      ...e.tracks.map((t, i) => box(node('strong', roundNames[i]), codeBlock(rows(t).join('\n')))),
      note(
        'Dock for 200 plus 30 minus charge spent. Crystal values are 16, 24, 12 and 20. All modules except Scout subtract 2 per crystal. Efficiency triples the energy bonus. The final adds up to 8 for avoiding sand. A preset random order breaks qualifying ties. Earlier bracket positions win tied heats.',
      ),
    ),
  );
}
export function raceEntry({ e, entry, area, player, output, run, stop, submit, contribute }) {
  if (e.version !== 1) {
    submit.hidden = true;
    return;
  }
  const row = player.data['circuit-' + e.week] || {};
  let sent = false;
  if (!e.stage) {
    let map,
      valid,
      open = e.space,
      tries = 0;
    const toggle = () => {
      submit.disabled = !sent && (!valid || !open || !consent.el.checked || tries >= 5);
      submit.textContent = sent ? 'Withdraw my map' : 'Offer map';
    };
    const consent = checkbox(
      'mapConsent',
      'Share only these tiles with the lecturer and, if selected, the room for racing and saving for practice. Withdraw before selection. No personal details or messages in a design.',
      toggle,
    );
    const editor = worldEditor(e.week, row.track, (value, ok) => {
      map = value;
      valid = ok;
      consent.el.checked = false;
      toggle();
    });
    const message = note('');
    entry.append(editor, consent.root, message);
    submit.onclick = () => {
      if (sent) contribute({ move: 'withdraw' });
      else if (valid && consent.el.checked) contribute({ consent: true, track: map });
    };
    return (latest, c) => {
      if (sent !== !!c?.sent) consent.el.checked = false;
      sent = !!c?.sent;
      open = latest.space;
      tries = c?.tries || 0;
      editor.inert = sent;
      consent.root.hidden = sent;
      message.textContent = sent
        ? 'Pending lecturer review'
        : tries >= 5
        ? 'Five offers used. You can still race.'
        : !open
        ? 'Review queue full. Try again after a decision.'
        : tries
        ? 'Map withdrawn or declined. Check before offering again.'
        : 'Up to five offers per student.';
      toggle();
    };
  }
  if(validTrack(e.tracks[0]))entry.append(action('saveCircuit','Keep this course for practice',()=>{
    const local=(player.data['circuit-'+e.week]??={});
    if(local.track && local.track!==e.tracks[0]&&!confirm('Replace your Week '+e.week+' course with the class course?'))return;
    local.track=e.tracks[0];player.save();
    output.textContent='Copied to Week '+e.week+' · Gale Circuit.';
  }));
  const cell = area('campaignPython', 'Autonomous steering');
  cell.value = row.code ?? steering;
  let mod = 0,
    policies,
    ticket = 0;
  const preview = node('div', '', 'rover-stack');
  const toggle = () => {
    submit.disabled = !policies || !consent.el.checked;
  };
  const consent = checkbox(
    'raceConsent',
    'Enter once. The server receives direction tables and the module. Your rover number, route replays and scores may appear on the projector. The Python source stays here. Entries are final. Retry manually after a disconnection.',
    toggle,
  );
  const reset = () => {
    ticket++;
    policies = null;
    consent.el.checked = false;
    preview.replaceChildren();
    toggle();
  };
  const test = action('runHeats', 'Test four courses', async () => {
    reset();
    const id = ticket,
      code = cell.value;
    const r = await run(trackProgram(e.tracks[0]) + code + fleetRunner(e.tracks), output);
    if (!r || ticket !== id || !cell.isConnected || cell.value !== code) return;
    const values = programs(r.samples);
    if (!values) {
      output.textContent = 'Return an integer direction for every tile.';
      return;
    }
    const runs = e.tracks.map((t, i) => race(t, decode(values[i]), mod, i));
    runs.forEach((heat, i) =>
      preview.append(
        disclose(
          roundNames[i] + ' · ' + results(heat),
          circuitArt(e.tracks[i], [heat.path], results(heat), mod),
        ),
      ),
    );
    if (!runs[0].win) {
      output.textContent = 'Reach the dock on the qualifier before entering.';
      return;
    }
    policies = values;
    output.textContent =
      'Qualified for entry · ' +
      runs.filter((h) => h.win).length +
      ' / 4 docks. Check your replays then confirm.';
    toggle();
  });
  cell.addEventListener('input', reset);
  submit.textContent = 'Submit championship entry';
  submit.onclick = () => {
    if (policies && consent.el.checked) contribute({ version: 1, mod, policies, consent: true });
  };
  entry.append(
    note(guidance),
    field(
      'raceGear',
      'Competition equipment · open to everyone',
      modules.map((m, i) => [i, m]),
      0,
      (v) => {
        mod = +v;
        reset();
      },
    ),
    codeBlock(trackProgram(e.tracks[0])),
    cell,
    group(test, action('stopHeats', 'Stop Python', stop)),
    buildGuide(),
    preview,
    consent.root,
  );
  toggle();
}
export function courseDesk(e, offers, send) {
  const panel = box(heading('Course moderation · private'));
  if (!offers.length)
    panel.append(note('No pending courses. Use the standard course on the stage or wait for a design.'));
  for (const { track, n } of offers) {
    const decide = (publish) => send({ type: 'curate', step: e.id, stage: 0, n, publish });
    panel.append(
      node('strong', 'Design ' + n),
      terrain(track),
      group(
        action('publishTrack' + n, 'Approve and start qualifying', () => {
          if (confirm('Project this design and discard other pending offers?')) decide(true);
        }),
        action('declineTrack' + n, 'Decline', () => decide(false)),
      ),
    );
  }
  return panel;
}
