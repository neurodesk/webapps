import { downloadFile } from '@neurodesk/webapp-components/file-io';
import {saveTransfer,transferState} from './pathways.js';
import { diagnostic } from './voyage-data.js';
import { weakest, explain } from './recall.js';
import { today, writing, topic } from './study-bank.js';
import { writtenExample } from './learning-data.js';
import { action, box, group, node, codeBlock, note, status, disclose } from './study-tools.js';
import { createEditor } from './editor.js';

const models = [
  [
    '2 × 3 → 6\n4 + 6 → 10',
    'Two three-cell packs plus a handful of spare cells. Count the packs first.',
    'Adding before multiplying puts the spare cells inside every group.',
  ],
  [
    '"4" ─┐\n"2" ─┴→ "42"',
    'A serial number joins two printed labels. The combined digits make one label.',
    'This sum would require converting both labels to numbers before adding.',
  ],
  [
    'caller x → 4\nmove(x) → 6 → unused',
    'A controller calculates a new set point. The equipment retains its old setting until you apply it.',
    'The return value is discarded. Try x = move(x) to use it.',
  ],
  [
    '1 → 2 → 3 → 4 │ 5',
    'A motor takes four steps to travel from mark 1 to mark 5.',
    'Counting the stop marker adds one extra value.',
  ],
  [
    'a ─┐\nb ─┴→ [4] → [5]',
    'Two readouts show the same battery. Charging through one port changes both.',
    'A separate copy would preserve the original value. Assignment alone shares the list.',
  ],
  [
    '[ ][4][ ] → [4]',
    'Trim the packaging from both sides of a sensor label.',
    'Three counts the padding that strip removes.',
  ],
  [
    'key a → 4\nkey b → missing → 2',
    'An absent sensor uses the configured default.',
    'The value under a is irrelevant when the lookup asks for b.',
  ],
  [
    '1 │ 4 ←\n2 │ 3 ←\n    ↓ 7',
    'A column is one channel sampled at two times. A row is one instant across channels.',
    'Five sums the second row. The selector before the comma controls rows.',
  ],
  [
    '4  5  6\n×  ✓  ✓',
    'An alarm activates only above its trip point.',
    'Three includes the reading exactly on the boundary.',
  ],
  [
    'reference 4 ├────┤\nobserved  8 ├────┴────┤\ngap / reference = 4 / 4',
    'A wheel travels twice its predicted distance. The error is one whole predicted trip.',
    'Fifty percent uses the observed distance as denominator instead of the reference.',
  ],
  [
    't  1 → 3    Δt = 2\nx  4 → 12   Δx = 8\n8 / 2 = 4.0',
    'A vehicle travels eight metres over two seconds. Its average velocity is four metres per second.',
    'The displacement alone omits the elapsed time.',
  ],
  [
    'a → Cart(4) → 6\nb → Cart(4) → 4',
    'Each physical cart has its own odometer.',
    'Updating the first instance does not touch the second.',
  ],
  [
    '16 → 15 → 13 → 10\n    −1   −2   −3',
    'A battery carries its remaining charge into the next time step.',
    'Subtracting only the last loss forgets previous steps.',
  ],
  [
    '4 → 3 → STOP\n   −1   20 > 3',
    'An unaffordable leg ends the entire traverse.',
    'Skipping the expensive leg would need continue. Break ends the loop.',
  ],
];
export function explanation(w, choice, variant = 0) {
  const q = diagnostic(w, variant);
  if (choice === q.key) return 'Correct. ' + q.why;
  const n = 4 + variant;
  const intermediate = [
    'The product is 6, so add 6 to ' + n + '.',
    'Joining the digit ' + n + ' to the digit 2 leaves exactly two digits.',
    'The only assignment to x outside move sets it to ' + n + '.',
    'The values are 1 through ' + n + ' inclusive.',
    'Start with ' + n + ' and increment just once.',
    'There is exactly one non-space character.',
    'The only two candidate values are ' + n + ' and 2.',
    'The selected values are ' + n + ' and 3.',
    'There are only three readings. Just two are above the limit.',
    'The gap equals the reference, so the ratio is exactly 1.',
    'The displacement is ' + 2 * n + ' and the time difference is 2.',
    'No step changes b.x after it is initialised at ' + n + '.',
    'Losses total 6, so subtract 6 from ' + 4 * n + '.',
    'Only one unit is spent before the unaffordable cost of 20.',
  ][w - 1];
  const why = choice === q.trap ? models[w - 1][2] : intermediate;
  return 'You chose ' + q.options[choice] + '. ' + why + ' ' + q.why + ' Python prints ' + q.options[q.key] + '.';
}
const row = (player, w) => (player.data['flight-' + w] ??= {});
export function examples(panel, { week: w, player, open }) {
  const data = row(player, w);
  let variant = 0;
  function draw() {
    const q = diagnostic(w, variant),
      [diagram, analogy] = models[w - 1];
    const result = status('exampleReason'),
      details = node('div', '', 'rover-stack');
    const options = group(
      ...q.options.map((value, i) =>
        action('predictModel' + i, value, () => {
          const correct = i === q.key;
          if (!result.textContent) {
            const metric = correct ? 'hits' : i === q.trap ? 'issue0' : 'issue1';
            data[metric] = Math.min(999, (data[metric] || 0) + 1);
            player.save();
          }
          result.textContent = explanation(w, i, variant);
          const view = box();
          const render = (i) =>
            view.replaceChildren(
              ...[
                [node('strong', 'Diagram · base case'), codeBlock(diagnostic(w).code), codeBlock(diagram)],
                [node('strong', 'In the field'), node('p', analogy)],
                [
                  node('strong', 'Numerical walkthrough'),
                  codeBlock(diagnostic(w).code),
                  codeBlock(diagram),
                  note('Output · ' + diagnostic(w).options[diagnostic(w).key] + '. ' + explain(w, 'rule')),
                ],
              ][i],
            );
          details.replaceChildren(
            group(
              ...['Diagram', 'Engineering analogy', 'Numbers'].map((name, j) =>
                action('lens' + j, name, () => render(j)),
              ),
            ),
            view,
            group(
              action('anotherExample', 'Change the numbers', () => {
                variant = (variant + 1) % 3;
                draw();
              }),
              action('modelPaper', 'Use it on paper', () => open('paper', w)),
            ),
          );
          render(0);
        }),
      ),
    );
    panel.replaceChildren(
      node('strong', q.idea + ' · What will Python print?', 'rover-title'),
      codeBlock(q.code),
      options,
      result,
      details,
      note(
        'Only the first prediction on each example contributes to your local review list. Try every answer to see its explanation.',
      ),
    );
  }
  draw();
}
const levels = ['Run with hints', 'Predict without Run', 'Write without completion', 'Paper only'];
export function fade(panel, ctx) {
  const { week: w, player } = ctx;
  const data = row(player, w),
    task = writing(w, 3),
    example = writtenExample(w, 3);
  let editor,
    level = data.guide || 0;
  function draw() {
    editor?.destroy();
    editor = null;
    ctx.stop();
    data.guide = level;
    player.save();
    const out = status('fadeStatus'),
      body = box(),
      nav = group();
    panel.replaceChildren(
      node('strong', 'Python to paper · ' + (level + 1) + ' / 4 · ' + levels[level], 'rover-title'),
      note('Same question, less assistance each time. Your drafts stay separate.'),
      node('p', task.prompt),
      body,
      out,
      nav,
    );
    const key = ['code', 'labCode', 'notes'][level];
    const run = async () => {
      if (level !== 0) return;
      const code = editor.read();
      const reply = await ctx.execute(code, out, example.check);
      if(reply?.checks[0]&&out.isConnected&&editor.read()===code)saveTransfer(player,w,null);
      if (reply && out.isConnected)
        out.textContent =
          (reply.checks[0] ? 'Example passes. ' : 'Check the result. ') +
          example.call +
          ' should give ' +
          JSON.stringify(example.expected) +
          '. Try a boundary input too.';
    };
    if (level < 3) {
      const cell = node('div', '', 'rover-cell');
      cell.id = 'fadeEditor';
      body.append(
        note(
          level === 0
            ? 'Run your function and inspect one example.'
            : 'Execution is off. Trace the example by hand.',
        ),
        cell,
      );
      editor = createEditor(cell, run, (code) => {
        data[key] = code;
        out.textContent = '';
        player.save();
      });
      editor.open(data[key] ?? (level === 0 ? task.code.split('\n')[0] + '\n    ' : ''));
      const actions = group();
      if (level === 0) actions.append(action('fadeRun', 'Run example', run), action('fadeStop', 'Stop', ctx.stop));
      if (level < 2)
        actions.append(
          action('completeWord', 'Complete word', () => {
            const code = editor.read(),
              word = code.match(/[a-zA-Z_]\w*$/)?.[0];
            const completions = [...new Set(task.code.match(/[a-zA-Z_]\w*/g))].filter(
              (s) => word && s.startsWith(word) && s !== word,
            );
            if (completions.length === 1) editor.reset(code.slice(0, -word.length) + completions[0]);
            else
              out.textContent = completions.length
                ? 'Try a longer prefix · ' + completions.join(', ')
                : 'Type the start of a keyword or name at the end of the cell.';
          }),
        );
      body.append(actions, note('Trace by hand · ' + example.call));
      nav.append(
        action('fadeNext', ['Remove execution', 'Remove completion', 'Remove editor'][level], () => {
          level++;
          draw();
        }),
      );
    } else {
      body.append(
        node('strong', 'Close the laptop for five minutes.'),
        note('Write the program on paper, trace one input and annotate a boundary case. Then check your work.'),
        action('markFade', 'Compare my paper', () => {
          const review = box(
            node('strong', 'One solution'),
            codeBlock(task.code),
            note('Unofficial practice only. Count sound reasoning even in pseudocode.'),
          );
          const checks = task.marks.map((text, i) => {
            const label = node('label'),
              input = node('input');
            input.type = 'checkbox';
            label.append(input, node('span', (i ? ' Logic · ' : ' Syntax · ') + text));
            review.append(label);
            return input;
          });
          review.append(
            action('saveFade', 'Save self-check', () => {
              data.handScore = checks.filter((c) => c.checked).length;
              data.practised = true;
              saveTransfer(player,w,checks.reduce((m,c,i)=>m+(c.checked?1<<i:0),0));
              player.save();
              out.textContent =
                'Recorded ' +
                data.handScore +
                ' / 3. ' +
                (data.handScore < 3 ? 'Try the worked example and repeat.' : 'Paper challenge complete.');
            }),
          );
          body.replaceChildren(review);
        }),
      );
    }
    if (level > 0)
      nav.append(
        action('fadeBack', 'Bring back one aid', () => {
          level--;
          draw();
        }),
      );
    nav.append(action('toExamples', 'Worked examples', () => ctx.open('examples', w)),action('transferCheck','Compare Python and paper',()=>ctx.open('transfer',w)));
  }
  draw();
  return () => editor?.destroy();
}
export function revisionPlan(data, w, last, day = today()) {
  const end = data['flight-' + last]?.date;
  if (!end || end < day) return [];
  const rows = weakest(data, Math.min(w, last), last, day, last);
  const weight = (r) => {
    const x = data['flight-' + r.w] || {};
    return (data['drill-'+r.w]?.needsReview?9:0)+(data['crossing-'+r.w]?.needsReview?8:0)+Math.min(3, Math.max(0, (x.issue0 || 0) + (x.issue1 || 0) - (x.hits || 0))) + (x.handScore < 3 ? 2 : 0)+(transferState(data,r.w).needsWork?6:0);
  };
  rows.sort((a, b) => weight(b) - weight(a));
  const days = Math.max(1, end - day);
  return rows.map((r, i) => ({
    ...r,
    date: day + Math.floor((days * i) / rows.length),
    reason: weight(r) ? 'Review a missed prediction or paper mark' : r.state,
  }));
}
const iso = (d) => new Date(d * 86400000).toISOString().slice(0, 10);
// Some WebKit builds expose the date control as a text field with no
// numeric value. Validate the same calendar day in both implementations.
export function assessmentDay(value){
  if(value==='')return 0;
  if(!/^\d{4}-\d\d-\d\d$/.test(value))return null;
  const d=Date.parse(value+'T00:00:00Z')/86400000;
  return Number.isInteger(d)&&d>0&&d<=2932896&&iso(d)===value ? d : null;
}
export function calendarFile(rows,last,stamp=new Date()){
  const date=d=>iso(d).replaceAll('-','');
  const timestamp=stamp.toISOString().replace(/[-:]/g,'').split('.')[0]+'Z';
  const events=rows.flatMap(r=>['BEGIN:VEVENT','UID:engg1001-'+last+'-'+r.w+'-'+date(r.date)+'@sciget.org','DTSTAMP:'+timestamp,
    'DTSTART;VALUE=DATE:'+date(r.date),'SUMMARY:ENGG1001 practice W'+r.w,
    'URL:https://engg1001.sciget.org/?today=crossing&week='+r.w,'END:VEVENT']);
  return ['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//SciGet//ENGG1001//EN',...events,'END:VCALENDAR',''].join('\r\n');
}
export function revision(panel, { player, week, open }) {
  panel.append(
    node('strong', 'Assessment countdown', 'rover-title'),
    note('Enter your confirmed exam dates. This is a personal practice schedule. Dates use your local calendar.'),
  );
  for (const [last, label] of [
    [5, 'Mid-semester · weeks 1–5'],
    [14, 'Final · weeks 1–14'],
  ]) {
    const data = row(player, last),
      date = node('input'),
      list = node('div', '', 'rover-stack');
    date.type = 'date';
    date.placeholder = 'YYYY-MM-DD';
    date.min = '1970-01-02';
    date.max = '9999-12-31';
    date.id = 'assessment' + last;
    date.setAttribute('aria-label', label);
    if (data.date) date.value = iso(data.date);
    function update() {
      const days = data.date - today();
      list.replaceChildren();
      if (!data.date) return;
      list.append(
        node('strong', days < 0 ? 'Date has passed' : days === 0 ? 'Assessment today' : days + ' days left'),
      );
      const rows=revisionPlan(player.data,week,last);
      if(rows.length)list.append(action('calendar'+last,'Download practice dates (.ics)',()=>downloadFile(new File([calendarFile(rows,last)],'ENGG1001-week-'+last+'.ics',{type:'text/calendar'}))));
      for (const r of rows)
        list.append(
          group(
            action('', iso(r.date) + ' · W' + r.w + ' · ' + topic(r.w), () => open('crossing', r.w)),
            note(r.reason),
          ),
        );
    }
    // Native pickers can emit change for every year digit. Text fallbacks may
    // not emit it until blur. Never replace a value while the user is typing.
    const warning = node('span', '', 'rover-meta');
    warning.setAttribute('role', 'status');
    function readDate(commit) {
      const day = assessmentDay(date.value);
      const valid = day !== null && date.validity.valid;
      warning.textContent = !valid && commit
        ? 'Enter a complete, valid date. Your saved plan is unchanged.'
        : '';
      if (!valid || (!day && !commit) || day === data.date) return;
      data.date = day;
      player.save();
      update();
    }
    date.oninput = () => readDate(false);
    date.onchange = () => readDate(true);
    panel.append(box(node('strong', label), date, warning, list));
    update();
  }
  const records = node('div', '', 'rover-stack');
  for (let w = 1; w <= 14; w++) {
    const d = row(player, w);
    if (!(d.issue0 || d.issue1 || d.hits || d.practised)) continue;
    records.append(
      box(
        node('strong', 'W' + w + ' · ' + diagnostic(w).idea),
        note(
          (d.issue0 || 0) +
            ' common trap · ' +
            (d.issue1 || 0) +
            ' other miss · ' +
            (d.hits || 0) +
            ' correct' +
            (d.practised ? ' · paper ' + d.handScore + '/3' : ''),
        ),
        action('revisit' + w, 'Revisit this concept', () => open('examples', w)),
      ),
    );
  }
  panel.append(
    node('strong', 'Misconceptions this semester'),
    note(
      'First predictions from worked examples. A wrong choice suggests something to check. It cannot tell us your reasoning.',
    ),
    records.childElementCount
      ? records
      : disclose(
          'Start your record',
          action('reviewStart', 'Try an example', () => open('examples', week)),
        ),
  );
}
