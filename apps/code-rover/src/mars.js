import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { $, action, node, note, group, field, disclose, codeBlock, status } from './study-tools.js';
import { createEditor } from './editor.js';
import { assignment, modes, fields, chapters, evaluate, raceProgram, courses } from './orbit-data.js';
import { diorama, soundtrack } from './mars-art.js';
import { exportFile } from './routes.js';

export const buildings = (data) => chapters.map((_, i) => !!data['mars-colony-' + (i + 1)]?.solved);
const random = () => (crypto.getRandomValues(new Uint32Array(1))[0] % 100000000) + 1;
const option = (id, value, list, change) =>
  field(id, id === 'marsWeek' ? 'Chapter' : 'Activity', list, value, change);
const regions = ['Copper basin', 'Polar shelf', 'Violet highlands'];
const owner = (mode, week, index) =>
  'mars-' +
  (mode === 'vault'
    ? mode
    : mode === 'project'
    ? 'project-' + index
    : mode + '-' + week + (mode === 'escape' ? '-' + index : ''));
export function mars({ player, notebook, progress, awards, view, explain }) {
  const data = player.data;
  const art = diorama();
  const music = soundtrack();
  const panel = $('marsPanel');
  let mode = 'colony',
    week = 1,
    specialty = 0,
    lock = 0,
    region = 0,
    entry,
    liveDraft,
    editor,
    controller,
    sound = false,
    current,
    play;
  const count = () => buildings(data).filter(Boolean).length;
  function stop() {
    controller?.abort();
    art.stop();
  }
  function hide() {
    stop();
    music.stop();
    sound = false;
  }
  function open(next, w, round) {
    mode = modes.some(([name]) => name === next) ? next : 'colony';
    week = Number.isInteger(w) && w >= 1 && w <= 14 ? w : 1;
    entry = round;
    if (entry) {
      const id = [entry.step, entry.seed, mode, week, entry.variant].join('/');
      if (id !== liveDraft?.id) liveDraft = { id };
    }
    lock = entry?.variant || 0;
    if (mode === 'project' && entry) specialty = entry.variant;
    view('mars');
  }
  function launch(next, w = week) {
    open(next, w);
  }
  function render() {
    stop();
    editor?.destroy();
    const previous = panel.contains(document.activeElement) && document.activeElement.id;
    const variant = mode === 'project' ? specialty : mode === 'escape' ? lock : 0;
    const name = owner(mode, week, variant);
    const row = (data[name] ??= {});
    const draft = entry ? liveDraft : row;
    const race = mode === 'race' || mode === 'golf';
    const seed =
      entry?.seed ?? (mode === 'storm' ? (row.scenario ||= random()) : mode === 'escape' ? 1001 : week * 1001);
    const task = assignment(mode, week, seed, variant);
    const source = draft.code ?? task.starter;
    const controls = node('div', '', 'rover-routes');
    const opts = modes.filter(([id]) => id !== 'vault' || mode === 'vault' || data['mars-vault']?.solved);
    controls.append(option('marsMode', mode, opts, (id) => launch(id)));
    if (mode === 'project') {
      controls.append(
        field(
          'projectTrack',
          'Discipline',
          fields.map((f, i) => [i, f]),
          specialty,
          (v) => {
            specialty = Number(v);
            launch('project');
          },
        ),
      );
    } else if (mode !== 'vault') {
      controls.append(
        option(
          'marsWeek',
          week,
          chapters.map(([title], i) => [i + 1, (buildings(data)[i] ? '✓ ' : '') + (i + 1) + ' · ' + title]),
          (v) => launch(mode, Number(v)),
        ),
      );
    }
    if (entry) for (const el of controls.querySelectorAll('select')) el.disabled = true;
    const trophy = node('span', '', 'rover-reward');
    const headline = node('div', '', 'rover-header');
    headline.append(node('strong', task.title, 'rover-title'), trophy);
    const output = status('marsResult');
    const reply = codeBlock('');
    const sample = node('div', '', 'rover-stack');
    const toolbar = group();
    const input = node('div');
    input.id = 'marsEditor';
    const driver = node('div', '', 'rover-cell');
    driver.append(toolbar, input);
    const map = node('div', '', 'rover-stack');
    const image = () => ({
      week,
      built: buildings(data),
      storm: mode === 'storm',
      region,
      paint: [4, 0, 2, 3, 1][data.paint || 0],
      gear: data.gear,
    });
    function scene() {
      play = () => art.show(image());
      play();
      trophy.textContent = count() + ' / 14 systems · ' + (row.solved ? '★ Complete' : '+25 XP');
    }
    const audio = action('marsSound', sound ? 'Music off' : 'Music & effects', () => {
      if (sound) music.stop();
      else music.start();
      sound = !sound;
      audio.textContent = sound ? 'Music off' : 'Music & effects';
      audio.setAttribute('aria-pressed', String(sound));
    });
    audio.setAttribute('aria-pressed', String(sound));
    const playback = group(
      action('marsReplay', 'Replay', () => play()),
      action('marsFreeze', 'Pause', art.stop),
      audio,
    );
    const submit = action('sendFlight', race ? 'Share speeds with class' : 'Share samples with class', () => {
      if (!current || !entry) return;
      output.textContent = entry.submit(current)
        ? 'Submission sent. Select Return to class for the team result.'
        : 'Activity changed or disconnected. Return to class to open the new event.';
    });
    submit.hidden = true;
    const next = action('nextFlight', 'Continue →', () => {
      if (entry) return view('live');
      if (mode === 'escape' && lock < 2) {
        lock++;
        render();
      } else if (mode === 'project') {
        specialty = (specialty + 1) % fields.length;
        render();
      } else if (mode === 'storm') newStorm();
      else launch('colony', (week % 14) + 1);
    });
    next.textContent = entry
      ? 'Return to class'
      : mode === 'escape' && lock < 2
      ? 'Next lock →'
      : mode === 'project'
      ? 'Next project →'
      : mode === 'storm'
      ? 'New emergency'
      : 'Next chapter →';
    next.hidden = !entry && !row.solved;
    const reset = () => {
      stop();
      current = null;
      output.textContent = reply.textContent = '';
      sample.replaceChildren();
      submit.hidden = true;
      play = () => art.show(image());
      art.show(image(), false);
    };
    const editorHere = (editor = createEditor(input, run, (code) => {
      if (controller) controller.abort();
      draft.code = code;
      if (!entry) player.save();
      reset();
    }));
    editor.open(source);
    input.querySelector('.cm-content').setAttribute('aria-label', 'Mission Control Python');
    const runButton = action('marsRun', race ? '▶ Race' : '▶ Run program', run);
    function newStorm() {
      row.scenario = random();
      delete row.code;
      player.save();
      render();
    }
    const program = () => (race ? raceProgram(editorHere.read(), seed) : editorHere.read());
    const download = () =>
      downloadFile(
        exportFile(
          {
            ...task,
            id: name,
            idea: task.hint,
            checks: [['Review the numerical output in Mission Control', '0 < len(samples) <= 120']],
            pair: 'Compare the outputs of two approaches.',
            paper: ['Predict the first and final value.'],
          },
          program(),
        ),
      );
    toolbar.append(
      runButton,
      action('marsReset', 'Reset', () => editor.reset(task.starter)),
      action('marsBook', 'Notebook', download),
    );
    map.append(art.canvas, playback, output, reply, sample, submit, next);
    const grid = node('div', '', 'rover-grid');
    grid.append(map, driver);
    const seen = node('div', '', 'rover-choices');
    const achievements = node('div', '', 'rover-stack');
    function collection() {
      const built = buildings(data);
      const levels = 1 + Number(count() >= 3) + Number(count() >= 7);
      const cards = chapters.map(([, place], i) =>
        action('station' + (i + 1), (built[i] ? '★ ' : '') + (i + 1) + ' · ' + place, () =>
          launch('colony', i + 1),
        ),
      );
      seen.replaceChildren(...cards);
      achievements.replaceChildren(
        field(
          'marsRegion',
          'Landscape · earn new worlds at 3 and 7 systems',
          regions.slice(0, levels).map((r, i) => [i, r]),
          Math.min(region, levels - 1),
          (v) => {
            region = Number(v);
            play();
          },
        ),
        note(
          'Select a station to build it. Find the hidden signal in the sky. Every solved activity awards XP once.',
        ),
        seen,
      );
      if (data['mars-vault']?.solved)
        achievements.append(node('strong', '◆ Secret recovered · The digits of π', 'rover-reward'));
    }
    const radio = action('marsSignal', '◌ Listen to the sky', () => launch('vault'));
    // The moon is a second entrance. The radio provides keyboard access.
    art.canvas.onclick = (event) => {
      const box = art.canvas.getBoundingClientRect();
      const x = ((event.clientX - box.left) * 560) / box.width;
      const y = ((event.clientY - box.top) * 218) / box.height;
      if (!entry && Math.hypot(x - 362, y - 31) < 20) launch('vault');
    };
    const more = disclose('Station log · collectibles & worlds', achievements, radio);
    const help = disclose(
      'Mission notes',
      node('p', task.hint),
      disclose('Worked program', codeBlock(task.solution)),
    );
    const goal = node('div', task.goal, 'rover-goal');
    panel.replaceChildren(controls, headline, goal);
    if (entry)
      panel.append(
        note(
          'Live · Submit numerical samples only. The winning speeds are shared when entries close. This draft stays in this tab until your next event.',
        ),
      );
    if (!entry && liveDraft?.code) panel.append(disclose('Copy my last live draft', codeBlock(liveDraft.code)));
    if (mode === 'escape')
      panel.append(
        note(
          'Station lockdown · ' +
            (lock + 1) +
            ' of 3. ' +
            (entry
              ? 'Open a lock and pass the next one to a connected squadmate.'
              : 'Solve each lock to move your crew to the escape pod.'),
        ),
      );
    if (mode === 'colony')
      panel.append(
        note(
          'Week ' +
            week +
            ' · Build the ' +
            chapters[week - 1][1].toLowerCase() +
            ' by fixing the starter and returning samples.',
        ),
      );
    panel.append(grid, help);
    if (!entry) panel.append(more);
    if (mode === 'storm' && !entry)
      panel.append(action('newIncident', 'Replace draft with a new emergency', newStorm));
    collection();
    reset();
    scene();
    if (previous) $(previous)?.focus();
    $('mars').scrollTop = 0;
    async function run() {
      if (controller) return;
      const job = (controller = new AbortController());
      runButton.disabled = true;
      current = null;
      submit.hidden = true;
      output.textContent = 'Preparing the rover…';
      sample.replaceChildren();
      reply.textContent = '';
      progress.begin('Preparing Python…');
      try {
        const answer = await notebook.run({ checks: [], telemetry: true }, program(), job.signal, () =>
          progress.setIndeterminate('Running Python…'),
        );
        if (job.signal.aborted) return;
        if (answer.error) {
          output.textContent = answer.error;
          reply.textContent = explain(answer.error);
          progress.end('Review the program', { success: false });
          return;
        }
        const result = evaluate(mode, week, seed, variant, answer.samples);
        output.textContent = result.message;
        reply.textContent =
          (answer.text || '').slice(0, 900) + (race ? '' : '\nsamples = [' + answer.samples.join(', ') + ']');
        music.finish(result.ok);
        progress.end(result.ok ? 'System ready' : 'Try a change', { success: result.ok });
        if (race)
          sample.append(
            disclose(
              'Track limits for this run',
              codeBlock(
                courses(seed)
                  .map((v) => v.join(' '))
                  .join('\n'),
              ),
            ),
          );
        if (!result.ok) return;
        const first = !row.solved;
        row.solved = true;
        draft.code = editorHere.read();
        current = answer.samples;
        output.textContent +=
          (first ? ' · +25 XP' : '') + (mode === 'escape' && lock === 2 ? ' · Crew evacuated!' : '');
        if (race) {
          const ghost = draft.ghost?.startsWith(seed + ':')
            ? draft.ghost.split(':')[1].split('').map(Number)
            : null;
          const old = ghost && evaluate(mode, week, seed, variant, ghost);
          const rival =
            entry?.rival ||
            courses(seed)
              .flat()
              .map((n) => Math.min(2, n));
          const rivalCost = evaluate(mode, week, seed, variant, rival)?.cost;
          const description =
            'Your total ' +
            result.cost +
            ' · ' +
            (old?.ok ? 'previous best ' + old.cost : 'first recorded run') +
            ' · ' +
            (entry?.rival ? 'class leader ' : 'training rival ') +
            rivalCost;
          sample.prepend(
            node('strong', description),
            note(
              result.splits
                .map((s, i) => 'Track ' + (i + 1) + ' · ' + s.ticks + ' ticks / ' + s.energy + ' energy')
                .join('  •  '),
            ),
          );
          play = () =>
            art.show({
              ...image(),
              speeds: answer.samples,
              seed,
              ghost: old?.ok ? ghost : null,
              rival,
              description,
            });
          if (!old?.ok || old.cost > result.cost) draft.ghost = seed + ':' + answer.samples.join('');
          trophy.textContent = '★ Personal best · ' + Math.min(old?.cost ?? Infinity, result.cost);
          play();
        } else {
          scene();
          if (answer.samples.length > 1) sample.append(bars(answer.samples));
        }
        collection();
        player.save();
        awards();
        if (entry) submit.hidden = false;
        next.hidden = false;
      } catch (error) {
        if (!job.signal.aborted) {
          output.textContent = error.message;
          progress.end('Try again', { success: false });
        } else progress.reset('Stopped');
      } finally {
        if (controller === job) controller = null;
        runButton.disabled = false;
      }
    }
  }
  return {
    open,
    endEvent(step, variant, closed) {
      if (!entry || (!closed && entry.step === step && entry.variant === variant)) return;
      stop();
      entry = null;
      lock = 0;
      if (!$('mars').hidden) render();
    },
    render,
    stop,
    hide,
    reset() {
      hide();
      editor?.destroy();
      editor = null;
      entry = null;
      liveDraft = null;
      region = 0;
      week = 1;
      mode = 'colony';
      panel.replaceChildren();
    },
  };
}

function bars(samples) {
  const el = node('canvas', '', 'nd-plot-canvas rover-plot');
  el.width = 480;
  el.height = 82;
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', 'Sample chart · ' + samples.join(', '));
  const ctx = el.getContext('2d'),
    width = 460 / samples.length;
  const peak = Math.max(...samples.map(Math.abs), 1);
  const min = Math.min(...samples, 0);
  const zero = min < 0 ? 40 : 74;
  ctx.fillStyle = '#17182c';
  ctx.fillRect(0, 0, 480, 82);
  ctx.fillStyle = '#ffca65';
  ctx.fillRect(0, zero, 480, 1);
  samples.forEach((v, i) => {
    ctx.fillStyle = v >= 0 ? '#70e0db' : '#ff906d';
    ctx.fillRect(10 + i * width, zero, width - 6, (-v * (zero - 6)) / peak);
  });
  return el;
}
