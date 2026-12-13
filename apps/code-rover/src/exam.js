import { questions, papers, examJob } from './challenges.js';
import { missions } from './missions.js';

const $ = id => document.getElementById(id);
function label(tag, text, cls = '') {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = text;
  return el;
}

export function simulator({ execute, stop, lock, earn }) {
  let active = false, items = [], deadline, timer;
  const key = 'engg1001:paper:v1';
  const drop = () => {
    try { sessionStorage.removeItem(key); } catch { /* Storage is optional. */ }
  };
  function save() {
    if (!$('remember').checked) return drop();
    try {
      sessionStorage.setItem(key, JSON.stringify({
        paper: $('paperSelect').selectedIndex, deadline, answers: items.map(t => t.answer),
      }));
    } catch {
      drop();
      $('paperRecovery').hidden = false;
      $('paperRecovery').textContent = 'Storage unavailable. Stay in this tab until you hand in.';
    }
  }
  function restore(open) {
    if (!$('remember').checked) return drop();
    let stored;
    try { stored = JSON.parse(sessionStorage.getItem(key)); }
    catch { return drop(); }
    if (!stored) return;
    const { paper, deadline: due, answers } = stored;
    if (!Number.isInteger(paper) || !papers[paper] || !Number.isSafeInteger(due) || due < 0 ||
        !Array.isArray(answers) || answers.length !== papers[paper][1].length ||
        !answers.every(v => typeof v === 'string' && v.length <= 4500)) return drop();
    $('paperSelect').selectedIndex = paper;
    open();
    start(stored);
    return true;
  }
  $('paperSelect').replaceChildren(...papers.map(([name], i) => new Option(name, i)));

  function reset() {
    stop();
    drop();
    clearInterval(timer);
    lock(false);
    active = false;
    items = [];
    $('examSetup').hidden = false;
    $('examActions').hidden = $('examEnd').hidden = true;
    $('paperRecovery').hidden = $('confirmExam').hidden = true;
    $('examClock').textContent = $('examSummary').textContent = '';
    $('examItems').replaceChildren();
    $('examTitle').textContent = 'Exam simulator';
  }
  function review() {
    const exact = items.filter(t => !t.q.checks);
    const written = items.filter(t => t.q.checks);
    const checked = written.filter(t => t.passed !== undefined);
    $('examSummary').textContent = [
      'Output predictions · ' + exact.filter(t => t.correct).length + ' / ' + exact.length + ' correct.',
      'Functions · ' + checked.filter(t => t.passed).length + ' / ' + written.length + ' passed, ' +
        (written.length - checked.length) + ' unchecked.',
      'Compare handwritten work with the examples. You can run your typed functions one at a time.',
    ].join(' ');
  }
  function handIn() {
    if (!active) return;
    active = false;
    drop();
    $('paperRecovery').hidden = $('confirmExam').hidden = true;
    clearInterval(timer);
    lock(false);
    $('examClock').textContent = deadline && Date.now() >= deadline ? 'Time is up · Answers frozen' : 'Handed in';
    $('examEnd').hidden = $('handIn').hidden = true;
    $('anotherPaper').hidden = false;
    for (const item of items) {
      const { input, q, box } = item;
      input.readOnly = true;
      const text = item.answer.trim();
      input.value = item.answer;
      const result = label('strong', '', 'rover-reward');
      box.append(result);
      if (!q.checks) {
        item.correct = text.replace(/[ \t]+/g, ' ') === q.answer;
        result.textContent = item.correct ? '✓ Correct prediction' : text ? 'Review this prediction' : 'Compare your paper answer';
      } else if (text) {
        const run = label('button', 'Test my function in Python', 'nd-btn nd-btn-secondary');
        run.onclick = async () => {
          if (run.disabled) return;
          run.disabled = true;
          try {
            const outcome = await execute(examJob(q), text, result);
            if (!outcome) return;
            item.passed = !outcome.error && outcome.checks.every(Boolean);
            result.textContent = outcome.error || (item.passed ? '✓ All function checks passed' :
              'Review this case · ' + q.checks[outcome.checks.indexOf(false)]);
            review();
          } finally { run.disabled = false; }
        };
        box.append(run);
      }
      box.append(label('strong', 'Worked answer'), label('pre', q.answer, 'rover-choice rover-code'), label('p', q.why));
    }
    if (items.every(t => t.answer.trim())) earn('exam');
    review();
    $('arcade').scrollTop = 0;
    $('anotherPaper').focus({ preventScroll: true });
  }
  function tick() {
    if (!active) return;
    const left = deadline ? Math.ceil((deadline - Date.now()) / 1000) : null;
    if (left !== null && left <= 0) return handIn();
    $('examClock').textContent = left === null ? 'Untimed'
      : Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') + ' left';
  }
  function summary() {
    $('examSummary').textContent = items.filter(t => t.answer.trim()).length + ' of ' + items.length +
      ' typed · You can also answer on paper. Submit at the top or bottom to return to the lab.';
  }
  function start(saved) {
    if (active) return;
    stop();
    const [title, weeks] = papers[Number($('paperSelect').value)];
    const minutes = Number($('examMinutes').value);
    deadline = saved?.deadline ?? (minutes ? Date.now() + minutes * 60000 : 0);
    active = true;
    lock(true);
    $('examTitle').textContent = title;
    $('examSetup').hidden = $('anotherPaper').hidden = true;
    $('paperRecovery').hidden = !saved && $('remember').checked;
    $('paperRecovery').textContent = saved ? 'Recovered your unfinished paper. The original time limit still applies.'
      : 'Saving is off. Reloading will clear this paper.';
    $('examActions').hidden = $('handIn').hidden = $('examEnd').hidden = false;
    items = weeks.map((week, i) => {
      const q = questions[week - 1];
      const box = label('section', '', 'rover-cell rover-block');
      const heading = label('label', (i + 1) + ' · ' + missions[week - 1].topic + ' · ' + q.prompt);
      const input = document.createElement('textarea');
      const item = { box, input, q, answer: saved?.answers[i] || '' };
      input.value = item.answer;
      input.className = 'rover-notes';
      heading.htmlFor = input.id = 'response' + week;
      input.spellcheck = false;
      input.autocapitalize = 'off';
      input.rows = q.checks ? 6 : 2;
      input.maxLength = 4500;
      input.placeholder = q.checks ? 'Write your Python here' : 'Predict the output';
      input.oninput = () => {
        tick();
        if (!active) return;
        item.answer = input.value;
        $('confirmExam').hidden = true;
        save();
        summary();
      };
      box.append(heading);
      if (q.code) box.append(label('pre', q.code, 'rover-code rover-choice'));
      box.append(input);
      return item;
    });
    $('examItems').replaceChildren(...items.map(t => t.box));
    tick();
    if (!active) return;
    save();
    summary();
    items[0].input.focus({ preventScroll: true });
    timer = setInterval(tick, 250);
  }
  $('startExam').onclick = () => start();
  window.addEventListener('beforeunload', e => {
    if (!active || !items.some(t => t.answer)) return;
    e.preventDefault();
    e.returnValue = true;
  });
  document.addEventListener('visibilitychange', tick);
  window.addEventListener('pageshow', tick);
  $('handIn').onclick = $('examEnd').onclick = () => {
    if (items.every(t => t.answer.trim())) return handIn();
    $('confirmExam').hidden = false;
    $('keepWriting').focus();
  };
  $('keepWriting').onclick = () => {
    $('confirmExam').hidden = true;
    items.find(t => !t.answer.trim())?.input.focus();
  };
  $('submitNow').onclick = handIn;
  $('anotherPaper').onclick = () => {
    reset();
    $('startExam').focus();
  };
  return { reset, restore, active: () => active };
}
