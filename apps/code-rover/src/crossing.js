import { missions } from './missions.js';
import { requires, aim } from './mission-control.js';
import { readinessRows, corrections } from './recall.js';
import { writingPad } from './handwriting.js';
import { action, box, codeBlock, disclose, group, node, note, printSheet, status } from './study-tools.js';
import { notebookCell, award } from './practice-studio.js';

// Transfer the structure to a new setting, without evaluating a student's saved code.
// Prompt, solution template, input, expected output and a concept-specific criterion.
const papers = [
  [
    'A lab spends K minutes setting up and 4 minutes on each of x panels. Return total minutes.',
    'return K + 4*x',
    5,
    5 * 4,
    'Only the four minutes repeat.',
  ],
  [
    'A tram card stores credit x as text with spaces. Take K dollars off and return the integer balance.',
    'return int(x) - K',
    ' 21 ',
    21,
    'Convert the text before subtraction.',
  ],
  [
    'One rack holds K sample tubes. Write a function returning how many full racks can be packed from x tubes.',
    'full = x // K\nreturn full',
    23,
    23,
    'Return the quotient without a partial rack.',
  ],
  [
    'A bell sounds every K minutes starting at minute zero. Return the number of rings strictly before minute x. Use a loop.',
    'ticks = 0\nfor t in range(0, x, K):\n    ticks += 1\nreturn ticks',
    21,
    21,
    'Include zero and exclude the stop value.',
  ],
  [
    'A second name refers to the same list x. Append K through that name and return the new sum of x.',
    'alias = x\nalias.append(K)\nreturn sum(x)',
    [4, 2],
    6,
    'Use an alias and mutate the original list.',
  ],
  [
    'Read one line x of a file containing comma-separated lengths in metres. Ignore gaps. Return total material for K copies.',
    'total = 0\nfor s in x.split(","):\n    if s.strip():\n        total += int(s)\nreturn K * total',
    '4,,2,3',
    9,
    'Skip blank fields and convert each remaining value.',
  ],
  [
    'Stock x is a dictionary. Receive K new bolts. Update "bolt" even if absent and return its new count.',
    'x["bolt"] = x.get("bolt", 0) + K\nreturn x["bolt"]',
    { nut: 2 },
    0,
    'Assign into the dictionary and use zero for a missing key.',
  ],
  [
    'Each row of x is [time, amplitude]. Use NumPy to sum only the amplitudes, then multiply by K. Assume import numpy as np.',
    'return int(np.array(x)[:, 1].sum()) * K',
    [
      [2, 3],
      [8, 4],
    ],
    7,
    'Select all rows but only the second column.',
  ],
  [
    'Use a NumPy mask to count the depth readings at or below K. Assume import numpy as np.',
    'a = np.array(x)\nreturn int((a <= K).sum())',
    [1, 3, 4, 5, 6, 8],
    0,
    'Include readings equal to the threshold.',
  ],
  [
    'A lens should magnify by K. Given a measurement x, return absolute percentage error rounded to the nearest integer.',
    'return round(abs(x-K) / K * 100)',
    9,
    0,
    'Use the intended magnification as the denominator.',
  ],
  [
    'A lift moves from x[0] m to x[1] m in K seconds. Return its signed mean velocity in m/s.',
    'return (x[1] - x[0]) / K',
    [17, 5],
    -12,
    'Subtract in the direction of time and divide by elapsed seconds.',
  ],
  [
    'Create two independent Counter objects starting at x. Increase the first by K and return the second value. Define the class too.',
    'class Counter:\n    def __init__(self, value):\n        self.value = value\na = Counter(x)\nb = Counter(x)\na.value += K\nreturn b.value',
    7,
    7,
    'Construct twice and update one instance only.',
  ],
  [
    'A printer starts with K waiting jobs. For each arrival count in x, add it and then print up to two waiting jobs. Return the final queue size.',
    'q = K\nfor arrivals in x:\n    q = max(0, q + arrivals - 2)\nreturn q',
    [0, 0, 0, 0, 7],
    5,
    'Carry the queue forward and never let it go below zero.',
  ],
  [
    'A sensor reports x. Add positive samples strictly before the first sample above K. Skip negative values.',
    'total = 0\nfor n in x:\n    if n > K:\n        break\n    if n > 0:\n        total += n\nreturn total',
    [1, -2, 2, 9, 3],
    3,
    'Skip invalid negatives but stop entirely at the first high value.',
  ],
];
export function crossingTask(w, serial = 0) {
  const k = 3 + ((serial + w) % 4);
  const [prompt, body, original, a, mark] = papers[w - 1];
  const input = w === 12 ? k + 5 : w === 13 ? [0, 0, 0, 0, k + 4] : w === 14 ? [1, -2, k, 9, 3] : original;
  const ref = [
    a + k,
    a - k,
    Math.floor(a / k),
    Math.ceil(a / k),
    a + k,
    a * k,
    a + k,
    a * k,
    input instanceof Array ? input.filter((v) => v <= k).length : 0,
    Math.round((Math.abs(9 - k) / k) * 100),
    -12 / k,
    k + 5,
    k + 2,
    k + 1,
  ][w - 1];
  return {
    prompt: prompt.replaceAll('K', k),
    solution:
      (w === 8 || w === 9 ? 'import numpy as np\n' : '') +
      'def adapt(x):\n    ' +
      body.replaceAll('K', k).replaceAll('\n', '\n    '),
    input: JSON.stringify(input),
    answer: ref,
    mark,
  };
}
// Include exactly the setup promised on the sheet. A fresh kernel has no student imports.
export function transcription(w, task, text) {
  const setup = w < 3 ? 'x = ' + task.input + '\n' : w === 8 || w === 9 ? 'import numpy as np\n' : '';
  const value = w < 3 ? 'result' : 'adapt(' + task.input + ')';
  return { code: setup + text, check: 'abs(float(' + value + ') - (' + task.answer + ')) < 1e-7' };
}
export function crossing(panel, ctx) {
  const { week: w, player, open } = ctx,
    data = player.data,
    from = data['week-' + w];
  const row = (data['crossing-' + w] ??= {}),
    task = crossingTask(w, row.tries || 0);
  const heading = node('strong', 'From ' + missions[w - 1].title + ' to paper · Week ' + w, 'rover-title');
  const instructions = (w<3?'With x = '+task.input+', calculate result on paper. ':'Write adapt(x) without running Python. ') + task.prompt;
  const prediction = (w<3?'':'Trace adapt(' + task.input + '). ')+'Give the result and one intermediate step.';
  const { pad, draw, strokes } = writingPad('crossingPad');
  const answer = notebookCell('writtenCrossing', 'Written working', row.notes || '', (s) => {
    row.notes = s;
    player.save();
  });
  const review = node('div', '', 'rover-stack');
  const runLog=codeBlock('');
  const testResult=status('checkHandwriting');
  const attempt=notebookCell('handCopy','Python transcription of your answer',row.labCode||'',s=>{row.labCode=s;player.save();testResult.textContent='';runLog.textContent='';});
  const copy=action('paperCopy','Use my typed working',()=>{
    if(!answer.value.trim()||(attempt.value&&!confirm('Replace this transcription with the typed working above?')))return;
    attempt.value=answer.value;
    attempt.dispatchEvent(new Event('input',{bubbles:true}));
  });
  const compare=action('handTest','Run my transcription',async()=>{
    const text=attempt.value;
    if(!text.trim()){testResult.textContent='Transcribe the Python you wrote first.';return;}
    const {code,check}=transcription(w,task,text);
    compare.disabled=true;
    const out=await ctx.execute(code,runLog,[check]);
    compare.disabled=false;
    if(out&&text===attempt.value){
      testResult.textContent=out.checks[0]?'Matches the example. Change the input on paper and predict again.':'Check the input and output. '+task.mark;
    }
  });
  const bridge=disclose('Paper to Python · test your transcription',
    note('Type your answer exactly as written. Ink stays on the pad. This example check is for practice only.'),
    note(w<3?'Start with x = '+task.input+'. Store your answer in result.':'Define adapt(x). The example input is '+task.input+'.'),
    attempt,group(copy,compare,action('stopHand','Stop',ctx.stop)),runLog,testResult);
  const reveal = action('revealCrossing', 'Compare with an example', () => {
    const line = status('transferScore');
    const marks = [
      'I predicted the correct result.',
      task.mark,
      w<3?'I wrote a valid expression for result.':'I wrote a valid Python function with a return.',
    ];
    const checks = marks.map((t, i) => {
      const label = node('label'),
        input = node('input');
      input.type = 'checkbox';
      input.id = 'crossMark' + i;
      label.append(input, node('span', ' ' + t));
      return label;
    });
    review.replaceChildren(
      node('strong', 'One solution · ' + task.answer + (w === 11 && Number.isInteger(task.answer) ? '.0' : '')),
      codeBlock(w<3?'x = '+task.input+'\n'+task.solution.split('return ').at(-1).replace(/^/,'result = '):task.solution),
      note('Practice only. Mark the algorithm independently of syntax.'),
      ...checks,
      action('scoreCrossing', 'Record this attempt', () => {
        const n = checks.filter((l) => l.firstChild.checked).length;
        row.needsReview = n < 3;
        row.best = Math.max(row.best || 0, n);
        line.textContent =
          n +
          ' / 3 · ' +
          (n === 3 ? 'Transfer complete' + award(ctx, row) : 'Revisit the idea before the next attempt.');
        player.save();
      }),
      line,
      group(
        action('', 'Review the idea', () => open('visual', w)),
        action('newCrossing', 'Fresh version', () => {
          if ((answer.value || attempt.value || strokes.length) && !confirm('Start a new version and clear this paper draft?'))
            return;
          row.notes = '';row.labCode='';
          row.tries = ((row.tries || 0) + 1) % 4;
          player.save();
          open('crossing', w);
        }),
      ),
    );
    reveal.disabled = true;
    checks[0].firstChild.focus();
  });
  panel.append(
    heading,
    note(aim(w)),
    from?.solved
      ? disclose(
          'Recall your completed challenge',
          codeBlock(from.code || missions[w - 1].starter),
          note('Your current saved draft may have changed since you passed.'),
        )
      : action('', 'Try the related mission', () => ctx.mission(w)),
    box(
      node('p', instructions),
      codeBlock(prediction),
      action('printCrossing', 'Print question only', () => {
        const body = node('article');
        body.append(heading.cloneNode(true), node('p', instructions), node('p', prediction));
        printSheet(body);
      }),
    ),
    note(
      'Write on paper or use the optional pad. Ink disappears on leaving. Typed drafts follow your save setting.',
    ),
    pad,
    group(
      action('', 'Undo stroke', () => {
        strokes.pop();
        draw();
      }),
    ),
    answer,
    bridge,
    reveal,
    review,
  );
}

