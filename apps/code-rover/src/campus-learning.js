import { action, box, codeBlock, disclose, field, group, node, note, status } from './study-tools.js';
import {pipRoute} from './pip-path.js';
import {debugTalk} from './review-lab.js';
import {traceProblem} from './trace-clinic.js';
import {paperCamera} from './paper-camera.js';
import { notebookQueue, drill, writtenExample } from './learning-data.js';
import { notebookCell } from './practice-studio.js';
import { readinessRows, weakest, explain, corrections } from './recall.js';
import { secondAnswer } from './paper-partner.js';
import { lecturePaper } from './deck.js';
import { topic, today, traceCard } from './study-bank.js';
import { infer, topics } from './inference.js';
import { playlist } from './field-test.js';
import { requires, aim } from './mission-control.js';
import { mastery } from './flight-coach.js';

export function dailyRoute(data, w, day = today()) {
  const next = playlist(data, w, day)[0];
  const prerequisite = requires[w - 1];
  if (next.score > 0)
    return {
      w: next.w,
      mode: ['delay', 'retry'].includes(next.type) ? 'mix' : next.type,
      why: next.why,
      time: next.type === 'written' ? 15 : 5,
    };
  const prior = readinessRows(data, day)[prerequisite - 1];
  if (prerequisite !== w && prior.last && !prior.hit)
    return { w: prerequisite, mode: 'mentor', why: 'Revisit the foundation for ' + topic(w), time: 5 };
  if (data['week-' + w]?.solved)
    return { w, mode: 'papers', why: 'Rebuild a solution away from the editor', time: 10 };
  return { w, mode: day % 2 ? 'book' : 'hands', why: 'Explore ' + topic(w) + ' before your mission', time: 5 };
}

export function dailyCard({ player, week, open }) {
  const d = player.data;
  const next = dailyRoute(d, week);
  const practiced = mastery(d);
  const title = node('strong', 'Today  /  ' + next.time + ' min  /  ' + aim(next.w));
  const road = disclose(
    'From first program to independent engineer',
    note('A filled star means two successful days and a separate transfer check. Nothing is locked.'),
  );
  for (const [label, lo, hi] of [
    ['Foundations', 1, 4],
    ['Working with data', 5, 7],
    ['Modelling', 8, 11],
    ['Systems', 12, 14],
  ]) {
    const rows = practiced.slice(lo - 1, hi);
    const count = rows.filter((r) => r.strong).length;
    road.append(
      node('strong', label + ' · ' + count + ' / ' + rows.length + ' independent'),
      group(
        ...rows.map((r) =>
          action('pathWeek' + r.w, (r.strong ? '★ ' : '☆ ') + aim(r.w), () => open('campus', r.w)),
        ),
      ),
    );
  }
  return box(
    title,
    note(next.why),
    group(
      action('dailyMission', 'Start today’s practice', () => open(next.mode, next.w)),
      action('visitPip', 'Ask Pip', () => open('mentor', week)),
    ),
    road,
  );
}

