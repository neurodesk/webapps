import {liveSuggestion} from './faculty.js';
import {instructorTools,emergencyView,recapButton} from './orbit-reports.js';
import {snapshotGuide} from './session-tools.js';
import { teachingNext } from './campus-lecture.js';
import {examplePanel} from './feedback-path.js';
import {stageExercise} from './crew-practice.js';
import {flightBoard,tutorialTools} from './flight-director.js';
import {classHeat} from './semester-board.js';
import {allGames} from './constellation.js';
import {instruments,priorities,prescription} from './room-insights.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { node, note, action, group, box, disclose, $, codeBlock } from './study-tools.js';
import {lecturePaper} from './deck.js';
import { topic, traceCard } from './study-bank.js';
import { corrections } from './recall.js';
import { festivalGames, stages } from './festival.js';
import { twin } from './lab-pairs.js';

const save = (name, body) => downloadFile(new File([body], name + '.txt', { type: 'text/plain' }));
export function findings(r) {
  // Use only completed, released records. The same person may contribute at several stages.
  const list = [];
  function add(week, label, n, hits, advice, task={}) {
    if (n >= 3) list.push({ week, label, n, hits, advice, ...task });
  }
  for (const [week,kind,n,hits] of r.closedChecks||[])
    add(week,['First prediction','Second prediction','All three exit predictions'][kind],n,hits,corrections[week-1]);
  for (const [week, n, ...scores] of r.surveys || [])
    add(week, 'Weakest initial item', n, Math.min(...scores), corrections[week - 1]);
  for (const { week, level, votes, correct } of r.insights || [])
    add(
      week,
      ['Initial concept', 'Follow-up', 'Delayed concept'][level],
      votes,
      correct,
      corrections[week - 1],
    );
  for (const { week, votes, correct } of r.lessons || [])
    add(week, 'Coding prediction', votes, correct, corrections[week - 1]);
  for (const [week, n, , after] of r.applications || [])
    add(week, 'New application', n, after, twin(week).prompt);
  for(const [week,g,i,n,hits] of r.signals||[]){
    const kind=allGames[g][0];
    add(week,stages[kind][i],n,hits,stageExercise(kind,i,week).why,{game:kind,stage:i});
  }
  for (const [week, g, i, n, hits] of r.labReport || []) {
    const kind = festivalGames[g][0];
    add(
      week,
      stages[kind][i] +
        ' · ' +
        [
          'finished a lap',
          'scored at least 85',
          'found a failing input',
          'entered the team key',
          ['', 'passed every case', 'scored at least 85', '', 'predicted correctly'][i],
        ][g],
      n,
      hits,
      [
        'Trace charge against speed squared. Compare a partial lap with a slower finish.',
        'Ask which system has the smallest fraction supplied.',
        'Probe one below, exactly on and one above a boundary.',
        'Label the three readings before evaluating the expression.',
        i === 2 ? 'Model the smallest coverage fraction.' : twin(week).prompt,
      ][g],
    );
  }
  return list;
}
const scope =
  'Each row is one task with at least three replies. Groups may differ. A unanimous small group can reveal each answer. These are practice results.';
const summary = (x) =>
  'Week ' + x.week + ' · ' + topic(x.week) + ' · ' + x.label + ' · ' + x.hits + ' / ' + x.n;
const advice = (x) =>
  x.hits / x.n < 0.7
    ? 'Revisit · ' + x.advice
    : 'Extend · change one input and ask for the first value that will differ.';
export function teachingReport(r) {
  const rows = findings(r);
  return [
    'ENGG1001 · teaching notes',
    scope,
    'Below 70% flags a task for review. Check the reason with the class.',
    ...rows.flatMap((x) => [summary(x), advice(x)]),
    ...(rows.length ? [] : ['No eligible results.']),
    ...(r.pulses || []).map(
      ([w, n, ...v]) => 'Week ' + w + ' · ' + n + ' feedback replies · totals ' + v.join(', '),
    ),
  ].join('\n\n');
}
export function evidencePanel(r, id = 'saveTeachingNotes') {
  const rows = findings(r);
  const map = box(node('strong', 'Misconception map · completed tasks'), note(scope));
  for (const x of rows.slice(-14).reverse()) {
    const level = node('progress');
    level.max = x.n;
    level.value = x.hits;
    level.setAttribute('aria-label', summary(x));
    map.append(box(node('strong', summary(x)), level, note(advice(x))));
  }
  const targets=priorities(rows);
  if(targets.length)map.prepend(box(
     node('strong','Suggested intervention · '+summary(targets[0])),
     note(targets[0].advice+' Ask for a second prediction after the explanation.'),
     tutorialTools(rows,id),
     disclose('Preview a group exercise',codeBlock(prescription(rows))),
     group(action(id+'Sheet','Download student worksheet',()=>save('ENGG1001-revision',prescription(rows))),
     action(id+'Key','Download lecturer key',()=>save('ENGG1001-guide',prescription(rows,true))))
  ));
  if (!rows.length) map.append(note('Close a check or a game stage to see its results here.'));
  map.append(
    action(id, 'Download teaching notes and next steps', () => save('ENGG1001-next-class', teachingReport(r))),
  );
  return map;
}

