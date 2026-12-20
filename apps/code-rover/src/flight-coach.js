import {semesterRecord} from './pip-path.js';
import { flashcards,forecastView } from './revision-room.js';
import { notebookQueue, drill } from './learning-data.js';
import { readinessRows, names, explain } from './recall.js';
import { today, topic, traceCard } from './study-bank.js';
import { action, box, group, note, disclose, node, status, codeBlock } from './study-tools.js';
import { cue } from './crew-audio.js';

// No written self-marks, assisted completions or classroom points contribute.
export const experimentFor = (w) => [0, 0, 2, 1, 0, 1, 2, 3, 4, 4, 4, 5, 6, 1][w - 1];
export const labRecord = (i) => 'orbit-' + [1, 4, 3, 8, 9, 12, 13][i];

export function mastery(data) {
  return readinessRows(data).map((r) => {
    const transfer = data['flight-' + r.w]?.application?.[3] === 2;
    return {
      w: r.w,
      days: r.days,
      transfer,
      strong: !!(r.hit && r.days >= 2 && transfer),
      visual: !!(data[labRecord(experimentFor(r.w))]?.medals & 1),
    };
  });
}
export function personalCoach({ week: w, player, open }) {
  const mistakes = notebookQueue(player.data).filter((m) => m.week === w && !m.retried);
  const issue = mistakes[0];
  const intro = issue
    ? issue.label + ' · ' + issue.count + ' similar runs this week'
    : 'A short check on ' + topic(w);
  const deck = box();
  let version = today() % 20;
  function next() {
    const q = issue ? drill(issue.index, w, version) : traceCard(w, version + 1);
    const answer = node('input', '', 'rover-notes');
    answer.setAttribute('aria-label', 'Your prediction');
    answer.placeholder = 'What will it print?';
    const result = status('coachResult');
    const hints = box();
    const alternative = action('coachAlternative', 'Explain another way', () => {
      const example = traceCard(w, ((version + 5) % 20) + 1);
      hints.replaceChildren(
        note(explain(w, 'concrete')),
        node('strong', 'A different example · trace each line'),
        ...example.steps.map(([line, why]) => box(codeBlock(line), note(why))),
      );
    });
    const check = action('coachCheck', 'Test prediction', () => {
      if (!answer.value.trim()) return;
      const ok = answer.value.trim() === String(q.answer);
      const reason = q.why || q.steps.at(-2)[1];
      if(!ok)hints.replaceChildren(note('Your prediction · '+answer.value.trim()),
        ...((q.steps||[]).map(([code,why],j)=>box(codeBlock(code),note('Line '+(j+1)+' · '+why)))),
        note('Python prints '+q.answer+'. Compare the first step that differed. Use Visualise to test a variable in your own solution.'));
      if (ok && issue) {
        const row = player.data['log-' + w];
        row['retry' + issue.index] = Math.max(row['retry' + issue.index] || 0, issue.count);
        player.save();
      }
      result.textContent = ok ? 'That matches. ' + reason : 'Try tracing one operation at a time. ' + reason;
      cue(ok);
    });
    answer.onkeydown = (e) => {
      if (e.key === 'Enter') check.click();
    };
    deck.replaceChildren(
      codeBlock(q.code),
      answer,
      group(
        check,
        alternative,
        action('coachNew', 'Change the input', () => {
          version = (version + 1) % 20;
          next();
          deck.querySelector('input').focus();
        }),
      ),
      result,
      hints,
    );
  }
  next();
  return disclose(
    'Prediction practice · ' + intro,
    note('Guided practice. Check your own program using Visualise in a mission.'),
    deck,
    group(
      action('coachPractice', 'Independent check', () => open('daily', w)),
      action('myMastery', 'My independent record', () => open('proof', w)),
    ),
  );
}
export function proof(panel, ctx) {
  const rows = mastery(ctx.player.data);
  panel.append(
    node(
      'strong',
      'Independent practice · ' + rows.filter((r) => r.strong).length + ' / 14 topics',
      'rover-title',
    ),
    note(
      'A star requires correct first predictions on two separate days, a correct latest prediction and a successful first seven-day application. A visual badge belongs to its model and appears in each week using it. Everything here is private practice.',
    ),
    semesterRecord(ctx),forecastView(ctx),flashcards(ctx),personalCoach(ctx),
    group(
      action('proofCheck', 'Daily check', () => ctx.open('daily', ctx.week)),
      action('proofMix', 'Due challenges', () => ctx.open('mix', ctx.week)),
    ),
  );
  for (const r of rows) {
    panel.append(
      box(
        node('strong', (r.strong ? '★ ' : '') + names[r.w - 1][1]),
        note(
          r.days +
            ' days correct · ' +
            (r.transfer ? 'delayed challenge passed' : 'awaiting a delayed pass') +
            (r.visual ? ' · visual badge' : ''),
        ),
        group(
          action('practiseWeek' + r.w, 'Practise this topic', () => ctx.open('hands', r.w)),
          action('paperWeek' + r.w, 'Write it on paper', () => ctx.open('written', r.w)),
        ),
      ),
    );
  }
}
