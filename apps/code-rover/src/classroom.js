import {sheetPanel} from './field-sheet.js';
import {simKind} from './simulator.js';
import {connectedGame} from './connected-games.js';
import { isWorld } from './world.js';
import { classroomEdition, outdated } from './edition.js';
import {rememberStage} from './class-reel.js';
import {liveMap} from './teaching-kit.js';
import {focusMode} from './focus-mode.js';
import { voteButtons } from './ballot.js';
import { paceLabels } from './class-feedback.js';
import {studentShare} from './consult.js';
import {liveSupport} from './pathways.js';
import {staffTools} from './tutors.js';
import { offlineControls } from './teaching-desk.js';
import { classroomTools } from './live-coach.js';
import { classify } from './inference.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { missions } from './missions.js';
import { activity } from './bugs.js';
import { customMission } from './lesson.js';
import { bossInfo } from './boss.js';
import { landscape, crewIcon } from './landscape.js';
import qrcode from 'qrcode-generator';
import { roomClient, validCode } from './room-client.js';
import { isWelcome } from './welcome.js';
import { lessonWeek, seminar } from './seminar.js';
import { needsStudent } from './lecture-tasks.js';
import { sharedCell } from './shared-cell.js';

const $ = id => document.getElementById(id);
const show = (id, visible) => { $(id).hidden = !visible; };
function announce(id, text) {
  if ($(id).textContent !== text) $(id).textContent = text;
}
function node(tag, text, style) {
  const el = document.createElement(tag);
  if (style) el.className = style;
  el.textContent = text;
  return el;
}
function table(headers, rows, name) {
  const el = node('table', '', 'nd-data-table');
  el.setAttribute('aria-label', name);
  const header = el.createTHead().insertRow();
  for (const text of headers) header.append(node('th', text));
  const body = el.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const cell of row) tr.insertCell().textContent = cell;
  }
  return el;
}

const columns = ['Rover', 'Crew', 'Online', 'Voted', 'Runs', 'Checks', 'Help', 'Rounds solved', 'Correct votes', 'Finishes', 'Points'];
const historyColumns = ['Round', 'Week', 'Votes', 'Correct', 'Solved', 'Finished', 'Activity', 'Voted twice', 'Before correct', 'After correct', 'Boss HP'];
const historyRow = h => [h.round, h.week, h.votes, h.correct, h.solved, h.finishes,
  h.custom ? 'Lecturer mission' : h.hunt ? 'Bug Hunt' : 'Mission',
  ...(h.comparison?.n >= 3 ? [h.comparison.n, h.comparison.before, h.comparison.after] : ['', '', '']), h.boss || ''];
const yes = value => value ? 'Yes' : '–';
const rosterRow = (r, total) => [
  r.name, r.crew || '–', yes(r.online), yes(r.voted), r.runs, r.passed ? 'Passed' : total ? r.checks + '/' + total : '–',
  yes(r.help), r.solved, r.correct, r.finishes, r.score,
];

let page = 0;
const pageSize = 25;
function dashboard(s) {
  if (!$('desk').open) return;
  $('saveClass').disabled = !s.rows;
  if (!s.rows) {
    $('deskHands').textContent = 'Loading private dashboard…';
    return;
  }
  $('deskHands').textContent = s.hands + ' asking for help';
  $('deskTally').replaceChildren(...(['vote', 'pair', 'revote'].includes(s.phase) ? s.counts.map((n, i) =>
    node('strong', 'ABC'[i] + ' · ' + n + (n === 1 ? ' vote' : ' votes'))) : []));
  if(s.term)liveMap($('conceptMap'),s.term);
  const checks = s.custom ? s.assignment ? customMission(s.assignment, s).checks : [] : activity(s.week, s.hunt)?.checks || [];
  if (s.custom && !s.assignment) $('misses').replaceChildren();
  else {
    const attempted=s.rows.filter(r=>r.runs>0).length;
    $('misses').replaceChildren(node('strong','Coding heatmap · '+attempted+' attempted'),...s.misses.map((n,i)=>{
      const row=node('div','','rover-badge'), bar=node('progress');
      bar.max=Math.max(1,attempted);bar.value=n;bar.setAttribute('aria-label',checks[i][0]+' still missing');
      row.append(node('span',n+' still missing · '+checks[i][0]),bar);
      const groups=s.difficulty?.[i];
      if(groups&&n>=3)row.append(node('small',groups.map((value,j)=>['1 run','2 runs','3+ runs'][j]+' · '+value).join('   /   ')));
      return row;
    }));
  }
  const search = $('findRover').value.toLowerCase().trim();
  const rows = s.rows.filter(r => (!$('showHelp').checked || r.help) && r.name.toLowerCase().includes(search))
    .sort((a, b) => Number(b.help) - Number(a.help) || a.id - b.id);
  page = Math.max(0, Math.min(page, Math.ceil(rows.length / pageSize) - 1));
  const start = page * pageSize;
  show('pageOptions', rows.length > pageSize);
  $('earlierRovers').disabled = page === 0;
  $('laterRovers').disabled = start + pageSize >= rows.length;
  $('rosterPage').textContent = (start + 1) + '–' + Math.min(rows.length, start + pageSize) + ' of ' + rows.length;
  const visible = rows.slice(start, start + pageSize).map(r => rosterRow(r, checks.length));
  $('roster').replaceChildren(rows.length ? table(columns, visible, 'Student progress')
    : node('span', search ? 'No matching rovers.' : $('showHelp').checked ? 'No open help requests.' : 'Waiting for students.'));
  $('historyTable').replaceChildren(table(historyColumns, s.history.map(historyRow), 'Round history'));
}

function exportProgress(s) {
  // All cells are controlled numeric values, fixed labels or server-assigned names.
  const rows = [columns, ...s.rows.map(r => rosterRow(r, s.misses.length)), [], historyColumns, ...s.history.map(historyRow)];
  if (s.responses?.correct) {
    rows.push([], ['Week', 'Activity', 'Question', 'Responses', 'Correct']);
    s.responses.correct.forEach((n, i) => rows.push([s.segment.week, s.segment.part, i + 1, s.responses.n, n]));
    const c = s.responses.comparison;
    if (c) rows.push(['Matched', 'First', 'Second'], [c.n, c.before, c.after]);
  }
  if (s.teams?.length) rows.push([], ['Crew', 'Rank', 'Members', 'Points'], ...s.teams.map(t => [t.name, t.rank, t.size, t.score]));
  const csv = rows.map(row => row.join(',')).join('\r\n');
  downloadFile(new File([csv], 'engg1001-round-' + s.round + '.csv', { type: 'text/csv;charset=utf-8' }));
}

