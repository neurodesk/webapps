import {revisionSet} from './exam-focus.js';
import {handwrittenSet,prepareHandwriting,deliverHandwriting,saveHandwriting} from './handwritten.js';
import {rehearsalCard} from './pip-path.js';
import {drill} from './learning-data.js';
import {mockTopics} from './paper-partner.js';
import { secondAnswer } from './paper-partner.js';
import { fullPaper, totalMarks, objectivesPanel } from './full-paper.js';
import { action, box, codeBlock, disclose, field, group, node, note, status } from './study-tools.js';
import { today, topic } from './study-bank.js';
import {
  confidence,
  explain,
  markingExample,
  paperQuestion,
  readinessRows,
  recordAttempt,
  weakest,
} from './recall.js';
import { writtenExample } from './learning-data.js';

const slot = 'engg1001:mock:1';
const heading = (s) => node('strong', s, 'rover-title');
const choices = confidence.map((c, i) => [i, c]);
const traceGrade = (q, v) => v.trim() === q.answer;
const advice =
  'Practice guide only. Mark syntax separately from the two reasoning criteria. This is not an official exam rubric.';
function rubric(task, id) {
  const rows = task.marks.map((text, i) => {
    const input = node('input');
    input.type = 'checkbox';
    input.id = id + i;
    const label = node('label');
    label.append(input, node('span', (i ? ' Logic · ' : ' Syntax · ') + text));
    return { input, label };
  });
  return {
    box: box(...rows.map((r) => r.label)),
    mask: () => rows.reduce((n, r, i) => n + (r.input.checked ? 4 >> i : 0), 0),
  };
}
export function marking(panel, ctx) {
  const w = ctx.week;
  let v = 1 + Math.floor(Math.random() * 20);
  const card = box();
  function show() {
    const q = markingExample(w, v),
      marks = rubric(q.task, 'markExample'),
      result = status('calibration');
    card.replaceChildren(
      note('Sample ' + v + ' · ' + topic(w)),
      node('p', q.task.prompt),
      codeBlock(q.code),
      marks.box,
      action('gradeSample', 'Compare my marks', () => {
        const mark = marks.mask();
        result.replaceChildren(
          node('strong', mark === q.mask ? 'Your marks agree with the guide.' : 'Compare the three criteria.'),
          ...q.task.marks.map((text, i) => note((q.mask & (4 >> i) ? '1' : '0') + ' / 1 · ' + text)),
          note(q.why),
          codeBlock(q.task.code),
          action('nextMarker', 'Another response', () => {
            v = 1 + ((v - 1 + 1 + Math.floor(Math.random() * 19)) % 20);
            show();
          }),
        );
      }),
      result,
    );
  }
  panel.append(heading('You are the marker'), note(advice), card);
  show();
}
function timer(label, end, finish) {
  const tick = () => {
    const seconds = Math.max(0, Math.ceil((end - Date.now()) / 1000));
    label.textContent = Math.floor(seconds / 60) + ' min ' + String(seconds % 60).padStart(2, '0') + ' s';
    if (!seconds) {
      clearInterval(loop);
      finish();
    }
  };
  const loop = setInterval(tick, 1000);
  tick();
  return () => clearInterval(loop);
}
export function daily(panel, ctx) {
  const { player, week } = ctx;
  const day = today(),
    queue = weakest(player.data, week, 3, day, week);
  const remaining = queue.filter((r) => r.last !== day);
  const clock = node('strong'),
    challenge = box(),
    feedback = status('dailyResult');
  let stop,
    score = 0,
    index = 0;
  panel.append(
    heading('Five-minute check-in'),
    note(
      'Pick your confidence before checking. The first attempt per topic today sets the next review. The timer is a guide.',
    ),
    clock,
    challenge,
    feedback,
  );
  function next() {
    const item = remaining[index];
    if (!item) {
      stop?.();
      clock.textContent = '';
      challenge.replaceChildren(
        node(
          'strong',
          remaining.length
            ? score + ' / ' + remaining.length + ' traces correct today.'
            : 'All selected topics checked today. Come back tomorrow.',
        ),
        action('seeReadiness', 'Review my evidence', () => ctx.open('readiness')),
      );
      return;
    }
    const w = item.w,
      q = paperQuestion(w, ((day + w * 3) % 20) + 1).trace;
    const input = node('input');
    input.maxLength = 60;
    input.setAttribute('aria-label', 'Exact output');
    input.id = 'dailyGuess';
    let certain = 1;
    const commit = action('dailySubmit', 'Commit prediction', () => {
      if (!input.value.trim()) {
        input.focus();
        return;
      }
      const right = traceGrade(q, input.value);
      if (right) score++;
      recordAttempt(player.data, w, right, certain, day);
      player.save();
      const row = readinessRows(player.data, day)[w - 1];
      challenge.replaceChildren(
        node('strong', right ? 'Correct · ' + q.answer : 'Printed output · ' + q.answer),
        note('You entered ' + input.value + ' · ' + confidence[certain]),
        ...q.steps.map(([code, reason]) => box(codeBlock(code), note(reason))),
        note(
          right
            ? 'Next check in ' + (row.due - day) + ' day(s).'
            : explain(w, certain === 2 ? 'concrete' : 'rule'),
        ),
        action('dailyNext', 'Continue', () => {
          index++;
          next();
        }),
      );
    });
    challenge.replaceChildren(
      node('strong', topic(w) + ' · ' + (index + 1) + ' / ' + remaining.length),
      codeBlock(q.code),
      note('What exactly will Python print?'),
      input,
      field('dailyConfidence', 'Confidence', choices, certain, (v) => (certain = +v)),
      commit,
    );
  }
  if (remaining.length)
    challenge.append(
      note(remaining.map((r) => topic(r.w)).join(' · ')),
      action('dailyStart', 'Begin five minutes', () => {
        stop = timer(
          clock,
          Date.now() + 300000,
          () => (feedback.textContent = 'Five minutes are up. Finish at your pace.'),
        );
        next();
      }),
    );
  else next();
  return () => stop?.();
}
export function readiness(panel, ctx) {
  const rows = readinessRows(ctx.player.data);
  panel.append(
    heading('Exam readiness'),
    note(
      'First attempts on fresh output questions, one per topic each day. Written marks are self-reported. This is practice evidence, not a predicted grade.',
    ),
    node('strong', rows.filter((r) => r.days >= 2).length + ' / 14 topics recalled on at least two days'),
    group(
      action('personalPaper', 'Make a personal mock', () => ctx.open('mock')),
      action('checkToday', 'Daily recall', () => ctx.open('daily')),
    ),
  );
  panel.append(objectivesPanel(ctx.player.data, ctx.open));
  for (const row of rows) {
    const { w, last, state, hit, certainty, over, tries, days } = row;
    const card = disclose(
      'Week ' + w + ' · ' + topic(w) + ' · ' + state,
      note(
        !last
          ? 'Try a trace without a hint to collect evidence.'
          : days +
              ' / ' +
              tries +
              ' days correct · ' +
              over +
              ' confident misses · Last response was ' +
              (hit ? 'correct' : 'incorrect') +
              ' (' +
              confidence[certainty] +
              ')',
      ),
      note(
        row.syntax == null
          ? 'No written self-mark yet.'
          : 'Last self-mark · Syntax ' + row.syntax + ' / 1 · Logic ' + row.logic + ' / 2',
      ),
      note(explain(w, row.mismatch ? 'concrete' : 'check')),
      group(
        action('', 'Review ' + topic(w), () => ctx.voyage('catchup', w)),
        action('', 'Mark a response', () => ctx.open('marker', w)),
        action('', 'Practise on paper', () => ctx.voyage('paper', w)),
      ),
    );
    if (row.mismatch) card.open = true;
    panel.append(card);
  }
}
export function clearMock() {
  try {
    sessionStorage.removeItem(slot);
  } catch {
    /* no storage */
  }
}
export function mockQuestion({w,v,issue,hand}){
  const q=paperQuestion(w,v);
  if(issue===undefined)return q;
  const trace=hand?rehearsalCard(w,issue,v):drill(issue,w,v);
  return {...q,trace:{...trace,steps:[[0,trace.why]]}};
}
export function readMock(raw, now = Date.now()) {
  if (!raw || raw.length > 550000) return null;
  try {
    const s = JSON.parse(raw);
    const full = [60, 90, 120, 150, 180].includes(s.minutes);
    if (s.minutes !== undefined && !full) return null;
    const hand=s.hand===true;
    if(hand&&(!full||s.end<(s.minutes+5)*60000))return null;
    if (
      !Number.isInteger(s.end) ||
      s.end <= 0 ||
      s.end > now + (full ? (s.minutes+(hand?5:0)) * 60000 : 3600000) + 300000 ||
      !Array.isArray(s.items) ||
      !s.items.length ||
      s.items.length > (full ? 14 : 5) ||
      new Set(s.items.map((r) => r.w)).size !== s.items.length
    )
      return null;
    if (
      !s.items.every(
        (r) =>
          Number.isInteger(r.w) &&
          r.w > 0 &&
          r.w <= 14 &&
          (!full || [1, 2, 3].includes(r.weight)) &&
          (!hand || (r.answer==='' && r.code==='' && r.weight===1)) &&
          (r.issue===undefined||((!full||hand)&&Number.isInteger(r.issue)&&r.issue>=0&&r.issue<=9)) &&
          Number.isInteger(r.v) &&
          r.v >= 1 &&
          r.v <= 20 &&
          [0, 1, 2].includes(r.c) &&
          typeof r.answer === 'string' &&
          r.answer.length <= 60 &&
          typeof r.code === 'string' &&
          r.code.length <= 6000,
      )
    )
      return null;
    return {
      end: s.end,
      ...(hand?{hand}:{}),
      ...(full ? { minutes: s.minutes } : {}),
      submitted: s.submitted === true,
      items: s.items.map(({ w, v, c, answer, code, mark, weight, paper, written,issue }) => ({
        ...(hand?{hand}:{}),
        ...(issue!==undefined?{issue}:{}),
        ...(full ? { weight } : {}),
        w,
        v,
        c,
        answer,
        code,
        paper: !answer.trim() && ['correct', 'incorrect'].includes(paper) ? paper : 'skip',
        written: written === true,
        mark: Number.isInteger(mark) && mark >= 0 && mark <= 7 ? mark : 0,
      })),
    };
  } catch {
    return null;
  }
}
// A missing response contributes no points to this paper. It says nothing
// about earlier work. A paper self-mark is separate from independent recall.
export function recordMarks(data, items) {
  const result = { correct: 0, syntax: 0, logic: 0, weighted: 0, traces: 0, programs: 0 };
  for (const item of items) {
    const { w, answer, paper, mark = 0, code, weight = 1 } = item;
    const typed = answer.trim();
    if (typed || paper === 'correct' || paper === 'incorrect') {
      const right = typed ? traceGrade(mockQuestion(item).trace, answer) : paper === 'correct';
      (data['academy-' + w] ??= {}).needsReview = !right;
      result.traces++;
      result.correct += Number(right);
      result.weighted += weight * Number(right);
    }
    if (code.trim() || item.written || mark) {
      const row = (data['cadet-' + w] ??= {});
      row.guide = (mark >> 2) & 1;
      row.handScore = ((mark >> 1) & 1) + (mark & 1);
      result.programs++;
      result.syntax += row.guide;
      result.logic += row.handScore;
      result.weighted += weight * (row.guide + row.handScore);
    }
  }
  return result;
}
export function pendingMock() {
  try {
    return readMock(sessionStorage.getItem(slot));
  } catch {
    return null;
  }
}
export function personalMock(panel, ctx) {
  const { player, week } = ctx;
  let session = pendingMock(),
    stop,
    locked = false;
  const form = box(),
    clock = node('strong'),
    message = status('mockMessage');
  panel.append(heading('Personalised practice paper'), clock, message, form);
  function save() {
    try {
      sessionStorage.setItem(slot, JSON.stringify(session));
    } catch {
      message.textContent = 'This tab cannot save a draft. Stay on this screen until hand-in.';
    }
  }
  function start(through) {
    const chosen = mockTopics(player.data, week, through);
    const seed = crypto.getRandomValues(new Uint32Array(1))[0];
    session = {
      end: Date.now() + chosen.length * 300000,
      items: chosen.map(({ w,issue }, i) => ({ w, ...(issue!==undefined?{issue}:{}), v: 1 + ((seed + i * 3) % 20), answer: '', code: '', c: 1 })),
    };
    save();
    write();
  }
  function review() {
    if (locked) return;
    locked = true;
    stop?.();
    const first = !session.submitted;
    session.submitted = true;
    save();
    clock.textContent = 'Handed in';
    const items = session.items;
    const results = items.map((item) => {
      const { w, v, answer, code, c } = item;
      const { trace, task } = mockQuestion(item),
        right = traceGrade(trace, answer);
      if (first && answer.trim()) recordAttempt(player.data, w, right, c);
      const marks = rubric(task, 'selfMark' + w + '-'),
        out = status('sampleOut' + w);
      const attempted = node('input');
      attempted.type = 'checkbox';
      attempted.id = 'paperCode' + w;
      attempted.checked = !!(item.written || item.mark);
      const writtenLabel = node('label');
      writtenLabel.append(attempted, node('span', ' I wrote code on paper, even if it earned zero.'));
      const criteria = marks.box.querySelectorAll('input');
      attempted.onchange = () => {
        item.written = attempted.checked;
        if (!item.written) {
          criteria.forEach((input) => (input.checked = false));
          item.mark = 0;
        }
        save();
      };
      criteria.forEach((input, i) => {
        input.checked = !!(item.mark & (4 >> i));
        input.onchange = () => {
          item.mark = marks.mask();
          if (!code.trim() && item.mark) attempted.checked = item.written = true;
          save();
        };
      });
      const card = box(
        node(
          'strong',
          topic(w) +
            (item.weight ? ' · ×' + item.weight : '') +
            (answer.trim() ? ' · trace ' + Number(right) + ' / 1' : ''),
        ),
        answer.trim()
          ? note('Your prediction · ' + answer + ' · ' + confidence[c])
          : field(
              'paperTrace' + w,
              'Prediction on paper · Week ' + w,
              [
                ['skip', 'Not attempted'],
                ['correct', 'Correct · 1 mark'],
                ['incorrect', 'Incorrect · 0 marks'],
              ],
              item.paper || 'skip',
              (value) => {
                item.paper = value;
                save();
              },
            ),
        codeBlock(trace.code),
        note('Output · ' + trace.answer),
        note(trace.steps.map((s) => s[1]).join(' ')),
        note(task.prompt),
        code.trim() ? codeBlock(code) : writtenLabel,
        marks.box,
        disclose('One solution', codeBlock(task.code)),
        disclose('Another approach', codeBlock(secondAnswer(w,v)), note(task.marks.slice(1).join(' '))),
      );
      if(session.hand){
        const marking=status('sectionMark'+w);
        const update=()=>{
          const complete=attempted.checked&&['correct','incorrect'].includes(item.paper);
          const score=Number(item.paper==='correct')+[...criteria].filter(c=>c.checked).length;
          marking.textContent=score+' / 4 · '+(complete?'Both parts marked.': 'Mark both attempted parts to add this topic to your paper history.');
        };
        card.addEventListener('change',update);
        const advice=note('');
        const explainMarks=()=>{
          if(!attempted.checked){advice.textContent='Mark attempted work only.';return;}
          const lost=task.marks.filter((_,i)=>!criteria[i].checked);
          advice.textContent=(item.paper==='incorrect'?'Prediction · compare your trace with the value before printing. ':'')+
            (lost.length?'One further mark for each of these checks · '+lost.join(' · '):'All three coding criteria met. Try an edge case.');
        };
        card.addEventListener('change',explainMarks);
        explainMarks();
        card.append(marking,advice);
        update();
      }
      if (code.trim())
        card.append(
          action('tryMock' + w, 'Test my own answer on one example', async () => {
            const example = writtenExample(w, v);
            const prefix = w === 8 || w === 9 ? 'import numpy as np\n' : '';
            const reply = await ctx.execute(prefix+code, out, example.check);
            if (reply)
              out.textContent =
                (reply.checks[0] ? 'Example passes · ' : 'Recheck · ') +
                example.call +
                ' should give ' +
                JSON.stringify(example.expected) +
                '. This checks just one case.';
          }),
          out,
        );
      return card;
    });
    player.save();
    form.replaceChildren(
      note(
        advice +
          ' Mark any paper predictions and code below. Skipped parts earn no points here and keep your previous revision record. Your paper stays in this tab until you record your marks or discard it.',
      ),
      ...results,
      action('saveMarks', 'Record my self-marks', () => {
        const { correct, syntax, logic, weighted, traces, programs } = recordMarks(player.data, items);
        if(session.hand){
          saveHandwriting(player.data,session);
          const marked=items.filter(r=>r.written&&['correct','incorrect'].includes(r.paper));
          const practise=marked.filter(r=>r.paper==='incorrect'||r.mark!==7);
          if(marked.length)form.append(revisionSet(items,mockQuestion,ctx.open),box(node('strong','Your next revision'),
            note('First-answer checks scheduled in 7 and 28 days for '+marked.length+' marked topics.'),
            ...practise.map(r=>action('rebuildW'+r.w,'Practise W'+r.w+' · '+topic(r.w),()=>ctx.open('practice',r.w))),
            action('calendarAfterExam','Open revision calendar',()=>ctx.open('mistakes',Math.max(...marked.map(r=>r.w))))));
        }
        player.save();
        clearMock();
        form.querySelectorAll('input, select, #saveMarks').forEach((input) => (input.disabled = true));
        form.querySelector('#closeMockReview').hidden = true;
        message.textContent =
          (session.minutes ? (session.hand?'Handwritten self-mark ':'Weighted practice score ') + weighted + ' / ' + totalMarks(items) + ' · ' : '') +
          'Traces ' +
          correct +
          ' / ' +
          traces +
          ' attempted · Self-rated syntax ' +
          syntax +
          ' / ' +
          programs +
          ' attempted · Logic ' +
          logic +
          ' / ' +
          programs * 2;
      }),
      action('closeMockReview', 'Discard paper', () => {
        if (window.confirm('Close this paper and discard any unrecorded marks?')) {
          clearMock();
          ctx.open('readiness');
        }
      }),
      action('', 'Review my evidence', () => ctx.open('readiness')),
      ...(session.hand?[action('afterWriting','Open my semester record',()=>ctx.open('proof')),action('repairWriting','Trace practice',()=>ctx.open('practice'))]:[]),
    );
  }
  function write() {
    if (session.hand) {
      stop=deliverHandwriting(session,mockQuestion,form,clock,message,review,action('discardMock','Discard draft',()=>{
        if(confirm('Discard this practice paper?')){clearMock();ctx.open('readiness')}
      }));
      return;
    }
    form.replaceChildren(
      note(
        (session.minutes
          ? session.minutes +
            ' minutes · ' +
            totalMarks(session.items) +
            ' practice marks. Write on paper or type. You can self-mark a paper answer without transcribing it.'
          : 'Five minutes per topic. You can also mark paper answers after hand-in.') +
          ' No hints or execution here. Drafts stay in this tab until you record marks or discard. The timer keeps running if you leave.',
      ),
    );
    for (const item of session.items) {
      const { w } = item,
        { trace, task } = mockQuestion(item);
      const input = node('input'),
        text = node('textarea', '', 'rover-notes');
      input.maxLength = 60;
      input.value = item.answer;
      input.id = 'mockOutput' + w;
      input.setAttribute('aria-label', 'Printed output for ' + topic(w));
      text.rows = 6;
      text.maxLength = 6000;
      text.spellcheck = false;
      text.autocomplete = 'off';
      text.autocapitalize = 'off';
      text.value = item.code;
      text.setAttribute('aria-label', 'Written response for ' + topic(w));
      const change = (key, value) => {
        if (Date.now() >= session.end) return review();
        item[key] = value;
        save();
      };
      text.oninput = () => change('code', text.value);
      input.oninput = () => change('answer', input.value);
      form.append(
        box(
          node('strong', topic(w) + (item.weight ? ' · ' + item.weight * 4 + ' marks · ×' + item.weight : '')),
          note('Predict the output exactly.'),
          codeBlock(trace.code),
          input,
          field('mockConfidence' + w, 'Confidence', choices, item.c, (v) => change('c', +v)),
          note(task.prompt),
          text,
        ),
      );
    }
    form.append(
      group(
        action('mockSubmit', 'Hand in', () => {
          if (
            session.items.some((q) => !q.answer.trim() || !q.code.trim()) &&
            !window.confirm('Hand in with unanswered questions?')
          )
            return;
          review();
        }),
        action('discardMock', 'Discard draft', () => {
          if (window.confirm('Discard this practice paper?')) {
            clearMock();
            ctx.open('readiness');
          }
        }),
      ),
    );
    stop = timer(clock, session.end, review);
  }
  if (session?.submitted) review();
  else if (session) write();
  else {
    let through = week;
    const list = note('');
    function refresh() {
      list.textContent = mockTopics(player.data, week, through)
        .map((r) => topic(r.w) + ' · ' + r.state)
        .join(' / ');
    }
    form.append(
      note(
        'Select up to three topics automatically from repeated coding mistakes, recent attempts, overdue recall and confidence. You can limit the syllabus.',
      ),
      field(
        'mockScope',
        'Include content through',
        Array.from({ length: 14 }, (_, i) => [i + 1, 'Week ' + (i + 1)]),
        through,
        (v) => {
          through = +v;
          refresh();
        },
      ),
      list,
      action('mockStart', 'Start my timed paper', () => start(through)),
      prepareHandwriting((minutes,limit)=>{
        session=handwrittenSet(player.data,limit,minutes,crypto.getRandomValues(new Uint16Array(1))[0]);
        save();
        write();
      },()=>through),
      fullPaper(ctx, (paper) => {
        if (!paper) return;
        session = paper;
        save();
        write();
      }),
      objectivesPanel(player.data, ctx.open),
    );
    refresh();
  }
  return () => stop?.();
}
