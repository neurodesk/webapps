import { notebookCell, award } from './practice-studio.js';
import { action, box, group, field, disclose, node, note, codeBlock, status } from './study-tools.js';
import { forage, football, rivals, playbook, pitchHelp, petBook, activeTactic } from './football.js';
import { emergency, ending, growth } from './odyssey.js';
import { stadium, habitat, responseScene } from './arena-art.js';
import { blueprint } from './academy-data.js';

const title = (s) => node('strong', s, 'rover-title');
function exercise(panel, ctx, row, task, initial, button, check) {
  const output = codeBlock(''),
    feedback = status('gameResult'),
    stage = node('div', '', 'rover-stack');
  let scene = initial;
  const cell = notebookCell('gameCell', 'Python program', row.code ?? task.starter, (v) => {
    row.code = v;
    ctx.player.save();
    feedback.textContent = 'Edited · run again to test your changes.';
  });
  function render(next) {
    scene?.stop();
    scene = next;
    stage.replaceChildren(next.panel);
  }
  if (scene) {
    scene.stop();
    stage.append(scene.panel);
  }
  const run = action('runToday', button, async () => {
    const text = cell.value;
    const r = await ctx.execute(text + task.runner, output);
    if (!r || !cell.isConnected || cell.value !== text) return;
    const result = check(r.samples);
    if (result.scene) render(result.scene);
    feedback.textContent = result.text + (result.won ? award(ctx, row) : '');
    if (result.won) result.after?.();
  });
  run.className = 'nd-btn nd-btn-primary';
  const grid = node('div', '', 'rover-grid');
  const left = box(
    cell,
    group(run, action('', 'Stop Python', ctx.stop)),
    feedback,
    output,
    disclose(
      'Study one approach',
      note('Try your idea first. Compare your decisions with this example.'),
      codeBlock(task.solution),
    ),
  );
  grid.append(stage, left);
  panel.append(grid);
  return () => scene?.stop();
}
export function footballLab(panel, ctx) {
  const w = ctx.week,
    row = (ctx.player.data['soccer-' + w] ??= {});
  let rival = 0;
  panel.append(
    title('Robot football · Week ' + w),
    box(
      note(pitchHelp[0]),
      note(pitchHelp[2]),
      disclose(
        'How to program the rovers',
        note(pitchHelp[1]),
        note(pitchHelp[3]),
        note(
          'Use at least two different moves. Draw or win for XP. A goal advantage adds 12 points to 40, plus up to 40 for time in attack.',
        ),
      ),
      group(
        field(
          'opponent',
          'Opponent',
          ['Dust Devils', 'Orbit United', 'Gale Rovers'].map((v, i) => [i, v]),
          0,
          (v) => {
            rival = +v;
          },
        ),
        action('', 'Join a live tournament', () => ctx.view('live')),
      ),
    ),
  );
  const match = (a) => football(a, rivals[rival], w + 7, true);
  return exercise(
    panel,
    ctx,
    row,
    { starter: playbook.starter, runner: playbook.run, solution: playbook.example },
    stadium(match(Array(12).fill(0))),
    'Play match',
    (a) => {
      if (!activeTactic(a)) return { text: 'Use at least two different moves, each an integer from 0 to 4.' };
      const result = match(a),
        won = result.goals[0] >= result.goals[1];
      row.best = Math.max(row.best || 0, result.points);
      ctx.player.save();
      return {
        scene: stadium(result),
        won,
        text:
          (won ? 'Points on the board!' : 'Can your keeper guard the goal in midfield?') +
          ' · best ' +
          row.best +
          '/100',
      };
    },
  );
}
export function critter(panel, ctx) {
  const w = ctx.week,
    data = ctx.player.data,
    row = (data['fauna-' + w] ??= {}),
    level = growth(data, w);
  panel.append(
    title('Code creatures · ' + ['Hatchling', 'Scout', 'Tracker', 'Guardian'][level] + ' fox'),
    box(
      note(
        'Your moon fox has 20 days to gather five berries, take shelter in two storms and finish with energy. Earlier successful weeks raise its starting energy from 6 to 9. This week it starts at ' +
          (6 + level) +
          '.',
      ),
      note(
        'choose gets energy (0 low, 1 medium, 2 high), berry and storm (both Boolean). Return 0 to rest (+1), 1 to gather a visible berry (−2), 2 to eat from the bag (+4), or 3 to take shelter.',
      ),
      note(
        'The bag starts with one berry. Storms cost 3 unless sheltered. Other wasted actions cost 1. The replay lists remaining energy after each day.',
      ),
    ),
  );
  return exercise(
    panel,
    ctx,
    row,
    { starter: petBook.starter, runner: petBook.run, solution: petBook.example },
    habitat(forage(Array(12).fill(0), w, level), level),
    'Run 20 days',
    (a) => {
      const r = forage(a, w, level);
      if (!r) return { text: 'Return 0, 1, 2 or 3 for every combination.' };
      return {
        scene: habitat(r, level),
        won: r.won,
        text: r.won
          ? 'Your fox is ready to explore.'
          : r.safe < 2
          ? 'Check which condition handles storms first.'
          : r.harvest < 5
          ? 'Where could you gather another berry?'
          : 'Look for the last low-energy day.',
      };
    },
  );
}
export function storyLab(panel, ctx) {
  const { week: w, player, open } = ctx,
    data = player.data;
  const row = (data['odyssey-' + w] ??= {}),
    log = (data['log-' + w] ??= {});
  const route = log.route || row.route || 1;
  const task = emergency(w, route, data['log-' + (w - 1)]?.route),
    chapter = task.chapter;
  const recap = node('div', '', 'rover-stack');
  function progress() {
    const { count, first, final } = ending(data);
    recap.replaceChildren(
      node(
        'strong',
        final ||
          count +
            ' / 14 incidents resolved · ' +
            first +
            ' supply routes · ' +
            (count - first) +
            ' scouting routes',
      ),
      note(
        'Your last successful route counts. Ten supply or ten scouting decisions lead to distinct endings. A balanced expedition has a third ending. All weeks stay open.',
      ),
      group(
        action('', 'Radio mystery', () => ctx.voyage('story', w)),
        action('', 'Next dispatch', () => open('story', (w % 14) + 1)),
      ),
    );
  }
  progress();
  panel.append(
    title('Dispatch ' + w + ' · ' + chapter.title),
    box(
      note(chapter.echo),
      node('p', chapter.speaker + ' · ' + chapter.question),
      field(
        'incidentRoute',
        'Choose a response',
        chapter.choices.map((s, i) => [i + 1, (i ? 'Scout · ' : 'Supply · ') + s]),
        route,
        (v) => {
          log.route = +v;
          player.save();
          open('story', w);
        },
      ),
      node('strong', task.site),
      note(task.goal),
      codeBlock('Inputs = ' + JSON.stringify(task.inputs) + '\nExpected = ' + JSON.stringify(task.answer)),
    ),
  );
  const dispose = exercise(
    panel,
    ctx,
    row,
    task,
    responseScene(w, 0, task.site + ' · awaiting a solution'),
    'Test response',
    (a) => {
      const passed = task.answer.filter((x, i) => a[i] === x).length,
        won = passed === 4;
      if (won) row.route = log.route = route;
      const text = won
        ? 'Resolved · ' + task.site
        : 'Check input ' + (task.answer.findIndex((x, i) => a[i] !== x) + 1) + ' first.';
      return {
        scene: responseScene(w, passed, task.site + ' · ' + passed + ' of 4 tests passed'),
        text,
        won,
        after: progress,
      };
    },
  );
  panel.append(recap);
  return dispose;
}
export function library(panel, ctx) {
  const { week: w, player, open } = ctx,
    row = player.data['peer-' + w],
    task = blueprint(row);
  const ids = Array.from({ length: 14 }, (_, i) => i + 1).filter((i) => blueprint(player.data['peer-' + i]));
  panel.append(
    title('Class challenge library'),
    note('Keep one published design per week. Only the five settings and your own work are saved.'),
    group(
      action('', 'Design a challenge', () => open('creator')),
      action('', 'Join a class', () => ctx.view('live')),
      ...ids.map((i) => action('', 'Week ' + i, () => open('library', i))),
    ),
  );
  if (!task) {
    panel.append(note('In a live Student challenges round, save a design after the lecturer publishes it.'));
    return;
  }
  panel.append(box(node('strong', task.goal), note('Try ' + task.inputs.join(', '))));
  return exercise(panel, ctx, row, task, null, 'Check my solution', (a) => {
    const won = task.answer.every((n, i) => a[i] === n);
    return { won, text: won ? 'Design solved.' : 'Expected ' + task.answer.join(', ') };
  });
}
