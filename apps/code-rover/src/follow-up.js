import { today, topic, traceCard } from './study-bank.js';
import { status, action, box, codeBlock, node, note, group, field } from './study-tools.js';
import { readinessRows } from './recall.js';
import { transferState } from './pathways.js';

// Keep these three prompts outside the 1–20 practice and replay sets.
export const sampleAt = (w, stage) => traceCard(w, [29, 34, 39][stage]);
export const scoreText = (value) => ['Pending', 'Missed', 'Correct'][value];
export function saveCheck(player, w, index, hit, day = today()) {
  const d = (player.data['trail-' + w] ??= {});
  // A new initial prompt can replace an unfinished pair from an earlier day.
  const prior = d.recall;
  const r = prior && !(index === 0 && prior[0] < day && !prior[2]) ? prior : [day, 0, 0, 0, 0];
  if (index === 0 && !r[1]) r[1] = 1 + Number(hit);
  else if (index === 1 && r[1] && !r[2] && day === r[0]) r[2] = 1 + Number(hit);
  else if (index === 2 && r[2] && !r[4] && day >= r[0] + 7) {
    r[3] = day;
    r[4] = 1 + Number(hit);
  } else return false;
  d.recall = r;
  player.save();
  return true;
}
export const dueForLater = (r, day = today()) => !!(r?.[2] && !r[4] && day >= r[0] + 7);
export function sequence(data, w, last, day = today()) {
  const rows = readinessRows(data, day);
  return rows
    .slice(0, last)
    .map((item) => {
      const n = item.w,
        t = transferState(data, n),
        r = data['trail-' + n]?.recall;
      const d = data['flight-' + n] || {};
      const overdue = dueForLater(r, day);
      const trouble = (d.issue0 || 0) + (d.issue1 || 0) > (d.hits || 0) || r?.[4] === 1 || item.mismatch;
      const [score, route, why] = overdue
        ? [110, 'follow', 'Seven-day check due']
        : t.needsWork
        ? [99, 'transfer', t.text]
        : trouble
        ? [88, 'visual', 'Trace a recent misconception']
        : item.last && item.due <= day
        ? [76, 'daily', item.state]
        : t.python && !t.paired
        ? [64, 'paper', 'Try without Run']
        : !data['week-' + n]?.solved
        ? [52, 'book', 'Unfinished weekly practice']
        : !r?.[2]
        ? [44, 'follow', 'Compare two independent attempts']
        : [23, 'paper', 'Write from memory'];
      return { w: n, score: score + (n <= w ? 10 : 0), route, why };
    })
    .sort((a, b) => b.score - a.score || Math.abs(a.w - w) - Math.abs(b.w - w));
}
export function journey(panel, { player, week, open }) {
  panel.append(group(action('studyDates','My revision calendar',()=>open('revision',week)),action('paperChange','Transfer a mission to paper',()=>open('crossing',week)),action('myGraph','My knowledge graph',()=>open('graph',week))));
  panel.append(group(action('longMock','Personalised and full practice papers',()=>open('mock',week)),action('stepPractice','Pen tracing · spot the first mistake',()=>open('traceLab',week)),action('objectives','Review learning objectives',()=>open('readiness',week))));
  panel.append(action('joinCup','Exam Championship · five-minute paper',()=>open('cup',week)));
  const d = player.data,
    day = today();
  const exam = [5, 14]
    .filter((k) => d['flight-' + k]?.date >= day)
    .sort((a, b) => d['flight-' + a].date - d['flight-' + b].date)[0];
  let last = exam || Math.max(week, 1);
  const list = box();
  function show() {
    const dated = d['flight-' + last]?.date,
      days = dated >= day ? dated - day : 0;
    const schedule = sequence(d, week, last);
    list.replaceChildren(
      node('strong', dated >= day ? days + ' days until your assessment' : 'Your next practice sessions'),
    );
    schedule.forEach((row, i) => {
      const when =
        dated >= day
          ? new Date((day + Math.floor((i * Math.max(1, days)) / last)) * 86400000).toISOString().slice(0, 10)
          : 'Session ' + (i + 1);
      list.append(
        group(
          note(when + ' · ' + row.why),
          action('takeReview' + i, 'W' + row.w + ' · ' + topic(row.w), () => open(row.route, row.w)),
        ),
      );
    });
  }
  const limits = [...new Set([week, 5, 14])];
  panel.append(
    node('strong', 'My revision journey', 'rover-title'),
    group(
      field(
        'journeyRange',
        'Coverage',
        limits.map((k) => [k, 'Weeks 1–' + k]),
        last,
        (v) => {
          last = +v;
          show();
        },
      ),
      action('setDates', 'Set exam dates', () => open('revision')),
      action('journeyMock', 'Practise a mock', () => open('mock')),
    ),
    note('Reordered after each visit using your recall, attempts and paper criteria.'),
    list,
  );
  show();
}
export function follow(panel, { player, week: w, open }) {
  function draw() {
    const d = (player.data['trail-' + w] ??= {}),
      r = d.recall || [0, 0, 0, 0, 0];
    const progress = box(
      node('strong', 'Week ' + w + ' · ' + topic(w), 'rover-title'),
      note(
        'First response · ' +
          scoreText(r[1]) +
          '   /   After explanation · ' +
          scoreText(r[2]) +
          '   /   After a week · ' +
          scoreText(r[4]),
      ),
    );
    const actions = group(
      action('toJourney', 'My revision journey', () => open('journey')),
      action('toChapter', 'Read this chapter', () => open('book', w)),
    );
    panel.replaceChildren(progress);
    if (d.previewed)
      panel.append(
        note(
          'You’ve seen the class follow-up. You can practise here, but this topic is excluded from matched class results.',
        ),
      );
    if (r[4] || (r[2] && !dueForLater(r))) {
      panel.append(
        note(
          r[4]
            ? 'All three attempts recorded on this device. Try applying it on paper.'
            : 'The follow-up opens on ' + new Date((r[0] + 7) * 86400000).toISOString().slice(0, 10) + '.',
        ),
        actions,
      );
      return;
    }
    if (r[1] && !r[2] && r[0] !== today()) {
      panel.append(
        note('The first two checks go together on the same day.'),
        action('beginAgain', 'Restart this unfinished pair', () => {
          delete d.recall;
          player.save();
          draw();
        }),
        actions,
      );
      return;
    }
    const step = !r[1] ? 0 : !r[2] ? 1 : 2,
      q = sampleAt(w, step);
    const input = node('input'),
      out = status('followResult');
    input.id = 'followPrint';
    input.setAttribute('aria-label', 'Exact output');
    const send = action('followCommit', 'Commit my first answer', () => {
      if (!input.value.trim()) return;
      const hit = input.value.trim() === q.answer;
      if (!saveCheck(player, w, step, hit)) {
        draw();
        return;
      }
      input.disabled = send.disabled = true;
      out.textContent = (hit ? 'Correct. ' : 'Expected ' + q.answer + '. ') + q.steps.at(-2)[1];
      panel.append(
        ...q.steps.map(([line, why]) => box(codeBlock(line), note(why))),
        action('followNext', step === 0 ? 'Try a different input' : 'View record', draw),
      );
    });
    panel.append(
      node('strong', ['First attempt', 'After the explanation', 'Seven-day recall'][step]),
      note('Predict the printed result without running Python. First attempts stay on this device.'),
      codeBlock(q.code),
      group(input, send),
      out,
      actions,
    );
  }
  draw();
}
