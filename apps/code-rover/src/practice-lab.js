import {comparison} from './paper-partner.js';
import {writingPad} from './handwriting.js';
import {field} from './study-tools.js';
import {animation,pip} from './voyage-art.js';
import {tutorHints} from './paired-lab.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { investigation, revisionRoute } from './investigations.js';
import { action, group, node, box, note, codeBlock, disclose, status, printSheet } from './study-tools.js';
import { today, traceCard, writing, topic } from './study-bank.js';
import { writtenExample } from './learning-data.js';
import { diagnostic } from './voyage-data.js';
import { editor } from './rescue-base.js';

function answerBox(id, label) {
  const el = node('input');
  el.id = id;
  el.setAttribute('aria-label', label);
  el.placeholder = label;
  el.autocomplete = 'off';
  return el;
}
function pipStep(step,count,done){
 return animation(done?'Pip celebrates your correct prediction.':'Pip is tracking line '+(step+1)+' of '+(count+1)+'.',(g,t)=>{
   pip(g,96,133,t,done?'win':'think',done);
   g.text(done?'YOU DID IT!':'ONE LINE AT A TIME',190,95,done?5:3,23);
   g.rect(190,125,425,12,1);g.rect(190,125,425*t*(step+1)/(count+1),12,5);
 },1.1).panel;
}
export function beginner(panel, { week: w, player, open, mission, awards }) {
  const row = (player.data['casebook-' + w] ??= {});
  const q = traceCard(w, 6),
    steps = q.steps.slice(0, -1);
  const guided = row.guide || 0;
  let index = guided === 0 ? 0 : steps.length;
  function draw() {
    const ask = index >= steps.length;
    const text = codeBlock(
      q.steps
        .slice(0, index + 1)
        .map((r) => r[0])
        .join('\n'),
    );
    const line = q.steps[index]?.[1];
    const main = box(node('strong', 'Week ' + w + ' · ' + topic(w), 'rover-title'), text);
    panel.replaceChildren(main);
    const next = action('firstStep', 'Read the next line', () => {
      index++;
      draw();
    });
    if (!ask) {
      main.append(node('p', line), next, pipStep(index,steps.length,false));
      next.focus({ preventScroll: true });
      return;
    }
    const answer = answerBox('firstPrediction', 'What will Python print?');
    const out = status('firstFeedback');
    const help = disclose('I need a hint', ...steps.map(([code, why]) => box(codeBlock(code), note(why))));
    if (guided === 1) help.open = true;
    const check = action('firstCheck', 'Check my prediction', () => {
      if (!answer.value.trim()) {
        out.textContent = 'Write a prediction first.';
        return;
      }
      if (answer.value.trim() !== q.answer) {
        out.textContent = 'Trace the last value once more. ' + steps.at(-1)[1];
        help.open = true;
        return;
      }
      row.guide = 2;
      row.guided = true;
      awards();
      player.save();
      main.replaceChildren(
        node('strong', '✓ Prediction correct · ' + q.answer, 'rover-title'),
        note(line),pipStep(steps.length,steps.length,true),
        action('firstSolo', 'Try the Week ' + w + ' mission', () => mission(w)),
        action('firstAgain', 'Practise without hints', () => open('beginner', w)),
      );
    });
    answer.onkeydown = (e) => {
      if (e.key === 'Enter') check.click();
    };
    main.append(
      group(answer, check),
      out,
      help,
      action('firstReset', 'Walk through every line', () => {
        index = 0;
        draw();
      }),
    );
    if (!guided) {
      row.guide = 1;
      player.save();
    }
    answer.focus({ preventScroll: true });
  }
  draw();
}