function crewRow(t, s) {
  const row = node('div', '', 'nd-metric-row rover-team');
  const body = node('div', '', 'rover-stack');
  const label = t.name + (s.me?.crew === t.name ? ' · You' : '');
  const bar = document.createElement('progress');
  bar.setAttribute('aria-label', t.name + ' points');
  bar.max = s.round * 60;
  bar.value = t.score;
  const winner = t.rank === 1 && t.score > 0 && s.phase === 'results';
  body.append(node('strong', (winner ? '★ ' : '#' + t.rank + ' ') + label), bar,
    node('span', t.solved + ' / ' + t.size + ' passed this round', 'rover-meta'));
  row.append(crewIcon(t.index), body, node('strong', t.score + ' pts', 'rover-reward'));
  return row;
}

function stats(s, lesson) {
  // Votes and race results belong to the separate coding rounds.
  const numbers = lesson ? [] : [['Online', s.online + ' / ' + s.joined]];
  if (!lesson && s.round) numbers.push(['Votes', s.voted], ['Code passed', s.solved], ['Finished', s.finishes]);
  $('classStats').replaceChildren(...numbers.map(([label, value]) => {
    const card = node('div', '', 'nd-stat-card');
    card.append(node('span', label, 'nd-stat-label'), node('strong', value, 'nd-stat-value'));
    return card;
  }));
  const crews = s.teams?.length;
  $('leaderTitle').textContent = crews ? 'Crew standings' : 'Live leaderboard';
  $('leaderNote').textContent = crews ? 'Round averages' : 'Top 10';
  if (crews) $('leaders').replaceChildren(...s.teams.map(t => crewRow(t, s)),
    node('span', 'Crew size is fixed for scoring at reveal. Correct votes and finishes add points. Trying a repair can only help.', 'rover-meta'));
  else $('leaders').replaceChildren(s.leaders.length
    ? table(['Rank', 'Rover', 'Points'], s.leaders.map(r => [r.rank, r.name, r.score]), 'Rally standings')
    : node('span', 'Scores appear after the vote closes.', 'rover-meta'));
  $('myRank').textContent = s.me ? s.me.name + ' · ' + s.me.score + ' pts' +
    (crews ? ' · Crew ' + s.me.crew : s.me.score ? ' · Rank ' + s.me.rank : '') : '';
}

function poll(s, send, changed) {
  const voting = ['vote', 'revote'].includes(s.phase);
  show('discussion', Boolean(s.pair && !s.reason));
  if (s.pair && !s.reason) announce('discussion', ({
    vote: 'Think · Make your own prediction. Only the second vote earns points.',
    pair: 'Pair · Explain your reasoning to a neighbour. What example could prove one answer wrong? Keep the answer private until both have spoken.',
    revote: 'Share · Vote again, even if you kept the same answer. This vote counts for 10 points.',
  })[s.phase]);
  show('comparison', Boolean(s.comparison));
  if (changed) {
    const root = $('comparison');
    root.replaceChildren();
    if (s.comparison) {
      const { n, before, after } = s.comparison;
      root.append(node('strong', n ? 'Correct answers · ' + n + ' students voted twice'
        : 'The public comparison needs at least three students who voted twice.'));
      if (n) for (const [label, value] of [['Before', before], ['After', after]]) {
        const row = node('div', '', 'nd-metric-row');
        const bar = document.createElement('progress');
        bar.setAttribute('aria-label', label + ' discussion');
        bar.max = n;
        bar.value = value;
        row.append(node('span', label), bar, node('strong', value + ' / ' + n + ' · ' + Math.round(100 * value / n) + '%'));
        root.append(row);
      }
    }
  }
  $('classQuestion').textContent = s.question || (s.host ? 'Share the room code to get started.' : 'Waiting for the next class activity.');
  if (voting && s.me) {
    const list = $('voteList');
    if (changed || !list.querySelector('.nd-ballot')) {
      list.replaceChildren(voteButtons(s.choices, 'roundVote', choice =>
        send({ type: 'vote', choice }), $('classReason')));
    }
    list.firstChild.confirmVote(s.me.choice);
    return;
  }
  if (changed) {
    $('voteList').replaceChildren(...(s.choices || []).map((option, i) => {
      const row = node('div', '', 'rover-stack');
      const label = 'ABC'[i] + ' · ' + option;
      const choice = node('button', label, 'nd-btn nd-btn-secondary');
      const bar = document.createElement('progress');
      bar.setAttribute('aria-label', label);
      const tally = node('span', '', 'rover-meta');
      const line = node('div', '', 'rover-choices');
      line.append(bar, tally);
      row.append(choice, line);
      return row;
    }));
  }
  [...$('voteList').children].forEach((row, i) => {
    const [choice, line] = row.children;
    const [bar, tally] = line.children;
    choice.disabled = true;
    choice.setAttribute('aria-pressed', String(s.me?.choice === i));
    const chosen = s.me?.choice === i ? ' · Your vote' : '';
    choice.textContent = (s.answer === i ? '✓ ' : '') + 'ABC'[i] + ' · ' + s.choices[i] + chosen;
    line.hidden = !s.reason || !s.counts;
    if (line.hidden) return;
    bar.max = Math.max(s.voted, 1);
    bar.value = s.counts[i];
    tally.textContent = s.counts[i] + (s.counts[i] === 1 ? ' vote · ' : ' votes · ') + Math.round(100 * bar.value / bar.max) + '%';
  });
  const message = s.phase === 'pair' && s.me?.voted ? 'First vote closed. Discuss your reasoning.' : '';
  announce('classReason', s.reason ? (s.me?.choice === s.answer ? 'Correct · +10 points! ' : '') + s.reason : message);
}

