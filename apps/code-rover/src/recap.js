import {debrief, weekSignals} from './adaptive-desk.js';
import {comparison} from './room-insights.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { action, group, disclose, note, field, box, node, codeBlock, status } from './study-tools.js';
import { diagnostic, story } from './voyage-data.js';
import { topic } from './study-bank.js';

const home = 'https://engg1001.sciget.org/';
const lessons = story.map((_, i) => [i + 1, 'Week ' + (i + 1) + ' · ' + topic(i + 1)]);
const sorted = (data) =>
  Object.keys(data.records)
    .sort()
    .map((id) => data.records[id]);
export function priorDecisions(data) {
  const path = Array(14).fill(0);
  for (const r of sorted(data))
    r.decisions?.forEach((value, i) => {
      if (value) path[i] = value;
    });
  return path;
}
const names = ['Initial', 'Follow-up', 'Delayed (7+ days)'];
export function retention(data) {
  const rows = lessons.map(([week]) => ({ week, stages: names.map(() => ({ votes: 0, correct: 0 })), early: 0 }));
  const checks = sorted(data)
    .flatMap((r) => r.insights || [])
    .sort((a, b) => a.day - b.day);
  for (const { week, level, votes, correct, day } of checks) {
    if (votes < 3) continue;
    const row = rows[week - 1];
    if (level === 0) row.day ??= day;
    if (level === 2 && (!row.day || day - row.day < 7)) {
      row.early++;
      continue;
    }
    row.stages[level].correct += correct;
    row.stages[level].votes += votes;
  }
  return rows;
}
function response({ votes, correct }) {
  return votes ? correct + ' / ' + votes + ' correct (' + Math.round((correct * 100) / votes) + '%)' : '—';
}
const line = (row) =>
  'W' +
  row.week +
  ' · ' +
  topic(row.week) +
  ' · ' +
  row.stages.map((q, i) => names[i] + ' ' + response(q)).join(' · ') +
  (row.early ? ' · ' + row.early + ' delayed checks without a 7-day gap excluded' : '');
