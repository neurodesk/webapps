import { $, node, action, group, note, codeBlock, field, status, box, disclose } from './study-tools.js';
import { topic } from './study-bank.js';
import { createEditor } from './editor.js';
import { learning, challenge } from './learning.js';
import { dispatch, story, signalCard, stationCard, validWeek, showdown, evaluatePolicy } from './voyage-data.js';
import { panorama, raceReplay } from './voyage-art.js';
import { labs, labWeeks, experiment, simulateLab } from './workshops.js';
import { labView, volumeTools } from './lab-views.js';

export const chapters = story.map((_, i) => [i + 1, 'Week ' + (i + 1) + ' · ' + topic(i + 1)]);
const modes = [
  ['story', 'Radio story & mysteries'],
  ['begin', 'My first program'],
  ['lab', 'Engineering labs'],
  ['duel', 'Algorithm showdown'],
  ['memory', 'Memory bench'],
  ['mistakes', 'My retry notebook'],
  ['paper', 'Code to paper'],
  ['photo', 'Paper camera'],
  ['catchup', '15-minute catch-up'],
  ['return', 'Return to Earth'],
];
const value = (id, row) => row['log-' + id]?.route || 0;
export const gearCount = (data) => story.filter((_, i) => data['log-' + (i + 1)]?.decoded).length;
export function companion(target, w, mood, data, text, lights = 0) {
  const scene = panorama(w, mood, gearCount(data), lights);
  target.replaceChildren(node('strong', 'Pip · ' + text), scene.panel);
}
export function voyage({ rescue, player, notebook, view, mission, awards, current }) {
  let mode = 'story',
    w,
    lab = 0,
    scenario = 0,
    dispose,
    job;
  const root = $('voyagePanel'),
    data = player.data;
  const record = () => (data['log-' + w] ??= {});
  const save = () => {
    player.save();
    awards();
  };
  function open(next, number = w, which) {
    if (next === 'mission') return mission(number);
    if (!modes.some(([id]) => id === next)) return;
    mode = next;
    w = validWeek(number) ? number : current().week || 1;
    if (mode === 'lab' && Number.isInteger(which) && labs[which]) {
      lab = which;
      scenario = 0;
    }
    view('voyage');
  }
  function stop() {
    job?.abort();
    job = null;
  }
  function hide() {
    stop();
    dispose?.();
    dispose = null;
    root.replaceChildren();
  }
  async function execute(code, result, check) {
    if (job) return;
    const ticket = (job = new AbortController());
    result.textContent = 'Preparing Python…';
    try {
      const out = await notebook.run(
        { checks: check ? [['example', check]] : [], telemetry: true },
        code,
        ticket.signal,
        () => {
          result.textContent = 'Running Python…';
        },
      );
      if (ticket.signal.aborted || !result.isConnected) return;
      result.textContent = out.error || out.text || 'Python finished.';
      if (!out.error) return out;
    } catch (e) {
      result.textContent = ticket.signal.aborted ? 'Stopped.' : e.message;
    } finally {
      if (job === ticket) job = null;
    }
  }
  function render() {
    hide();
    w ??= current().week || 1;
    const toolbar = node('div', '', 'rover-choices'),
      panel = node('div', '', 'rover-stack'),
      pilot = node('div', '', 'rover-stack');
    const react = (mood, text, lights) => companion(pilot, w, mood, data, text, lights);
    toolbar.append(field('voyageMode', 'Voyage', modes, mode, (m) => open(m, w)));
    if (!['begin', 'memory', 'lab', 'duel', 'mistakes'].includes(mode))
      toolbar.append(field('voyageWeek', 'Chapter', chapters, w, (v) => open(mode, +v)));
    root.append(toolbar, panel, pilot);
    if (mode === 'story') {
      const prior = value(w - 1, data),
        entry = dispatch(w, prior),
        row = record(),
        clue = signalCard(w, prior);
      const chosen = status('selectedPath'),
        reward = status('salvage');
      panel.append(
        node('strong', 'Dispatch ' + w + ' / 14 · ' + entry.title, 'rover-title'),
        note(entry.echo),
        pilot,
        node('p', entry.speaker + ' · ' + entry.question),
      );
      function update() {
        chosen.textContent = row.route
          ? 'Chosen · ' +
            entry.choices[row.route - 1] +
            (w === 14 ? ' · ready for launch.' : ' · changes Week ' + (w + 1) + '’s signal and rover inputs.')
          : 'Pick a route. You can revisit this decision.';
        for (const [i, b] of [...picks.children].entries())
          b.setAttribute('aria-pressed', String(i + 1 === row.route));
        reward.textContent = row.decoded
          ? 'Recovered · ' + entry.reward + ' · ' + gearCount(data) + ' / 14 found.'
          : 'Decode the hidden transmission to recover an upgrade (+15 XP).';
        react(
          row.decoded ? 'win' : 'ready',
          row.decoded ? 'I fitted the ' + entry.reward + '.' : 'I found a repeating signal. What does it print?',
        );
      }
      const picks = group(
        ...entry.choices.map((title, i) =>
          action('route' + i, title, () => {
            row.route = i + 1;
            save();
            update();
          }),
        ),
      );
      panel.append(
        picks,
        chosen,
        action('rescueDispatch','Code the emergency response',()=>rescue(w)),
        reward,
        challenge('signal', clue, 'Mystery ' + w + ' · predict the output', (res) => {
          const first = !row.decoded;
          row.decoded = true;
          save();
          update();
          res.textContent = entry.reward + (first ? ' · +15 XP' : ' · already in your collection');
        }),
        disclose(
          'Pip’s collection',
          ...story.map((s, i) => note(data['log-' + (i + 1)]?.decoded ? '✓ ' + s[5] : '? Week ' + (i + 1))),
        ),
        group(
          action('chapterNext', w === 14 ? 'Launch for Earth' : 'Travel to Week ' + (w + 1), () =>
            open(w === 14 ? 'return' : 'story', w === 14 ? 1 : w + 1),
          ),
          action('', 'Try the mission', () => open('mission', w)),
          action('', 'Catch up', () => open('catchup', w)),
        ),
      );
      const i = labWeeks.indexOf(w);
      if (i >= 0) panel.append(action('', 'Engineering · ' + labs[i], () => open('lab', w, i)));
      update();
    } else if (mode === 'return') {
      const row = (data['bridge-14'] ??= {}),
        question = stationCard(w, value(w - 1, data));
      if (w === 14) {
        w = 1;
        render();
        return;
      }
      $('voyageWeek').lastChild.remove();
      function update() {
        const left = chapters.slice(0, 13).filter(([id]) => !(row.returnMask & (1 << (id - 1))));
        react(
          left.length ? 'think' : 'win',
          left.length
            ? left.length + ' systems to restore. Each one uses a different course topic.'
            : 'We made it home. All thirteen systems are online!',
          row.returnMask,
        );
        return left;
      }
      panel.append(
        node('strong', 'Return to Earth · solo rehearsal'),
        pilot,
        challenge('station', question, 'Restore ' + topic(w), (res) => {
          row.returnMask = (row.returnMask || 0) | (1 << (w - 1));
          save();
          const left = update();
          if (left.length)
            res.append(action('nextStation', 'Next · ' + topic(left[0][0]), () => open('return', left[0][0])));
        }),
        note(
          'The Live version combines everyone’s repairs. Each of the 13 stations needs at least one correct trace.',
        ),
      );
      update();
    } else if (['lab', 'duel'].includes(mode)) {
      const duel = mode === 'duel',
        task = duel ? showdown : experiment(lab, scenario);
      const host = node('div'),
        result = status('simResult'),
        graph = node('div', '', 'rover-stack'),
        slot = ['code', 'notes', 'labCode'][scenario];
      const row = (data['lab-' + (duel ? 7 : lab + 1)] ??= {}),
        key = duel ? 'code' : slot;
      if (!duel)
        panel.append(
          group(
            field(
              'experiment',
              'Simulation',
              labs.map((s, i) => [i, s]),
              lab,
              (v) => {
                lab = +v;
                scenario = 0;
                render();
              },
            ),
            field(
              'scenario',
              'Test conditions',
              [
                [0, 'A · Standard'],
                [1, 'B · Change'],
                [2, 'C · Stress'],
              ],
              scenario,
              (v) => {
                scenario = +v;
                render();
              },
            ),
          ),
        );
      panel.append(
        node('strong', task.title, 'rover-title'),
        node('p', task.goal),
        note(
          duel
            ? 'Compare your policy with a fixed threshold on three new streams each run. Live uses one shared hidden test.'
            : 'Teaching model · use the replay to test your design. ' + task.why,
        ),
      );
      if (lab === 3 && !duel) panel.append(volumeTools());
      const editor = createEditor(host, run, (text) => {
        stop();
        row[key] = text;
        player.save();
        result.textContent = '';
        graph.replaceChildren();
      });
      if (!duel && row[key] === undefined) {
        const trials = [
          Array(5).fill(1),
          Array(8).fill(5),
          Array(12).fill(0),
          Array(9).fill(0),
          Array(8).fill(1),
          [0, 0, 1],
        ];
        graph.append(
          note('Starter preview · drag through the steps. Edit the code and run it to try your own design.'),
          labView(lab, simulateLab(lab, scenario, trials[lab])),
        );
      }
      editor.open(row[key] ?? task.starter);
      dispose = () => editor.destroy();
      async function run() {
        const out = await execute(editor.read(), result);
        if (!out) {
          if (result.isConnected) react('think', 'Read the Python message and try again.');
          return;
        }
        graph.replaceChildren();
        if (duel) {
          const seed = crypto.getRandomValues(new Uint32Array(1))[0],
            test = evaluatePolicy(out.samples, seed);
          if (!test) {
            result.textContent = 'Return four integer thresholds from 0 to 10.';
            return;
          }
          const other = evaluatePolicy([5, 5, 5, 5], seed);
          const leaders = [
            { name: 'You', ...test },
            { name: 'Fixed 5', ...other },
          ].sort((a, b) => b.score - a.score);
          graph.append(
            raceReplay({ leaders, waves: test.waves }).panel,
            disclose('Test streams', codeBlock(test.waves.map((a) => a.join(' ')).join('\n'))),
          );
          result.textContent = 'Your science · ' + test.score + ' · fixed policy · ' + other.score;
          react(test.score >= other.score ? 'win' : 'think', 'Watch where the six transmissions run out.');
          return;
        }
        const sim = simulateLab(lab, scenario, out.samples);
        const first = sim.ok && !row.solved;
        if (sim.ok) {
          row.solved = true;
          save();
        }
        result.textContent =
          (sim.ok ? 'Design accepted' + (first ? ' · +25 XP' : '') : 'Revise the design') + ' · ' + sim.message;
        graph.append(labView(lab, sim));
        react(
          sim.ok ? 'win' : 'think',
          sim.ok ? 'Ready for a different test condition.' : 'Find the first step where a constraint fails.',
        );
      }
      panel.append(
        host,
        group(
          action('runVoyage', duel ? 'Race my policy' : 'Run simulation', run),
          action('stopVoyage', 'Stop Python', stop),
          action('resetVoyage', 'Restore starter', () => editor.reset(task.starter)),
        ),
        result,
        graph,
        disclose('One worked approach', codeBlock(task.solution)),
      );
    } else dispose = learning(mode, panel, w, { execute, open, player, react });
  }
  return {
    open,
    render,
    hide,
    stop,
    reset() {
      hide();
      w = undefined;
      mode = 'story';
    },
  };
}
