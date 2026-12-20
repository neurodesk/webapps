import {recallClinic} from './exam-focus.js';
import { firstRecall, pendingWindow, retentionCard } from './retention.js';
import { today, topic } from './study-bank.js';
import { group, action, node, disclose, note, box, status, codeBlock } from './study-tools.js';

const date = (n) =>
  new Date(n * 86400000).toLocaleDateString('en-AU', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
export function retentionPanel(player, open) {
  const list = [];
  // The week picker limits new practice. Previously scheduled checks remain due across the semester.
  for (let w = 1; w <= 14; w++)
    for (const r of player.data['lens-' + w]?.follow || []) list.push({ r, w, due: pendingWindow(r) });
  const total = list.filter((x) => x.due).length;
  const panel = disclose(
    '7- and 28-day checks · ' + total + ' due',
    note(
      'Each fully marked handwritten topic schedules two fresh traces. You can also schedule a topic in Trace practice. One first answer per window. Days 7–27 and day 28 onwards use the local calendar. Unobserved checks remain blank.',
    ),
  );
  const clinic=recallClinic(player,open);
  panel.open = !!total;
  panel.id = 'retention';
  for (const { r, w, due } of list.sort((a, b) => b.due - a.due || b.r[0] - a.r[0])) {
    const when = note('');
    const describe = (row) => {
      when.textContent = [7, 28]
        .map((gap, i) => {
          const mark = row[i + 2];
          return (
            gap +
            ' days · ' +
            (mark
              ? (mark > 0 ? 'correct' : 'missed') + ' on ' + date(Math.abs(mark))
              : gap === 7 && today() >= row[0] + 28
                ? 'window passed'
                : date(row[0] + gap))
          );
        })
        .join(' / ');
    };
    describe(r);
    const tile = box(node('strong', 'Week ' + w + ' · ' + topic(w) + ' · ' + date(r[0])), when);
    if (due) {
      const q = retentionCard(w, r, due);
      const input = node('input'),
        out = status('');
      input.setAttribute('aria-label', 'Week ' + w + ' · predict the printed integer');
      input.inputMode = 'numeric';
      const check = action('', 'Save first answer', () => {
        if (!/^-?\d{1,9}$/.test(input.value.trim())) {
          out.textContent = 'Enter one whole number.';
          return;
        }
        const marked = firstRecall(player.data, w, r[0], r[1], due, Number(input.value));
        if (!marked) {
          out.textContent = 'The window changed. Reopen your calendar.';
          return;
        }
        player.save();
        clinic.update();
        input.disabled = check.disabled = true;
        const current = player.data['lens-' + w].follow.find((a) => a[0] === r[0]);
        if (current) describe(current);
        const left = panel.querySelectorAll('input:enabled').length;
        panel.querySelector('summary').textContent = '7- and 28-day checks · ' + left + ' due';
        out.textContent =
          (marked.hit ? 'Correct. ' : 'Expected ' + q.answer + '. ') + q.steps.map((s) => s[1]).join(' ');
        if (!marked.hit) tile.append(action('', 'Practise this rule', () => open('practice', w)));
      });
      tile.append(codeBlock(q.code), group(input, check), out);
    }
    panel.append(tile);
  }
  panel.append(clinic.panel);
  return panel;
}
