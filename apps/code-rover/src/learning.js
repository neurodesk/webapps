import { node, action, group, note, codeBlock, field, status, box, disclose } from './study-tools.js';
import { traceCard, topic, writing } from './study-bank.js';
import { arrangement, drill, notebookQueue, writtenExample } from './learning-data.js';
import { photoPractice } from './photo.js';
import { createEditor } from './editor.js';

export function challenge(id, question, goal, win) {
  const input = node('input');
  input.id = id;
  input.maxLength = 32;
  input.setAttribute('aria-label', goal);
  const result = status(id + 'Result');
  const button = action(id + 'Check', 'Check prediction', () => {
    if (!input.value.trim()) {
      result.textContent = 'Enter your prediction first.';
      input.focus();
      return;
    }
    const right = question.exact
      ? input.value.trim() === question.answer
      : Number(input.value) === Number(question.answer);
    if (!right && question.exact && Number(input.value) === Number(question.answer)) {
      result.textContent = 'The value matches. Check how Python prints the type, including the decimal point.';
      return;
    }
    result.textContent = right
      ? 'Correct · ' + (question.why || 'Signal received.')
      : (question.why || question.steps?.[0][1] || 'Trace each line in order.') + ' Try again.';
    if (right) win(result);
  });
  input.onkeydown = (event) => {
    if (event.key === 'Enter') button.click();
  };
  return box(node('strong', goal), codeBlock(question.code), input, button, result);
}
function range(id, label, min, max, start, update) {
  const input = node('input'),
    title = node('label');
  input.type = 'range';
  input.min = min;
  input.max = max;
  input.value = start;
  title.htmlFor = input.id = id;
  const set = () => {
    title.textContent = label + ' · ' + input.value;
  };
  input.oninput = () => {
    set();
    update();
  };
  set();
  return box(title, input);
}
function first(panel, { execute, react, open, player }) {
  const step = box(),
    msg = status('firstStep'),
    w = (player.data['bridge-1'] ??= {});
  let distance = 8;
  function show() {
    const q = {
      code: 'distance = ' + distance + '\nseconds = 2\nprint(distance / seconds)',
      answer: String(distance / 2),
      why: 'Divide the metres by two seconds.',
    };
    const card = challenge('firstGuess', q, 'What speed in metres per second will Pip print?', (res) => {
      if (step.querySelector('button#runVoyage')) return;
      const run = action('runVoyage', 'Run the three lines', async () => {
        const out = await execute(q.code, msg);
        if (!out || Number(out.text) !== distance / 2) return;
        w.practised = true;
        player.save();
        react('win', 'That is my speed. You predicted what Python would do.');
        step.replaceChildren(
          node('p', 'Python printed ' + out.text.trim() + ' metres per second. Try one change or start Week 1.'),
          group(
            action('', 'Change the distance', show),
            action('firstMission', 'Try the first mission', () => open('mission', 1)),
          ),
        );
      });
      res.append(run);
      run.focus();
    });
    step.replaceChildren(
      range('distanceControl', 'Set the distance (metres)', 2, 20, distance, () => {
        distance = +document.getElementById('distanceControl').value;
        card.querySelector('pre').textContent = q.code =
          'distance = ' + distance + '\nseconds = 2\nprint(distance / seconds)';
        q.answer = String(distance / 2);
        card.querySelector('input').value = '';
        card.querySelector('[role=status]').replaceChildren();
      }),
      card,
    );
  }
  panel.append(
    node('strong', 'Your first Python run · one step at a time'),
    node('p', 'Pip drives for two seconds. We want metres per second.'),
    codeBlock('distance = 8\nseconds = 2\nprint(distance / seconds)'),
    step,
    msg,
  );
  const lines = [
    'distance and seconds name two values. A name lets Python use a value again.',
    'The = sign stores the value on its right under the name on the left. 8 and 2 are numbers. Spaces make this easier to read.',
    'A new line starts the next instruction. Python reads these lines from top to bottom.',
    'The / sign divides. Parentheses ( ) group the input for print, which shows the answer.',
  ];
  let i = 0;
  const next = action('firstNext', 'Meet each symbol', () => {
    if (i === lines.length) return show();
    step.insertBefore(node('p', lines[i++]), next);
    next.textContent = i === lines.length ? 'Make a prediction' : 'Next symbol';
  });
  step.append(next);
}
function memory(panel, { execute, react }) {
  let kind = 'list',
    copy = false,
    pos = 0,
    current;
  const names = box(),
    program = codeBlock(''),
    message = status('memoryResult'),
    controls = box();
  const value = (id) => Number(document.getElementById(id).value);
  function draw() {
    current = arrangement(kind, value('memoryA'), value('memoryB'), copy, pos);
    names.replaceChildren(
      box(node('strong', 'a → box 1'), codeBlock(current.left)),
      box(node('strong', 'b → box ' + (current.bound ? '1' : '2')), codeBlock(current.right)),
      note(
        kind === 'number'
          ? 'Changing the name b leaves a bound to its earlier value.'
          : current.bound
          ? 'Both names see one object. A write through either name changes both views.'
          : 'Each name has a separate object.',
      ),
    );
    program.textContent = current.code;
    message.textContent = '';
  }
  function tools() {
    controls.replaceChildren(
      field(
        'memoryType',
        'Python value',
        [
          ['number', 'Integer'],
          ['list', 'List'],
          ['array', 'NumPy array'],
          ['object', 'Object with a charge attribute'],
        ],
        kind,
        (v) => {
          kind = v;
          tools();
        },
      ),
    );
    if (kind !== 'number')
      controls.append(
        field(
          'memoryLink',
          'Bind b to',
          [
            [0, 'The same object'],
            [1, 'A fresh copy'],
          ],
          +copy,
          (v) => {
            copy = Boolean(+v);
            draw();
          },
        ),
      );
    if (['list', 'array'].includes(kind))
      controls.append(
        field(
          'memoryIndex',
          'Change item',
          [
            [0, 'Index 0'],
            [1, 'Index 1'],
            [2, 'Index 2'],
          ],
          pos,
          (v) => {
            pos = +v;
            draw();
          },
        ),
      );
    controls.append(
      group(
        range('memoryA', 'Starting value', 0, 20, 8, draw),
        range('memoryB', 'Write through b', 0, 20, 4, draw),
      ),
    );
    draw();
  }
  panel.append(
    node('strong', 'Memory bench'),
    note('Move a slider to change the instruction. Box numbers illustrate references, not memory addresses.'),
    controls,
    names,
    program,
    action('runVoyage', 'Verify with Python', async () => {
      const model = current,
        out = await execute(model.code, message);
      if (!out || current !== model) return;
      const right = out.text.trim() === model.values.join(' ');
      message.textContent =
        'Python printed ' + out.text.trim() + (right ? ' · matches both boxes.' : ' · compare each value.');
      react(
        right ? 'win' : 'think',
        right ? 'Both readouts match. Now try a different binding.' : 'Trace the final assignment.',
      );
    }),
    message,
  );
  tools();
}
function mistakes(panel, w, { player, open, react }) {
  const queue = notebookQueue(player.data),
    task = box();
  panel.append(
    node('strong', 'My retry notebook'),
    note(
      'Sorted from your mission and Bug Hunt attempts on this device. Only categories and counts are added. Each retry is a fresh example.',
    ),
    task,
  );
  if (!queue.length) {
    task.append(note('No errors recorded yet. Try a Week ' + w + ' warm-up.'));
    queue.push({ week: w, index: 9, count: 0, label: 'Warm-up' });
  }
  function practice(item) {
    const { week, index, label, count } = item,
      row = (player.data['log-' + week] ??= {});
    const q = drill(index, week, (count + (row.tries || 0)) % 20);
    task.replaceChildren(
      node('strong', 'Week ' + week + ' · ' + label + ' · ' + count + ' observations'),
      challenge('retryAnswer', q, 'Predict the output', (result) => {
        // A retry covers only the occurrences seen when this drill was chosen.
        row['retry' + index] = count;
        row.tries = Math.min(1e7, (row.tries || 0) + 1);
        player.save();
        react('win', 'That trace worked. Now go back to your own code.');
        result.append(
          group(
            action('nextDrill', 'Next retry', () => open('mistakes', week)),
            action('', 'Return to Week ' + week, () => open('mission', week)),
          ),
        );
      }),
    );
  }
  practice(queue[0]);
  panel.append(
    disclose(
      'All topics · ' + queue.length,
      ...queue.map((item) =>
        action(
          '',
          (item.retried ? '✓ Retried · ' : '') + 'Week ' + item.week + ' · ' + item.label + ' × ' + item.count,
          () => practice(item),
        ),
      ),
    ),
  );
}
function paper(panel, w, ctx) {
  const { execute, player, react } = ctx;
  const row = (player.data['bridge-' + w] ??= {}),
    work = box(),
    lev = field(
      'paperLevel',
      'Writing stage',
      [
        [1, '1 · Guided editor'],
        [2, '2 · Plain text, one test'],
        [3, '3 · Paper, no execution'],
      ],
      1,
      (s) => load(+s),
    );
  panel.append(lev, work);
  let editor;
  function load(stage) {
    editor?.destroy();
    editor = null;
    const task = writing(w, stage),
      example = writtenExample(w, stage),
      result = status('bridgeResult'),
      host = node('div'),
      mark = box();
    const prop = ['', 'code', 'notes', 'labCode'][stage],
      initial = row[prop] ?? '';
    const save = (code) => {
      row[prop] = code;
      player.save();
    };
    let cell,
      used = false;
    async function check() {
      if (used || stage === 3) return;
      const text = cell();
      if (!text.trim()) {
        result.textContent = 'Write a function first.';
        return;
      }
      const out = await execute(text, result, example.check);
      if (!out || !result.isConnected) return;
      if (stage === 2) {
        used = true;
        run.disabled = true;
      }
      result.textContent = out.checks[0]
        ? 'This example passes. Try reasoning about a boundary case.'
        : 'Example failed · ' + example.call + ' should give ' + JSON.stringify(example.expected) + '.';
      react(
        out.checks[0] ? 'win' : 'think',
        out.checks[0] ? 'Test passed. Can you write it with fewer cues?' : 'Check the return value.',
      );
    }
    const run = action('runVoyage', stage === 1 ? 'Test example' : 'Use my one test', check);
    work.replaceChildren(node('strong', topic(w) + ' · ' + stage + ' / 3'), node('p', task.prompt), host);
    if (stage === 1) {
      editor = createEditor(host, check, save);
      editor.open(initial);
      cell = () => editor.read();
      work.append(
        action('completeHeader', 'Complete the first line', () => {
          const prefix = task.code.split('\n')[0];
          const text = cell();
          if (!text || prefix.startsWith(text.trim())) editor.reset(prefix + '\n    ');
          else result.textContent = 'Type the beginning of the definition or start with a blank cell.';
        }),
        disclose('Hint', note(task.marks[1])),
      );
    } else {
      const area = node('textarea', '', 'rover-notes');
      area.rows = 7;
      area.value = initial;
      area.spellcheck = false;
      area.autocomplete = 'off';
      area.autocapitalize = 'off';
      area.setAttribute('autocorrect', 'off');
      area.setAttribute('aria-label', 'Plain written answer');
      area.oninput = () => save(area.value);
      host.append(area);
      cell = () => area.value;
      if (stage === 3)
        host.prepend(note('Write on paper or type without running. Compare when you have finished.'));
    }
    if (stage !== 3) work.append(run);
    work.append(
      result,
      action('markBridge', 'Compare with practice guide', () => {
        mark.replaceChildren(
          note('Unofficial guide · give a point per item. Sound logic can earn credit even with syntax mistakes.'),
          ...task.marks.map((s) => note('□ ' + s)),
          codeBlock(task.code),
        );
        if (stage < 3)
          mark.append(
            action('bridgeNext', 'Remove more support', () => {
              lev.querySelector('select').value = String(stage + 1);
              load(stage + 1);
            }),
          );
        else mark.append(action('', 'Practise from a photo', () => ctx.open('photo', w)));
      }),
      mark,
    );
  }
  load(1);
  return () => editor?.destroy();
}
function catchup(panel, w, { player, open, execute, react }) {
  const record = (player.data['log-' + w] ??= {}),
    target = notebookQueue(player.data).find((t) => t.week === w && !t.retried);
  const clock = node('strong', '15 min · start when ready'),
    stage = box(),
    version = 1 + ((record.review || 0) % 20);
  const card = traceCard(w, version);
  let timer;
  const times = [0, 3, 6, 12],
    names = ['Trace an example', 'Predict a variation', 'Test your reasoning', 'Explain and recall'];
  const nav = group(...names.map((s, i) => action('', times[i] + ' min · ' + s, () => go(i))));
  function go(i) {
    if (i === 0)
      stage.replaceChildren(
        node('strong', topic(w) + ' · study the state after each line'),
        ...card.steps.map(([line, why]) => box(codeBlock(line), note(why))),
      );
    if (i === 1)
      stage.replaceChildren(
        challenge('catchGuess', drill(target?.index ?? 9, w, version), 'Predict the output', (res) =>
          res.append(action('', 'Try Python', () => go(2))),
        ),
      );
    if (i === 2) {
      const question = traceCard(w, (version % 20) + 1),
        text = node('textarea', '', 'rover-notes'),
        msg = status('catchResult');
      text.setAttribute('aria-label', 'Catch-up Python');
      text.rows = 7;
      text.value = question.code;
      stage.replaceChildren(
        note('Change one value and predict the difference before running.'),
        text,
        action('runVoyage', 'Run my change', async () => {
          const out = await execute(text.value, msg);
          if (out) msg.textContent = 'Python printed ' + out.text.trim() + '. Explain the difference aloud.';
        }),
        msg,
      );
    }
    if (i === 3)
      stage.replaceChildren(
        note('Explain the rule to a partner without looking. Try one last trace.'),
        challenge('exitGuess', traceCard(w, ((version + 1) % 20) + 1), 'Predict the final value', (res) => {
          if (!res.querySelector('button')) {
            record.review = Math.min(1e7, (record.review || 0) + 1);
            player.save();
            react('win', 'Catch-up complete. Review again on another day.');
            res.append(action('', 'Try the full mission', () => open('mission', w)));
          }
        }),
      );
    if (i < 3) stage.append(action('catchNext', 'Next · ' + names[i + 1], () => go(i + 1)));
  }
  panel.append(
    clock,
    note(
      'Week ' +
        w +
        ' · ' +
        (target
          ? 'Focus on ' + target.label + ' from your recent attempts.'
          : 'A guided walk through ' + topic(w) + '.') +
        ' The timer is a guide. You control each step.',
    ),
    action('startCatchup', 'Start 15 minutes', (event) => {
      const end = Date.now() + 900000;
      event.currentTarget.hidden = true;
      const tick = () => {
        const n = Math.max(0, Math.ceil((end - Date.now()) / 1000));
        clock.textContent = n
          ? Math.floor(n / 60) +
            'm ' +
            (n % 60) +
            's left · ' +
            names[times.findLastIndex((t) => t * 60 <= 900 - n)]
          : 'Time to recap · finish at your own pace';
        if (!n) clearInterval(timer);
      };
      timer = setInterval(tick, 1000);
      tick();
    }),
    nav,
    stage,
  );
  go(0);
  return () => clearInterval(timer);
}
export function learning(mode, panel, w, ctx) {
  if (mode === 'begin') return first(panel, ctx);
  if (mode === 'memory') return memory(panel, ctx);
  if (mode === 'mistakes') return mistakes(panel, w, ctx);
  if (mode === 'paper') return paper(panel, w, ctx);
  if (mode === 'photo') return photoPractice(panel, w, 3);
  return catchup(panel, w, ctx);
}