export function coaching(data, w, query, turn = 0, last = -1, variant = turn) {
  const issue = notebookQueue(data).find((x) => x.week === w && !x.retried);
  const prior = requires[w - 1];
  const evidence = readinessRows(data)[w - 1];
  // Only a request for another hint carries the current subject and hint level.
  const request = query.trim().toLowerCase().replace(/[?!.]+$/, '').replace(/\s+/g, ' ');
  const follow = /^(?:simpler|again|more|why|hint|example|explain|another|next|help|explain that|(?:a |another |next |simpler )(?:hint|example))(?:,? please)?$/.test(request);
  const inferred = infer(query);
  const review = request === 'help with my mistakes';
  const idx = inferred >= 0 ? inferred : follow && last >= 0 ? last : review || follow ? issue?.index ?? -1 : -1;
  const subject = topics[idx];
  const level = follow && idx === last ? Math.min(2, turn) : 0;
  const inferredWeek = [4, 3, 2, 5, 4, 1, 5, 8, 3][idx];
  const use = subject && w < inferredWeek ? inferredWeek : w;
  const n = 3 + (variant % 17);
  const example =
    idx === 6
      ? {
          code: 'left = [' + n + ', 2]\nright = left\nright[0] += 1\nprint(left[0])',
          answer: String(n + 1),
          why: 'Both names point to one list. Trace the update through either name.',
        }
      : idx === 8
      ? {
          code: 'def boost(x):\n    return x + 2\nvalue = boost(' + n + ')\nprint(value)',
          answer: String(n + 2),
          why: 'The function returns a number. The caller stores and then prints it.',
        }
      : subject
      ? drill(idx, use, (variant + 2) % 17)
      : traceCard(w, 1 + (variant % 17));
  const evidenceLine = issue
    ? 'Your record shows ' + issue.count + ' × ' + issue.label + ' in Week ' + w + '.'
    : evidence.last && !evidence.hit
    ? 'Your last independent prediction for this topic missed.'
    : 'No unresolved run category for this week.';
  const response = subject
    ? [subject[2], subject[3], example.why][level]
    : level === 0
    ? explain(w, 'concept')
    : level === 1
    ? corrections[w - 1]
    : example.steps.map((s) => s[1]).join(' ');
  const unknown = !follow && inferred < 0 && !/stuck|week|practice|prereq|start|mistake/i.test(query);
  return {
    idx,
    level,
    prior,
    use,
    example,
    evidenceLine,
    response:
      (unknown
        ? 'I could not match that question. Here is a check on the selected topic. '
        : subject
        ? 'Check ' + subject[0].toLowerCase() + '. '
        : '') + response,
  };
}

// This conversation deliberately keeps only the current turn and local topic.
// No prompts or code are sent, executed or stored as conversation history.
export function mentor(panel, { player, week: w, open,execute,stop }) {
  const answer = box();
  const question = node('input', '', 'rover-notes');
  question.id = 'askLocal';
  question.maxLength = 350;
  question.placeholder = 'Why is the index out of range?';
  question.setAttribute('aria-label', 'Ask about an error or topic');
  let turn = 0;
  let variant = 0;
  let prior = -1;
  function ask(text) {
    if (!text.trim()) return;
    const reply = coaching(player.data, w, text, turn, prior, variant++);
    prior = reply.idx;
    turn = reply.level + 1;
    const { example: q } = reply;
    const line = status('pipReply');
    const guess = node('input', '', 'rover-notes');
    guess.setAttribute('aria-label', 'Predict the output of Pip’s example');
    guess.id = 'pipTry';
    const check = () => {
      if (!guess.value.trim()) return;
      const ok = guess.value.trim() === String(q.answer);
      line.textContent =
        (ok ? 'Yes. ' : 'The output is ' + q.answer + '. ') + (q.why || q.steps.map((s) => s[1]).join(' '));
    };
    guess.onkeydown = (event) => {
      if (event.key === 'Enter') check();
    };
    answer.replaceChildren(
      note('You · ' + text),
      node('strong', 'Pip  /  ' + aim(reply.use)),
      note(reply.evidenceLine),
      node('div', reply.response),
      codeBlock(q.code),
      guess,
      group(
        action('checkPip', 'Check my prediction', check),
        action('simplerPip', turn < 3 ? 'Simpler, please' : 'Another example', () =>
          ask(turn < 3 ? 'Simpler' : 'Another example'),
        ),
        action('pipFoundation', 'Practise prerequisite · W' + reply.prior, () => open('book', reply.prior)),
      ),
      line,
    );
    question.value = '';
    question.focus({ preventScroll: true });
  }
  question.onkeydown = (event) => {
    if (event.key === 'Enter') ask(question.value);
  };
  const target = box(
    node('strong', 'Ask Pip  /  ' + topic(w), 'rover-title'),
    note('Optional local tutor. Matches questions to course examples. May misread your intention.'),
    note('No cloud service. Only your saved practice categories and answers guide suggestions.'),
    question,
    group(
      action('askPip', 'Ask', () => ask(question.value)),
      action('whyPip', 'Review my mistakes', () => ask('Help with my mistakes')),
      action('pipClinic','Trace and repair',()=>open('clinic',w)),
      action('pipTrace', 'Find the first difference', () => open('compare', w)),
    ),
  );
  const wrong=player.data['lens-'+w]?.mistake;
  if(wrong){
    const [seed,index,v]=wrong;
    const q=traceProblem(w,seed);
    target.append(node('strong','Your last hand trace · '+['a','b','result'][index]),note('You wrote '+v+'. Which assignment first affects that value?'),disclose('Review the difference',codeBlock(q.code),note(q.why+' The value was '+q.values[index]+'.')));
  }
  const prereq = requires[w - 1];
  const row = readinessRows(player.data)[prereq - 1];
  panel.append(
    target,
    answer,
    pipRoute(player,w,open,execute,stop),
    debugTalk(w,player.data['lens-'+w]?.mistake,open),
    box(
      node('strong', 'Foundation  /  ' + aim(prereq)),
      note(row.state),
      action('prerequisiteCheck', 'Check this skill', () => open('daily', prereq)),
      action('predictChanges', 'Trace a program by hand', () => open('traceLab', w)),
    ),
  );
}