export function detective(panel, { week: w, player, open, execute, stop, awards }) {
  const q = investigation(w);
  const row = (player.data['casebook-' + w] ??= {});
  const evidence = box(),
    result = status('caseStatus'),
    verdict = group();
  const earned = () =>
    Array.from({ length: 14 }, (_, i) => player.data['casebook-' + (i + 1)]?.decoded).filter(Boolean).length;
  const title = node('strong', 'Case ' + w + ' · ' + q.title, 'rover-title');
  function reveal() {
    verdict.replaceChildren(
      ...q.options.map((s, i) =>
        action('suspect' + i, s, () => {
          if (i !== q.key) {
            result.textContent = 'That theory misses a clue. ' + q.hint;
            return;
          }
          row.decoded = true;
          awards();
          player.save();
          result.textContent = '🔎 Case solved · ' + earned() + ' of 14. ' + q.why;
          verdict.replaceChildren(
            action('nextCase', 'Open the next case', () => open('detective', (w % 14) + 1)),
          );
          result.focus();
        }),
      ),
    );
  }
  const investigate = action('inspectCase', 'Run the experiment', async () => {
    const data = await execute(q.experiment, output);
    if (!data || data.text.trim() !== q.evidence) return;
    evidence.replaceChildren(node('strong', 'Evidence collected · What explains the original result?'));
    investigate.disabled = true;
    reveal();
  });
  const output = codeBlock('');
  result.tabIndex = -1;
  panel.append(
    title,
    note('Python Detective · ' + earned() + ' of 14 cases solved · 15 XP per case'),
    box(node('strong', 'Incident report'), codeBlock(q.code), note('The console printed ' + q.answer)),
    box(
      node('strong', 'Test a theory'),
      codeBlock(q.experiment),
      group(investigate, action('caseStop', 'Stop', stop)),
      output,
    ),
    evidence,
    verdict,
    result,
  );
}

