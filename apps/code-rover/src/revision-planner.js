import {retentionPanel} from './retention-view.js';
import {followTopic} from './retention.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { personalPaper, workbook, predictionKey, paperCue } from './adaptive-paper.js';
import { topic, today } from './study-bank.js';
import {
  action,
  note,
  node,
  box,
  group,
  field,
  disclose,
  codeBlock,
  printSheet,
  status,
} from './study-tools.js';
import { createSchedule, networkQuestion } from './revision-plan.js';
import {mergePapers} from './control-review.js';
import { revisionLevel } from './field-revision.js';
import { worlds } from './world.js';

const seed = () => crypto.getRandomValues(new Uint16Array(1))[0];
const date = (d) =>
  new Date(d * 86400000).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'UTC' });
export function revisionPlanner(player, w, open) {
  const area = box(),
    mock = box(),
    feedback = status('scheduleStatus');
  let days = player.data['lens-1']?.study?.length - 4 || 7;
  const make = action('createStudyPlan', 'Generate my plan', () => {
    if (
      player.data['lens-1']?.study &&
      !confirm('Replace your current revision calendar and its ticks? Other work stays saved.')
    )
      return;
    (player.data['lens-1'] ??= {}).study = createSchedule(player.data, w, days, seed());
    player.save();
    draw();
  });
  function draw() {
    const plan = player.data['lens-1']?.study;
    area.replaceChildren();
    if (!plan) return;
    const [day, week, , mask, ...tasks] = plan;
    area.append(
      node(
        'strong',
        'Through Week ' +
          week +
          ' · ' +
          tasks.filter((_, i) => mask & (1 << i)).length +
          ' / ' +
          tasks.length +
          ' days complete',
      ),
    );
    tasks.forEach((week, i) => {
      const done = !!(mask & (1 << i)),
        due = day + i;
      const entry = action('studyDay' + i, date(due) + ' · W' + week + ' · ' + topic(week), () =>
        open('mistakes', week),
      );
      const mark = action('studyDone' + i, done ? 'Completed' : 'Mark practised', () => {
        const current = player.data['lens-1']?.study;
        if (current && current[0] === day && current[2] === plan[2]) {
          current[3] |= 1 << i;
          player.save();
        }
        draw();
        document.getElementById('studyDay' + i)?.focus();
      });
      mark.disabled = done;
      mark.setAttribute('aria-label', mark.textContent + ' · day ' + (i + 1));
      area.append(
        group(
          entry,
          mark,
          note(
            done
              ? '✓'
              : due === today()
                ? 'Today'
                : due < today()
                  ? 'Due'
                  : i % 3 === 0
                    ? 'Handwrite a solution'
                    : i % 3 === 1
                      ? 'Test a boundary'
                      : 'Explain a new example',
          ),
        ),
      );
    });
  }
  draw();
  let length=4;
  function paper() {
    feedback.textContent='';
    const data = player.data,
      v = seed();
    const chosen = personalPaper(data,w,length,v);
    const student = box(node('strong', 'Personal practice · Set '+v+' · ' + chosen.length * 4 + ' marks')),
      guide = box(node('strong', 'Private marking guide')),
      score = status('paperTotal');
    const marks = [], sections=[];
    const stamp=Date.now();
    function output(key,print){
      const sheet=workbook(chosen,v,key);
      if (!print){
        downloadFile(new File([sheet.text],'ENGG1001-set-'+v+(key?'-guide':'-questions')+'.txt',{type:'text/plain'}));
        return;
      }
      const page=node('article');
      page.append(node('h1',sheet.title),node('p',sheet.intro));
      for(const [title,...lines] of sheet.rows){
        const part=node('section');
        part.append(node('strong',title),...lines.map(line=>node('pre',line)));
        page.append(part);
      }
      if(!printSheet(page)) feedback.textContent='Allow pop-ups to print or download the text copy.';
    }
    let total = 0;
    const refresh = () => {
      score.textContent =
        'Self-marked · ' + marks.filter((c) => c.checked).length + ' / ' + total + ' · practice only';
    };
    for (const {week,reason,heading,prediction:q,written:b,support} of chosen) {
      const own=[];
      sections.push({week,support,own});
      student.append(
        node('strong', heading),
        note('Selected for you · '+reason),
        node('p', 'A · ' + q.question), ...(q.code?[codeBlock(q.code)]:[]),
        node('p', 'B · ' + b.prompt),
        note(paperCue(support)),
        codeBlock('\n\n\n'),
      );
      const part = box(node('strong', heading), codeBlock(predictionKey(q)));
      const lines = b.code.split('\n');
      const walk = codeBlock(''),
        button = action('revealLine' + week, 'Show next solution line', () => {
          walk.textContent += lines.shift() + '\n';
          button.disabled = !lines.length;
        });
      part.append(button, walk);
      for (const criterion of ['Correct prediction', ...b.marks]) {
        total++;
        const mark = node('input'),
          label = node('label', '1 mark · ' + criterion);
        mark.type = 'checkbox';
        mark.onchange = refresh;
        label.prepend(mark);
        marks.push(mark);own.push(mark);
        part.append(label);
      }
      const attempt=node('input'),label=node('label','I attempted this topic on paper');
      attempt.type='checkbox';attempt.id='attemptPaper'+week;label.prepend(attempt);part.prepend(label);
      sections.at(-1).attempt=attempt;
      guide.append(part);
    }
    refresh();
    const reveal = action('markNetwork', 'Finish writing and open the walkthrough', () => {
      const record=action('keepPaperMarks','Save self-marks for attempted topics',()=>{
        const selected=sections.filter(s=>s.attempt.checked);
        if(!selected.length){feedback.textContent='Tick the topics you attempted. Blank topics keep their earlier record.';return}
        for(const {week,own,support} of selected){
          const row=data['lens-'+week]??={};
          followTopic(data,week,1+v%20);
          row.papers=mergePapers(row.papers,[[stamp,own.filter(c=>c.checked).length,support]]);
        }
        player.save();
        record.disabled=true;guide.querySelectorAll('input').forEach(c=>c.disabled=true);
        feedback.textContent='Self-marks saved for '+selected.length+' topics. Full marks remove one cue next time. Below three restores guidance. Reopen the calendar for 7- and 28-day checks.';
      });
      mock.append(guide, score,record,group(action('printPersonalGuide','Print marking guide',()=>output(true,true)),action('savePersonalGuide','Download marking guide',()=>output(true,false))));
      reveal.disabled = true;
    });
    mock.replaceChildren(
      note(
        'Prioritised from recent errors, overdue checks and missing practice. Write on paper. Save self-marks after checking attempted topics to adjust support.',
      ),
      student,
      group(
        action('printNetwork', 'Print questions', () => output(false,true)),
        action('savePersonalWorkbook','Download workbook',()=>output(false,false)),
        reveal,
      ),
    );
  }
  const context = player.data['lens-' + w]?.network;
  const q = networkQuestion(w, seed(), context);
  const support = revisionLevel(player.data, w);
  const due=retentionPanel(player,w,open);
  const panel=disclose(
    'Revision calendar and handwritten mock',
    due,
    group(
      field(
        'studyLength',
        'Length',
        [7, 14, 28].map((v) => [v, v + ' days']),
        days,
        (n) => (days = +n),
      ),
      make,
    ),
    note('Plans stay fixed until replaced. Ticks are self-reported and do not count as independent passes.'),
    area,
    group(field('paperLength','Topics per paper', [...new Set([2,4,8,14].map(n=>Math.min(n,w)))].map(n=>[n,n+' · '+5*n+' min']), Math.min(w,length),v=>length=+v),
    action('networkMock', 'Generate a new handwritten mock', paper)),
    group(action('timedWriting','Timed handwritten exam',()=>open('mock',w)),action('myEvidence','My semester record',()=>open('proof',w))),
    note('The workbook leaves out your history and hints. Finish writing to open the separate guide.'),
    mock,
    feedback,
    disclose(
      'Unseen application · ' + (context ? worlds[context[0]][1] + ' extension' : 'network practice'),
      node('p', q.question),
      ...(support === 2
        ? [note(q.why)]
        : support === 1
          ? [note('Identify the inputs and write the rule first.')]
          : []),
      disclose('Check my work', codeBlock(q.working + ' → ' + q.answer), note(q.why)),
    ),
  );
  if(due.open)panel.open=true;
  return panel;
}
