import {
  action,
  box,
  codeBlock,
  group,
  field,
  disclose,
  note,
  node,
  status,
  printSheet,
} from './study-tools.js';
import { requires } from './mission-control.js';
import {
  traceProblem,
  replay,
  scoringProgram,
  marks,
  rescuePlan,
  evidenceWeeks,
  lesson,
  rescuePaper,
} from './trace-clinic.js';
import { revisionNotebook } from './academy-paper.js';
import { topic, today } from './study-bank.js';
import { notebookQueue } from './learning-data.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
const styles = ['Visual', 'Mathematical', 'Practical'];
const stepNames = ['a', 'b', 'result'];
const newSeed = () => crypto.getRandomValues(new Uint32Array(1))[0] % 10000000;
function digits(id, title) {
  const input = node('input', '', 'rover-notes');
  input.id = id;
  input.inputMode = 'text';
  input.maxLength = 8;
  input.setAttribute('aria-label', title);
  return input;
}
function range(id, label, n, fn) {
  return field(
    id,
    label,
    Array.from({ length: n + 1 }, (_, i) => [i, i]),
    0,
    fn,
  );
}
export function privateModel() {
  const message = status('localExplanation'),
    cancel = action('cancelLocal', 'Cancel', reset);
  let token = 0,
    active = null;
  function reset() {
    token++;
    active?.destroy();
    active = null;
    run.disabled = false;
    cancel.hidden = true;
    message.textContent = '';
  }
  const run = action('explainLocal', 'Explain on this device', async () => {
    reset();
    const id = token;
    run.disabled = true;
    cancel.hidden = false;
    message.textContent = 'Checking for an installed model…';
    try {
      const model = globalThis.LanguageModel;
      if (!model || (await model.availability()) !== 'available') throw Error();
      if (token !== id) return;
      const session = await model.create();
      if (token !== id) {
        session.destroy();
        return;
      }
      active = session;
      const reply = await session.prompt(
        'Explain this Python rule to a beginning engineer in two plain sentences. Ask one guiding question. Do not give code. ' +
          run.dataset.cue,
      );
      if (token === id)
        message.textContent =
          'On-device AI · check this explanation against Python. ' + String(reply).slice(0, 900);
    } catch {
      if (token === id)
        message.textContent =
          'No ready local model. Pip’s course explanation still works offline. ' + run.dataset.cue;
    } finally {
      if (token === id) {
        active?.destroy();
        active = null;
        run.disabled = false;
        cancel.hidden = true;
      }
    }
  });
  cancel.hidden = true;
  return {
    clear: reset,
    forCue(cue) {
      reset();
      run.dataset.cue = cue;
      return disclose(
        'Optional local AI',
        note(
          'Uses an already installed browser model. Only a course rule is supplied. No student code, notes or chat. Generated explanations may be wrong.',
        ),
        group(run, cancel),
        message,
      );
    },
  };
}
export function clinic(panel, { player, week: w, execute, stop, open }) {
  const data = player.data,
    row = () => (data['lens-' + w] ??= {}),
    home = () => (data['lens-1'] ??= {});
  const existing = data['lens-' + w],
    prior = existing?.mistake,
    queue = notebookQueue(data);
  const ai = privateModel();
  const boxTitle = node('h2', 'Repair lab · W' + w + ' · ' + topic(w)),
    practice = node('div', '', 'rover-stack');
  const route = node('div', '', 'rover-stack');
  const helper = note(''),
    weekName = (n) => 'W' + n + ' · ' + topic(n);
  function plan() {
    const list = data['lens-1']?.route;
    const button = action('beginRescue', list ? 'Start another seven days' : 'Start my seven days', () => {
      if (
        list &&
        list[1] !== 127 &&
        !confirm('Replace the current seven-day schedule? Your practice stays saved.')
      )
        return;
      home().route = rescuePlan(data, w);
      player.save();
      plan();
    });
    route.replaceChildren(
      node('strong', 'Exam rescue · seven days'),
      note(
        'Follows your practice errors and prerequisites. Complete all three trace entries correctly to tick a scheduled day. Earlier days stay open.',
      ),
      button,
    );
    if (!list) return;
    const day = today() - list[0] + 1;
    const dates = list.slice(2).map((n, j) => {
      const done = list[1] & (1 << j);
      const go = action(
        'rescueDay' + j,
        'Day ' + (j + 1) + (done ? ' ✓ ' : day === j + 1 ? ' · today · ' : ' · ') + weekName(n),
        () => open('clinic', n),
      );
      return go;
    });
    route.append(group(...dates));
  }
  function markDay() {
    const list = data['lens-1']?.route;
    if (!list) return;
    const j = list.slice(2).findIndex((n, i) => n === w && i <= today() - list[0] && !(list[1] & (1 << i)));
    if (j >= 0) {
      list[1] |= 1 << j;
      plan();
    }
  }
  function notebook() {
    const weeks = evidenceWeeks(data, w);
    downloadFile(
      new File([revisionNotebook(data, weeks)], 'My-ENGG1001-repairs.ipynb', {
        type: 'application/x-ipynb+json',
      }),
    );
  }
  function render(seed, draft) {
    stop();
    ai.clear();
    const q = traceProblem(w, seed),
      result = status('replayMessage'),
      body = node('div', '', 'rover-stack'),
      trail = node('div');
    const trace = codeBlock(q.code),
      cells = stepNames.map((n, j) => {
        const input = digits('traceGuess' + j, 'Final value of ' + n);
        input.value = draft?.[2 + j] || '';
        input.oninput = () => {
          ai.clear();
          body.replaceChildren();
          result.textContent = '';
          replayCells.forEach((td) => (td.textContent = ''));
          save();
        };
        return input;
      });
    const code = node('textarea', '', 'rover-notes');
    code.setAttribute('aria-label', 'My answer in Python');
    code.id = 'repairSource';
    code.spellcheck = false;
    code.rows = 5;
    code.maxLength = 3200;
    code.value = draft?.[1] || '';
    const log = status('repairLog'),
      rubric = node('div', '', 'rover-stack'),
      score = status('paperScore');
    function save() {
      row().draft = [seed, code.value, ...cells.map((c) => (/^-?\d{0,7}$/.test(c.value) ? c.value : ''))];
      player.save();
    }
    code.oninput = () => {
      stop();
      save();
      score.textContent = log.textContent = '';
      rubric.replaceChildren();
    };
    const table = node('table', '', 'nd-table');
    table.append(node('caption', 'Trace by hand · enter final values, digits only for strings'));
    const tr = table.createTHead().insertRow();
    for (const title of ['Name', 'Prediction', 'Replay']) {
      const th = node('th', title);
      th.scope = 'col';
      tr.append(th);
    }
    const tbody = table.createTBody();
    const replayCells = cells.map((c, i) => {
      const r = tbody.insertRow();
      const name = node('th', stepNames[i]);
      name.scope = 'row';
      r.append(name);
      r.insertCell().append(c);
      return r.insertCell();
    });
    const solve = action('checkTrace', 'Replay my trace', () => {
      if (!cells.every((c) => /^-?\d+$/.test(c.value.trim()) && Math.abs(+c.value) <= 1000000)) {
        result.textContent = 'Fill all three cells with whole numbers between −1,000,000 and 1,000,000.';
        return;
      }
      const answers = cells.map((c) => +c.value),
        r = replay(q, answers);
      result.textContent = r.text;
      const guess = digits('foundationGuess', 'Prediction for the foundation check');
      const prereq = requires[w - 1],
        foundation = traceProblem(prereq, seed + 41);
      let i = 0;
      const explain = node('div', '', 'rover-stack');
      function describe(v) {
        explain.replaceChildren(note(lesson(w, seed, +v)));
        if (+v === 0) {
          const row = node('div', '', 'nd-stat-grid');
          for (const [j, k] of stepNames.entries()) {
            const label = node('strong', k + ' · ' + q.values[j]);
            row.append(box(label, note(answers[j] === q.values[j] ? 'Matched' : 'You wrote ' + answers[j])));
          }
          explain.append(row);
        }
      }
      const style = field(
        'pipStyle',
        'Explain this as',
        styles.map((s, j) => [j, s]),
        home().style || 0,
        (v) => {
          home().style = +v;
          player.save();
          describe(v);
        },
      );
      describe(home().style || 0);
      const step = action('nextTrace', 'Next checkpoint', () => {
        if (i === 3) i = 0;
        replayCells.forEach((td, j) => {
          td.textContent = j <= i ? String(q.values[j]) + (j === r.at ? ' ← first' : '') : '';
        });
        step.textContent = i === 2 ? 'Replay from start' : 'Next checkpoint';
        i++;
      });
      step.click();
      body.replaceChildren(group(step, style), explain, ai.forCue(q.why));
      if (r.at < 0) {
        markDay();
        row().badges = (row().badges || 0) | 2;
      } else {
        row().mistake = [seed, r.at, answers[r.at]];
        row().faults = (row().faults || 0) | (1 << r.at);
        const reply = status('foundationReply');
        let turn = 0;
        const ask = action('answerFoundation', 'Check this step', () => {
          if (!guess.value.trim()) return;
          const ok = String(foundation.values[2]) === guess.value.trim();
          reply.textContent = ok
            ? 'Pip · That matches. Try the original step again.'
            : ++turn === 1
              ? 'Pip · What value does a hold before the next operation? ' + foundation.why
              : 'Pip · Trace a = ' +
                foundation.values[0] +
                ' and b = ' +
                foundation.values[1] +
                '. Now calculate result.';
          if (ok) {
            ask.disabled = true;
            cells[r.at].focus();
          }
        });
        body.append(
          box(
            node('strong', 'Pip · repair the foundation'),
            note(weekName(prereq) + ' · What does result hold here?'),
            codeBlock(foundation.code),
            guess,
            group(
              ask,
              action('reviewFoundation', 'Review this lesson', () => open('book', prereq)),
            ),
            reply,
          ),
        );
      }
      save();
    });
    const run = action('markRepair', 'Check syntax and examples', async () => {
      const text = code.value;
      if (!text.trim()) {
        log.textContent = 'Enter a transcription or your own code first.';
        return;
      }
      run.disabled = true;
      rubric.replaceChildren();
      score.textContent = '';
      const out = await execute(scoringProgram(w, seed, text), log);
      run.disabled = false;
      if (!out?.samples || code.value !== text || !run.isConnected) return;
      const [syntax, passes] = out.samples;
      const div = q.values.findIndex((n, i) => !cells[i].value.trim() || n !== +cells[i].value);
      const mark = [seed, div < 0 ? 3 : div, 0, 0, syntax, passes];
      const moderated = status('moderationResult');
      let tutor = null;
      const record = () => {
        score.textContent =
          'Practice · ' +
          marks(mark) +
          ' / 6. Reasoning ' +
          mark[2] +
          '/2 · structure ' +
          mark[3] +
          '/1 · syntax ' +
          syntax +
          '/1 · examples ' +
          2 * passes +
          '/2.';
        row().paper = [...mark];
        player.save();
        if (tutor !== null)
          moderated.textContent =
            'Tutor ' +
            tutor +
            '/6 · ' +
            (tutor === marks(mark)
              ? 'totals agree. Compare reasoning too.'
              : 'difference of ' + Math.abs(tutor - marks(mark)) + '. Discuss which criterion changed.');
      };
      rubric.append(
        node('strong', 'Self-mark the method · tutor moderation'),
        note(
          'One reasoning mark for the right operation, one for the correct order or boundary. Award structure for a clear sequence with a named result. Python checks syntax and three examples only.',
        ),
        codeBlock(q.body),
        group(
          range('logicMarks', 'Reasoning /2', 2, (v) => {
            mark[2] = +v;
            record();
          }),
          range('structureMarks', 'Structure /1', 1, (v) => {
            mark[3] = +v;
            record();
          }),
        ),
        field(
          'moderateScore',
          'Tutor total after discussion',
          [['', 'Awaiting tutor'], ...Array.from({ length: 7 }, (_, i) => [i, i + ' / 6'])],
          '',
          (v) => {
            tutor = v === '' ? null : +v;
            moderated.textContent = '';
            record();
          },
        ),
        moderated,
      );
      record();
    });
    function print(key) {
      const paper = node('article');
      paper.append(node('h1', 'Repair lab'), node('pre', rescuePaper(data, w, seed, key)));
      if (!printSheet(paper)) helper.textContent = 'Allow the print window to see the paper.';
    }
    const fresh = action('freshTrace', 'Another paper', () => {
      if (
        (code.value || cells.some((c) => c.value)) &&
        !confirm('Start a new version? This replaces the current draft for Week ' + w + '.')
      )
        return;
      const next = (seed + 47 * 13 + 1) % 10000000;
      row().draft = [next, '', '', '', ''];
      player.save();
      render(next);
    });
    const written = box(
      node('strong', 'Rewrite from the brief'),
      note(
        q.brief +
          ' Use supplied x and y, and assign result. You can transcribe a paper solution. Test inputs change.',
      ),
      code,
      group(run, action('stopRepair', 'Stop', stop)),
      log,
      score,
      rubric,
    );
    const hide = action('coverTrace', 'Cover the example', () => {
      trace.hidden = !trace.hidden;
      hide.textContent = trace.hidden ? 'Show example' : 'Cover the example';
    });
    const pair = node('div', '', 'rover-grid');
    trail.className = 'rover-stack';
    trail.append(table, group(solve, hide), result);
    pair.append(trace, trail);
    practice.replaceChildren(
      group(
        node('strong', 'Practice set ' + seed),
        fresh,
        action('studentRepairPaper', 'Print my paper', () => print(false)),
        action('tutorRepairPaper', 'Print tutor key', () => print(true)),
      ),
      helper,
      pair,
      body,
      written,
    );
  }
  plan();
  const draft = existing?.draft;
  render(draft?.[0] ?? newSeed(), draft);
  panel.append(
    boxTitle,
    note('Private practice only. Self-marks and tutor comparisons do not predict a grade.'),
    prior
      ? note('Last divergence · ' + stepNames[prior[1]] + '. ' + traceProblem(w, prior[0]).why)
      : note('Predict before you run. Use a new paper to vary the inputs.'),
    group(
      action('saveRepairs', 'My mistake notebook · .ipynb', notebook),
      action('repairPip', 'Ask Pip', () => open('mentor', w)),
    ),
    note(
      'Includes local drafts and mistake exercises. Check before sharing. ' +
        queue.length +
        ' recorded mistake categories.',
    ),
    practice,
    box(route),
  );
  return () => ai.clear();
}