export function examTask(w) {
  const v = 5,
    n = v + 3;
  const question = writing(w, v),
    example = writtenExample(w, v);
  const edge = [
    'cost(0) == 3',
    'type(decode("0")) is int and decode("0") == -8',
    'panels(7) == 0',
    'drain(19) == 3 and drain(0) == 0',
    '(lambda a: tail(a)==[] and a==[0] and tail(a) is not a)([0])',
    'total([])==0 and total([" -8 "])==0',
    '(lambda d: (credit(d,2),d=={1:4,2:8})[1])({1:4})',
    'np.array_equal(convert(np.array([[2,8,4],[0,4,5]])), [1,0.5])',
    'np.array_equal(hot(np.array([9,8,7,8])), [9,8,8])',
    'abs(error(10)-25)<1e-8',
    'abs(velocity(8,4)+0.5)<1e-8',
    '(lambda a,b: (a.step(), a.step(), a.x==10 and b.x==8)[2])(Probe(),Probe())',
    'hits([0,' + n + '/30,0.9])==1 and hits([])==0',
    'remaining([9,1])==8 and remaining([])==8',
  ][w - 1];
  return { ...question, example, edge, prefix: [8, 9].includes(w) ? 'import numpy as np\n' : '' };
}
import {revisionLevel} from './field-revision.js';
export function examPro(panel, { week: w, player, execute, stop, open }) {
  const q = examTask(w);
  const row = (player.data['paperlab-' + w] ??= {});
  const work = box(),
    guide = box(),
    output = codeBlock(''),
    result = status('paperResult');
  const levels=['Exam · pen only','Recall · planning prompts','Guided · complete names','Lab · run and revise'];
  function write() {
    const blank = editor(
      'paperOriginal',
      'Exact transcription of my handwritten answer',
      row.code || '',
      (v) => {
        row.code = v;
        row.sealed = false;
        player.save();
      },
    );
    blank.autocomplete='off';
    const ink=writingPad('paperProInk');
    const pen=disclose('Write with pen or touch',note('Scratch space clears on leaving or sealing. Type your exact answer below before sealing.'),ink.pad,group(action('undoInk','Undo stroke',()=>{ink.strokes.pop();ink.draw()}),action('cleanInk','Clear pen',()=>{ink.strokes.length=0;ink.draw()})));
    const support=box();
    function tools(n){
      // Preserve the highest support actually opened, even if the student then goes back.
      if(n)row.guide=Math.max(n,row.guide||0);
      const writing=note(n?'Plan the inputs, the calculation, and one tricky boundary. '+q.marks[0]:'No hints, completion or Python until you seal your answer.');
      support.replaceChildren(writing);
      if(n>=2){
        const name=q.code.split('\n').find(x=>/^ *(class|def) /.test(x))?.trim();
        const words=[name,'return ','for ','in ','if ', 'else:','range('].filter(Boolean);
        const choices=group();
        const suggest=()=>{
           const prefix=blank.value.slice(0,blank.selectionStart).match(/[A-Za-z_]+$/)?.[0]||'';
           choices.replaceChildren(...words.filter(word=>word.startsWith(prefix)).map(word=>action('','Complete '+word,()=>{
             blank.setRangeText(word,blank.selectionStart-prefix.length,blank.selectionEnd,'end');
             blank.dispatchEvent(new Event('input'));blank.focus();
           })));
        };
        blank.onkeyup=blank.onclick=suggest;suggest();support.append(choices);
      }else blank.onkeyup=blank.onclick=null;
      if(n===3){
        const trial=codeBlock('');
        support.append(group(action('tryPaper','Run a practice check',()=>execute(q.prefix+blank.value,trial,[q.example.check]).then(r=>{if(r)trial.textContent+=r.checks[0]?' · Example passed':' · Check the example again'})),action('haltTrial','Stop',stop)),trial);
      }
    }
    const choose=field('examSupport','Confidence practice · move towards pen only',levels.map((x,i)=>[i,x]).reverse(),0,v=>{stop();tools(+v);player.save()});
    tools(0);
    work.replaceChildren(
      node('strong', 'Write by hand, then transcribe exactly'),
      choose,...(player.data['lens-'+w]?.practice?.length?[action('recommendedHelp','Use suggested support · '+levels[revisionLevel(player.data,w)],()=>{
        const select=choose.querySelector('select');
        select.value=String(revisionLevel(player.data,w));
        select.dispatchEvent(new Event('change'));
      })]:[]),action('lessHelp','Remove one layer of help',()=>{
        const select=choose.querySelector('select');
        select.value=String(Math.max(0,+select.value-1));
        select.dispatchEvent(new Event('change'));
        blank.focus();
      }),support,pen,
      note('Keep the mistakes. Your first copy stays available while you make repairs.'),
      blank,
      action('sealPaper', 'Keep this copy and test it', () => {
        if (!blank.value.trim()) {
          result.textContent = 'Enter your paper answer first.';
          return;
        }
        stop();
        row.code = row.labCode = blank.value;
        row.sealed = true;
        player.save();
        review(true);
      }),
    );
  }
  function review(auto = false) {
    result.textContent = '';
    const marked = node('div', '', 'rover-stack');
    const advice=box();
    let failures=0;
    const draft = editor('paperFix', 'My working copy', row.labCode, (v) => {
      row.labCode = v;
      player.save();
      advice.replaceChildren();
      result.textContent = 'Working copy changed. Test again.';
      output.textContent = '';
    });
    const run = action('runPaper', 'Test working copy', async () => {
      const code = draft.value;
      run.disabled = true;
      result.textContent = '';
      const out = await execute(q.prefix + code, output, [q.example.check, q.edge]);
      run.disabled = false;
      if (draft.value !== code || !draft.isConnected) return;
      advice.replaceChildren();
      if(!out){
       if(/Error|time limit/i.test(output.textContent))advice.append(tutorHints(w,++failures,output.textContent));
       return;
      }
      const pass=out.checks.every(Boolean);
      if(pass)advice.append(note('Both tests passed. Circle the first change that made a difference on your paper.'),action('transferExam','Try a new problem without Python',()=>open('crossing',w)));
      else advice.append(tutorHints(w,++failures,'',out.checks[0]?'Your example works. '+q.marks[2]:q.marks[1]),action('reviewExam','Compare two short programs',()=>open('compare',w)));
      result.textContent = ['Example', 'Boundary case']
        .map((label, i) => label + (out.checks[i] ? ' passed' : ' needs attention'))
        .join(' · ');
    });
    work.replaceChildren(
      disclose('My original answer · preserved', codeBlock(row.code)),
      node('strong', 'Working copy'),
      draft,
      group(run, action('stopPaper', 'Stop', stop)),
      output,advice,
    );
    const score = status('paperMark');
    function show() {
      score.textContent =
        (row.guide?'Supported · '+levels[row.guide]:'No in-app support used')+' · Self-mark · ' + [1, 2, 4].filter((v) => row.handScore & v).length + ' / 3 practice marks';
    }
    q.marks.forEach((criterion, i) => {
      const label = node('label', '', 'nd-check');
      const input = node('input');
      input.type = 'checkbox';
      input.checked = !!(row.handScore & (1 << i));
      input.onchange = () => {
        row.handScore = input.checked ? (row.handScore || 0) | (1 << i) : (row.handScore || 0) & ~(1 << i);
        player.save();
        show();
      };
      label.append(input, node('span', (i ? 'Reasoning · ' : 'Python structure · ') + criterion));
      marked.append(label);
    });
    show();
    guide.replaceChildren(
      node('strong', 'Compare the paper answer to a worked solution'),
      comparison(w,q,row),
      note(
        'Credit sound logic separately even when Python reports an error. Practice only. These criteria are unofficial.',
      ),
      marked,
      score,
      disclose('Inspect both tests', codeBlock(q.example.check + '\n' + q.edge)),
      action('exportPaper', 'Save my comparison', () =>
        downloadFile(
          new File(
            [
              q.prompt +
                '\n\nOriginal\n' +
                row.code +
                '\n\nRevision\n' +
                draft.value +
                '\n\nExample\n' +
                q.code +
                '\n\n' +
                score.textContent +
                '\n' +
                q.marks.map((m, i) => (row.handScore & (1 << i) ? '[x] ' : '[ ] ') + m).join('\n'),
            ],
            'paper-week-' + w + '.txt',
            { type: 'text/plain' },
          ),
        ),
      ),
    );
    guide.append(
      action('freshPaper', 'Start a fresh answer', () => {
        if (!window.confirm('Erase this week’s original, revision and marks? Save your comparison first.'))
          return;
        stop();
        row.code = '';
        row.labCode = '';
        row.sealed = false;
        row.handScore = 0;
        row.guide=0;
        player.save();
        guide.replaceChildren();
        result.textContent = output.textContent = '';
        write();
      }),
    );
    if (auto) run.click();
  }
  const print = action('printBlank', 'Print blank question', () => {
    const sheet = box(
      node('strong', 'ENGG1001 · Week ' + w + ' · Written practice'),
      node('p', q.prompt),
      codeBlock('\n__________________________\n'.repeat(15)),
    );
    if (!printSheet(sheet)) result.textContent = 'Allow a print window for this site.';
  });
  panel.append(
    group(node('strong', 'Exam Simulator Pro · Week ' + w, 'rover-title'), print),
    node('p', q.prompt),
    work,
    result,
    guide,
  );
  if (row.sealed === true && row.code && typeof row.labCode === 'string') review();
  else write();
}