import {metered} from './kernel.js';
import {recordLesson} from './after-class.js';
export function classroom({ player,awards,onRoomChange,canFollow,openPractice,view, select, current, notebook, earn, lesson, joinField, joinFlight, endFlight }) {
  let state, room, playing, pending, custom, offset = 0, connected = false, runNumber = 0;
  let warmup, progressTimer, finishGuard, guarded = false;
  const lowData=$('lowData');
  lowData.checked=metered(navigator.connection);
  lowData.onchange=()=>{if(connected&&state)preheat(state)};
  const early=$('prepareEarly'), libraries=$('prepareLibraries');
  libraries.onchange=()=>announce('earlyStatus','');
  early.onclick=async()=>{
    const needs=libraries.value==='plots'?['numpy','matplotlib']:libraries.value==='arrays'?['numpy']:[];
    early.disabled=libraries.disabled=true;
    const start=Date.now();
    const describe=()=>announce('earlyStatus','Preparing '+(notebook.startPhase||'Python')+' · '+Math.floor((Date.now()-start)/1000)+' s');
    describe();
    const timer=setInterval(describe,3000);
    try {
      await notebook.prepare(needs);
    } finally {
      clearInterval(timer);
      early.disabled=libraries.disabled=false;
      announce('earlyStatus',notebook.readyFor(needs)?'Ready in this tab · '+libraries.selectedOptions[0].text: 'Preparation stopped. Check Wi-Fi and try again or join on paper.');
      if(connected&&state?.me&&!state.hold)warmed();
    }
  };
  const hosted = import.meta.env.BASE_URL === '/' && location.protocol.startsWith('http');
  const invite = new URL(location.href).searchParams.get('room')?.trim().toUpperCase();
  const rally = landscape($('loungeArt'));
  const drive = landscape($('classRover'));
  $('currentSlide').before($('desk'));
  const views = $('deskViews').querySelectorAll('button');
  for (const button of views) {
    button.onclick = () => {
      for (const option of views) {
        const selected = option === button;
        option.setAttribute('aria-pressed', String(selected));
        $(option.getAttribute('aria-controls')).hidden = !selected;
      }
    };
  }
  // Keep a real vote or coding round visible. The idle rally setup stays
  // with optional activities when a lecturer is running a planned class.
  function showRound() {
    if (!state?.host) return;
    show('roundGrid', $('otherActivities').open ||
      (state.round > 0 && !state.campaign && !state.colony && !state.voyage &&
        (!state.segment || state.segment.part === 'off')));
  }
  $('otherActivities').ontoggle = showRound;
  rally(10, 0.18, false, false, 2);
  $('liveWeek').replaceChildren(...missions.map(m => new Option('Week ' + m.week + ' · ' + m.topic, m.week)));
  const focus=focusMode();
  const pairs = sharedCell(send);
  const paths=liveSupport(player,openPractice);
  const lecture = seminar(send, joinField, () => tools.slideActions(), notebook, warmed,
    () => select(activity(1, false), true));
  $('readSlides').addEventListener('change', () => {
    if (state?.me) focus(state);
  });
  const staff=staffTools(send);
  const share=studentShare(send);
  const client = roomClient({ firstCommit(id,stage){
    const e=state?.campaign;
    if(!state?.host||!connected||e?.id!==id||e.stage!==stage||e.closed||state.hold)return;
    const counter=$('campaignStage').querySelector('[data-info]');
    if(counter)counter.textContent='1 submitted';
  }, consultAck:share.ack,tutorFile:staff.file,update, status, exit, pairEvent: pairs.incoming,
    press(button){
      if(!connected||!state?.host)return;
      const reveal = $('revealCheck');
      const target=$(({pause:'pauseLive',next:reveal && !reveal.hidden?'revealCheck':'advancePlan',illustrate:'classFigureNext',round:'roundControl',seal:'sealCampaign'})[button]);
      if(!target||target.disabled||target.hidden||target.closest('[inert]'))return;
      if(button==='next'&&(state.colony&&!state.colony.closed||state.voyage&&!state.voyage.closed))return;
      target.click();
    }
  });
  const tools = classroomTools({hosted,warmed,project:lecture.display,openPractice,player,awards,send,view,joinFlight,endFlight,current,notebook,startRoom:openRoom,
    active:()=>Boolean(state || pending)});
  const taskFor = s => s.custom ? custom : activity(s.week, s.hunt);
  const matching = () => state?.week && current() === taskFor(state);
  const inviteLink = () => {
    const url = new URL(location.pathname, location.origin);
    url.searchParams.set('room', room);
    return url.href;
  };
  function project(open) {
    show('joinPanel', open);
    $('showQr').setAttribute('aria-expanded', String(open));
    $('showQr').textContent = open ? 'Hide invite' : 'Invite students';
    if (!open) {
      $('joinQr').removeAttribute('src');
      return;
    }
    $('desk').open = false;
    const qr = qrcode(0, 'M');
    qr.addData(inviteLink());
    qr.make();
    $('joinQr').src = qr.createDataURL(8, 32);
    $('qrCode').textContent = room;
    $('qrHint').textContent = 'Or open ' + location.host + ' → Join class and enter';
    $('live').scrollTop = 0;
  }
  $('showQr').onclick = () => project($('joinPanel').hidden);
  $('teamCount').onchange = () => show('teamHint', $('teamCount').value !== '0');
  function options() {
    const own = $('roundActivity').value === 'custom';
    const ready = lesson();
    show('customReady', own);
    $('customReady').textContent = !own ? '' : ready ? 'Ready · ' + ready.title : 'Prepare a mission in the builder first.';
    const details = [
      $('pairMode').checked ? 'Discuss before a second vote. Only the second vote earns points.' : '',
      $('bossMode').checked ? 'Defeat ' + bossInfo(Number($('liveWeek').value)).name + ' together. A first passing run lands one hit. Target · 60% of the class at reveal, rounded up.' : '',
    ].filter(Boolean);
    $('modeHint').textContent = details.join(' ');
    show('modeHint', Boolean(details.length && state?.host && ['lobby', 'results'].includes(state.phase)));
    if (state?.host && ['lobby', 'results'].includes(state.phase)) {
      $('roundControl').disabled = guarded || state.round >= 28 || (own && !ready);
    }
    if (state?.host) tools.refreshCommands();
  }
  for (const id of ['roundActivity', 'pairMode', 'bossMode', 'liveWeek']) $(id).onchange = options;
  $('paceButtons').replaceChildren(...paceLabels.map((label, i) => {
    const choice = node('button', label, 'nd-btn nd-btn-secondary');
    choice.onclick = () => send({ type: 'pace', value: state.me.pace === i ? null : i });
    return choice;
  }));
  const busy = on => {
    $('createRoom').disabled = $('joinRoom').disabled = $('lecturerKey').disabled = on;
  };

  const classroomImports = (s) =>
    simKind(s.campaign?.kind)||connectedGame(s.campaign?.kind)?[]:isWorld(s.campaign?.kind) && s.campaign.week >= 8
      ? ['numpy']
      : (s.campaign ? activity(s.campaign.week, false) : taskFor(s))?.imports || [];
  function warmed() {
    if (connected && state?.me && notebook.readyFor(classroomImports(state))) {
      show('warmPython',false);
      announce('pythonReady','Python ready');
      send({type:'ready',value:'ready'});
    }
  }
  $('warmPython').onclick=()=>{
    if(connected&&state?.me&&!state.hold)preheat(state,true);
  };
  function preheat(s,requested=false) {
    clearTimeout(warmup);
    clearInterval(progressTimer);
    show('warmPython',false);
    show('pythonReady', !s.host);
    if (s.host) return;
    warmup=null;
    const imports = classroomImports(s);
    if (!s.hold && notebook.readyFor(imports)) {
      warmed();
      return;
    }
    if ((!requested && (lowData.checked || s.quiet || isWelcome(s.segment))) || s.hold) {
      show('warmPython',!s.hold);
      announce('pythonReady', s.hold ? 'Room paused · preparation on hold.' : isWelcome(s.segment)
        ? 'Lecture 0 · You can take part without loading Python.' : 'Low bandwidth · Python loads on Run.');
      send({type:'ready',value:'paper'});
      return;
    }
    send({type:'ready',value:'waiting'});
    announce('pythonReady', 'Preparing Python on this device…');
    // Stagger the course downloads while the class gathers and votes.
    const delay = requested || notebook.warming || s.phase === 'code' ? 0 : Math.random() * (s.phase === 'lobby' ? 8000 : 3500);
    const timer = warmup = setTimeout(async () => {
      const started=Date.now();
      progressTimer=setInterval(()=>{
        if(timer===warmup&&notebook.startPhase&&!notebook.readyFor(imports))
          announce('pythonReady','Preparing Python · '+notebook.startPhase+' · '+Math.floor((Date.now()-started)/1000)+' s. Keep this tab open or continue on paper.');
      },5000);
      const message = await notebook.prepare(imports);
      if (timer === warmup) {
        clearInterval(progressTimer);
        const ready=notebook.readyFor(imports);
        const cancelled = message === 'Stopped' || message === 'Python ready';
        show('warmPython',!ready);
        const detail=!cancelled&&notebook.lastStartup?' Could not finish '+notebook.lastStartup+'.':'';
        announce('pythonReady',ready ? 'Python ready' : 'Start Python with Run when you’re ready.'+detail);
        send({type:'ready',value:ready?'ready':cancelled?'paper':'failed'});
      }
    }, delay);
  }

  function status(text, online = false, error) {
    const event = state?.campaign;
    if (event && error?.rejectedStep === event.id && error.rejectedStage === event.stage) {
      const result = $('campaignFeedback');
      if (result?.textContent === 'Waiting for confirmation…') {
        result.textContent = event.kind==='makers'&&!event.stage?'Offer declined. A matching design may already be waiting or the queue may be full. Change a number, retest and offer it again.':event.kind==='labEscape'?'Check the code, clock and whose turn it is. Try again.':event.kind==='battle'?'Check the invitation and your latest results. Try again.':'Submission declined. Check the latest instructions and try again.';
      }
    }
    if (!online) {
      lecture.suspend();
      tools.suspend();
      const course = event?.kind==='roverConvoy' && !event.stage ? $('offerCourse') : null;
      if ((event?.kind==='grandprix'||course?.checked) && $('campaignFeedback')?.textContent==='Waiting for confirmation…') {
        if (course) course.checked=false;
        $('campaignFeedback').textContent=course
          ? 'Connection lost. Check your receipt when you rejoin. If missing, tick the course offer again before resubmitting to include it.'
          : 'Connection lost. Check your receipt after reconnecting. If there is none, review and resubmit.';
      }
    }
    else if (text) lecture.questionError();
    if (!online || text) runNumber = state?.me?.runs || 0;
    connected = online;
    show('connection', Boolean(text));
    announce('connection', text);
    show('disconnectRoom', !online && Boolean(text));
    show('retryRoom', !online&&!!error?.retry);
    $('arena').inert = !online;
    // Keep the last confirmed lesson available without re-enabling any room actions.
    const fallback = $('offlineTeaching');
    if (!online && state && (state.host||simKind(state.campaign?.kind))) {
      if(fallback.hidden){
        fallback.replaceChildren();
        if(state.host)fallback.append(offlineControls(state));
        if(simKind(state.campaign?.kind))fallback.append(sheetPanel(state.campaign,'saveDisconnectedSheet'));
      }
      fallback.hidden = false;
    } else if (!fallback.hidden) {
      fallback.hidden = true;
      fallback.replaceChildren();
    }
    $('finishQuestion').inert = !online;
    $('askLive').disabled = !online;
    $('pace').inert = !online;
    if (!online && state) $('runLive').textContent = 'Offline · rerun after reconnecting';
  }

  let stepKey;
  function exit(message) {
    stepKey=null;
    focus(null);
    $('classSettings').open = false;
    $('otherActivities').open = false;
    $('otherActivities').hidden = true;
    views[0].click();
    show('hostLiveBar', false);
    show('classSettings', false);
    show('roundGrid', true);
    $('followRoom').checked=false;
    announce('followHint','Open new class activities automatically from saved work. Timed exercises stay in place.');
    const term=state?.term;
    if (state?.host && !state.practiceRoom && term && (
      term.units.some(Boolean) || term.modules?.some(Boolean) || term.lessons.length ||
      term.closedChecks?.length || term.forecasts?.length || term.habitat || term.rally?.length || term.heats?.length || term.works
    ))
      message += ' Export your semester backup in More → Teach → Lecturer tools → Results and backup before leaving this computer.';
    staff.reset();
    share.clear();
    tools.clear();
    paths.clear();
    pairs.clear();
    lecture.clear();
    project(false);
    $('offlineTeaching').hidden = true;
    $('offlineTeaching').replaceChildren();
    $('pace').open = false;
    show('missionPace', false);
    show('roomPace', false);
    if (state) $('staffRoom').hidden = !state.host;
    room = state = playing = null;
    onRoomChange();
    custom = null;
    show('bossStrip', false);
    clearTimeout(warmup);
    clearInterval(progressTimer);
    warmup=null;
    clearTimeout(finishGuard);
    guarded = false;
    runNumber = 0;
    connected = false;
    busy(false);
    for (const id of ['desk', 'arena', 'endPrompt', 'liveStrip', 'finishQuestion', 'inviteText', 'disconnectRoom','retryRoom']) show(id, false);
    $('desk').open = $('showHelp').checked = false;
    $('findRover').value = '';
    page = 0;
    $('finishSlot').append($('finishQuestion'));
    $('finishNumber').value = $('roomCode').value = $('inviteText').value = '';
    for (const id of ['conceptMap','roster', 'historyTable', 'misses', 'leaders', 'classStats', 'voteList', 'deskTally', 'deskHands']) $(id).replaceChildren();
    $('joinLive').textContent='Join class';
    show('classTitle', true);
    $('classTitle').textContent = 'Live classroom';
    $('classIdentity').textContent = 'ENGG1001 · Live classroom';
    $('roomClock').textContent = '';
    show('lounge', true);
    announce('earlyStatus','');
    $('connection').textContent = message;
    show('connection', Boolean(message));
    const url = new URL(location.href);
    url.searchParams.delete('room');
    window.history.replaceState(null, '', url);
  }

  function send(action) {
    if (!connected || !state) return false;
    if (state.hold && !['dashboard','hold','quiet','end','ready','staff','forecast','closePrediction','runCorrection'].includes(action.type)) {
      announce('connection','Class paused. Keep your draft until the lecturer resumes.');
      show('connection',true);
      return false;
    }
    const race = state.colony;
    if (state.host && race?.top && race.done && !race.closed &&
      ['slide', 'start', 'launch', 'expedition', 'campaign', 'end'].includes(action.type) &&
      !window.confirm('Leave this tournament without awarding pennants or showing the replay? Cancel to close entries first.')) return false;
    return client.send({ round: state.round, phase: state.phase, ...action });
  }

  function clock() {
    if (!state || !connected) return;
    if(state.hold) {
      $('roomClock').textContent='Paused';
      $('runLive').textContent='Class paused · solo practice only';
      return;
    }
    const secs = Math.max(0, Math.ceil((state.deadline - Date.now() - offset) / 1000));
    const when = state.deadline ? Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0') : '';
    $('roomClock').textContent = when;
    $('runLive').textContent = (playing === state.round ? 'Sharing check results' : 'Solo practice') + (when ? ' · ' + when : '');
  }
  setInterval(clock, 1000);

  function missionView() {
    const me = state?.me;
    show('liveStrip', Boolean(me));
    const competing = me && state.phase === 'code' && playing === state.round && matching();
    const battle = competing && state.boss;
    show('bossStrip', Boolean(battle));
    if (battle) {
      const left = Math.max(0, state.hp - state.solved);
      const hit = me.passed ? ' · Your hit landed!' : ' · Pass all checks to land a hit.';
      announce('bossStrip', bossInfo(state.week).name + (left ? ' · ' + left + ' HP left' + hit : ' defeated! ★ Class victory'));
    }
    show('askLive', Boolean(competing));
    const inMission = !$('mission').hidden;
    if(me)paths.move(inMission&&competing);
    const destination = $(inMission ? 'missionPace' : 'roomPace');
    if (me && $('pace').parentElement !== destination) destination.append($('pace'));
    show('missionPace', Boolean(me && inMission));
    show('roomPace', Boolean(me && !inMission));
    if (!me) return;
    if (state.phase !== 'code') playing = null;
    $('showRoom').textContent = 'Live · ' + ({ lobby: 'Lobby', vote: 'Vote now', pair: 'Discuss', revote: 'Vote again', code: 'Rally', results: 'Results' })[state.phase];
    const slot = competing && !$('mission').hidden ? 'finishMission' : 'finishSlot';
    if ($('finishQuestion').parentElement.id !== slot) $(slot).append($('finishQuestion'));
    show('finishMission', slot === 'finishMission' && !$('finishQuestion').hidden);
    clock();
  }

  function finish(s, changed) {
    const me = s.me;
    show('finishQuestion', Boolean(me?.problem));
    if (!me?.problem) return;
    $('finishProblem').textContent = me.problem;
    if (changed) $('finishNumber').value = '';
    const done = me.answer !== undefined;
    $('sendAnswer').disabled = done;
    $('finishNumber').disabled = done;
    announce('finishResult', me.won ? 'Rally finish! +50 points · ' + me.answer
      : done ? 'Answer · ' + me.answer : me.tries ? 'Try again · ' + (3 - me.tries) + ' attempts left' : 'Three attempts. Use the Python cell to check your reasoning.');
  }

  function update(s, id) {
    if(s.me||s.host)rememberStage(s);
    if (s.me && !s.host && !s.practiceRoom) recordLesson(player,s);
    const reconnect = !connected;
    const reheat = reconnect || isWelcome(state?.segment) !== isWelcome(s.segment) || simKind(state?.campaign?.kind)!==simKind(s.campaign?.kind) || connectedGame(state?.campaign?.kind)!==connectedGame(s.campaign?.kind) || isWorld(state?.campaign?.kind)!==isWorld(s.campaign?.kind) || state?.campaign?.week!==s.campaign?.week || state?.quiet !== s.quiet || !!state?.hold!==!!s.hold;
    const changed = !state || state.phase !== s.phase || state.round !== s.round;
    const justPassed = !state?.me?.passed && s.me?.passed;
    if (changed) custom = s.assignment ? customMission(s.assignment, s) : null;
    const votes = ['vote', 'pair', 'revote'].includes(s.phase);
    const metric = votes ? 'voted' : s.boss ? 'solved' : 'finishes';
    const total = s[metric];
    const target = s.hp || s.active;
    if (changed || state.active !== s.active || total !== state[metric]) {
      const complete = target > 0 && total >= target;
      const boss = s.boss ? bossInfo(s.week) : null;
      const fraction = s.boss && votes ? 0 : Math.min(1, total / Math.max(1, target));
      drive(s.week || 1, fraction, complete && !(s.boss && votes), true, 1, [], boss);
      show('bossPanel', s.boss);
      show('locateBoss', s.boss);
      if (boss) {
        const left = Math.max(0, target - s.solved);
        $('bossTitle').textContent = boss.name;
        $('bossBar').max = s.hp || 1;
        $('bossBar').value = votes ? 1 : left;
        $('bossHealth').textContent = votes ? 'Awaiting reveal' : left ? left + ' / ' + s.hp + ' HP' : '★ Defeated!';
        $('locateBoss').textContent = boss.name + (votes ? ' · Boss battle' : ' · ' + $('bossHealth').textContent) + ' ↓';
        $('classRover').setAttribute('aria-label', boss.name + ' · ' + $('bossHealth').textContent);
        $('bossGoal').textContent = votes ? boss.story + ' Each student can land one hit by passing the coding checks.'
          : !left ? s.phase === 'results' ? 'Class victory! The round is complete.' : 'Class victory! Everyone can keep practising until the round ends.'
          : s.phase === 'results' ? 'Round over. Try another battle together.' : 'One hit per rover on its first passing run. Repeating a run costs nothing.';
      } else $('classRover').setAttribute('aria-label', 'Class progress towards the flag');
      $('classGoal').textContent = !s.round ? 'Rovers ready · ' + s.online :
        s.boss && !votes ? 'Rescue team · ' + s.solved + ' rovers passed' :
        'Class goal · ' + total + ' of ' + target + (votes ? ' voted' : ' finished');
    }
    if(s.me?.cadet?.contributed && s.campaign?.closed && s.campaign.goal && s.campaign.participants>=s.campaign.goal)earn('supply-'+s.campaign.week);
    if (s.me?.both) earn('paired');
    if (s.colony?.mode==='escape' && s.me?.lock===3 && s.me.flight) earn('evacuated');
    if (s.me?.passed && s.hp && s.solved >= s.hp) earn('boss');
    show('codeGoal', s.phase === 'code');
    const task = taskFor(s);
    $('codeGoal').textContent = s.phase === 'code' ? task.goal : '';
    if (changed) {
      project(false);
      clearTimeout(finishGuard);
      // The same button advances each phase. Ignore a second tap or key repeat.
      guarded = s.host && s.phase !== 'lobby' && !(s.phase === 'results' && s.round >= 28);
      if (guarded) finishGuard = setTimeout(() => {
        guarded = false;
        $('roundControl').disabled = false;
        options();
      }, 1500);
      playing = null;
      runNumber = 0;
      $('finishNumber').value = '';
      if (s.phase === 'results') $('liveWeek').value = Math.min(missions.length, s.week + 1);
      if (state && !s.host && (s.phase === 'vote' || s.phase === 'results') && !$('live').hidden) $('live').scrollTop = 0;
    }
    const incoming=[s.round,s.phase,s.segment?.id,s.campaign?.stage,s.voyage?.stage].join('/');
    const listen = s.me && s.segment && s.segment.part !== 'off' && !needsStudent(s.segment) && !$('readSlides').checked;
    const follow=!s.host&&!s.hold&&!listen&&stepKey&&stepKey!==incoming&&$('followRoom').checked;
    if(!s.hold)stepKey=incoming;
    show('followControls',!s.host);
    show('classSettings', !s.host);
    show('hostLiveBar', s.host);
    // Keep the currently assigned activity ahead of the optional tools. The
    // classic vote, results and leaderboard belong to their own round.
    const hasTask = s.campaign || s.voyage || s.colony || (s.segment && s.segment.part !== 'off');
    if (!s.host) show('roundGrid', !s.hold && !hasTask);
    const joined=!state;
    state = s;
    $('joinLive').textContent = !s.host && !$('live').hidden ? 'Class' : 'Return to class';
    room = id;
    if(joined)onRoomChange();
    offset = s.now - Date.now();
    runNumber = Math.max(runNumber, s.me?.runs || 0);
    status('', true);
    if(changed || reheat) preheat(s);
    show('lounge', false);
    show('arena', true);
    show('desk', s.host);
    show('otherActivities', s.host);
    show('hostControls', s.host);
    show('roomTools', s.host);
    show('copyInvite', s.host);
    show('showQr', s.host);
    $('qrOnline').textContent = s.locked ? 'Joining locked · Unlock joining to admit students' : s.online + ' online';
    show('studentActions', !s.host && s.phase === 'code');
    const who = s.host ? 'Lecturer' : s.me.name + (s.me.crew ? ' · Crew ' + s.me.crew : '');
    const lesson = lessonWeek(s);
    const welcome = isWelcome(s.segment);
    const teaching = !s.host && (lesson || welcome || (s.segment && s.segment.part !== 'off'));
    show('classTitle', !teaching);
    for (const id of ['pythonReady', 'warmPython']) {
      const container = teaching ? $('studentTools') : $('roomPace').parentElement;
      if ($(id).parentElement !== container) {
        if (teaching) container.append($(id));
        else $('roomPace').before($(id));
      }
    }
    const identity = welcome ? 'Lecture 0' : lesson ? 'Lecture' : s.round ? 'Round ' + s.round : 'Lobby';
    $('classIdentity').textContent = (s.practiceRoom ? 'Rehearsal · ' : '') + who + ' · ' + identity;
    $('classTitle').textContent = welcome ? 'Welcome to ENGG1001' : lesson ? 'Week ' + lesson + ' · ' + missions[lesson - 1].topic
      : s.week ? 'Week ' + s.week + (s.hunt ? ' · Bug Hunt · ' : ' · ') + (s.title || task.title) : 'Live classroom';
    $('playRound').textContent = s.hunt ? 'Open Bug Hunt' : 'Open coding mission';
    $('classCode').textContent = 'Room ' + id;
    pairs.update(s, task, reconnect);
    share.update(s,task);
    lecture.update(s, id);
    if(s.host)staff.update(s,id);
    tools.update(s,id);
    if (s.host) lecture.refreshSlides();
    paths.update(s,task);
    if(follow){
      if($('live').hidden&&canFollow())view('live');
      const here=!$('live').hidden;
      announce('followHint',here?'New activity received · your other drafts stay private.':'New activity waiting. Your current exercise stayed open.');
      if(here){
        const target=$(s.campaign?'campaignStage':s.voyage?'voyageStage':s.colony?'classPlanet':s.phase==='code'?'studentActions':s.phase==='vote'||s.phase==='revote'?'voteList':'currentSlide');
        if(target?.textContent)target.scrollIntoView({block:'nearest'});
      }
    }
    for(const name of ['currentSlide','classPlanet','sessionTools']) $(name).inert=!!s.hold;
    $('leaveRoom').textContent = s.host ? 'End class' : 'Leave class';
    $('roundLabel').textContent = ({ lobby: 'Get ready', vote: s.pair ? 'Think · First vote' : 'Class vote', pair: 'Pair discussion', revote: 'Share · Second vote', code: 'Coding challenge', results: 'Round results' })[s.phase];
    $('roundPoints').textContent = (s.phase === 'vote' && !s.pair) || s.phase === 'revote' ? '+10 points' : s.phase === 'code' ? '+50 points' : '';
    $('roomExpiry').textContent = 'Room closes at ' + new Date(s.expires - offset).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' · Practice only';
    if (s.host) {
      showRound();
      const people = s.hands ? 'Students · ' + s.hands : 'Students';
      if (views[1].textContent !== people) views[1].textContent = people;
      if (reconnect && $('desk').open) send({ type: 'dashboard', open: true });
      $('joinLock').textContent = s.locked ? 'Unlock joining' : 'Lock joining';
      $('joinLock').setAttribute('aria-pressed', String(s.locked));
      const setup = ['lobby', 'results'].includes(s.phase);
      show('teamSetup', s.phase === 'lobby');
      show('teamHint', s.phase === 'lobby' && $('teamCount').value !== '0');
      show('roundSetup', setup && s.round < 28);
      $('roundControl').disabled = guarded || (setup && s.round >= 28);
      $('roundControl').textContent = setup && s.round === 28 ? 'Rally complete' : ({
        lobby: 'Open class vote', vote: s.pair ? 'Start pair discussion' : 'Reveal answer and start coding',
        pair: 'Open second vote', revote: 'Reveal both votes and start coding', code: 'Finish round', results: 'Open next vote',
      })[s.phase];
      options();
      dashboard(s);
    } else {
      const signal = s.me.pace;
      const picked = Number.isInteger(signal);
      $('paceLabel').textContent = 'Class pace · ' + (picked ? paceLabels[signal] : 'How are you going?');
      announce('paceNote', picked ? 'Signal sent · ' + paceLabels[signal] : 'Optional · Choose the pace that would help you.');
      [...$('paceButtons').children].forEach((button, i) => button.setAttribute('aria-pressed', String(i === signal)));
      for (const id of ['askLive', 'raiseHand']) {
        $(id).textContent = s.me.help ? 'Hand raised · Lower' : 'Ask for help';
        $(id).setAttribute('aria-pressed', String(s.me.help));
      }
    }
    show('roundScores', !!s.round);
    show('deskStart', s.host && !s.round && !hasTask && !s.hold);
    poll(s, send, changed);
    stats(s, lesson || welcome);
    focus(s);
    finish(s, changed);
    missionView();
    if (justPassed && !$('finishMission').hidden) $('finishQuestion').scrollIntoView({ block: 'nearest' });
  }

  async function matchesEdition(signal) {
    try {
      const timeout = AbortSignal.timeout(3500);
      const res = await fetch('/api/edition', {
        cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (res.ok) return (await res.json()).edition === classroomEdition;
    } catch { /* Creation and the room handshake enforce the same check. */ }
    return true;
  }
  $('joinClass').onsubmit = async e => {
    e.preventDefault();
    const code = $('roomCode').value.toUpperCase().replace(/[\s-]/g, '');
    if (!validCode(code)) {
      $('connection').textContent = 'Check the eight characters on the projector.';
      show('connection', true);
      return;
    }
    busy(true);
    if (!await matchesEdition()) {
      busy(false);
      announce('connection', outdated);
      show('connection', true);
      return;
    }
    client.join(code);
  };

  $('createRoom').onclick = () => openRoom();
  async function openRoom(practice=false) {
    busy(true);
    status('Opening a room…');
    pending = new AbortController();
    const signal = pending.signal;
    try {
      const compatible = await matchesEdition(signal);
      if (signal.aborted) return;
      if (!compatible) return exit(outdated);
      const response = await fetch('/api/class', {
        method: 'POST', headers: { 'X-Code-Rover': 'create', 'X-Classroom-Edition': classroomEdition, ...(practice?{'X-Course-Rehearsal':'1'}:{}) }, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });
      if (signal.aborted) return;
      if (response.status === 409) return exit(outdated);
      if (!response.ok) throw new Error(response.status === 429 ? 'Too many new rooms. Wait one minute.' : '');
      const { code, key } = await response.json();
      if (!signal.aborted) client.join(code, key, true);
    } catch (error) {
      if (!signal.aborted) exit(error.message.includes('Too many') ? error.message : 'Could not open the room. Check your connection and retry.');
    } finally {
      if (pending?.signal === signal) pending = null;
    }
  }
  $('saveKey').onclick = () => {
    if (state?.host) downloadFile(client.backup());
  };
  $('lecturerKey').onchange = async e => {
    const file = e.target.files[0];
    if (!file) return;
    e.target.value = '';
    busy(true);
    try { await client.restore(file); }
    catch { exit('Choose the private lecturer key file saved when you opened your room.'); }
  };
  $('joinLock').onclick = () => send({ type: 'lock', value: !state.locked });
  $('retryRoom').onclick = () => client.retryNow();
  $('disconnectRoom').onclick = () => {
    pending?.abort();
    client.leave('Disconnected. You can continue in solo mode.');
  };
  $('copyInvite').onclick = async () => {
    const url = inviteLink();
    try {
      await navigator.clipboard.writeText(url);
      $('copyInvite').textContent = 'Join link copied';
      setTimeout(() => { $('copyInvite').textContent = 'Copy join link'; }, 2200);
    } catch {
      $('inviteText').value = url;
      show('inviteText', true);
      $('inviteText').select();
    }
  };
  $('leaveRoom').onclick = () => {
    if (state.host) show('endPrompt', true);
    else client.leave('You left the class. This round’s scores remain until the room closes.');
  };
  $('endClass').onclick = () => send({ type: 'end' });
  $('keepClass').onclick = () => show('endPrompt', false);
  $('roundControl').onclick = () => {
    const type = ({ lobby: 'start', results: 'start', vote: state.pair ? 'discuss' : 'reveal', pair: 'revote', revote: 'reveal', code: 'finish' })[state.phase];
    const teams = state.phase === 'lobby' ? Number($('teamCount').value) : state.teams?.length || 0;
    const own = type === 'start' && $('roundActivity').value === 'custom';
    if (own && !lesson()) return options();
    if (send({ type, teams, hunt: $('roundActivity').value === 'hunt', week: Number($('liveWeek').value),
      pair: $('pairMode').checked, boss: $('bossMode').checked, lesson: own ? lesson() : undefined,
      minutes: Number($('liveMinutes').value) })) {
      $('roundControl').disabled = true;
      tools.refreshCommands();
    }
  };
  $('finishQuestion').onsubmit = e => {
    e.preventDefault();
    if (send({ type: 'answer', answer: $('finishNumber').valueAsNumber, attempt: state.me.tries + 1 })) {
      $('sendAnswer').disabled = true;
    }
  };
  function refreshDesk(nextPage) {
    if (!state?.host) return;
    page = nextPage;
    dashboard(state);
  }
  $('desk').ontoggle = () => {
    const open = $('desk').open;
    if (!open) {
      views[0].click();
      $('privateLesson').replaceChildren();
      tools.hideDesk();
    }
    if (state?.host) send({ type: 'dashboard', open });
    if (open) {
      project(false);
      refreshDesk(0);
    }
    else {
      for (const id of ['conceptMap','roster', 'historyTable', 'misses', 'deskTally', 'deskHands']) $(id).replaceChildren();
    }
  };
  $('showHelp').onchange = $('findRover').oninput = () => refreshDesk(0);
  $('earlierRovers').onclick = () => refreshDesk(page - 1);
  $('laterRovers').onclick = () => refreshDesk(page + 1);
  $('saveClass').onclick = () => { if (state?.host && state.rows) exportProgress(state); };
  $('playRound').onclick = () => {
    playing = state.round;
    if (matching()) view('mission');
    else select(taskFor(state));
    $('mission').scrollTop = 0;
    missionView();
    if (matchMedia('(max-width: 780px)').matches) $('viewer').scrollIntoView({ block: 'start' });
  };
  $('askLive').onclick = $('raiseHand').onclick = () => send({ type: 'help', value: !state.me.help });
  $('locateBoss').onclick = () => $('classRover').scrollIntoView({ block: 'center' });
  $('showRoom').onclick = () => view('live');

  return {
    contest(week) {
      const step = state?.segment, id = room;
      if (!state?.me || step?.part !== 'field' || week !== step.week) return;
      return values => {
        if (id !== room || step.id !== state?.segment?.id || state?.segment?.part !== 'field') return false;
        if (!send({ type: 'field', values, step: step.id })) return false;
        view('live');
        return true;
      };
    },
    clearDraft() { if (custom) delete custom.draft; },
    init() {
      tools.init();
      show('classForms', hosted);
      show('externalLive', !hosted);
      const resume = hosted && client.resume(invite);
      if (resume) busy(true);
      if (invite) $('roomCode').value = invite;
      if (resume || invite || new URL(location.href).searchParams.has('live')) view('live');
    },
    context() {
      return state && { code: room, week: state.campaign?.week || state.voyage?.week || state.segment?.week || state.week,
        label: (connected ? 'Classroom · ' : 'Reconnecting · ') + (state.hold ? 'paused' : state.campaign?.kind || state.voyage?.kind || state.phase) };
    },
    returnToClass() {
      if (connected && state?.host && lecture.returnToSlides()) return true;
      $('live').scrollTop = 0;
      $('liveLab').scrollIntoView({ block: 'start' });
      return false;
    },
    onView(id) {
      if (state && !state.host) $('joinLive').textContent = id === 'live' ? 'Class' : 'Return to class';
      if (id !== 'live') lecture.stop();
      if (id === 'live' && !hosted) {
        $('externalLive').href = 'https://engg1001.sciget.org/?live=1';
        $('externalLive').textContent = 'Open the online classroom at engg1001.sciget.org';
      }
      if (id === 'live') {options();tools.refreshOffer();}
      if (!matching()) playing = null;
      if (id === 'live' && !state && current()?.week) $('liveWeek').value = current().week;
      missionView();
    },
    teach: tools.teach,
    stop() {
      lecture.stop();
      tools.stop();
    },
    warmed,
    capture() {
      return connected && !state?.hold && playing && state?.phase === 'code' && matching()
        ? { room, round: state.round, week: state.week, hunt: Boolean(state.hunt), custom: Boolean(state.custom) } : null;
    },
    report(ticket, checks, error) {
      if (!ticket || state?.phase !== 'code' || ticket.round !== playing || ticket.room !== room) return;
      const mask = checks.reduce((n, passed, i) => n | (passed ? 1 << i : 0), 0);
      const issue = tools.optIn() && (error || checks.includes(false)) ? classify(error) : undefined;
      const result={type:'run', round:ticket.round, phase:'code', week:ticket.week, hunt:ticket.hunt,
        custom:ticket.custom,mask,issue,executed:!error,attempt:runNumber+1};
      // A syntax error, exception or timeout stops the check runner. Let
      // students select the check they were trying to reach in that case.
      const interrupted = !!error && !checks.length;
      share.report(ticket.round,runNumber+1,interrupted ? taskFor(state).checks.map(()=>false) : checks,interrupted);
      if ((!connected || state.hold) ? client.deferRun(result) : send(result)) runNumber++;
    },

  };
}
