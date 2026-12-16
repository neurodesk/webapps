import { node, box, group, action, codeBlock, note, status } from './study-tools.js';
import { traceCard } from './study-bank.js';
import { corrections } from './recall.js';
import { writingPad } from './handwriting.js';
import { objectives } from './full-paper.js';

// Each checkpoint asks for a scalar at a named point in execution. The
// probes mirror those values in the curriculum test, including loop visits.
export function tracePath(w, v) {
  const n = v + 3,
    k = 2 + (v % 4),
    d = v % 3;
  const steps = [
    [
      [1, 'packs', n, 'packs'],
      [2, 'charge before adding the spare', n * k, 'packs*' + k],
    ],
    [
      [1, 'Digits in label', String(n).length, 'len(label)'],
      [2, 'Digits in tag', String(n).length + 1, 'len(tag)'],
    ],
    [
      [1, 'Outer x', n, 'x'],
      [3, 'Value returned by bump(' + k + ')', k * 2, 'bump(' + k + ')'],
    ],
    [
      [4, 'left after the first pass', n - k, n + '-' + k],
      [5, 'turns after the last pass', Math.ceil(n / k), 'turns'],
    ],
    [
      [2, 'copy[0]', n, 'copy[0]'],
      [4, 'log[0] after the edit', 0, 'log[0]'],
    ],
    [
      [5, 'total after row one', n, 'int(rows[0])'],
      [5, 'total after row two', n + k, 'total'],
    ],
    [
      [3, 'Count of B after the first visit', k, 'counts["B"]'],
      [3, 'Count of A after the next visit', n + k, 'counts["A"]'],
    ],
    [
      [2, 'a[0, 1]', n, 'a[0,1]'],
      [3, 'b[1]', k * k, 'b[1]'],
    ],
    [
      [2, 'First reading', n - 1, 't[0]'],
      [3, 'Number of selected readings', 2, 'len(hot)'],
    ],
    [
      [1, 'predicted', 20 * k, 'predicted'],
      [3, 'gap', n * k, 'gap'],
    ],
    [
      [3, 'dt', k, 'dt'],
      [4, 'Change in position', k * n, 'x[1]-x[0]'],
    ],
    [
      [4, 'a.x just after construction', n, 'Cart(' + n + ').x'],
      [6, 'b.x after the update', n + k, 'b.x'],
    ],
    [
      [1, 'Initial x', n * k, n + '*' + k],
      [4, 'x after processing the first draw', n * k - (d < 2 ? d : 0), 'x'],
    ],
    [
      [5, 'energy after the first cost', n - k, 'energy'],
      [4, 'Unaffordable cost that stops the trip', n + 1, 'cost'],
    ],
  ][w - 1];
  const q = traceCard(w, v);
  return {
    q,
    steps: [...steps, [q.steps.length, 'Printed output', +q.answer]].map(([line, label, value, probe]) => ({
      line,
      label,
      value,
      probe,
      why: q.steps[line - 1][1],
    })),
  };
}
export function traceLab(panel, { week: w, player, open }) {
  const content = box(),
    rec = (player.data['academy-' + w] ??= {});
  let v = 1 + Math.floor(Math.random() * 20);
  function round() {
    const { q, steps } = tracePath(w, v);
    const first = v % 3;
    const feedback = status('traceClue'),
      trail = group(),
      sheet = box(),
      completed = node('div', '', 'rover-stack');
    let index = 0,
      wrong = false;
    const mark = () => {
      wrong = true;
      rec.misread = true;
      player.save();
    };
    function repair() {
      const s = steps[index],
        value = node('input');
      value.id = 'traceNumber';
      value.setAttribute('aria-label', s.label);
      value.autocomplete = 'off';
      value.maxLength = 20;
      const result = status('traceComment');
      const check = () => {
        if (!value.value.trim() || !/^-?\d+$/.test(value.value.trim()) || Number(value.value) !== s.value) {
          mark();
          result.textContent = 'Try line ' + s.line + ' again. ' + s.why;
          return;
        }
        completed.append(note('✓ L' + s.line + ' · ' + s.label + ' = ' + s.value + ' · ' + s.why));
        if (++index < steps.length) {
          repair();
          return;
        }
        rec.guided = true;
        rec.misread = wrong;
        player.save();
        sheet.replaceChildren(
          node(
            'strong',
            wrong
              ? 'Trace repaired · try again with new values'
              : 'All three checkpoints right on the first try',
          ),
          note(corrections[w - 1]),
          group(
            action('nextTrace', 'New log', () => {
              v = (v % 20) + 1;
              round();
            }),
            action('traceToPaper', 'Try a paper', () => open('mock', w)),
          ),
        );
        sheet.querySelector('button').focus();
      };
      value.onkeydown = (e) => {
        if (e.key === 'Enter') check();
      };
      sheet.replaceChildren(
        node('strong', 'Step ' + (index + 1) + ' of 3 · Line ' + s.line + ' · ' + s.label),
        value,
        group(
          action('checkStep', 'Check step', check),
          action('showStep', 'Explain this step', () => {
            mark();
            result.textContent = s.why + ' The value is ' + s.value + '. Enter it to continue.';
          }),
        ),
        result,
      );
      value.focus({ preventScroll: true });
    }
    for (const [i, s] of steps.entries())
      trail.append(
        action(
          'findFault' + i,
          'L' + s.line + ' · ' + s.label + ' = ' + (s.value + (i === first ? 1 : 0)),
          () => {
            if (i !== first) {
              mark();
              feedback.textContent = (i > first ? 'Look earlier. ' : 'This checkpoint is correct. ') + s.why;
              return;
            }
            feedback.textContent = 'Found it. ' + s.why + ' Rebuild the trace from the start.';
            trail.hidden = true;
            sheet.hidden = false;
            repair();
          },
        ),
      );
    const { pad, strokes, draw } = writingPad('tracePad');
    sheet.hidden = true;
    content.replaceChildren(
      node('strong', 'Find the first mistake · ' + objectives[w - 1], 'rover-title'),
      note('A rover logged a wrong value. Follow the code, then select the first incorrect checkpoint.'),
      codeBlock(q.steps.map(([code], i) => String(i + 1).padStart(2) + '  ' + code).join('\n')),
      trail,
      feedback,
      note(
        'Write by hand or on paper. Type each value to check it. Ink clears on leaving or starting a new log.',
      ),
      pad,
      group(
        action('traceUndo', 'Undo stroke', () => {
          strokes.pop();
          draw();
        }),
        action('traceErase', 'Clear ink', () => {
          strokes.length = 0;
          draw();
        }),
      ),
      completed,
      sheet,
    );
  }
  panel.append(content);
  round();
}