const reasoning = [
  'Count fixed costs separately from repeating costs.',
  'Make the conversion visible before subtraction.',
  'Separate whole panels from the unusable remainder.',
  'Compare the two loop conditions at equality.',
  'Construct a fresh list by position instead of slicing.',
  'Update one running total as you read each line.',
  'Create a missing count before incrementing.',
  'Taking an axis selects one position across every row.',
  'Name the inclusive mask first, then filter.',
  'Measure the gap before expressing it in reference units.',
  'A signed displacement can be negative.',
  'Every update belongs to the current instance.',
  'A counter makes the strict boundary visible.',
  'Stop before the next cost exceeds the initial budget.',
];
export function paperStage(w, i) {
  const v = 1 + ((w * 3 + 7 * i) % 20);
  const q = lecturePaper(w, v);
  if (w < 3) {
    const n = v + 3;
    const other =
      w === 1
        ? 'packs = 5\ncells = packs * ' + n + '\nprint(cells + 3)'
        : 'text = "42"\nreading = int(text)\nprint(reading - ' + n + ')';
    return {
      ...q,
      v,
      other,
      marks: [
        'Use valid Python and print the result.',
        ...(w === 1
          ? q.marks.slice(0, 2)
          : ['Convert the text reading to an integer.', 'Subtract the given offset exactly once.']),
      ],
      reason: reasoning[w - 1],
      check: { call: 'Printed output', expected: w === 1 ? 5 * n + 3 : 42 - n },
    };
  }
  return { ...q, v, other: secondAnswer(w, v), reason: reasoning[w - 1], check: writtenExample(w, v) };
}
export function paperJourney(panel, ctx) {
  const { week: w, player, open } = ctx;
  const key = 'cadet-' + w;
  const record = () => (player.data[key] ??= {});
  const root = node('div', '', 'rover-stack');
  const levels = ['Worked structure', 'Logic cue', 'Blank paper'];
  const next = levels.findIndex((_, i) => !(player.data[key]?.inkPass & (1 << i)));
  const weak = weakest(player.data, w, 1, undefined, w)[0].w;
  const choose = field(
    'inkLevel',
    'Writing support',
    levels.map((x, i) => [i, x]),
    next < 0 ? 2 : next,
    (v) => edit(+v),
  );
  const controls = group(
    action('targetPaper', 'Work on ' + topic(weak), () => open('papers', weak)),
    action('timedJourney', 'Personalised mock or full timed exam', () => open('mock', w)),
    action('examRecord', 'Review my evidence', () => open('evidence', w)),
  );
  panel.append(
    box(
      node('strong', 'From a plan to blank paper  /  ' + aim(w), 'rover-title'),
      note('Write first. Compare a transcription, mark the reasoning, then try less support.'),
      controls,
    ),
    choose,
    root,
  );
  let camera, current;
  function edit(i) {
    ctx.stop();
    if(current!==i){
      camera?.clear();
      camera=paperCamera();
      current=i;
    }
    const item = paperStage(w, i);
    const k = 'ink' + i;
    const scratch = notebookCell(
      'inkCopy',
      'Transcription of your paper answer',
      player.data[key]?.[k] ?? '',
      (text) => {
        record()[k] = text;
        player.save();
      },
      7,
    );
    scratch.maxLength = 3200;
    const out = status('inkOutcome');
    function reveal() {
      scratch.readOnly = true;
      const evidence=note('Correctness · no transcription tested. An example alone cannot prove every case.');
      const syntaxStatus=note('Syntax · compare the punctuation and indentation on paper.');
      const reasoningStatus=note('Reasoning · '+item.reason);
      const marks = item.marks.map((m, j) => {
        const label = node('label');
        const cb = node('input');
        cb.type = 'checkbox';
        cb.id = 'inkMark' + j;
        label.append(cb, node('span', (j ? ' Reasoning' : ' Syntax') + ' · ' + m));
        return label;
      });
      const run = action('inkExecute', 'Test my transcription', async () => {
        const prefix = w === 8 || w === 9 ? 'import numpy as np\n' : '';
        const result = await ctx.execute(prefix + scratch.value, out, item.check.check);
        if(!out.isConnected)return;
        if(!result){
          syntaxStatus.textContent=/SyntaxError|IndentationError|TabError/.test(out.textContent)?'Syntax · compare the reported line with your paper.':'Syntax · check the Python message below.';
          evidence.textContent='Correctness · no result from this run.';
          return;
        }
        syntaxStatus.textContent='Syntax · Python accepted the transcription. Check the handwritten copy separately.';
        if (result) {
          const passes = w < 3 ? result.text.trim() === String(item.check.expected) : result.checks[0];
          evidence.textContent='Correctness · '+(passes?'the reference example passed. Try a boundary next.':'the reference result differs. Trace the first changed value.');
          out.textContent =
            (passes ? 'Example passed. ' : 'Revisit this example. ') +
            item.check.call +
            ' → ' +
            JSON.stringify(item.check.expected);
        }
      });
      run.disabled = !scratch.value.trim();
      const tally = status('inkTally');
      const keep = action('keepInk', 'Record practice marks', () => {
        const row = record();
        const [syntax, first, second] = marks.map((label) => Number(label.firstChild.checked));
        row.guide = syntax;
        row.handScore = first + second;
        const passed = syntax + first + second === 3;
        if (passed) row.inkPass = (row.inkPass || 0) | (1 << i);
        player.save();
        tally.textContent =
          'Self-marked · syntax ' +
          syntax +
          ' / 1 · logic ' +
          (first + second) +
          ' / 2. ' +
          (passed ? 'Completed with ' + levels[i].toLowerCase() + '.' : 'Check the missing criteria.');
      });
      root.replaceChildren(
        note(item.prompt),
        compare(camera.panel,box(
          node('strong', 'My paper transcription'),
          scratch,
          group(run, action('inkStop', 'Stop', ctx.stop)),
          out,reasoningStatus,syntaxStatus,evidence,
          disclose('Compare both approaches',
          codeBlock(item.code),
          codeBlock(item.other)),
        )),
        box(
          note('Unofficial self-marks. Writing assistance never increases independent credit.'),
          ...marks,
          keep,
          tally,
        ),
        group(
          action('retryInk', 'Return to this draft', () => edit(i)),
          action('lessInk', i < 2 ? 'Try with less support' : 'Try a transfer question', () => {
            if (i === 2) return open('crossing', w);
            choose.querySelector('select').value = String(i + 1);
            edit(i + 1);
          }),
        ),
      );
    }
    const form = box(
      node('strong', levels[i] + (player.data[key]?.inkPass & (1 << i) ? ' · previously completed' : '')),
      note(item.prompt),
    );
    if (i === 0)
      form.append(
        codeBlock(
          item.code.split('\n')[0] +
            (w < 3
              ? '\n# calculate the new value\n# print the result'
              : '\n    # plan the calculation\n    # update or return the result'),
        ),
      );
    if (i < 2) form.append(note(item.marks[1]));
    form.append(
      compare(camera.panel,box(node('strong','My Python transcription'),scratch)),
      action('sealInk', 'Finish and compare', () => {
        if (scratch.value.trim() || confirm('Review a handwritten answer left on paper?')) reveal();
      }),
    );
    root.replaceChildren(form);
  }
  function compare(left,right){
    const pair=node('div','','rover-grid');
    pair.append(left,right);
    return pair;
  }
  edit(next < 0 ? 2 : next);
  return ()=>camera?.clear();
}