export function recap(data, only) {
  const sections = [
    '# ENGG1001 · ' + (only ? 'Lecture recap' : 'Semester recap'),
    'Practice only. These are group responses across checks of at least three students. Different people may answer each time.',
  ];
  const records = sorted(data);
  const findings = retention(data);
  if (only) records.splice(0, Math.max(0, records.length - 1));
  const routes = priorDecisions(data);
  for (const [week, title] of lessons) {
    const i = week - 1,
      votes = records.flatMap((r) => r.lessons.filter((l) => l.week === week)),
      units = records.reduce((n, r) => n + r.units[i], 0);
    const checks = records.flatMap((r) => r.insights?.filter((p) => p.week === week) ?? []);
    if (
      only &&
      !units &&
      !votes.length &&
      !checks.length &&
      !records.some((r) => r.decisions?.[i] || r.covered?.includes(week))
    )
      continue;
    const concept = diagnostic(week);
    sections.push('## ' + title, concept.idea + ' · ' + concept.why);
    if (units) sections.push('Station contributions · ' + units);
    if (routes[i]) sections.push('Crew decision · ' + story[i][routes[i] + 2]);
    for (const item of votes) sections.push('Coding poll · ' + response(item));
    if (only)
      for (const item of checks)
        sections.push(['Concept check', 'Follow-up', 'Later check'][item.level] + ' · ' + response(item));
    else sections.push(line(findings[i]));
    const last = checks.at(-1) ?? votes.at(-1);
    sections.push(
      last && last.correct / last.votes < 0.7
        ? 'Try together · ' + concept.activity
        : 'Try alone · explain the rule, then predict a fresh example.',
    );
    sections.push(
      '[Catch up in 15 minutes](' +
        home +
        '?voyage=catchup&week=' +
        week +
        ') · [Paper practice](' +
        home +
        '?voyage=paper&week=' +
        week +
        ')',
    );
  }
  if (sections.length === 2)
    sections.push('No group results recorded yet. [Start a practice mission](' + home + ')');
  return sections.join('\n\n');
}
function download(text, filename) {
  downloadFile(new File([text], filename, { type: 'text/markdown' }));
}
export function courseReport(data) {
  const routes = priorDecisions(data);
  const rows = retention(data).filter((r) => r.early || r.stages.some((s) => s.votes));
  return disclose(
    'Recall across weeks and shareable recaps',
    note(
      'Compare group responses. Each check needs three answers. Delayed checks count from seven Brisbane calendar days after the first concept check. The groups can differ.',
    ),
    ...rows.map((row) => note(line(row))),
    ...routes
      .map((v, i) => (v ? note('Week ' + (i + 1) + ' crew decision · ' + story[i][v + 2]) : null))
      .filter(Boolean),
    group(
      action('lastRecap', 'Download latest lecture recap', () => download(recap(data, true), 'ENGG1001-recap.md')),
      action('fullRecap', 'Download semester recap', () => download(recap(data, false), 'ENGG1001-semester.md')),
    ),
  );
}
export function teachingLinks() {
  const output = codeBlock(''),
    copied = status('slideCopied');
  let week = 1,
    route = 'live=1';
  function render() {
    output.textContent = home + '?week=' + week + '&' + route;
    copied.textContent = '';
  }
  render();
  const link = node('a', 'Download 14-week PowerPoint deck');
  link.href = home + 'ENGG1001.pptx';
  link.target = '_blank';
  link.rel = 'noopener';
  return disclose(
    'PowerPoint launches',
    note(
      'Paste a launch link on a shape in PowerPoint. Use Teach to create a room or Join class to enter one. Links never contain a lecturer key.',
    ),
    link,
    field('launchWeek', 'Slide topic', lessons, week, (v) => {
      week = +v;
      render();
    }),
    field(
      'slideActivity',
      'Open',
      [
        ['live=1', 'Live room'],
        ['voyage=story', 'Radio story'],
        ['voyage=catchup', 'Catch-up'],
        ['voyage=paper', 'Paper practice'],
        ['voyage=photo', 'Paper camera'],
        ['voyage=return', 'Earth rehearsal'],
        ['learn=guide', 'Worked lesson'],
        ['voyage=memory', 'Memory bench'],
      ],
      route,
      (v) => {
        route = v;
        render();
      },
    ),
    output,
    action('copySlide', 'Copy launch link', async () => {
      try {
        await navigator.clipboard.writeText(output.textContent);
        copied.textContent = 'Copied.';
      } catch {
        copied.textContent = 'Select the link above and copy it.';
      }
    }),
    copied,
  );
}
export function pilot(read, findings=()=>[]) {
  const history=note('');
  let start,peak=0,worst=0,firstReady,previous=0;
  const ratios=note(''),evaluation=note('');
  const thresholds=[.5,.9];
  const crossings=new Map();
  const message = status('serviceHealth'),
    target = node('input'),
    tasks = box(),
    metric = node('div', '', 'rover-meta');
  target.type = 'number';
  target.min = '1';
  target.max = '1200';
  target.setAttribute('aria-label', 'Expected seats');
  target.placeholder = 'Expected seats';
  const conditions = [
    'Rehearse with 20–30 students and record the actual headcount',
    'Week 8 · compare a[:, 1] with a[1, :] on a real phone',
    'Run all three Human NumPy stages and confirm a receipt survives reconnecting',
    'Test the written comparison on a real phone and remove the photo',
    'Export a published example and reopen the unexecuted notebook',
    'Check the 90-second card stays off the projector',
    'Test the private touch controls, lecturer display and all three Grand Prix heats',
    'Check the emergency pack and export a teaching report',
    'Have one team recover a missing clue and one late participant enter',
    'Use the lecturer remote, revoke it and confirm it disconnects',
    'Scan the projected QR from the back row',
    'Switch focus mode on and off with a draft, then request help',
    'Send ore to another crew and verify the next shift in Shared Mars',
    'Approve a teaching branch and compare its private results with the projected view',
    'Run a first Python cell on lecture Wi-Fi',
    'Try touch and a pen on a tablet',
    'Complete a poll at 400% zoom',
    'Use a screen reader and keyboard to hear feedback',
    'Pause, print and resume an activity',
    'Disconnect and recover without losing a vote',
    'Cold start an installed offline copy',
    'Unblock and reopen the projector, then read the control room from the back row',
    'Inject a failure and confirm all three desks see the change in supply, loss or demand',
    'Switch to a paper lesson with Wi-Fi off and download the student copy',
    'Read both network replays and the comparison table from the back row',
    'Reconnect during a network shift and check that the desk order counts once',
    'Approve a storm privately and confirm only shortlisted scenarios appear on the projector',
    'Pause City systems, reconnect during predictions and resume with the same draft',
    'Compare two Rover GP controllers and read the photo finish from the back row',
  ];
  const measures=['First NumPy run in seconds','Students attempting the first prediction','Correct first predictions','Students attempting the paper problem','Correct paper answers','Students who would play again','Students physically present'].map(label=>{
    const el=node('input');el.type='number';el.min='0';el.max=label.includes('seconds')?'3600':'1200';el.setAttribute('aria-label',label);
    const wrap=node('label',label);wrap.append(el);tasks.append(wrap);return {label,el};
  });
  const core=new Set([0,1,10,14,15,17,19,21,23,24,25,26]);
  const essential=box(node('strong','50-minute Week 8 rehearsal'));
  const extra=disclose('Extended checks · separate sessions');
  tasks.append(essential,extra);
  const list = conditions.map((text,i) => {
    const input = node('input');
    input.type = 'checkbox';
    const label = node('label', text);
    label.prepend(input);
    (core.has(i)?essential:extra).append(label);
    return input;
  });
  const essentialList = list.filter((_,i)=>core.has(i));
  const tech=note(''), plan=box(), extraProgress=note('');
  extra.querySelector('summary').after(extraProgress);
  let admission, startup, recovery, highestFailures=0,lastReview;
  const journalKey = 'engg1001:observations:' + read().expires;
  const numbers = [target,...measures.map(m=>m.el)];
  const storageNote = note('Observations resume in this tab until you leave the room. Download before ending.');
  let priorText='';
  try {
    const saved = JSON.parse(sessionStorage.getItem(journalKey));
    if (saved && saved.schema === 1) {
      numbers.forEach((el,i)=>{
        const value = saved.values?.[i];
        if (Number.isInteger(value) && value >= Number(el.min) && value <= Number(el.max)) el.value=value;
      });
      list.forEach((el,i)=>{el.checked=saved.checked?.[i]===true});
      const valid=(n,max)=>Number.isSafeInteger(n)&&n>=0&&n<=max;
      const sample=s=>s&&valid(s.n,1200)&&s.n>=3&&valid(s.median,10800)&&valid(s.p90,10800)&&s.median<=s.p90?s:undefined;
      admission=sample(saved.admission);
      startup=sample(saved.startup);
      recovery=sample(saved.recovery);
      highestFailures=valid(saved.highestFailures,1200)?saved.highestFailures:0;
      peak=valid(saved.peak,1200)?saved.peak:0;
      worst=valid(saved.worst,1200)?saved.worst:0;
      if(valid(saved.start,Date.now())&&saved.start>Date.now()-10800000)start=saved.start;
      if(start&&valid(saved.firstReady,10800))firstReady=saved.firstReady;
      if(start&&Array.isArray(saved.times))for(const item of saved.times.slice(-10)){
        if(Array.isArray(item)&&/^\d{1,4}-0\.[59]$/.test(item[0])&&valid(item[1],10800))crossings.set(item[0],item[1]);
      }
    }
  } catch { /* Keep the paper report available even with blocked storage. */ }
  function persist(){
    const text=JSON.stringify({schema:1,values:numbers.map(el=>el.valueAsNumber),checked:list.map(el=>el.checked),admission,startup,recovery,highestFailures,peak,worst,start,firstReady,times:[...crossings].slice(-10)});
    if(text===priorText)return;
    try{sessionStorage.setItem(journalKey,text);priorText=text}
    catch{storageNote.textContent='Tab recovery unavailable. Download observations before leaving.'}
  }
  const progress=status('pilotProgress'),step=note(''),next=action('pilotNext','Go to next essential check',()=>essentialList.find(el=>!el.checked)?.focus());
  function guide(){
    const head=measures.at(-1).el.valueAsNumber;
    const count=essentialList.filter(el=>el.checked).length;
    extraProgress.textContent=(list.filter(el=>el.checked).length-count)+' of '+(list.length-core.size)+' extended observations.';
    const outstanding=[];
    if(!Number.isInteger(head)||head<20||head>30)outstanding.push('Record a 20–30 person headcount');
    if(!(measures[0].el.valueAsNumber>0&&measures[0].el.checkValidity()))outstanding.push('Measure first NumPy run time');
    const i=list.findIndex((el,j)=>core.has(j)&&!el.checked);
    if(i>=0)outstanding.push('Next check · '+conditions[i]);
    if(measures.slice(1,6).some(({el})=>el.valueAsNumber>head))outstanding.push('Review counts above the actual headcount');
    if([2,4].some(i=>measures[i].el.value&&!(measures[i].el.valueAsNumber<=measures[i-1].el.valueAsNumber)))outstanding.push('Check attempts and correct totals');
    progress.textContent=(outstanding.length?'Venue rehearsal pending':'Core observations complete · review barriers before scaling up')+' · '+count+' of '+core.size+' essential checks observed';
    step.textContent=outstanding.join(' · ')||'Discuss issues with the teaching team. Completion is a self-report.';
    next.disabled=i<0;
  }
  list.forEach(el=>{el.onchange=()=>{guide();persist()}});
  guide();
  async function check() {
    previous=Date.now();
    message.textContent = 'Checking service…';
    try {
      const res = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(7000) });
      const { last, ok, overdue } = await res.json();
      message.textContent = !last
        ? 'No scheduled sample yet.'
        : (ok ? 'Healthy' : overdue ? 'Sample overdue' : 'Check failed') +
          ' · ' +
          new Date(last.at).toLocaleString() +
          ' · ' +
          ['page', 'python', 'rooms'].map((k) => k + ' ' + (last[k] ? 'OK' : 'failed')).join(' · ');
    } catch {
      message.textContent = 'No service status available. Keep the paper fallback ready.';
    }
  }
  function refresh() {
    const s = read(),
      r = s.readiness || {};
    if(s.online)start??=Date.now();
    if(r.admission)admission=r.admission;
    if(r.startup)startup=r.startup;
    if(r.rejoined)recovery=r.rejoined;
    highestFailures=Math.max(highestFailures,r.failed||0);
    const metricLine=(label,sample)=>label+' · '+(sample?'median '+sample.median+' s, p90 '+sample.p90+' s, '+sample.n+' connections':'waiting for three timings');
    tech.textContent=metricLine('Seat assigned to first browser readiness message',admission)+' · '+metricLine('First successful Python preparation',startup)+' · '+metricLine('Time away before rejoining',recovery)+'. Latest eligible connected sample, including network delay.';
    const reviewTag=JSON.stringify([s.term,highestFailures>=3,worst>=3,s.slowLinks>=3]);
    if(reviewTag!==lastReview){
      lastReview=reviewTag;
      plan.replaceChildren(node('strong','After class · suggested improvements'),
        ...(highestFailures>=3?[note('Rehearse a cold Python start and prepare the offline copy before the next class.')]:[]),
        ...(Math.max(worst,s.slowLinks||0)>=3?[note('Recheck Wi-Fi and retry a mass reconnect before another timed round.')]:[]),
        ...debrief(weekSignals([s.term||{}],findings)).map(note));
    }
    peak=Math.max(peak,s.online||0);
    worst=Math.max(worst,s.slowLinks||0);
    if(start&&r.ready&&!firstReady)firstReady=1+Math.floor((Date.now()-start)/1000);
    history.textContent='Peak attendance '+peak+' · '+worst+' slow or reconnecting at peak disruption · '+(firstReady?'first Python ready within '+firstReady+' s of observation':'waiting for first Python startup');
    history.textContent+=r.execution?' · Time from connection to first error-free live run (includes teaching time) · median '+r.execution.median+' s · p90 '+r.execution.p90+' s · '+r.execution.n+' current connections.':' · Waiting for three error-free runs on separate student connections.';
    if(history.closest('details')?.open&&Date.now()-previous>60000)check();
    const head = target.valueAsNumber;
    if(Number.isInteger(head)&&head>=3&&head<=1200&&start){
      ratios.textContent='Time since first observed connection · '+thresholds.map(t=>{
       const tag=head+'-'+t;
       if(r.ready>=Math.ceil(t*head)&&!crossings.has(tag))crossings.set(tag,Math.ceil((Date.now()-start)/1000));
       return Math.round(t*100)+'% of '+head+' Python ready · '+(crossings.has(tag)?crossings.get(tag)+' s':'waiting');
      }).join(' · ');
    }else ratios.textContent='Enter at least three expected seats to track Python readiness.';
    guide();persist();
    evaluation.textContent=comparison(...measures.slice(1,5).map(m=>m.el.valueAsNumber));
    metric.textContent =
      s.online +
      ' online' +
      (Number.isInteger(head) && head >= 1 && head <= 1200 ? ' of ' + head : '') +
      ' · ' +
      (r.ready || 0) +
      ' Python ready · ' +
      (r.waiting || 0) +
      ' loading · ' +
      (r.failed || 0) +
      ' need help · ' +
      (r.paper || 0) +
      ' on demand';
  }
  target.oninput = refresh;
  measures.forEach(m=>m.el.oninput=refresh);
  const panel = disclose(
      'Lecture theatre pilot',
      note(
        'Enter the expected headcount. Tick only checks observed on the actual devices. No names or room keys are recorded.',
      ),
      storageNote,
      target,
      metric,
      history,ratios,tech,progress,step,next,
      note('Before class, give a cold prediction. After class, give the paper problem on the same concept. Use comparable difficulty. Count attempts and correct answers separately.'),tasks,evaluation,
      plan,
      action('saveImprovement','Download improvement report',()=>{
        refresh();
        download(['# ENGG1001 · '+(read().practiceRoom?'Rehearsal':'Teaching review'),new Date().toISOString(),history.textContent,tech.textContent,
        'One priority per week from released checks with at least three responses. Participation changes across activities. These figures cannot establish gains.',
        ...Array.from(plan.children,c=>c.textContent)].join('\n\n'),'ENGG1001-improvements.md');
      }),
      group(
        action('healthCheck', 'Check service', check),
        action('pilotExport', 'Save pilot report', () => {
          refresh();
          if(measures.some(({el})=>!el.checkValidity())||[2,4].some(i=>measures[i].el.value && !(measures[i].el.valueAsNumber<=measures[i-1].el.valueAsNumber))){
            message.textContent='Use whole counts. Enter attempted totals before correct results and check they are large enough.';return;
          }
          download(
            [
              '# ENGG1001 pilot',
              progress.textContent,step.textContent,
              'Private readiness report · actual observations only. Unchecked items need follow-up.',
              new Date().toISOString(),
              metric.textContent,
              history.textContent,ratios.textContent,tech.textContent,evaluation.textContent,extraProgress.textContent,
              message.textContent || 'Service sample not checked',
              ...measures.map(({label,el},i)=>label+' · '+(i>=1&&i<=4&&!(measures[i<3?1:3].el.valueAsNumber>=3)?'Below threshold':el.value||'Not measured')),
              ...conditions.map((text, i) => '- [' + (list[i].checked ? 'x' : ' ') + '] ' + (core.has(i)?'Essential · ':'Extended · ')+text),
            ].join('\n\n'),
            'ENGG1001-pilot.md',
          );
        }),
      ),
      message,
    );
  panel.ontoggle = () => { if (panel.open && panel.isConnected) refresh(); };
  return {refresh, panel};
}