export function paperCopy(w, key = false) {
  const a = traceCard(w, 1),
    b = lecturePaper(w, 1);
  return [
    'ENGG1001 · Week ' + w + ' · ' + topic(w) + ' · ' + (key ? 'Private practice guide' : 'Student sheet'),
    'No connection required. Allow six minutes. Use paper and a pen.',
    '1. Trace each line and predict what Python prints.',
    a.code,
    key ? 'Output · ' + a.answer + '\n' + a.steps.map((x) => x[1]).join('\n') : 'Output _____________________',
    '2. ' + b.prompt,
    key ? b.code + '\n' + b.marks.join('\n') : '\n___________________________________________\n'.repeat(5),
    '3. Ask your neighbour to vary one input and trace again.',
    'Practice only. Keep paper work separate from live results.',
  ].join('\n\n');
}
export function emergencyKit(w, suffix = '') {
  return disclose(
    'Emergency kit · save before class',
    note(
      'If the network fails completely, leave the room open. Distribute the saved exercise and compare on paper. Resume the original room once everyone has reconnected.',
    ),
    group(
      ...[false, true].map((key) =>
        action(
          (key ? 'saveEmergencyKey' : 'saveEmergencySheet') + suffix,
          key ? 'Private marking guide' : 'Student sheet',
          () => save('ENGG1001-W' + w + (key ? '-private' : '-paper'), paperCopy(w, key)),
        ),
      ),
    ),
    node('strong', 'Week ' + w + ' · no Python required'),
    codeBlock(traceCard(w, 1).code),
  );
}
export function teachingWeek(s, selected = Number($('liveWeek')?.value)) {
  const slide = s.segment?.part !== 'off' && s.segment?.week;
  const planning = s.phase === 'lobby' || s.phase === 'results';
  return s.hold?.week || s.campaign?.week || s.voyage?.week || s.colony?.week || slide || (planning && selected) || s.week || 1;
}

export function offlineControls(s) {
  const w = teachingWeek(s);
  return box(
    node('strong', 'Week ' + w + ' · lecturer tools'),
    note('Use the last connected lesson. The room cannot be paused while disconnected.'),
    group(
      action('emergencyOffline', 'Emergency lesson', () => emergencyView(paperCopy(w))),
      action('saveOfflineSheet', 'Save student sheet', () => save('ENGG1001-W' + w + '-paper', paperCopy(w))),
      recapButton('downloadOfflineRecap', findings(s.term || {}), () => s),
    ),
  );
}

