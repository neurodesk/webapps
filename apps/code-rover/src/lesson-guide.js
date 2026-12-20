import { lessons, exampleCode } from './illustrated-lessons.js';
import { illustration } from './lesson-art.js';
import { lecturePaper } from './deck.js';
import { topic, traceCard } from './study-bank.js';
import { action, codeBlock, disclose, group, node, note, printSheet, status } from './study-tools.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';

// Objective, a live demonstration move, and the question to take back from
// the engineering activity. Only use these with the matching weekly plan.
export const promptsForWeek = [
  [
    'Trace an expression in the order Python evaluates it and check the units.',
    'Circle the multiplication. Move the spare unit inside brackets and ask which term now repeats.',
    'In Human Python, which value arrived from the previous step? Write one expression that would replace the separate operations.',
  ],
  [
    'Decide whether a sensor value represents characters or a quantity.',
    'Ask a student to say the type after each assignment. Move the conversion before the addition and compare the two displays.',
    'Have the class pass a message as text, then as a number. Where in a real data pipeline would you convert it?',
  ],
  [
    'Follow an argument into a function and a return value back to its caller.',
    'Pause at the call. Give one student the outer x and another the parameter x. Ask which one is used at each addition.',
    'Give each Human Python station an input and an output. What would break if a station printed a value without passing it on?',
  ],
  [
    'Predict which branch runs and explain when a loop stops.',
    'Trace the remaining charge and the turn counter together. Try an initial charge of zero, then a value one step above zero.',
    'Which sensor combination should make a rover slow down? Test the rule exactly at the limit and just beyond it.',
  ],
  [
    'Track two names for one list and decide when a snapshot needs a copy.',
    'Have one student draw the list and another draw the references. Replace log[:] with log and rerun the assignment.',
    'When an emergency spreads, which service readings should be snapshots from the start of the hour? Explain one error from updating too early.',
  ],
  [
    'Trace an accumulator across rows and decide which input lines to accept.',
    'Add a blank row and then a zero. Ask which one reaches int even though neither changes the sum.',
    'Trace the energy spent over a lap. Which variable must survive the next sector, and which value is replaced?',
  ],
  [
    'Update a count by key and choose a test that would expose a faulty implementation.',
    'Start with a missing key. Remove the fallback, run it, and ask what makes the first visit different from the second.',
    'Build a small table of city requests by service. Which two consecutive requests would expose an accidental reset?',
  ],
  [
    'Select a sensor across time and explain the shape and units of the result.',
    'Trace a[:, 1] before scaling. Add a third row so the shape distinguishes a column from a row. Ask for the shape before running.',
    'In Flood response, sketch a table with hours as rows and stations as columns. How would you extract one station’s peak over the shift?',
  ],
  [
    'Filter with a Boolean mask and place each selected point at its actual timestamp.',
    'Print the mask first. Ask for its sum, then the sum of the selected readings. Change >= to > and compare.',
    'If you filter emergency readings, how do you keep their timestamps aligned? Apply the same mask to both arrays.',
  ],
  [
    'Compare a measurement with a model and justify the error measure.',
    'Put the measurement equally far below the prediction. Ask which of the signed and absolute differences changes.',
    'Compare a planned rover distance with the replay. If the plan predicted zero distance, what could you report instead of a percentage?',
  ],
  [
    'Use a pair of observations to estimate a rate and use a rate to update a simulation.',
    'Keep the positions and double only the elapsed time. Ask for a slope sketch before recalculating.',
    'For city services, distinguish jobs completed from jobs per hour. How would you compare two shifts of different lengths?',
  ],
  [
    'Distinguish instance creation, assignment and a method call that mutates an object.',
    'Replace b = a with a second Cart construction. Ask how many constructors ran, then trace the write to x.',
    'If every rover held the same battery object, what would happen when one accelerates? Sketch independent state for two crews.',
  ],
  [
    'Distinguish the state update from the random inputs to a simulation.',
    'Trace the same draws twice, first with < and then <=. Keep the starting charge fixed so the threshold is the only change.',
    'Which inputs should stay identical in a fair comparison of two driving strategies? What would you repeat across different seeds?',
  ],
  [
    'Trace the last successful iteration, diagnose early exits and test an empty input.',
    'Move the unaffordable leg to the start. Contrast stopping the journey with skipping only one leg.',
    'After the emergency, ask each pair for a minimal failing test, a correction and a reason the corrected loop must stop.',
  ],
];

