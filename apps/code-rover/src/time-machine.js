import { node, group, box, status, note, action, codeBlock } from './study-tools.js';
import { notebookCell, award } from './practice-studio.js';
import { traceCard } from './study-bank.js';

export function timelineExample(w) {
  const code = traceCard(w, 4).code;
  if (![5, 8, 9, 12].includes(w)) return code;
  return 'reading = 7\n' + code.replace(/\b7\b/, 'reading');
}
function options(step) {
  if (step?.event !== 'line') return [];
  return [true, false].flatMap((local) =>
    (local ? step.local : step.names)
      .filter(([, value]) => /^(-?\d|['"]|True$|False$|None$)/.test(value))
      .map(
        ([name, v]) =>
          new Option((local ? 'Local ' : 'Cell ') + name + ' = ' + v, JSON.stringify({ local, name })),
      ),
  );
}
function frame(title, steps, i, lines) {
  const f = steps[Math.min(i, steps.length - 1)];
  if (!f) return box(node('strong', title), note('Change a value to make another timeline.'));
  const names = [...f.local.map(([s, v]) => ['local ' + s, v]), ...f.names];
  return box(
    node('strong', title + ' · ' + (i >= steps.length ? 'ended' : f.event + ' / line ' + f.line)),
    codeBlock(lines[f.line - 1] || ''),
    codeBlock(names.map(([s, v]) => s + ' = ' + v).join('\n')),
    note('Printed so far'),
    codeBlock(f.output || '—'),
  );
}
export function machine(panel, ctx) {
  const { week: w, player, execute, stop } = ctx;
  const row = (player.data['time-' + w] ??= {});
  const output = codeBlock(''),
    feedback = status('timeFeedback'),
    tools = node('div', '', 'rover-stack'),
    side = node('div', '', 'rover-routes');
  const editor = notebookCell('timeCode', 'Python to trace', row.code ?? timelineExample(w), (v) => {
    row.code = v;
    player.save();
    tools.hidden = true;
    side.replaceChildren();
    feedback.textContent = 'Run again to trace your edit.';
  });
  const guess = notebookCell('timeGuess', 'Predicted printed output', '', undefined, 1);
  guess.placeholder = 'What will it print?';
  const slider = node('input'),
    label = node('strong'),
    select = node('select'),
    value = node('input');
  slider.type = 'range';
  slider.id = 'timeSeek';
  slider.min = '0';
  slider.setAttribute('aria-label', 'Execution step');
  select.id = 'timeName';
  select.setAttribute('aria-label', 'Variable to change');
  value.id = 'timeValue';
  value.setAttribute('aria-label', 'Replacement value');
  value.placeholder = 'e.g. 12 or "Mars"';
  let steps = [],
    other = [],
    lines,
    at = 0;
  const compare = action('timeFork', 'Run with change', async () => {
    let v;
    try {
      v = JSON.parse(value.value);
    } catch {
      v = undefined;
    }
    if (!(v === null || ['boolean', 'string'].includes(typeof v) || Number.isFinite(v))) {
      feedback.textContent = 'Use a number, true, false, null or text in double quotes.';
      return;
    }
    const i = at,
      code = editor.value;
    const r = await execute(code, output, null, {
      memory: true,
      index: i,
      line: steps[i].line,
      ...JSON.parse(select.value),
      value: v,
    });
    if (!r || code !== editor.value) return;
    if (r.changed !== i) {
      feedback.textContent = 'No change at that step. Select a line where the variable exists.';
      return;
    }
    other = r.events;
    feedback.textContent =
      'Branched at step ' +
      (i + 1) +
      ' · ' +
      (r.error
        ? 'New run stopped with an error.'
        : r.clipped
        ? 'New run reached the step limit.'
        : steps.at(-1).output === other.at(-1).output
        ? 'Same final printout. Which names differ?'
        : 'Different final printouts.') +
      award(ctx, row);
    show(i);
  });
  function show(index) {
    const n = Math.max(steps.length, other.length);
    at = Math.min(n - 1, Math.max(0, index));
    slider.max = n - 1;
    slider.value = at;
    label.textContent = 'Step ' + (at + 1) + ' / ' + n;
    select.replaceChildren(...options(steps[at]));
    compare.disabled = !select.length;
    if (!select.length) select.add(new Option('Step to a line with a scalar', ''));
    side.replaceChildren(frame('Original', steps, at, lines), frame('Changed', other, at, lines));
  }
  slider.oninput = () => show(+slider.value);
  tools.append(
    group(
      label,
      slider,
      action('timeBack', 'Rewind one', () => show(at - 1)),
      action('timeForward', 'Next', () => show(at + 1)),
      action('timeEnd', 'Jump to end', () => show(Infinity)),
    ),
    side,
    group(select, value, compare),
    note(
      'Each step shows state before the highlighted line executes. Branches start from the original and run Python again. Compare by event number. Random results can also change.',
    ),
  );
  tools.hidden = true;
  panel.append(
    node('strong', 'Programming Time Machine', 'rover-title'),
    note('Predict the output. Rewind to a line with a number, string or Boolean and change its value.'),
    editor,
    guess,
    group(
      action('runToday', 'Record original', async () => {
        const code = editor.value;
        const r = await execute(code, output, null, { memory: true });
        if (!r || editor.value !== code) return;
        steps = r.events || [];
        other = [];
        lines = code.split('\n');
        tools.hidden = !steps.length;
        if (!steps.length) {
          feedback.textContent = 'Add an executable line.';
          return;
        }
        feedback.textContent =
          r.error || r.clipped
            ? 'Step through the partial run.'
            : !guess.value.trim()
            ? 'Trace the original.'
            : guess.value.trim() === steps.at(-1).output.trim()
            ? 'Your prediction matches.'
            : 'Jump to the end and compare your prediction.';
        show(
          Math.max(
            0,
            steps.findIndex((s) => options(s).length),
          ),
        );
      }),
      action('timeStop', 'Stop Python', stop),
    ),
    output,
    feedback,
    tools,
  );
}