export function controlPad(read, startDemo) {
  const gauge=instruments(),flight=flightBoard();
  const pad = disclose('Touch controls · lecturer only'),
    hint = note(''),
    heat = box(),
    local = box();
  pad.id = 'touchDesk';
  let previous,
    week = 0,
    lock = 0;
  function big(id, label, fn) {
    const b = action(id, '', fn);
    b.append(node('strong', label, 'rover-title'));
    return b;
  }
  function advance() {
    if (Date.now() < lock) return;
    const target = destination(read());
    if (!target || target.disabled || target.hidden) return;
    lock = Date.now() + 1100;
    target.click();
  }
  const next = big('padNext','Advance',advance);
  const forward=action('presentNext','Next',advance);
  const hold=action('presentHold','Pause',()=>$('pauseLive').click());
  const predict=action('presentPredict','Ask for a prediction',()=>{
    const button=$('predictPause');
    if(!button)return;
    button.closest('details').open=true;
    button.focus();
  });
  const diagram = action('presentFigure', 'Trace the example', () => $('classFigureNext')?.click());
  const commands=group(diagram,forward,hold,predict,action('presentScreen','Open projector',()=>$('openDisplay').click()),action('presentPaper','Paper fallback',()=>paper.click()));
  function destination(s) {
    if(s.prediction)return s.prediction.closed?(!s.prediction.ran&&$('runCorrection'))||$('resumePrediction'):$('closePrediction');
    if (s.hold) return null;
    if (s.campaign && !s.campaign.closed) return $('sealCampaign');
    if (s.voyage && !s.voyage.closed) return $('sealVoyage');
    if (!['lobby', 'results'].includes(s.phase)) return $('roundControl');
    if ($('revealCheck')) return $('revealCheck');
    if ($('revealPoll')) return $('revealPoll');
    if ($('advancePlan') && !$('advancePlan').hidden) return $('advancePlan');
    return null;
  }
  const pause = big('padPause', 'Pause', () => $('pauseLive').click());
  const paper = big('padPaper', 'Paper fallback', () => {
    if (read().hold) return;
    if (!read().quiet) $('slowLive').click();
    $('paperLive').click();
  });
  const buttons = node('div', '', 'nd-stat-grid');
  buttons.append(
    next,
    pause,
    paper,
    big('localEmergency','Emergency lesson',()=>{
      const s=read();
      if(!s.hold)paper.click();
      emergencyView(paperCopy(teachingWeek(s)));
    }),
    big('padDrill','Surprise drill',()=>$('flashEvent').click()),
    big('padQuiet', 'Low bandwidth', () => $('slowLive').click()),
    big('padScreen', 'Projector', () => $('openDisplay').click()),
  );
  pad.append(
    hint,
    buttons,flight.panel,gauge.panel,
    note(
      'Paper fallback also requests low bandwidth. Resume when ready and turn off low bandwidth when the room is stable. Check the pause confirmation before leaving the screen.',
    ),
    local,
    heat,
  );
  function refreshCommands() {
    const s = read();
    if (!s?.host) return;
    const current=destination(s);
    const nextFrame = $('classFigureNext');
    const completed = !s.hold && nextFrame?.disabled && document.activeElement === diagram;
    diagram.hidden = !nextFrame;
    diagram.disabled = !!s.hold || !nextFrame || nextFrame.disabled || !!current?.disabled;
    if (nextFrame) diagram.textContent = nextFrame.textContent;
    forward.disabled=!current||current.disabled||current.hidden;
    forward.textContent=current?.textContent||'Choose an activity';
    if (completed && !forward.disabled) forward.focus({ preventScroll: true });
    hold.textContent=s.hold?'Resume':'Pause';
    hold.disabled=$('pauseLive').disabled;
    predict.disabled=!!s.hold;
    const poll=s.prediction;
    if(poll){
      const button=poll.closed?(!poll.ran&&$('runCorrection'))||$('resumePrediction'):$('closePrediction');
      if(button){
        forward.disabled=button.disabled;
        forward.textContent=button.textContent;
      }
    }
    commands.lastChild.disabled=!!s.hold;
    if (next.textContent !== forward.textContent) next.firstChild.textContent = forward.textContent;
    next.disabled = forward.disabled;
    pause.firstChild.textContent = hold.textContent;
    paper.disabled = $('padDrill').disabled = !!s.hold;
  }
  function refresh() {
    const s = read();
    if (!s?.host) return;
    refreshCommands();
    if (!$('desk').open || !pad.open) {
      heat.replaceChildren();
      previous = null;
      return;
    }
    const count = (s.slowLinks || 0) + (s.readiness?.failed || 0);
    hint.textContent =
      s.online +
      ' online · ' +
      (s.quiet ? 'Low bandwidth on' : 'Normal bandwidth') +
      ' · ' +
      (s.hold ? 'Paused' : count ? 'Connection problems. Consider paper fallback.' : 'Class active');
    const w = teachingWeek(s);
    if (w !== week) {
      week = w;
      local.replaceChildren(emergencyKit(w, 'Live'));
    }
    const reports=findings(s.term||{});
    gauge.refresh(s,reports);
    flight.refresh(s,reports);
    const key = JSON.stringify([w,s.term,s.campaign?.id,s.campaign?.stage,s.campaignDesk?.cause,s.campaign?.closed,s.hold]);
    if (previous !== key && s.term) {
      previous = key;
      heat.replaceChildren(liveSuggestion(reports,w),classHeat(reports,w),teachingNext(reports,w),instructorTools(reports,w,read),snapshotGuide(reports,w,s.campaign?.closed&&!s.hold?code=>startDemo(s,code):null),examplePanel(s,startDemo),evidencePanel(s.term));
    }
  }
  pad.ontoggle = refresh;
  return { pad, commands, refresh, refreshCommands };
}
