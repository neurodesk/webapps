import {freshVariant} from './exam-focus.js';
import {followTopic} from './retention.js';
import { personalPaper } from './adaptive-paper.js';
import { mergePapers } from './control-review.js';
import { notebookQueue } from './learning-data.js';
import { topic } from './study-bank.js';
import { action, field, group, box, note, node, codeBlock, printSheet } from './study-tools.js';

export function handwrittenSet(data, through, minutes, seed, now = Date.now()) {
  const issues = notebookQueue(data);
  const chosen = personalPaper(data, through, Math.min(through, minutes / 10), seed);
  return {
    hand: true,
    minutes,
    end: now + 60000 * (minutes + 5),
    items: chosen.map(({ week: w }, i) => {
      const issue = issues.find((r) => r.week === w && !r.retried)?.index;
      return {
        w,
        hand: true,
        v: freshVariant(data,w,seed+i*7),
        weight: 1,
        answer: '',
        code: '',
        c: 1,
        ...(issue !== undefined ? { issue } : {}),
      };
    }),
  };
}
export function handwritingClock(set, now) {
  const start = set.end - set.minutes * 60000;
  const reading = now < start;
  const seconds = Math.max(0, Math.ceil(((reading ? start : set.end) - now) / 1000));
  return {
    reading,
    seconds,
    text:
      (reading ? 'Reading time · ' : 'Writing time · ') +
      Math.floor(seconds / 60) +
      ':' +
      String(seconds % 60).padStart(2, '0'),
  };
}
export function saveHandwriting(data, session) {
  for (const item of session.items) {
    if (!item.written || !['correct', 'incorrect'].includes(item.paper)) continue;
    const row = (data['lens-' + item.w] ??= {});
    const score =
      Number(item.paper === 'correct') + ((item.mark >> 2) & 1) + ((item.mark >> 1) & 1) + (item.mark & 1);
    followTopic(data,item.w,item.v);
    row.papers = mergePapers(row.papers, [[session.end - session.minutes * 60000 - 300000, score, 0]]);
  }
}
export function prepareHandwriting(start, through) {
  let minutes = 60;
  return box(
    node('strong', 'Exam conditions · handwritten'),
    note(
      'Five minutes to read, then timed writing on your own paper. Prioritises mistakes and due topics within the selected weeks, up to one topic per ten minutes. Four marks per topic. No hints or execution.',
    ),
    note(
      'Unofficial practice. This tab retains the set and deadlines during reload or sleep. Use one tab and keep the device clock unchanged.',
    ),
    group(
      field(
        'writingMinutes',
        'Writing time',
        [60, 90, 120, 150, 180].map((v) => [v, v + ' min']),
        minutes,
        (v) => (minutes = Number(v)),
      ),
      action('startHandwriting', 'Start reading time', () => start(minutes, through())),
    ),
    node('strong','Full semester exam · 56 marks'),
    note('All 14 topics, including later weeks. Read for 5 minutes, allow 10 minutes per topic and keep 10 minutes to review. Mark each part afterwards to schedule fresh checks.'),
    action('startSemesterExam','Start full exam · 150 minutes writing',()=>start(150,14)),
  );
}
export function deliverHandwriting(session, question, form, clock, message, review, discard) {
  const page = node('article');
  page.append(
    node('strong', 'ENGG1001 · Handwritten practice · ' + session.items.length * 4 + ' marks'),
    note(
      'Read for five minutes, then write for ' +
        session.minutes +
        ' minutes. A · Predict the printed output. B · Write Python. Show your reasoning.',
    ),
  );
  for (const [i, item] of session.items.entries()) {
    if(session.items.length===14 && [0,5,10].includes(i)){
      page.append(node('h3','Section '+(1+i/5)+' · '+(i===10?'16 marks · 40 minutes':'20 marks · 50 minutes')));
    }
    const { trace, task } = question(item);
    const part = node('section');
    part.append(
      node('strong', i + 1 + ' · Week ' + item.w + ' · ' + topic(item.w) + ' · 4 marks'),
      node('p', 'A · 1 mark'),
      codeBlock(trace.code),
      note('Output ______________________'),
      node('p', 'B · 3 marks · ' + task.prompt),
      node('pre', '\n\n\n\n\n\n\n'),
    );
    page.append(part);
  }
  const print = action('printTimed', 'Print this paper', () => {
    if (!printSheet(page)) message.textContent = 'Allow a new tab for printing.';
  });
  const finish = action('mockSubmit', 'Hand in', () => {
    if (confirm('Finish writing and open the marking guide?')) review();
  });
  const state = note('');
  form.replaceChildren(group(print, finish, discard), state, page);
  const tick = () => {
    const phase = handwritingClock(session, Date.now());
    clock.textContent = phase.text;
    state.textContent = phase.reading
      ? 'Read the questions. Leave your paper blank until writing time.'
      : phase.seconds <= 300
        ? 'Five minutes or less remain. Check each answer.'
        : 'Write on paper. Your timer continues if you leave this page.';
    finish.disabled = phase.reading;
    if (!phase.seconds) {
      stop();
      review();
    }
  };
  const timer = setInterval(tick, 1000);
  const stop = () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', tick);
  };
  document.addEventListener('visibilitychange', tick);
  tick();
  return stop;
}