// A different application for each error family. The weekly mission still
// targets the student's own topic, even if the issue cuts across weeks.
export function revisionCase(index, w, cycle) {
  const n = 2 + ((w + cycle) % 7);
  const rows = [
    [
      'level = ' + n + '\nif level > 0:\n    level -= 1\nlevel += 3\nprint(level)',
      n + 2,
      'The final increment is outside the if block.',
    ],
    [
      'v = ' + n + '\ndef read(v):\n    return v+2\nprint(read(1)+v)',
      n + 3,
      'The v in the call is local. Add the original outer value.',
    ],
    [
      'a = "' + n + '"\nprint(int(a+"1")-1)',
      10 * n,
      'Joining text before conversion makes a two-digit number.',
    ],
    [
      'zones = ["A","B","C"]\nprint(zones[-2:][0])',
      'B',
      'First take the last two elements. Then choose the first of those.',
    ],
    [
      'n = ' + n + '\nwhile n >= 2:\n    n -= 2\nprint(n)',
      n % 2,
      'Stop as soon as there is less than one pair.',
    ],
    [
      'litres = ' + n + '\nprint((litres+2)//3)',
      Math.ceil(n / 3),
      'Round up to a whole number of three-litre tanks.',
    ],
    [
      'plan = {"x":' + n + '}\nother = plan.copy()\nother["x"] += 4\nprint(plan["x"])',
      n,
      'This update affects the copy alone.',
    ],
    [
      'import numpy as np\nx = np.arange(' + n + ')\nprint(x[x%2==0].size)',
      Math.ceil(n / 2),
      'Count even indices starting at zero.',
    ],
    [
      'def reading(x):\n    if x:\n        return x+1\nprint(reading(0))',
      'None',
      'The zero takes the path without a return.',
    ],
  ];
  if (rows[index]) {
    const [code, answer, why] = rows[index];
    return { code, answer: String(answer), why };
  }
  // Independent contexts keep the reserved live transfer questions out of practice.
  const [code, answer, why] = [
    [
      'span = ' + n + '\nprint(2 * (span + 3))',
      2 * (n + 3),
      'Add length and width before doubling to find the perimeter.',
    ],
    [
      'label = "0' + n + '"\nprint(int(label) * len(label))',
      2 * n,
      'The leading zero counts as a character but does not change the integer.',
    ],
    [
      'def bill(k):\n    return k * 2\nprint(bill(' + n + ') + bill(1))',
      2 * n + 2,
      'Both calls contribute their return value to the total.',
    ],
    [
      'seats = ' + n + '\ntrips = 0\nwhile seats > 0:\n    seats -= 3\n    trips += 1\nprint(trips)',
      Math.ceil(n / 3),
      'A partly filled last trip still counts.',
    ],
    ['a = [0] * ' + n + '\nb = a\nb.pop()\nprint(len(a))', n - 1, 'Both route names refer to the same list.'],
    [
      'rows = [" R,1 ", "B,' + n + ' "]\nprint(sum(int(r.strip().split(",")[1]) for r in rows))',
      n + 1,
      'Read the number after each comma and add it once.',
    ],
    [
      'd = {"bus": ' + n + '}\nd["tram"] = d.get("tram", 1) + 1\nprint(sum(d.values()))',
      n + 2,
      'Only the missing key uses the starting allowance.',
    ],
    [
      'import numpy as np\np = np.array([[1,2],[' + n + ',4]])\nprint(p[:,0] @ p[:,1])',
      2 + 4 * n,
      'Multiply paired entries of both columns and total the products.',
    ],
    [
      'import numpy as np\nx = np.array([1,' + n + ',10])\nprint(x[(x > 1) & (x < 10)].sum())',
      n,
      'Both endpoints are excluded.',
    ],
    [
      'ref = 20\nmass = ' + (20 - n) + '\nprint(round(abs(1 - mass/ref)*100))',
      5 * n,
      'One unit of error is five percent of this reference.',
    ],
    [
      'volume = [2,' + (n * 3 + 2) + ']\nprint((volume[1]-volume[0]) // 3)',
      n,
      'Use the change in volume over three seconds.',
    ],
    [
      'class Meter:\n    def __init__(self, x):\n        self.x = x\na = Meter(' +
        n +
        ')\nb = a\nb.x -= 1\nprint(a.x)',
      n - 1,
      'Only one meter was constructed.',
    ],
    [
      'wins = [loss <= ' + n + ' for loss in [1, ' + n + ', 9]]\nprint(sum(wins))',
      2,
      'The trial on the boundary is a success.',
    ],
    [
      'out = []\nfor x in [0,' +
        n +
        ',-1,3]:\n    if x < 0:\n        break\n    out.append(x)\nprint(sum(out))',
      n,
      'The negative sentinel stops the stream before three.',
    ],
  ][w - 1];
  return { code, answer: String(answer), why };
}
export function revisionMission(panel, { week: w, player, open, awards }) {
  const day = today(),
    cycle = Math.floor((day + 3) / 7);
  const route = revisionRoute(player.data, w, day);
  const weekly = player.data['casebook-' + w].weekly;
  player.save();
  function draw() {
    const passed = (_, i) => (weekly[1] & (1 << i)) !== 0;
    const next = route.find((r, i) => !passed(r, i));
    const progress = route.map((r, i) => (passed(r, i) ? '✓ ' : '') + 'W' + r.week + ' · ' + r.label);
    panel.replaceChildren(
      node('strong', 'My weekly revision mission', 'rover-title'),
      note(progress.join('   →   ')),
      note(
        'Prioritises unresolved mistakes and due topics through Week ' +
          w +
          '. Your weekly route uses this device only.',
      ),
    );
    if (!next) {
      panel.append(
        node('strong', '🏅 All checkpoints complete'),
        action('finishRevision', 'Take a new case', () => open('detective', route[0].week)),
      );
      return;
    }
    const q = revisionCase(next.index, next.week, cycle);
    const answer = answerBox('revisionAnswer', 'Exact printed output');
    const result = status('revisionFeedback');
    const send = action('submitRevision', 'Check this prediction', () => {
      if (answer.value.trim() !== q.answer) {
        result.textContent = 'Try again · ' + q.why;
        return;
      }
      const row = (player.data['casebook-' + next.week] ??= {});
      weekly[1] |= 1 << route.indexOf(next);
      row.practised = true;
      awards();
      player.save();
      send.disabled = true;
      result.textContent = 'Checkpoint reached · ' + q.why;
      panel.append(action('revisionNext', 'Continue the route', draw));
    });
    panel.append(
      box(
        node(
          'strong',
          next.count
            ? 'Revisit ' + next.label + ' · ' + next.count + ' recorded mistakes'
            : 'Practise ' + diagnostic(next.week).idea,
        ),
        codeBlock(q.code),
        group(answer, send),
        result,
        action('revisionGuide', 'Walk through Week ' + next.week, () => open('beginner', next.week)),
      ),
    );
  }
  draw();
}
