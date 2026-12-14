import { missions } from './missions.js';
import { papers } from './challenges.js';
import { topic, traceCard, quiz, quizzes, revision, weeks, versions } from './study-bank.js';
import { $, node, note, codeBlock, group, box, action, field, disclose, status, printSheet, paperBody, testCases, testProgram } from './study-tools.js';
import { playground } from './playground.js';
import { fieldwork } from './fieldwork.js';
import { recall, today } from './passport.js';
import { auditLesson } from './critical.js';
import { handwriting } from './handwriting.js';

const modes = [
  ['guide', 'Beginner walkthrough'], ['revise', 'My revision session'], ['quiz', 'Practical quiz trainer'],
  ['bank', 'Printable exam bank'], ['tests', 'Test a suggested solution'], ['play', 'Engineering playground'],
  ['audit', 'AI code review'], ['ink', 'Handwritten simulator'],
];
const weekList = missions.map(m => [m.week, 'Week ' + m.week + ' · ' + m.topic]);
const sets = Array.from({ length: versions }, (_, i) => [i + 1, 'Set ' + (i + 1)]);

export function diagnose(mission, result) {
  if (!mission.week) return '';
  if (result.error) {
    const type = result.error.split(':')[0];
    if (['IndexError', 'TypeError', 'SyntaxError', 'NameError', 'IndentationError', 'KeyError', 'ZeroDivisionError'].includes(type)) return type;
    return 'Python error';
  }
  if (result.checks.every(Boolean)) return '';
  if (mission.week === 3) return 'Check the returned value';
  if (mission.week === 5) return 'Check which list changed';
  return 'Check ' + (result.checks.indexOf(false) + 1) + ' · ' + mission.topic;
}