export function speakerNotes(w, index) {
  const [opening, second] = lessons[w - 1];
  const [goal, demo, debrief] = promptsForWeek[w - 1];
  const paper = lecturePaper(w, 12);
  const check = (v) => {
    const q = traceCard(w, v);
    return ['Expected output · ' + q.answer, ...q.steps.map(([, text]) => text)];
  };
  const worked = (item) => [item.cue, 'Original · ' + item.output + ' — ' + item.why,
    'Change · ' + item.other + ' — ' + item.because];
  switch (index) {
    case 0: return [goal, ...worked(opening)];
    case 1: return ['Wait for individual responses before inviting an explanation.', ...check(5)];
    case 2: return [demo, ...check(4)];
    case 3: return ['Trace the first prediction. Have pairs solve the next example on paper or in Python before you reveal each result.', ...worked(second)];
    case 4: return [debrief];
    case 5: return ['Ask a different pair to justify the result.', ...check(8)];
    case 6: return [paper.prompt, ...paper.marks, 'One possible solution\n' + paper.code];
    case 7: return ['Close the exit ticket before discussing the answers.',
      'Expected outputs in order · ' + [2, 7, 11].map((v) => traceCard(w, v).answer).join(' · '),
      'Ask for one sentence explaining how to ' + goal[0].toLowerCase() + goal.slice(1)];
  }
}
export function notesPanel(week, index) {
  return disclose('Lecturer notes · private', ...speakerNotes(week, index).map((s) =>
    s.includes('\n') ? codeBlock(s) : node('span', s)));
}

// No live room, saved plans, student data, answers, hidden outputs or execution.
export function practiceBook(week) {
  const cells = [];
  const text = (source) => cells.push({ cell_type: 'markdown', metadata: {}, source });
  text('# Week ' + week + ' · ' + topic(week) + '\n\n' + promptsForWeek[week - 1][0]);
  for (const item of lessons[week - 1]) {
    text('## ' + item.title + '\n\n' + item.ask + '\n\nWrite a prediction before running the cell.');
    for (const changed of [false, true]) {
      if (changed) text('### Change one thing\n\n' + item.change);
      cells.push({ cell_type: 'code', metadata: {}, execution_count: null, outputs: [], source: exampleCode(item, changed) });
    }
    text('Explain which operation caused the difference. Test a new input of your own.');
  }
  return JSON.stringify({ nbformat: 4, nbformat_minor: 4,
    metadata: { kernelspec: { name: 'python3', language: 'python', display_name: 'Python 3' } }, cells });
}

function worksheet(week) {
  const page = node('article');
  page.append(node('h1', 'Week ' + week + ' · ' + topic(week)), node('p', promptsForWeek[week - 1][0]));
  for (const [i, item] of lessons[week - 1].entries()) {
    const part = node('section');
    const diagram = illustration(week, i, 0);
    diagram.setAttribute('width', '420');
    part.append(node('h2', item.title), node('p', item.ask), diagram, codeBlock(item.code),
      node('p', 'My prediction ____________________________________'), node('p', item.change),
      codeBlock(exampleCode(item, true)), node('p', 'What changed and why? ____________________________'));
    page.append(part);
  }
  return page;
}

export function materials(week, plan, title, durations) {
  const sequence = plan.steps.includes('retry') ? 'lecture with a game' : 'standard lecture';
  const message = status('materialsNotice');
  const book = action('exampleBook', 'Student notebook', () => {
    downloadFile(new File([practiceBook(week)], 'ENGG1001-W' + week + '-examples.ipynb',
      { type: 'application/x-ipynb+json' }));
  });
  const print = action('exampleSheet', 'Print student worksheet', () => {
    message.textContent = printSheet(worksheet(week)) ? '' : 'Allow pop-ups to print the worksheet.';
  });
  const pages = [];
  let minute = 0;
  for (const [i, step] of plan.steps.entries()) {
    const section = step === 'exit' ? 7 : i;
    const heading = minute + '–' + (minute + durations[i]) + ' min · ' + title(i);
    minute += durations[i];
    const lines = [];
    if (i === 0 || i === 3) {
      const item = lessons[week - 1][i === 0 ? 0 : 1];
      lines.push(item.title, item.ask, item.code, item.rule, item.work, item.change, exampleCode(item, true));
    }
    if (i === 2) lines.push(plan.pages[i]);
    if (step === 'check' || step === 'retry' || step === 'exit')
      for (const v of step === 'check' ? [5] : step === 'retry' ? [8] : [2, 7, 11]) lines.push(traceCard(week, v).code);
    lines.push(...speakerNotes(week, section));
    pages.push({ heading, lines });
  }
  const key = action('speakerScript', 'Save a private guide copy', () => {
    const text = ['ENGG1001 · Week ' + week + ' · ' + sequence + ' · Lecturer copy only',
      ...pages.flatMap(({ heading, lines }) => ['', heading, ...lines])];
    downloadFile(new File([text.join('\n\n')], 'ENGG1001-W' + week + '-private-guide.txt', { type: 'text/plain' }));
  });
  const guide = disclose('Private teaching guide', ...pages.map(({ heading, lines }) =>
    disclose(heading, ...lines.map(line => line.includes('\n') ? codeBlock(line) : node('div', line)))));
  guide.id = 'weeklyGuide';
  return disclose('Teaching materials · ' + sequence, guide,
    note('Students can run both examples in Learn → Lesson materials → Illustrated examples.'),
    disclose('Optional copies', group(book, print), group(key),
      note('Only share the student notebook or worksheet. The guide includes answers.'), message));
}
