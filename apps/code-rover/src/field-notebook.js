import { node, action, status, box, group, disclose, codeBlock, note, printSheet } from './study-tools.js';
import {revisionPlanner} from './revision-planner.js';
import { topic } from './study-bank.js';
import { notebookQueue, drill } from './learning-data.js';
import { mockTopics } from './paper-partner.js';
import {logError} from './control-review.js';
import { revisionLevel, application, combineAttempts } from './field-revision.js';
import { reviewList } from './after-class.js';

const levels = ['Exam conditions', 'Plan first', 'Worked prompts'];
function fresh(w, history) {
  let seed = crypto.getRandomValues(new Uint16Array(1))[0];
  for (let k = 0; k < 150; k++) {
    const q = application(w, seed);
    if (!history.some((r) => application(w, r[1]).prompt === q.prompt)) break;
    seed = (seed + 1) % 65536;
  }
  return seed;
}
export function practiceBook(panel, { week: w, player, open }) {
  const data = player.data,
    key = 'lens-' + w;
  const area = box(),
    history = box(),
    result = status('adaptiveResult');
  const current = () => data[key]?.practice || [];
  function begin(solo) {
    const prev = current();
    if (!prev[0] || prev[0][2]) {
      const id = Math.max(Date.now(), (prev[0]?.[0] || 0) + 1);
      (data[key] ??= {}).practice = combineAttempts(prev, [
        [id, fresh(w, prev), 0, !solo && revisionLevel(data, w) === 2 ? 1 : 0, 0, 0],
      ]);
      player.save();
    }
    render();
    document.getElementById('adaptiveAnswer')?.focus();
  }
  const go = action('adaptiveBegin', 'New engineering problem', () => begin(false));
  const solo = action('independentBegin', 'Try without prompts', () => begin(true));
  const paper = box(),
    printKey = action('adaptiveKey', 'Print the matching answer key', () => {
      if (!printSheet(keySheet)) result.textContent = 'Allow pop-ups to print.';
    });
  let keySheet;
  printKey.disabled = true;
  panel.append(
    node('strong', 'My misconception notebook', 'rover-title'),
    note('Week ' + w + ' · ' + topic(w)),
    revisionPlanner(player,w,open),
    area,
    history,
    paper,
  );
  function render() {
    const list = current();
    const level = revisionLevel(data, w);
    const row = list[0];
    const choose = mockTopics(data, w, w);
    paper.replaceChildren(
      node('strong', 'My exam rehearsal'),
      note(choose.map((r) => 'W' + r.w + ' · ' + r.state).join(' / ')),
      group(
        action('rehearseTransfer', 'Print a new practice paper', () => {
          const doc = box(
            node('strong', 'ENGG1001 · Engineering applications'),
            note('Practice only. Write each prediction and show your working.'),
          );
          keySheet = box(node('strong', 'Engineering applications · marking guide'));
          for (const { w: week } of choose) {
            const q = application(week, fresh(week, data['lens-' + week]?.practice || []));
            keySheet.append(
              node('strong', 'Week ' + week + ' · ' + q.name),
              codeBlock(q.expression + ' = ' + q.answer),
              note(q.why),
            );
            doc.append(
              node('strong', 'Week ' + week + ' · ' + q.name),
              codeBlock(q.prompt),
              codeBlock('\n\n\n'),
            );
          }
          printKey.disabled = false;
          if (!printSheet(doc)) result.textContent = 'Allow pop-ups to print.';
        }),
        printKey,
        action('adaptiveMock', 'Start or resume a timed mock', () => open('mock', w)),
        action('adaptivePaper', 'Write a solution', () => open('written', w)),
      ),
    );
    history.replaceChildren(node('strong', 'Patterns to revisit'));
    let count = 0;
    for (const issue of notebookQueue(data)
      .filter((x) => !x.retried && x.week <= w)
      .slice(0, 5)) {
      const q = drill(issue.index, issue.week, issue.count + issue.week);
      history.append(
        disclose(
          'W' + issue.week + ' · ' + issue.label + ' · ' + issue.count + ' recorded',
          codeBlock(q.code),
          note(q.why),
          action('', 'Practise this idea', () => open('proof', issue.week)),
        ),
      );
      count++;
    }
    for (const r of reviewList(data)
      .filter((v) => v.w <= w && v.items.some((x) => !x[1]))
      .slice(0, 3)) {
      history.append(action('', 'Week ' + r.w + ' · repair a classroom mistake', () => open('after', r.w)));
      count++;
    }
    for (const [, seed, state, help, repaired, first] of list) {
      if (state !== 1) continue;
      const q = application(w, seed);
      history.append(
        disclose(
          q.name + ' · ' + (repaired ? 'corrected' : 'retry needed'),
          codeBlock(q.prompt),
          note('First answer ' + first + ' · ' + q.why),
          note('Support used · ' + levels[help]),
          action('', current()[0]?.[2] ? 'Try the topic on new data' : 'Continue the current problem', () => begin(false)),
        ),
      );
      count++;
    }
    if (!count) history.append(note('No outstanding mistakes here. Try a new application.'));
    const independent = list.filter((r) => r[2] === 2 && !r[3]).length;
    area.replaceChildren(
      node('strong', 'Suggested support · ' + levels[level]),
      note(
        independent +
          ' first answers correct without hints in the last ' +
          list.filter((r) => r[2]).length +
          ' attempts. Two unaided passes remove planning prompts. A miss brings support back.',
      ),
      result,
    );
    result.textContent = '';
    const options = () => group(go, ...(level === 2 ? [solo] : []));
    if (!row) {
      area.append(options());
      return;
    }
    const [id, seed, first, help, repaired] = row;
    const q = application(w, seed);
    area.prepend(node('strong', q.name), codeBlock(q.prompt));
    function update(change) {
      const latest = current()[0];
      if (!latest || latest[0] !== id || latest[2] !== first || latest[4] !== repaired) {
        render();
        result.textContent = 'Updated in another tab. Check the current question.';
        return;
      }
      change(latest);
      player.save();
      render();
    }
    if (first === 2 || repaired) {
      area.append(
        note(
          (repaired ? 'Corrected after retry' : 'Correct on the first attempt') +
            ' · ' +
            (help ? 'with help' : 'unaided'),
        ),
        codeBlock(q.expression + ' = ' + q.answer),
        note(q.why),
        options(),
      );
      return;
    }
    if (level === 1 || help)
      area.append(note('Write down the known values, the required unit and the order of operations.'));
    if (help) area.append(note(q.hint));
    if (help === 2 || first === 1) area.append(note(q.why));
    if (help === 2) {
      const example = application(w, (seed + 13) % 65536);
      area.append(
        note('Worked example on other data'),
        codeBlock(example.prompt),
        codeBlock(example.expression + ' = ' + example.answer),
      );
    }
    if (first === 1) area.append(note('Your first answer was ' + row[5] + '. Work through this step again.'));
    const input = node('input');
    input.type = 'number';
    input.step = '1';
    input.id = 'adaptiveAnswer';
    input.setAttribute('aria-label', 'Predicted whole number');
    const submit = action('adaptiveCheck', first ? 'Check retry' : 'Record first answer', () => {
      if (
        !input.value ||
        !Number.isSafeInteger(input.valueAsNumber) ||
        Math.abs(input.valueAsNumber) > 1000000
      ) {
        result.textContent = 'Enter a whole number between −1000000 and 1000000.';
        return;
      }
      const value = input.valueAsNumber;
      update((r) => {
        if (!first) {
          r[2] = value === q.answer ? 2 : 1;
          r[5] = value;
          if(r[2]===1)logError(player,w,[3,w-1,seed,value]);
        } else if (value === q.answer) r[4] = 1;
      });
      if (value !== q.answer) result.textContent = 'Check the highlighted rule and retry.';
    });
    input.onkeydown = (e) => {
      if (e.key === 'Enter') submit.click();
    };
    area.append(group(input, submit));
    if (help < 2)
      area.append(
        action(
          'adaptiveHint',
          help ? 'Explain the rule' : level === 2 ? 'Show the suggested first step' : 'Ask for a hint',
          () =>
            update((r) => {
              r[3] = Math.max(r[3], help + 1);
            }),
        ),
      );
    if (first === 1) area.append(options());
  }
  render();
}
