import { downloadFile } from '@neurodesk/webapp-components/file-io';
import {
  node,
  action,
  box,
  group,
  note,
  disclose,
  codeBlock,
  status,
  printSheet,
  paperBody,
} from './study-tools.js';
import {classClips,clearClips,reelNotebook} from './class-reel.js';
import { notebookCell } from './practice-studio.js';
import { traceCard, writing, topic } from './study-bank.js';
import { notebookQueue } from './learning-data.js';
import { diagnostic } from './voyage-data.js';
import { missions } from './missions.js';
import { careers, contract } from './academy-data.js';
import { weakest } from './recall.js';

export function medal(score) {
  return ['Training', 'Bronze', 'Bronze', 'Silver', 'Gold'][score];
}
export function championship(panel, ctx) {
  const { player, week: w, open } = ctx;
  const row = (player.data['cup-' + w] ??= {});
  const card = node('div', '', 'rover-stack');
  const labels = Array.from({ length: 14 }, (_, i) => player.data['cup-' + (i + 1)]?.best || 0);
  const rematch = weakest(player.data, w, 2, undefined, w).find((r) => r.w !== w)?.w;
  const version = row.version || 1 + ((w * 5) % 19);
  const a = traceCard(w, version),
    b = writing(w, version);
  let timer;
  let snapshot = JSON.stringify(row);
  const remember = () => {
    player.save();
    snapshot = JSON.stringify(row);
  };
  function sync() {
    if (card.isConnected && JSON.stringify(row) !== snapshot) open('cup', w);
  }
  window.addEventListener('storage', sync);
  panel.append(
    node('strong', 'Exam Championship · W' + w, 'rover-title'),
    note(
      'Unofficial practice · one trace mark plus three self-marked criteria. Sound reasoning earns credit even when syntax slips.',
    ),
    card,
    disclose(
      'Medal cabinet · ' + labels.filter(Boolean).length + ' of 14 weeks',
      group(
        ...labels.map((n, i) =>
          action('', 'W' + (i + 1) + ' · ' + (n ? medal(n) : 'Enter'), () => open('cup', i + 1)),
        ),
      ),
    ),
  );
  const tips = [
    'Try the next paper with no hints.',
    'Trace each assignment on a separate row. Predict what print sees before writing your function.',
    'Write the transformation in words. Test it on the smallest legal input before worrying about syntax.',
    'Start with the signature, then check the colon and indentation.',
  ];
  function review() {
    clearInterval(timer);
    const points = Number(row.notes?.trim() === a.answer);
    const boxes = b.marks.map((label, i) => {
      const input = node('input');
      input.type = 'checkbox';
      input.id = 'rubric' + i;
      input.checked = !!(row.marks & (1 << i));
      input.onchange = () => {
        row.marks = (row.marks || 0) ^ (1 << i);
        row.graded = false;
        show.textContent = 'Save the revised marks.';
        remember();
      };
      const el = node('label');
      el.append(input, ' ' + label);
      return el;
    });
    const show = status('medalResult');
    function grade() {
      const score = points + boxes.filter((el) => el.firstChild.checked).length;
      const focus = !points
        ? 'Trace the variables line by line.'
        : !(row.marks & 2)
        ? 'Describe the algorithm on paper before trying syntax.'
        : !(row.marks & 4)
        ? 'Check the boundary case.'
        : !(row.marks & 1)
        ? 'Revisit the function signature.'
        : 'Try another topic under time pressure.';
      show.textContent = medal(score) + ' · ' + score + '/4 · ' + focus;
      row.guide = !points ? 1 : !(row.marks & 2) || !(row.marks & 4) ? 2 : !(row.marks & 1) ? 3 : 0;
      row.best = Math.max(row.best || 0, score);
      row.graded = true;
      remember();
      ctx.awards();
    }
    const again = action('cupAgain', 'Rematch with new numbers', () => {
      if (!row.graded) {
        show.textContent = 'Save your marks before starting the rematch.';
        return;
      }
      if (!confirm('Replace this paper with a new one? Your best medal stays.')) return;
      Object.assign(row, {
        deadline: 0,
        sealed: false,
        code: '',
        notes: '',
        version: (version % 20) + 1,
        marks: 0,
        graded: false,
      });
      remember();
      open('cup');
    });
    card.replaceChildren(
      box(
        node('strong', 'Sealed · trace ' + points + '/1'),
        codeBlock(a.code),
        note('Your answer · ' + (row.notes || 'blank') + ' / Python prints ' + a.answer),
        note(a.steps.map((s) => s[1]).join(' ')),
      ),
      box(
        node('strong', b.prompt),
        note('Your transcription'),
        codeBlock(row.code || 'On paper only'),
        note('Compare one approach'),
        codeBlock(b.code),
        ...boxes,
        action('saveMedal', 'Save my marks', grade),
        show,
        group(
          again,
          ...(rematch
            ? [action('targetRematch', 'Review a weaker topic · W' + rematch, () => open('cup', rematch))]
            : []),
          action('cupTrace', 'Practise tracing', () => open('time')),
        ),
      ),
    );
    if (row.graded) show.textContent = 'Best medal · ' + medal(row.best || 0);
  }
  function seal() {
    row.sealed = true;
    remember();
    review();
  }
  function attempt() {
    const clock = node('strong');
    clock.id = 'cupClock';
    clock.setAttribute('role', 'timer');
    const update = (k, v) => {
      if (Date.now() >= row.deadline) return seal();
      if (!row.sealed) {
        row[k] = v;
        remember();
      }
    };
    const short = notebookCell(
      'cupAnswer',
      'Predicted printout',
      row.notes || '',
      (v) => update('notes', v),
      1,
    );
    const long = notebookCell('cupDraft', 'Paper reasoning or transcription', row.code || '', (v) =>
      update('code', v),
    );
    card.replaceChildren(
      clock,
      ...(row.guide !== undefined ? [note('Your rematch goal · ' + tips[row.guide])] : []),
      box(node('strong', 'A · What will Python print?'), codeBlock(a.code), short),
      box(
        node('strong', 'B · ' + b.prompt),
        note('Write on paper. Optional transcription or pseudocode'),
        long,
        action('cupSeal', 'Hand in', () => {
          if (confirm('Seal this paper and see the marking guide?')) seal();
        }),
      ),
    );
    function tick() {
      const seconds = Math.ceil((row.deadline - Date.now()) / 1000);
      if (seconds <= 0 || row.sealed) return seal();
      clock.textContent =
        'Time left · ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    }
    timer = setInterval(tick, 500);
    tick();
  }
  if (row.sealed) review();
  else if (row.deadline) attempt();
  else
    card.append(
      box(
        node('strong', topic(w) + ' · Set ' + version),
        note(
          'Five minutes. Write on paper or type. The clock keeps running if you leave. Gold needs 4/4, Silver 3, Bronze 1 or 2.',
        ),
        group(
          action('cupPrint', 'Print question sheet', () =>
            printSheet(paperBody([w], version, false, 'Championship')),
          ),
          action('cupStart', 'Start five minutes', () => {
            Object.assign(row, {
              version,
              deadline: Date.now() + 300000,
              sealed: false,
              marks: 0,
              graded: false,
            });
            remember();
            attempt();
          }),
        ),
      ),
    );
  return () => {
    window.removeEventListener('storage', sync);
    clearInterval(timer);
  };
}

function pages(data, w) {
  const rec = data['week-' + w] || {},
    personal = data['academy-' + w] || {},
    lecture = data['district-' + w]?.lecture;
  const rows = [
    ['heading', 'Week ' + w + ' · ' + topic(w)],
    ['text', missions[w - 1].idea],
  ];
  if (lecture)
    for (let i = 0; i < 2; i++) {
      if (!lecture[i + 3]) continue;
      const q = diagnostic(w, (lecture[2] + i) % 3);
      rows.push(
        [
          'text',
          (i ? 'After discussion' : 'First vote') +
            ' · I chose ' +
            q.options[lecture[i + 3] - 1] +
            '. ' +
            q.why,
        ],
        ['code', q.code],
      );
    }
  const card = traceCard(w, 5);
  rows.push(['text', card.steps.map((s) => s[1]).join(' ')], ['code', card.code]);
  if (rec.code)
    rows.push(
      ['text', rec.solved ? 'My latest mission draft · week cleared' : 'My mission in progress'],
      ['code', rec.code],
    );
  if (rec.notes) rows.push(['text', rec.notes]);
  careers.forEach(([title], d) => {
    const job = data['job' + d + '-' + w];
    if (job?.labCode)
      rows.push(['text', title + ' · ' + contract(w, d).goal], ['code', job.labCode + contract(w, d).runner]);
  });
  for (const r of notebookQueue(data).filter((r) => r.week === w))
    rows.push(['text', r.label + ' × ' + r.count + ' · ' + (r.retried ? 'retried' : 'worth revisiting')]);
  if (personal.notes) rows.push(['text', personal.notes]);
  if (personal.labCode) rows.push(['code', personal.labCode]);
  return rows;
}
import {mistakePages} from './trace-clinic.js';
export function revisionNotebook(data, weeks) {
  // Personal text is kept in raw cells so markup and notebook commands
  // typed as notes remain plain text. All code is unexecuted on download.
  const cells = weeks
    .flatMap((w) => [...pages(data, w),...mistakePages(data,w)])
    .map(([kind, s]) => ({
      cell_type: kind === 'heading' ? 'markdown' : kind === 'text' ? 'raw' : 'code',
      metadata: {},
      source: [kind === 'heading' ? '## ' + s : s],
      ...(kind === 'code' ? { outputs: [], execution_count: null } : {}),
    }));
  return JSON.stringify({
    nbformat: 4,
    nbformat_minor: 4,
    metadata: { kernelspec: { name: 'python3', display_name: 'Python 3', language: 'python' } },
    cells,
  });
}
function classNotes(execute,stop,cleanup){
  const panel=box(node('strong','From the classroom · this tab'));
  const clips=classClips();
  if(!clips.length){
    panel.append(note('Briefings and published demonstrations appear here when you attend a live class.'));
    return panel;
  }
  panel.append(note('This tab keeps the last 30 briefings and demos. Updates follow the lecturer until you edit your copy. Check code before you run it. Download before reloading or closing this tab.'));
  clips.forEach((c,i)=>{
    const memo=notebookCell('clipNote'+i,'Reflection on example '+(i+1),c.note,v=>{c.note=v},2);
    const original=codeBlock(c.released);
    const card=disclose('Week '+c.week+' · '+(c.type==='code'?'Python example':'Briefing')+' '+(i+1),original);
    if(c.type==='code'){
      const editor=notebookCell('clipCode'+i,'Change an input in the example',c.copy,v=>{stop();c.copy=v;c.edited=true;out.textContent='';});
      let out=codeBlock('');
      c.onPublish=()=>{
        original.textContent=c.released;
        if(c.edited)return;
        editor.value=c.copy;
        const fresh=codeBlock('');
        out.replaceWith(fresh);
        out=fresh;
      };
      cleanup.push(()=>{delete c.onPublish;});
      card.append(note('Predict what changes. Try one edit.'),editor,group(action('clipRun'+i,'Run this copy',()=>execute(editor.value,out)),action('','Stop',stop)),out);
    }
    card.append(note('What did you predict? What surprised you?'),memo);
    panel.append(card);
  });
  panel.append(group(action('saveClips','Download class examples and notes',()=>downloadFile(new File([reelNotebook()],'ENGG1001-class.ipynb',{type:'application/x-ipynb+json'}))),
    action('forgetClips','Clear class examples',()=>{
      if(!confirm('Clear this tab’s class examples and reflections?'))return;
      stop();cleanup.splice(0).forEach(f=>f());clearClips();panel.replaceWith(classNotes(execute,stop,cleanup));
    })));
  return panel;
}
export function notes(panel, { player, week: w, open, execute, stop }) {
  const row = (player.data['academy-' + w] ??= {});
  const memo = notebookCell(
    'academyNotes',
    'My explanation and next question',
    row.notes || '',
    (v) => {
      row.notes = v;
      player.save();
    },
    3,
  );
  const cell = notebookCell(
    'noteCell',
    'Editable practice example',
    row.labCode ?? traceCard(w, 5).code,
    (v) => {
      row.labCode = v;
      player.save();
    },
  );
  const out = codeBlock('');
  const file = (weeks) =>
    downloadFile(
      new File(
        [revisionNotebook(player.data, weeks)],
        'ENGG1001-notes-' + (weeks.length === 1 ? 'W' + w : 'semester') + '.ipynb',
        { type: 'application/x-ipynb+json' },
      ),
    );
  const cleanup=[];
  const history = pages(player.data, w);
  if (row.labCode) history.pop();
  if (row.notes) history.pop();
  panel.append(
    node('strong', 'My lecture notebook', 'rover-title'),
    classNotes(execute,stop,cleanup),
    box(
      ...history.map(([kind, s]) =>
        kind === 'heading' ? node('strong', s) : kind === 'code' ? codeBlock(s) : note(s),
      ),
    ),
    box(
      node('strong', 'What changed my mind?'),
      memo,
      cell,
      group(
        action('runToday', 'Try my example', () => execute(cell.value, out)),
        action('noteStop', 'Stop', stop),
        action('notesTrace', 'Open Time Machine', () => open('time')),
      ),
      out,
    ),
    note(
      'Downloads include your local drafts, vote reflections and mistake counts. Check the notebook before sharing or running any cells.',
    ),
    group(
      action('downloadWeek', 'Download week · .ipynb', () => file([w])),
      action('downloadCourse', 'Download semester', () => file(missions.map((m) => m.week))),
    ),
  );
  return () => cleanup.splice(0).forEach(f=>f());
}
