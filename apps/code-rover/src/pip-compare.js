import { action, box, codeBlock, disclose, group, node, note, status } from './study-tools.js';
import { checkpoints, comparison, comparisonProgram, repairExample } from './pip-checkpoints.js';
import { readinessRows } from './recall.js';

// A checkpoint describes a value, not a claim about the source line responsible.
export function pipComparison(w, player, execute, replay, abort) {
  const detail = node('div'),
    line = status('pipCompared');
  const cancel = action('stopComparison', 'Stop comparing', abort);
  cancel.hidden = true;
  const start = action('pipCompare', 'Find the first difference', async () => {
    const rows = checkpoints(w, document.getElementById('stdin').value);
    start.disabled = true;
    cancel.hidden = false;
    line.textContent = 'Checking sample values on this device…';
    detail.replaceChildren();
    const result = await execute((code) => comparisonProgram(code, rows));
    if (!start.isConnected) return;
    start.disabled = false;
    cancel.hidden = true;
    const values = comparison(rows, result?.samples);
    if (!values) {
      line.textContent =
        result?.error || 'No comparison available. Check your code or try again when Python is idle.';
      return;
    }
    const i = values.findIndex((r) => !r.correct);
    const failed = values[i];
    line.textContent = failed
      ? 'First different result · ' + (i + 1) + ' of ' + values.length + ' checkpoints.'
      : 'All sampled values agree. Check the full mission requirements too.';
    if (failed) {
      detail.append(
        codeBlock(failed.expr),
        node(
          'strong',
          'Your value · ' + (failed.value ?? 'no number returned') + ' / expected · ' + failed.expected,
        ),
        action('traceDifference', 'Trace this example', () => replay(failed.expr)),
        note(
          'The last line of this local replay tests the selected expression. If the cell needs more than 200 events, shorten it first.',
        ),
      );
    }
    detail.append(
      disclose(
        'Compare the steps',
        note('For yes or no questions, 1 means true and 0 means false.'),
        ...values.map((r, j) =>
          box(
            node(
              'strong',
              j + 1 + (r.correct ? ' · agrees' : j === i ? ' · first difference' : ' · differs'),
            ),
            codeBlock(r.expr),
            note('Observed ' + (r.value ?? 'unavailable') + ' · expected ' + r.expected),
          ),
        ),
      ),
    );
    if (failed) detail.append(corrective(w, player));
  });
  return box(
    group(start, cancel),
    note(
      'Rerun the draft with small tests in a private Python session. Compares observable results in order. No entry or points.',
    ),
    line,
    detail,
  );
}
function corrective(w, player) {
  const section = box();
  const evidence = readinessRows(player.data)[w - 1];
  let help = evidence.hit && evidence.days >= 2 ? 0 : evidence.hit ? 1 : 2;
  let seed = crypto.getRandomValues(new Uint16Array(1))[0] % 20;
  function next() {
    const q = repairExample(w, seed++),
      input = node('input'),
      feedback = status('repairFeedback');
    input.id = 'repairPrediction';
    input.inputMode = 'numeric';
    input.setAttribute('aria-label', 'Predict the new result');
    const hint = node('div');
    const clue = () => {
      hint.textContent = q.cue;
    };
    const ask = action('repairHint', 'Show a cue', () => {
      clue();
      help = 2;
      ask.disabled = true;
    });
    if (help === 2) {
      clue();
      ask.disabled = true;
    } else if (help === 1) hint.textContent = 'List the values just before the print statement.';
    const check = action('checkRepair', 'Check my prediction', () => {
      if (!/^-?\d{1,9}$/.test(input.value.trim())) {
        feedback.textContent = 'Enter a whole number.';
        return;
      }
      const hit = Number(input.value) === Number(q.answer);
      help = hit ? Math.max(0, help - 1) : 2;
      check.disabled = input.disabled = ask.disabled = true;
      feedback.textContent = (hit ? 'Correct. ' : 'Expected ' + q.answer + '. ') + q.why;
      section.append(
        action(
          'nextRepair',
          hit ? (help ? 'Try another with fewer cues' : 'Try another on your own') : 'Practise with a cue',
          next,
        ),
      );
    });
    section.replaceChildren(
      node('strong', 'Pip · practise this week’s idea'),
      note('Guided practice. Correct predictions fade the cues. A miss restores them.'),
      codeBlock(q.code),
      hint,
      input,
      group(ask, check),
      feedback,
    );
  }
  next();
  return section;
}