export function knowledge(data) {
  return readinessRows(data).map((r) => {
    const w = r.w,
      main = data['week-' + w],
      paper = data['crossing-' + w];
    const state =
      paper?.needsReview || (r.last && !r.hit)
        ? 'Review'
        : main?.solved && r.hit && r.days >= 2 && r.certainty > 0
        ? 'Mastered'
        : main?.solved || r.hit
        ? 'Practising'
        : 'Untried';
    return {
      ...r,
      stateLabel: state,
      prerequisite: w === 1 ? 0 : requires[w - 1],
      reason: r.state + (paper?.needsReview ? ' · check your written answer' : ''),
    };
  });
}
export function graph(panel, { player, week, open, mission }) {
  const rows = knowledge(player.data),
    canvas = node('canvas', '', 'nd-plot-canvas rover-plot'),
    detail = box();
  canvas.width = 820;
  canvas.height = 334;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Prerequisite paths. Equivalent links and evidence are listed below.');
  const c = canvas.getContext('2d');
  const depth = [-1],
    groups = [];
  for (const row of rows) {
    const d = depth[row.prerequisite] + 1;
    depth.push(d);
    (groups[d] ??= []).push(row);
  }
  groups.forEach((items, i) =>
    items.forEach((row, j) => {
      row.x = 55 + (i * 710) / (groups.length - 1);
      row.y = ((j + 1) * 334) / (items.length + 1);
    }),
  );
  function inspect(w) {
    c.fillStyle = '#11233d';
    c.fillRect(0, 0, 820, 334);
    const p = rows[w - 1].prerequisite;
    for (const r of rows)
      if (r.prerequisite) {
        const a = rows[r.prerequisite - 1];
        c.strokeStyle = r.w === w || r.prerequisite === w ? '#ffcb74' : '#7287a6';
        c.lineWidth = r.w === w ? 5 : 2;
        c.beginPath();
        c.moveTo(a.x, a.y);
        c.lineTo(r.x, r.y);
        c.stroke();
      }
    for (const r of rows) {
      c.fillStyle = { Mastered: '#56e6bd', Practising: '#a0dcff', Review: '#ffb26a', Untried: '#bac3d7' }[
        r.stateLabel
      ];
      c.beginPath();
      c.arc(r.x, r.y, 25, 0, Math.PI * 2);
      c.fill();
      if (r.w === w) {
        c.lineWidth = 4;
        c.strokeStyle = '#ffffff';
        c.stroke();
      }
      c.fillStyle = '#11233d';
      c.font = 'bold 20px monospace';
      c.textAlign = 'center';
      c.fillText('W' + r.w, r.x, r.y + 7);
    }
    detail.replaceChildren(
      node('strong', aim(w) + ' · ' + rows[w - 1].stateLabel),
      note(rows[w - 1].reason),
      note(corrections[w - 1]),
      group(
        ...(p ? [action('', 'Review prerequisite W' + p, () => inspect(p))] : []),
        action('', 'Trace independently', () => open('daily', w)),
        action('', 'Code', () => mission(w)),
        action('', 'Transfer to paper', () => open('crossing', w)),
      ),
    );
  }
  canvas.onclick = (e) => {
    const b = canvas.getBoundingClientRect(),
      x = ((e.clientX - b.left) * 820) / b.width,
      y = ((e.clientY - b.top) * 334) / b.height;
    const r = rows.find((a) => Math.hypot(a.x - x, a.y - y) < 31);
    if (r) inspect(r.w);
  };
  detail.setAttribute('aria-live', 'polite');
  panel.append(
    node('strong', 'My knowledge graph', 'rover-title'),
    note(
      'Read from left to right. Green means a mission pass plus correct recall on separate days with some confidence. Blue means practising, amber means review, grey means untried. This is a practice estimate.',
    ),
    canvas,
    detail,
    group(
      ...rows.map((r) =>
        action(
          'concept' + r.w,
          aim(r.w) + ' · ' + r.stateLabel + (r.prerequisite ? ' · builds on W' + r.prerequisite : ''),
          () => inspect(r.w),
        ),
      ),
    ),
  );
  inspect(week);
}
