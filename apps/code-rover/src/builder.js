import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { sample, validateLesson, formula, customMission } from './lesson.js';

const $ = id => document.getElementById(id);
export function builder({ view, select, busy, notebook }) {
  let prepared, trial, version = 0;
  const controls = {};
  const message = $('builderResult');
  function reveal(open) {
    $('buildForm').hidden = !open;
    $('showEditor').setAttribute('aria-expanded', String(open));
    $('showEditor').textContent = open ? 'Hide editor and answers' : 'Show private editor and answers';
    if (!open) {
      trial?.abort();
      message.textContent = prepared ? 'Mission prepared. Ready to preview or use in class.' : '';
    }
  }
  $('showEditor').onclick = () => reveal($('buildForm').hidden);
  $('builder').ontoggle = () => { if (!$('builder').open) reveal(false); };
  function field(group, name, label, limit, number = false) {
    const row = document.createElement('div');
    row.className = 'nd-field';
    const text = document.createElement('label');
    const input = document.createElement(limit > 150 ? 'textarea' : 'input');
    if (limit > 150) {
      input.rows = 3;
      input.addEventListener('change', () => { input.value = input.value.replace(/[\r\n]+/g, ' '); });
    }
    text.htmlFor = input.id = 'task-' + name;
    text.textContent = label;
    input.required = true;
    if (number) {
      input.type = 'number';
      input.step = 'any';
    } else input.maxLength = limit;
    controls[name] = input;
    row.append(text, input);
    group.append(row);
  }
  const poll = $('buildPoll'), lab = $('buildCode');
  field(poll, 'title', 'Mission title', 60);
  field(poll, 'question', 'Prediction question', 220);
  for (const id of 'ABC') field(poll, id, 'Choice ' + id, 96);
  const key = document.createElement('label');
  key.className = 'nd-field';
  key.textContent = 'Correct choice';
  const correct = document.createElement('select');
  correct.id = 'task-correct';
  for (const id of 'ABC') correct.add(new Option(id));
  key.append(correct);
  poll.append(key);
  field(poll, 'reason', 'Explanation after voting', 220);
  field(lab, 'goal', 'Coding task for solve(x)', 300);
  field(lab, 'starter', 'Starter return expression', 96);
  field(lab, 'hint', 'Hint', 180);
  field(lab, 'solution', 'Your solution expression · private', 96);
  for (let i = 0; i < 3; i++) {
    const row = document.createElement('div');
    row.className = 'rover-badge';
    field(row, 'x' + i, 'Input ' + (i + 1), 0, true);
    field(row, 'y' + i, 'Expected output ' + (i + 1), 0, true);
    $('buildCases').append(row);
  }
  field($('buildFinish'), 'finish', 'Question', 160);
  field($('buildFinish'), 'answer', 'Whole number answer · 0 to 9999', 0, true);
  controls.answer.step = '1';
  controls.answer.min = '0';
  controls.answer.max = '9999';

  function read() {
    const values = Object.fromEntries(Object.entries(controls).map(([k, el]) => [k, el.type === 'number' ? el.valueAsNumber : el.value]));
    const lesson = validateLesson({
      ...values, correct: correct.selectedIndex, choices: [values.A, values.B, values.C],
      cases: [0, 1, 2].map(i => [values['x' + i], values['y' + i]]),
    });
    return { lesson, solution: formula(values.solution) };
  }

  function edit() {
    version++;
    trial?.abort();
    prepared = null;
    $('previewLesson').disabled = $('useLesson').disabled = true;
    message.textContent = '';
    $('buildPreview').textContent = 'Student starter\n\ndef solve(x):\n    return ' + controls.starter.value +
      '\n\nprint(solve(' + controls.x0.value + '))';
  }
  function populate(lesson, solution) {
    for (const [name, el] of Object.entries(controls)) {
      if (Object.hasOwn(lesson, name)) el.value = lesson[name];
    }
    lesson.choices.forEach((s, i) => { controls['ABC'[i]].value = s; });
    lesson.cases.forEach(([x, y], i) => {
      controls['x' + i].value = x;
      controls['y' + i].value = y;
    });
    controls.solution.value = solution;
    correct.selectedIndex = lesson.correct;
    edit();
  }
  $('buildForm').oninput = edit;
  $('importLesson').onchange = async e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const snapshot = ++version;
    trial?.abort();
    try {
      if (file.size > 16384) throw new Error('Choose a mission file smaller than 16 KB.');
      const data = JSON.parse(await file.text());
      if (version !== snapshot) return;
      if (data.format !== 'rover-lesson-1') throw new Error('Choose a Code Rover mission file.');
      populate(validateLesson(data.lesson), formula(data.solution));
      message.textContent = 'Loaded. Check the sample, then test it before opening the vote.';
    } catch (error) {
      if (version === snapshot) message.textContent = 'Could not load this file. ' +
        (error instanceof SyntaxError ? 'Choose a valid mission JSON file.' : error.message);
    }
  };
  $('saveLesson').onclick = () => {
    try {
      const payload = { format: 'rover-lesson-1', ...read() };
      downloadFile(new File([JSON.stringify(payload, null, 2)], 'engg1001-lecturer-mission.json', { type: 'application/json' }));
      message.textContent = 'Saved a private copy including your solution and answer key.';
    } catch (error) { message.textContent = error.message; }
  };

  $('buildForm').onsubmit = async e => {
    e.preventDefault();
    if (trial || busy()) {
      message.textContent = 'Wait for Python to finish the current run.';
      return;
    }
    const job = trial = new AbortController();
    const snapshot = version;
    $('checkLesson').disabled = true;
    $('stopLesson').hidden = false;
    try {
      const { lesson, solution } = read();
      const mission = customMission(lesson);
      message.textContent = 'Starting JupyterLite…';
      const test = (code, state) => notebook.run(mission, code, job.signal, () => { message.textContent = state; });
      const answer = await test('def solve(x):\n    return ' + solution, 'Checking your solution…');
      if (answer.error) throw new Error(answer.error);
      const failed = answer.checks.indexOf(false);
      if (failed !== -1) throw new Error('Check the solution or expected result for case ' + (failed + 1) + '.');
      const start = await test(mission.starter, 'Checking the starter…');
      if (!start.error && start.checks.every(Boolean)) throw new Error('The starter passes all three tests. Give students a fault to repair.');
      if (snapshot !== version || job.signal.aborted) return;
      prepared = lesson;
      message.textContent = 'Ready · Your solution passed all three cases. The starter needs a repair. Save a private copy or use this mission in class.';
      $('previewLesson').disabled = $('useLesson').disabled = false;
    } catch (error) {
      if (snapshot === version) message.textContent = job.signal.aborted ? 'Check cancelled.' : error.message;
    } finally {
      trial = null;
      $('checkLesson').disabled = false;
      $('stopLesson').hidden = true;
    }
  };
  $('stopLesson').onclick = () => trial?.abort();
  $('previewLesson').onclick = () => {
    if (prepared) select(customMission(prepared));
  };
  $('useLesson').onclick = () => {
    if (!prepared) return;
    $('roundActivity').value = 'custom';
    $('roundActivity').dispatchEvent(new Event('change'));
    view('live');
    if ($('roundSetup').getClientRects().length) $('roundSetup').scrollIntoView({ block: 'nearest' });
  };
  function open() {
    view('tutor');
    $('teachOptions').open = true;
    $('teachExtras').open = true;
    $('builder').open = true;
    $('buildLabel').focus();
    $('builder').scrollIntoView({ block: 'start' });
  }
  $('editRound').onclick = open;
  populate(sample, '4 * x - 2');
  return {
    lesson: () => prepared,
    open,
    close() {
      reveal(false);
      $('builder').open = false;
    },
    clear() {
      populate(sample, '4 * x - 2');
      $('roundActivity').value = 'mission';
    },
  };
}
