import {followTopic,recallNeed} from './retention.js';
import { notebookQueue, drill } from './learning-data.js';
import { readinessRows } from './recall.js';
import { topic, today, traceCard } from './study-bank.js';
import { stepExplanation, motion } from './trace-motion.js';
import { action, group, node, status, codeBlock, box, disclose, note } from './study-tools.js';

// A category describes a run, not a diagnosis. Count only weeks the student
// has chosen to include, and keep retry and independent evidence distinct.
export function practiceRoute(data, through, day = today()) {
  const queue = notebookQueue(data).filter((r) => r.week <= through);
  const rows = readinessRows(data, day).slice(0, through);
  return rows
    .map((row) => {
      const w = row.w;
      const issue = queue.find((i) => !i.retried && i.week === w);
      const same = issue ? queue.filter((i) => i.index === issue.index) : [];
      const count = same.reduce((sum, r) => sum + r.count, 0);
      const paper = data['lens-' + w]?.papers?.[0];
      const reasons = [];
      let points = recallNeed(data,w,day);
      if(points)reasons.push(points===5?'Delayed prediction due':'Revisit a delayed prediction');
      if (issue) {
        points += 5 + Math.min(5, count);
        reasons.push(
          issue.label +
            ' · ' +
            count +
            (count === 1 ? ' run' : ' runs') +
            ' across ' +
            same.length +
            (same.length === 1 ? ' week' : ' weeks'),
        );
      }
      if (row.last && !row.hit) {
        points += row.mismatch ? 6 : 4;
        reasons.push(row.state);
      }
      if (paper && paper[1] < 3) {
        points += 3;
        reasons.push('Paper ' + paper[1] + '/4');
      }
      if (row.last && row.due <= day) {
        points += 2;
        reasons.push('Recall due');
      }
      if (!row.last) {
        points++;
        reasons.push('First prediction still to try');
      }
      return {
        w,
        issue,
        points,
        reason: reasons.join(' · ') || 'Keep practising',
        due: row.due,
        tries: row.tries,
      };
    })
    .sort((a, b) => b.points - a.points || (b.issue?.count || 0) - (a.issue?.count || 0) || b.w - a.w)
    .slice(0, 3);
}
export function rehearsalCard(w, issue, seed) {
  const n = 3 + (seed % 17);
  if (issue === 3 && w >= 5)
    return {
      code: 'readings = [2, ' + n + ', ' + (n + 2) + ']\nindex = -1\nprint(readings[index])',
      answer: String(n + 2),
      why: 'Index −1 reads the last value. Count from the right.',
    };
  if (issue === 4 && w >= 4)
    return {
      code: 'fuel = ' + (n + 2) + '\nwhile fuel > ' + n + ':\n    fuel -= 1\nprint(fuel)',
      answer: String(n),
      why: 'The loop stops at equality. The last change happens before the final test.',
    };
  if (issue !== undefined && issue < 8) return drill(issue, w, seed);
  const card = traceCard(w, 1 + (seed % 20));
  return { code: card.code, answer: String(card.answer), why: card.steps.map((s) => s[1]).join(' ') };
}
function walkthrough(card, frames) {
  const source = codeBlock(''),
    where = node('strong'),
    text = note(''),
    display = node('div');
  const lines = card.code.split('\n');
  let pos = 0,
    animation;
  const prev = action('pipBack', 'Back', () => draw(pos - 1));
  const next = action('pipForward', 'Next event', () => draw(pos + 1));
  const end = action('pipEnd', 'Show final state', () => draw(frames.length - 1));
  function draw(i) {
    pos = i;
    const step = frames[pos];
    where.textContent = 'Event ' + (pos + 1) + ' of ' + frames.length + ' · ' + step.event;
    source.textContent = lines
      .map((l, n) => (n + 1 === step.line ? '→ ' : '  ') + (n + 1) + '  ' + l)
      .join('\n');
    text.textContent = stepExplanation(frames, pos) + (step.output ? ' Printed so far · ' + step.output : '');
    animation?.stop();
    animation = motion(step, frames[pos - 1]);
    display.replaceChildren(animation.canvas);
    prev.disabled = !pos;
    end.disabled = next.disabled = pos === frames.length - 1;
  }
  draw(0);
  return box(where, source, group(prev, next, end), text, display);
}
export function pipRoute(player, week, open, execute, stop) {
  const route = practiceRoute(player.data, week);
  const lesson = node('div'),
    deck = box();
  let variant = crypto.getRandomValues(new Uint16Array(1))[0],
    current;
  function ask(item) {
    if (current) stop();
    const card = rehearsalCard(item.w, item.issue?.index, variant++);
    const guess = node('input', '', 'rover-notes'),
      feedback = status('patternFeedback'),
      view = node('div');
    current = feedback;
    guess.id = 'patternGuess';
    guess.maxLength = 100;
    guess.setAttribute('aria-label', 'Predict the printed output');
    const check = action('patternCheck', 'Check prediction', () => {
      if (!guess.value.trim()) {
        guess.focus();
        return;
      }
      const right = guess.value.trim() === card.answer;
      feedback.textContent = (right ? 'Correct. ' : 'Expected ' + card.answer + '. ') + card.why;
      check.disabled = guess.disabled = true;
      const r = item.issue,
        log = player.data['log-' + item.w];
      if (right && r && log?.['issue' + r.index] === r.count) {
        log['retry' + r.index] = r.count;
        player.save();
        feedback.textContent += ' Retry recorded as guided practice.';
      }
      if (right) draw();
    });
    guess.onkeydown = (e) => {
      if (e.key === 'Enter' && !check.disabled) check.click();
    };
    const trace = action('showPattern', 'Animate variable changes', async () => {
      trace.disabled = true;
      const info = status('pipTraceState');
      view.replaceChildren(info);
      const run = await execute(card.code, info, [], { memory: true });
      trace.disabled = false;
      if (current !== feedback || !info.isConnected) return;
      if (run?.events?.length) view.append(walkthrough(card, run.events));
      else if (!info.textContent) info.textContent = 'Another cell is running. Try again when it finishes.';
    });
    lesson.replaceChildren(
      box(
        node('strong', 'Week ' + item.w + ' · ' + topic(item.w)),
        codeBlock(card.code),
        note('Predict before tracing. This is guided practice.'),
        guess,
        group(check, trace, action('stopPattern', 'Stop Python', stop)),
        feedback,
        view,
        group(
          action('newPattern', 'Change the example', () => ask(item)),
          action('schedulePip','Review in 7 and 28 days',()=>{
            followTopic(player.data,item.w,1+(variant-1)%20);
            player.save();
            feedback.textContent='Scheduled on your revision calendar.';
          }),
          action('checkAlone', 'Try an independent check', () => open('daily', item.w)),
        ),
      ),
    );
    guess.focus();
  }
  function draw() {
    deck.replaceChildren(
      ...practiceRoute(player.data, week).map((item) =>
        group(
          action('trainPattern' + item.w, 'Practise W' + item.w + ' · ' + topic(item.w), () => ask(item)),
          note(item.reason),
        ),
      ),
    );
  }
  draw();
  const panel = disclose(
    'Pip’s practice path · through Week ' + week,
    note(
      'Pip uses recorded error categories, first predictions, due checks and paper results. Repeated categories can have different causes. A new run can change this order.',
    ),
    deck,
    lesson,
  );
  panel.open = route.some((r) => r.points > 1);
  return panel;
}
export function semesterRecord(ctx) {
  const rows = readinessRows(ctx.player.data),
    data = ctx.player.data;
  const view = disclose(
    'Semester record · independent, guided and handwritten work',
    note(
      'Independent checks count the first committed prediction per day. Retries and self-marking do not add independent passes. Paper history retains the latest six attempts for each topic.',
    ),
  );
  for (const r of rows) {
    const log = notebookQueue(data).filter((q) => q.week === r.w);
    const marks = data['lens-' + r.w]?.papers || [];
    const text = marks
      .map(
        ([time, n, s]) =>
          new Date(time).toLocaleDateString('en-AU') +
          ' · ' +
          n +
          '/4 · ' +
          ['no cues', 'planning cue', 'guided'][s],
      )
      .join(' / ');
    view.append(
      box(
        node('strong', 'W' + r.w + ' · ' + topic(r.w)),
        note(
          'Independent · ' +
            (r.tries ? r.days + ' of ' + r.tries + ' days correct · ' + r.state : 'no evidence yet'),
        ),
        note(
          'Guided retries · ' +
            (log.length
              ? log.map((q) => q.label + (q.retried ? ' ✓' : ' pending')).join(' · ')
              : 'no recorded categories'),
        ),
        note('Paper · ' + (text || 'no self-marks yet')),
      ),
    );
  }
  return view;
}