export function study({ player, view, select, notebook, current, awards, progress, contest }) {
  const panel = $('studyPanel');
  const data = player.data;
  let mode = 'guide', week = 1, version = 1, number = 1, paper = 0, test = 0;
  let guideLine = 0, revisionSet, running;
  const record = w => data['week-' + w] ??= {};
  const lessons = playground({ player, awards, execute, changeWeek, stop, contest });
  function stop() {
    if (mode === 'ink' && $('study').hidden) panel.replaceChildren();
    running?.abort();
    lessons.pause();
  }
  async function execute(job, source, out) {
    if (running) return;
    const aborter = running = new AbortController();
    progress.begin('Preparing Python…');
    try {
      const result = await notebook.run(job, source, aborter.signal, () => progress.setIndeterminate('Running Python…'));
      if (aborter.signal.aborted) return;
      progress.end(result.error ? 'Review your code' : 'Python finished', { success: !result.error });
      if (result.error) out.textContent = result.error;
      else return result;
    } catch (error) {
      if (aborter.signal.aborted) progress.reset('Stopped');
      else {
        out.textContent = error.message;
        progress.end('Try again', { success: false });
      }
    } finally { running = null; }
  }
  function open(name, w = current().week || 1, choice) {
    if (!modes.some(([id]) => id === name)) return;
    mode = name;
    week = w;
    guideLine = 0;
    revisionSet = null;
    if (name === 'revise') version = 1 + today() % versions;
    if (name === 'quiz') number = choice || Math.max(1, quizzes.findLastIndex(([scheduled]) => scheduled <= w) + 1);
    view('study');
  }
  function changeWeek(n) {
    week = Number(n);
    guideLine = 0;
    render();
  }
  function guide() {
    const w = week;
    const row = record(w);
    const stage = Math.min(2, row.guide || 0);
    const q = traceCard(w, 1 + stage);
    const tip = node('div', '', 'rover-stack');
    const next = action('stepGuide', 'Explain next line', () => {
      guideLine = Math.min(q.steps.length, guideLine + 1);
      explain();
    });
    function explain() {
      tip.replaceChildren(...q.steps.slice(0, guideLine).map(([code, why], i) =>
        box(node('strong', 'Line ' + (i + 1)), codeBlock(code), node('span', why))));
      next.disabled = guideLine === q.steps.length;
      if (guideLine) tip.lastChild.scrollIntoView({ block: 'nearest' });
    }
    const instructions = ['Read one line at a time. Predict what the last line displays.',
      'New values. Try a prediction before asking for help.', 'Trace this version independently. Check your working afterwards.'];
    const input = node('input');
    input.id = 'guideAnswer';
    input.placeholder = 'Printed value';
    input.setAttribute('aria-label', 'Predicted output');
    const result = status('guideResult');
    let solved = false;
    const proceed = action('continueGuide', stage === 2 ? 'Write the weekly program →' : 'Try with less help →', () => {
      if (stage === 2) select(missions[w - 1]);
      else changeWeek(w);
    });
    proceed.hidden = true;
    const check = action('checkGuide', 'Run and compare', async () => {
      if (!input.value.trim()) return input.focus();
      const actual = await execute({ checks: [] }, q.code, result);
      if (!actual || solved) return;
      if (input.value.trim() !== actual.text.trim()) {
        result.textContent = 'Check the intermediate values. ' + q.steps.at(-1)[1];
        next.hidden = false;
        return;
      }
      solved = true;
      input.readOnly = true;
      check.disabled = true;
      result.textContent = '✓ Python printed ' + q.answer + '. ' + q.steps.at(-1)[1];
      row.guide = stage + 1;
      player.save();
      proceed.hidden = next.hidden = false;
    });
    next.hidden = stage === 2;
    const contents = box(node('strong', 'Step ' + (stage + 1) + ' of 3 · ' + topic(w)),
      node('span', instructions[stage]), codeBlock(q.code), group(input, check), result, proceed, next, tip);
    panel.append(contents, action('revisitGuide', 'Restart with full guidance', () => {
      row.guide = 0;
      player.save();
      changeWeek(w);
    }));
    if (!stage && !guideLine) guideLine = 1;
    explain();
  }

  function practice() {
    const adaptive = mode === 'revise';
    if (adaptive) revisionSet ??= revision(data, week);
    const cards = adaptive ? revisionSet.map(({ w }) => traceCard(w, version)) : quiz(number, version);
    const result = status('practiceMark');
    const fields = [];
    panel.append(node('strong', adaptive ? 'Three topics to revisit' : 'Quiz ' + number + ' · ' + quizzes[number - 1][1], 'rover-title'),
      note(adaptive ? 'Topics use missed checks, recent quiz answers and unresolved predictions on this device.' : 'Original practice for the proposed schedule. No marks are submitted.'));
    for (const [i, card] of cards.entries()) {
      const answer = node('input');
      answer.id = 'guess' + i;
      const label = node('label', (i + 1) + ' · ' + topic(card.w) + ' · What is printed?');
      label.htmlFor = answer.id;
      const feedback = node('div', '', 'rover-stack');
      fields.push({ card, answer, feedback });
      const content = box(label, codeBlock(card.code), answer, feedback);
      if (card.w === 16) content.insertBefore(graph(card.version), answer);
      if (adaptive) content.prepend(note('Why this topic · ' + revisionSet[i].reason));
      panel.append(content);
    }
    const mark = action('markPractice', 'Check my answers', () => {
      let right = 0;
      for (const { card, answer, feedback } of fields) {
        const w = weeks(card.w);
        const row = record(w);
        const correct = answer.value.trim() === card.answer;
        recall(row,correct);
        if (correct) right++;
        answer.readOnly = true;
        row.review = Math.min(10, Math.max(0, (row.review || 0) + (correct ? -1 : 2)));
        if (correct && adaptive) row.errors = Math.max(0, (row.errors || 0) - 1);
        feedback.replaceChildren(node('strong', (correct ? '✓ Correct · ' : 'Review · ') + card.answer, correct ? 'rover-success' : ''),
          node('span', card.steps.map(s => s[1]).join(' ')), action('', 'Walk through Week ' + w, () => open('guide', w)));
      }
      result.textContent = right + ' / ' + cards.length + ' correct · Review the reasoning under each answer.';
      mark.disabled = true;
      if (!adaptive) data['quiz-' + number] = Math.max(right, data['quiz-' + number] || 0);
      player.save();
    });
    panel.append(group(mark, action('nextSet', 'Fresh set →', () => {
      version = version % versions + 1;
      revisionSet = null;
      render();
    })), result);
    if (!adaptive) panel.append(note('Personal best · ' + (data['quiz-' + number] || 0) + ' / 5'));
  }

  function bank() {
    const [name, topics] = papers[paper];
    const body = paperBody(topics, version, false, name);
    const message = status('paperMessage');
    const print = key => {
      const ready = printSheet(key ? paperBody(topics, version, true, name) : body);
      message.textContent = ready ? 'Opened a separate print view.' : 'Allow pop-ups to open a print view.';
    };
    panel.append(group(action('printQuestions', 'Print questions', () => print(false)),
      action('printKey', 'Print worked key', () => print(true))), message, body,
    disclose('Check against the worked marking guide', paperBody(topics, version, true, name)));
  }
  function tests() {
    const [goal, wrong, , value, expected] = testCases[test];
    const answer = node('textarea', '', 'rover-notes');
    answer.id = 'assertion';
    answer.maxLength = 400;
    answer.rows = 2;
    answer.placeholder = 'assert solve(input) == expected';
    answer.setAttribute('aria-label', 'Your test assertion');
    const result = status('testResult');
    const attempt = action('testClaim', 'Test both versions', async () => {
      const index = test;
      const run = await execute({ checks: [['Valid expectation', 'valid'], ['Bug detected', 'exposed']] },
        testProgram(index, answer.value), result);
      if (!run) return;
      if (!run.checks[0]) result.textContent = 'Your expectation also fails on a correct implementation. Work it out by hand.';
      else if (!run.checks[1]) result.textContent = 'Both versions pass. Try a boundary or a repeated value.';
      else {
        data['case-' + index] = true;
        player.save();
        result.textContent = '✓ Caught it! The correct implementation passes your assertion and the suggestion fails.';
      }
    });
    answer.oninput = () => { stop(); result.textContent = ''; };
    panel.append(box(node('strong', 'Challenge an AI suggestion · ' + (test + 1) + ' / ' + testCases.length),
      node('p', goal), codeBlock('def solve(x):\n    return ' + wrong),
      note('Simulated suggestion. Write one assert using literal data. Avoid submitting coursework to outside services.'),
      answer, attempt, result, disclose('One counterexample', codeBlock('assert solve(' + value + ') == ' + expected)),
      action('nextCase', 'Next test →', () => { test = (test + 1) % testCases.length; render(); })));
  }
  function render() {
    stop();
    panel.replaceChildren();
    const tools = $('studyTools');
    const focused = tools.contains(document.activeElement) && document.activeElement.id;
    $('taskSection').hidden = mode !== 'play';
    if (mode === 'play') $('answerButton').disabled = false;
    tools.replaceChildren(field('studyMode', 'Activity', modes, mode, v => open(v, week)));
    if (['guide', 'play', 'ink'].includes(mode)) tools.append(field('studyWeek', 'Expedition stop', weekList, week, changeWeek));
    if (mode === 'quiz') tools.append(field('quizNumber', 'Practical', quizzes.map(([w, name], i) =>
      [i + 1, 'Quiz ' + (i + 1) + ' · Week ' + w + ' · ' + name]), number, v => { number = Number(v); render(); }));
    if (mode === 'bank') tools.append(field('bankPaper', 'Paper', papers.map(([name], i) => [i, name]), paper, v => { paper = Number(v); render(); }));
    if (['quiz', 'bank', 'revise', 'ink'].includes(mode)) tools.append(field('studySet', 'Version', sets, version, v => { version = Number(v); render(); }));
    if (mode === 'tests') tools.append(field('caseNumber', 'Test case', testCases.map(([goal], i) =>
      [i, (data['case-' + i] ? '✓ ' : '') + (i + 1) + ' · ' + goal]), test, v => { test = Number(v); render(); }));
    if (mode === 'guide') guide();
    if (mode === 'quiz' || mode === 'revise') practice();
    if (mode === 'bank') bank();
    if (mode === 'tests') tests();
    if (mode === 'play') lessons.show(panel, week);
    if (mode === 'audit') auditLesson(panel,player,execute,stop);
    if (mode === 'ink') handwriting(panel,week,version,player);
    if (focused) $(focused)?.focus();
    $('study').scrollTop = 0;
  }
  function observe(mission, result, code) {
    if (!mission.week || mission.hunt) return;
    const row = record(mission.week);
    const diagnosis = diagnose(mission, result, code);
    row.errors = diagnosis ? Math.min(20, (row.errors || 0) + 1) : 0;
    row.diagnosis = diagnosis;
    player.save();
    $('coachLink').hidden = !diagnosis;
    $('coachLink').textContent = (row.errors > 1 ? 'Revisit ' : 'Practise ') + diagnosis + ' →';
    $('coachLink').onclick = () => open(row.errors > 1 ? 'revise' : 'guide', mission.week);
  }
  function lab() {
    if ($('study').hidden || mode !== 'play') return;
    const task = fieldwork[week - 1];
    return { ...task, id: 'expedition-' + week, code: record(week).labCode ?? task.starter,
      idea: task.hint, checks: [['Produce samples to inspect in the playground', '0 < len(samples) <= 120']],
      pair: 'Compare two ways of meeting the objective.', paper: ['Predict the samples before running your program.'] };
  }
  return { open, observe, render, stop, lab, busy: () => Boolean(running), reset() { stop(); panel.replaceChildren(); revisionSet = null; } };
}

function graph(v) {
  const n = v + 3, k = 2 + v % 4;
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 400;
  canvas.height = 170;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Temperature in °C against time in seconds. Data is listed above.');
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#16233c';
  ctx.fillRect(0, 0, 400, 170);
  ctx.fillStyle = '#f7f7fa';
  ctx.font = '14px sans-serif';
  ctx.fillText('Temperature (°C)', 15, 18);
  ctx.fillText('Time (s)', 310, 162);
  ctx.strokeStyle = '#61e7dd';
  ctx.lineWidth = 2;
  const points = [[0, n], [1, n - 1], [k, n + k]];
  for (const [i, [x, y]] of points.entries()) {
    const a = 47 + x / k * 300, b = 126 - (y - n + 1) * 12;
    if (i) ctx.lineTo(a, b);
    else ctx.moveTo(a, b);
    ctx.fillText(x, a, 154);
    ctx.fillText(y, a + 5, b - 8);
    ctx.fillRect(a - 3, b - 3, 6, 6);
  }
  ctx.stroke();
  return canvas;
}
