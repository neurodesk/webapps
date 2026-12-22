import {settlementView} from './settlement-view.js';
import {terrain} from './mission-control.js';
import {festival} from './festival.js';
import {milestone} from './festival-ui.js';
import {inStudio} from './live-rescue.js';
import {screenCampaign} from './campaign.js';
import {publicCampaign} from './live-campaign.js';
import qrcode from 'qrcode-generator';
import {publicPrediction} from './prediction.js';
import {predictionPanel} from './prediction-panel.js';
import {screenEvent,pausedActivity,publicRound} from './live-voyage.js';
import { broadcastGame, planet, seasonLabel } from './live-coach.js';
import { missions } from './missions.js';
import { contests, prompts } from '../live/seminar.js';
import {lecturePaper,publicSlide,hasBoard} from './deck.js';
import { isWelcome, welcome, welcomeIndex } from './welcome.js';
import { welcomePractice } from './welcome-practice.js';
import { welcomeSlide } from './welcome-view.js';
import { ballot } from './ballot.js';
import { boardContent, boardControls } from './lesson-board.js';
import { moveSlide, presenterBar, presenterLink, presentHere } from './presenter.js';
import { slideKeys, slideSwipes } from './slide-navigation.js';
import { fieldwork } from './fieldwork.js';
import { traceCard } from './study-bank.js';
import { $, action, node, group, box, status, codeBlock, note, field } from './study-tools.js';

export const slides = [
  ['intro', 'Objective'], ['example', 'Trace together'], ['check', 'First check'],
  ['explain', 'Explain again'], ['retry', 'Second check'], ['paper','Handwritten challenge'], ['exit', 'Exit ticket'], ['off', 'Close slide'],
];
function slideTitle(seg) {
  if (isWelcome(seg)) return 'Lecture 0';
  if(['brief','opinion','showTotals'].includes(seg.part))return 'Week '+seg.week+(seg.part==='brief'?' · Briefing':' · Class poll');
  if (seg.part === 'field') return 'Engineering challenge · ' + fieldwork[seg.week - 1].title;
  return 'Week ' + seg.week + ' · ' + slides.find(([id]) => id === seg.part)[1];
}
export function slide(seg, submit, me) {
  if (seg.week === 0) return welcomeSlide(seg, submit, me?.pollChoice);
  if (hasBoard(seg)) return boardContent(seg);
  const m = missions[seg.week - 1];
  const head = node('strong', slideTitle(seg), 'rover-title');
  const body = box(head);
  if(seg.part==='brief')return box(head,codeBlock(seg.page));
  if(['opinion','showTotals'].includes(seg.part)){
    body.append(node('strong',seg.page[0]));
    body.append(ballot(seg.page.slice(1), seg.part === 'showTotals' ? seg.tally || [0, 0, 0] : null,
      me?.pollChoice, submit && (pick => submit({ type: 'respond', step: seg.id, pick })),
      'pollAnswer', 'pollStatus'));
    return body;
  }
  if (seg.part === 'field') {
    body.append(node('p', fieldwork[seg.week - 1].goal), note(seg.week === 3 ? 'Score 10 points per Wh stored.'
      : seg.week === 13 ? 'One point per successful trial.' : 'Score 100 minus the number of moves.'));
  }
  if(seg.part==='paper'){
    const q=lecturePaper(seg.week, 12);
    body.append(node('strong','Put the keyboard aside · 6 min'),node('p',q.prompt),note('Write your solution by hand. Trade papers, trace a small input and discuss a boundary case. Pseudocode is welcome.'));
  }
  if (seg.part === 'intro') body.append(node('strong', m.topic), node('p', m.idea), node('p', m.goal), note('In pairs · ' + m.pair));
  if (['example', 'explain'].includes(seg.part)) {
    const card = traceCard(seg.week, seg.part === 'example' ? 1 : 5);
    if (seg.part === 'example') body.append(codeBlock(card.code), node('p', 'Take turns predicting the next value. Which line changes it?'));
    else {
      for (const [code, why] of card.steps) body.append(codeBlock(code), node('p', why));
      body.append(node('strong', 'First check · Python prints ' + card.answer + '.'));
    }
  }
  const inputs = [];
  const questions = prompts(seg);
  if (questions.length) {
    const { results } = seg;
    body.append(note(results ? results.n ? 'Check closed · Class results' : 'Check closed · No responses received.'
      : 'What number will each program print? This is ungraded. Even one reply counts.'));
    questions.forEach((card, i) => {
      body.append(codeBlock(card.code));
      if (results) {
        body.append(node('strong', 'Output · ' + card.answer +
          (results.n ? ' · ' + results.correct[i] + ' / ' + results.n + ' correct' : '')));
        return;
      }
      if (!submit) return;
      const label = node('label', 'Prediction ' + (i + 1), 'nd-field nd-report-form');
      const answer = node('input');
      label.htmlFor = answer.id = 'responseCard' + i;
      answer.maxLength = 8;
      answer.inputMode = 'numeric';
      inputs.push(answer);
      label.append(answer);
      body.append(label);
    });
    if (results) return body;
    if (submit) {
      const message = status('responseHint');
      let revision = -1, pending;
      const button = action('answerSlide', inputs.length === 1 ? 'Send prediction' : 'Send predictions', () => {
        const values = inputs.map(input => input.value.trim());
        if (!values.every(v => /^-?\d{1,8}$/.test(v))) {
          message.textContent = 'Enter an integer for every program.';
          return;
        }
        if (!submit({ type: 'respond', step: seg.id, values, revision: revision + 1 })) {
          message.textContent = 'Not sent. Check your connection and try again.';
          return;
        }
        pending = values.join(', ');
        message.textContent = 'Sending…';
        button.disabled = true;
      });
      body.confirmResponse = student => {
        if (!student?.answered || (student.answerRevision || 0) <= revision) return;
        revision = student.answerRevision || 0;
        message.textContent = '✓ Response received' + (pending ? ' · ' + pending : '') +
          '. You can update it until the check closes.';
        button.textContent = inputs.length === 1 ? 'Update prediction' : 'Update predictions';
        button.disabled = false;
      };
      body.append(button, message);
      body.confirmResponse(me);
    }
  }
  return body;
}

export function insights(stats, week, intervene) {
  const panel = box(node('strong', 'Private response analysis · ' + stats.n + ' submitted'));
  if (!stats.correct) {
    panel.append(note('Waiting for the first response.'));
    return panel;
  }
  stats.correct.forEach((value, i) => {
    const pct = Math.round(value * 100 / stats.n);
    const bar = node('progress');
    bar.setAttribute('aria-label', 'Item ' + (i + 1) + ' correct');
    bar.max = stats.n;
    bar.value = value;
    panel.append(group(node('span', 'Item ' + (i + 1)), bar, node('strong', value + ' / ' + stats.n + ' correct · ' + pct + '%')));
  });
  const c = stats.comparison;
  if (c) panel.append(node('strong', 'Matched responses · ' + c.before + ' / ' + c.n + ' before → ' + c.after + ' / ' + c.n + ' after'),
    note('Only repeat respondents. These are different examples of the same concept.'));
  if (stats.correct.some(n => n / stats.n < 0.7)) {
    panel.append(node('p', 'Below 70% on at least one item. Revisit ' + missions[week - 1].topic + '. ' + missions[week - 1].idea));
    if (intervene) panel.append(action('intervene', 'Show a worked explanation now', intervene));
  }
  return panel;
}

// One-way projection. Teach may pair a second, independent slide clicker.
// Neither channel is a classroom credential. No participant socket.
import {validFrame} from './simulation-ui.js';
import { classroomCheck } from './venue.js';
export function lessonWeek(s) {
  return s.campaign?.kind === 'demo' ? s.campaign.week
    : ['brief', 'check', 'explain', 'retry', 'paper', 'exit'].includes(s.segment?.part) ? s.segment.week : null;
}

export function projection(s, room) {
  const identity = s.practiceRoom === true ? { room, practiceRoom: true } : { room };
  const out = { ...identity, online: s.online, phase: s.phase, voted: s.voted, solved: s.solved, hp: s.hp,
    field: s.field?.map(({ name, score }) => ({ name, score })),
    questions: (s.wall || []).map(({ text, votes }) => ({ text, votes })) };
  if(s.hold)return {...identity,...publicPrediction(s.prediction),online:s.online,voted:0,solved:0,questions:[],hold:{week:s.hold.week,mode:s.hold.mode,...(s.hold.mode==='drill'?{event:s.hold.event}:{})}};
  if (s.season) out.season=seasonLabel(s.season);
  if (s.campaign) return {...out,quiet:!!s.quiet,campaign:screenCampaign(s.campaign)};
  if (s.voyage) return {...out,voyage:screenEvent(s.voyage)};
  if (s.colony) out.colony=broadcastGame(s.colony);
  else if (s.segment && s.segment.part !== 'off') out.segment = publicSlide(s.segment);
  else if (s.round) {
    out.question = s.question;
    out.choices = s.choices;
    if (s.phase === 'results' || s.phase === 'code') {
      out.answer = s.answer;
      out.reason = s.reason;
      out.counts = s.counts;
      if (s.comparison?.n >= 3) out.comparison = s.comparison;
    }
  }
  return out;
}
export function projectorPage(fragment) {
  history.replaceState(null, '', location.pathname + '?display=1');
  const [token, key] = fragment.split('.');
  const channel = new BroadcastChannel('rover-display-' + token);
  const root = node('div', '', 'rover-lab rover-block');
  const screen = node('main', '', 'nd-viewer-report nd-report-flow');
  screen.append(root);
  const presenter = key ? presenterBar(key, screen) : null;
  document.body.replaceChildren(screen);
  document.title = 'ENGG1001 · Classroom display';
  let city,cityInfo,expiry, previous, step, frame, game, headerText, publicNotes, voyage, replay, wide=false;
  let joinImage, joinRoom, magnification=100;
  function blank() {
    presenter?.update(null);
    voyage=null;
    previous = replay = null;
    joinRoom = joinImage = null;
    game = null;
    root.replaceChildren(node('strong', 'Waiting for the lecturer display…', 'rover-title'));
  }
  blank();
  channel.onmessage = ({ data: s }) => {
    if (s === 'probe') { channel.postMessage('ready'); return; }
    if(s?.simFrame){
      if(s.view===replay)root.querySelector('[data-sim-replay]')?.setSim?.(s.simFrame);
      return;
    }
    if(s?.raceFrame){
      if(s.view===replay)root.querySelector('[data-race-replay]')?.setRaceFrame?.(s.raceFrame);
      return;
    }
    if(s?.networkFrame){
      if(s.view===replay)root.querySelector('[data-world-replay]')?.showFrame?.(s.networkFrame);
      return;
    }
    clearTimeout(expiry);
    if (!s) return blank();
    expiry = setTimeout(blank, 75000);
    // Joining students change the counter without disturbing a slide, focus or replay.
    const { online, ...content } = s;
    const signature = JSON.stringify(content);
    const tally = online + ' online' + (lessonWeek(s) || isWelcome(s.segment) || s.hold ? '' :
      ' · ' + s.voted + ' voted · ' + s.solved + ' passed' + (s.season ? ' · ' + s.season : ''));
    if (signature === previous) {
      if (headerText.textContent !== tally) headerText.textContent = tally;
      return;
    }
    previous = signature;
    const now = s.campaign?.id ?? s.voyage?.id ?? s.colony?.step ?? s.segment?.id;
    if (step !== now || frame !== s.segment?.frame) {
      screen.scrollTop = 0;
      window.scrollTo(0, 0);
    }
    frame = s.segment?.frame;
    const prior = now === step && s.campaign?.kind === 'rescue' && root.querySelector('details');
    const focused = prior && prior.contains(document.activeElement);
    step = now;
    const questions=s.questions.map(q=>node('div','▲ '+q.votes+' · '+q.text,'rover-choice'));
    // A changing join count or question must not restart a sealed design replay.
    const stable = !s.hold && s.campaign && (festival(s.campaign.kind)||inStudio(s.campaign.kind)||s.campaign.kind==='demo'||s.campaign.kind==='commons'||(s.campaign.closed&&(s.campaign.best||s.campaign.launched)));
    const viewId=stable?[now,s.campaign.stage,s.campaign.closed,s.campaign.version].join('/'):null;
    if(viewId && replay===viewId){
      if(city&&s.campaign.kind==='commons'){
        city.update(terrain(s.campaign.atlas),s.campaign);
        cityInfo.replaceChildren(publicCampaign(s.campaign));
      }
      if(festival(s.campaign.kind))milestone(root,s.campaign,s.quiet,s.hold);
      if(festival(s.campaign.kind)||inStudio(s.campaign.kind)){
        const count=root.querySelector('[data-info]');
        if(count)count.textContent=s.campaign.entries+' submitted'+(s.campaign.closed?' · closed':'');
      }
      headerText.textContent=tally;
      publicNotes.replaceChildren(...questions);
      return;
    }
    replay=viewId;
    if(s.voyage && voyage?.id===s.voyage.id && voyage.closed===s.voyage.closed){
      headerText.textContent=tally;
      publicNotes.replaceChildren(...questions);
      voyage.update(s.voyage);
      return;
    }
    voyage=null;
    if(s.colony && game && game.step===s.colony.step){
      headerText.textContent=tally;
      publicNotes.replaceChildren(...questions);
      game.update(s.colony);
      return;
    }
    game=null;
    if (!joinImage || joinRoom !== s.room) {
      const qr = qrcode(0, 'M');
      qr.addData(location.origin + location.pathname + '?room=' + s.room);
      qr.make();
      joinRoom = s.room;
      joinImage = node('img');
      joinImage.alt = 'Join room ' + s.room;
      joinImage.src = qr.createDataURL(5, 20);
    }
    const header = node('div', '', 'rover-header');
    const illustrated = s.segment && hasBoard(s.segment);
    headerText=node('span',tally,illustrated || presenter ? 'rover-meter' : 'rover-goal');
    header.append(node('strong', 'ENGG1001 · ' + (s.practiceRoom ? 'Rehearsal · ' : '') + 'Room ' + s.room, 'rover-title'),
      headerText);
    const tools = presenter ? node('details') : header;
    if (presenter) {
      tools.append(node('summary', 'Display options'));
      header.append(tools);
    }
    tools.append(action('fullScreen', 'Full screen', () => {if(document.fullscreenElement)document.exitFullscreen?.();else document.documentElement.requestFullscreen?.().catch(()=>{});}));
    const grid = node('div', '', 'rover-grid');
    const body = node('div', '', 'rover-stack');
    const join = box(joinImage, node('strong', location.host + ' → Join class'), node('strong', s.room, 'rover-title'));
    const applyWide=()=>{
      join.hidden=wide;
      root.className=wide?(illustrated?'rover-block':'nd-report-presentation rover-block'):'rover-lab rover-block';
      body.classList.toggle('nd-report-presentation',wide);
      grid.className=wide?'rover-stack':'rover-grid';
      mode.textContent=wide?'Show join code':'Presentation mode';
      mode.setAttribute('aria-pressed',String(wide));
    };
    const mode=action('bigStage','Presentation mode',()=>{wide=!wide;applyWide()});
    tools.append(mode,action('cinema','Lecture theatre',()=>{
      wide=true;applyWide();
      document.documentElement.requestFullscreen?.().catch(()=>{});
    }));
    // Scale only the public content. The join code and reset control stay within reach.
    const resize=percent=>{magnification=Number(percent);body.style.zoom=magnification/100};
    tools.append(field('displaySize','Display size',[100,125,150,175].map(n=>[n,n+'%']),magnification,resize));
    resize(magnification);
    grid.append(body, join);
    applyWide();
    if(s.hold)body.append(s.prediction?predictionPanel(s.prediction):pausedActivity(s.hold));
    else if(s.campaign){
     if(s.campaign.kind==='commons'){
      city=settlementView(terrain(s.campaign.atlas),true,s.campaign);
      cityInfo=node('div');cityInfo.append(publicCampaign(s.campaign));body.append(city.panel,cityInfo);
     }else body.append(publicCampaign(s.campaign));
     if(festival(s.campaign.kind))milestone(body,s.campaign,s.quiet,s.hold);
    }
    else if(s.voyage){
      voyage=publicRound(s.voyage);
      body.append(voyage.body);
    }
    else if (s.colony) {
      game=planet(s.colony);
      body.append(game.body);
      game.update(s.colony);
    }
    else if (s.segment) body.append(slide(s.segment));
    else if (s.question) {
      body.append(node('strong', s.phase === 'pair' ? 'Discuss your reasoning' : s.phase === 'revote' ? 'Vote again' : 'Class challenge', 'rover-title'),
        node('p', s.question, 'rover-choice'));
      s.choices.forEach((x, i) => body.append(node('div', 'ABC'[i] + ' · ' + x +
        (s.counts ? '  ·  ' + s.counts[i] + ' votes' + (s.answer === i ? ' ✓' : '') : ''), 'rover-choice')));
      if (s.reason) body.append(node('p', s.reason));
      if (s.comparison) body.append(node('p', 'Correct responses · ' + s.comparison.before + ' → ' + s.comparison.after + ' of ' + s.comparison.n));
      if (s.hp) body.append(node('strong', 'Boss health · ' + Math.max(0, s.hp - s.solved) + ' / ' + s.hp, 'rover-title'));
    } else body.append(node('strong', 'Join the class rally', 'rover-title'), node('p', 'Scan the QR code or select Join class and enter the room code. Prepare Python while everyone joins.'));
    for (const entry of s.field || []) body.append(node('div', entry.name + ' · ' + entry.score + ' pts', 'rover-choice'));
    publicNotes=node('div','','rover-stack');
    publicNotes.append(...questions);
    body.append(publicNotes);
    const focusId = document.activeElement?.id;
    const restore = ['fullScreen', 'cinema', 'displaySize', 'bigStage', 'displaySettings'].includes(focusId);
    if(s.campaign?.kind==='demo'){
      const code=body.querySelector('[data-demo]');
      if(code){
        const lines=code.textContent.split('\n');
        const viewer=node('div','','rover-stack');
        let active=-1;
        const highlight=i=>{
          active=Math.min(lines.length-1,Math.max(0,i));
          code.replaceChildren(...lines.map((line,n)=>node(n===active?'mark':'span',line+(n===lines.length-1?'':'\n'))));
        };
        viewer.append(group(action('previousCode','Previous line',()=>highlight(active-1)),action('nextCode','Next line',()=>highlight(active+1)),action('allCode','Clear highlight',()=>{active=-1;code.textContent=lines.join('\n')})));
        code.before(viewer);
      }
    }
    if (presenter) {
      tools.open = !!presenter.header.querySelector('details[open]');
      tools.firstChild.id = 'displaySettings';
      root.replaceChildren(grid);
      presenter.update(s, ...header.children);
    } else root.replaceChildren(header, grid);
    if(restore)$(focusId).focus({preventScroll:true});
    if (prior?.open && !s.hold) {
      const details = body.querySelector('details');
      if (details) details.open = true;
      if (focused) details?.querySelector('summary')?.focus({preventScroll:true});
    }
  };
  channel.postMessage('ready');
  window.addEventListener('pagehide', () => {
    presenter?.close();
    channel.postMessage('closed');
    channel.close();
  }, { once: true });
}

export function seminar(send, joinField, actions, notebook, warmed, startWeekOne) {
  const practice = welcomePractice('roomIntro', notebook, warmed);
  let state, channel, timer, room, slideKey, wallKey, deskKey;
  let clicker, layer, paired = false, returnHere = false;
  const controls = () => !suspended && state?.host ? actions() : null;
  const move = direction => moveSlide(controls(), direction);
  const surface = $('currentSlide');
  slideSwipes(surface, () => controls()?.view, move);
  document.addEventListener('keydown', event => {
    if (!state?.host || layer || $('live').hidden || $('arena').inert) return;
    if (event.target === document.body || surface.contains(event.target) ||
        ['presentFigure', 'presentNext', 'advancePlan'].includes(event.target.id)) slideKeys(event, move);
  });
  let displayReady = false;
  const device = classroomCheck(signal => {
    // Open synchronously during the click. A channel alone is no evidence
    // that the browser actually opened a display.
    if (!channel || !displayReady) display();
    const link = channel;
    return new Promise(resolve => {
      function done(message, close) {
        clearTimeout(timeout);
        link.removeEventListener('message', receive);
        signal.removeEventListener('abort', cancel);
        if (close && channel === link) revoke();
        resolve(message);
      }
      function cancel() { done('', !displayReady); }
      function receive({data}) {
        if (data === 'ready') done('Display connected. Check visibility from the back row.');
        if (data === 'closed') done('Display closed. Check again to reopen it.', true);
      }
      const timeout = setTimeout(() => done('No display reply. Allow pop-ups and check again.', true), 8000);
      signal.addEventListener('abort', cancel, {once:true});
      link.addEventListener('message', receive);
      link.postMessage('probe');
    });
  }, () => !!state?.host && !suspended);
  const projectorNote=note('');
  projectorNote.id='displayStatus';projectorNote.setAttribute('role','status');
  let suspended = false, pendingQuestion, readyTimer;
  // Only settled aggregate comparisons, never private test runs.
  $('campaignStage').addEventListener('race-frame',({detail})=>projectRace(detail));
  $('campaignStage').addEventListener('sim-frame',({detail})=>projectSim(detail));
  function projectSim(frame){
    const e=state?.campaign;
    if(!state?.host||state.hold||suspended||!channel||!validFrame(e,frame))return;
    channel.postMessage({view:[e.id,e.stage,true,e.version].join('/'),simFrame:[frame[0],frame[1]]});
  }
  function projectRace(v){
    const e=state?.campaign;
    if(!state?.host||!e?.closed||e.kind!=='roverConvoy'||state.hold||suspended||!channel)return;
    if(!Array.isArray(v)||v.length!==4||!v.every((n,i)=>Number.isInteger(n)&&n>=0&&n<(i?4:e.history.reduce((n,r)=>n+r[0].length,0))))return;
    channel.postMessage({view:[e.id,e.stage,true,e.version].join('/'),raceFrame:[...v]});
  }
  // Only the five public network replay dials cross to the same-browser display.
  $('campaignStage').addEventListener('network-frame', ({detail}) => projectFrame(detail));
  function projectFrame(v) {
    const e=state?.campaign;
    if(!state?.host||!e?.closed||!e.world||state.hold||suspended||!channel)return;
    if(!Array.isArray(v)||v.length!==5||!v.every((n,i)=>Number.isInteger(n)&&n>=0&&n<[e.world.history.length,8,4,5,8][i]))return;
    channel.postMessage({view:[e.id,e.stage,true,e.version].join('/'),networkFrame:v.slice()});
  }
  function questionError() {
    $('arena').querySelectorAll('.nd-ballot').forEach(list => list.rejectVote?.());
    const check = $('answerSlide');
    if (check?.disabled) {
      check.disabled = false;
      $('responseHint').textContent = 'Response unconfirmed. Check the connection and try again.';
    }
    if (!pendingQuestion) return;
    pendingQuestion = null;
    $('askQuestion').disabled = false;
    $('questionStatus').textContent = 'Submission unconfirmed. Check your connection or try a different question.';
  }
  function suspend() {
    suspended = true;
    practice.stop();
    clicker?.refresh();
    device.clear();
    questionError();
    channel?.postMessage(null);
  }
  const publish = () => {
    if (channel && !suspended && state?.host) channel.postMessage(projection(state, room));
  };
  function syncReplay() {
    projectSim($('campaignStage').querySelector('[data-sim-replay]')?.currentSim?.());
    projectRace($('campaignStage').querySelector('[data-race-replay]')?.raceFrame?.());
    projectFrame($('campaignStage').querySelector('[data-world-replay]')?.currentFrame?.());
  }
  function revoke(cover = false) {
    clearInterval(timer);
    clearTimeout(readyTimer);projectorNote.textContent='';
    channel?.postMessage(null);
    channel?.close();
    channel = null;
    clicker?.close();
    clicker = null;
    // Expiry or a host takeover must never reveal a private dashboard to an audience.
    if (layer && cover === true) {
      layer.querySelector('iframe')?.replaceWith(node('strong', 'Presentation stopped.', 'rover-title'));
    } else {
      layer?.remove();
      layer = null;
    }
    displayReady = false;
    if ($('closeDisplay')) $('closeDisplay').hidden = true;
  }
  function display(mode) {
    revoke();
    returnHere = false;
    const token = crypto.randomUUID();
    // A replacement window keeps the room's presentation mode, even during a
    // pause or a game. Give it a fresh channel and issue controls only on slides.
    if (mode === 'here' || mode === 'window') paired = true;
    if (paired) clicker = presenterLink(controls);
    channel = new BroadcastChannel('rover-display-' + token);
    projectorNote.textContent='Waiting for the projector…';
    readyTimer=setTimeout(()=>{projectorNote.textContent='No projector detected. Allow pop-ups and use Open projector window.'},7000);
    const link = channel;
    channel.onmessage = ({data}) => {
      if (channel !== link) return;
      if (data === 'closed') {
        revoke(!!state?.host);
        projectorNote.textContent = 'Display closed. Check again to reopen it.';
      } else if (data === 'ready') {
        displayReady = true;
        clearTimeout(readyTimer);
        projectorNote.textContent = 'Projector connected';
        publish();
        clicker?.refresh();
        syncReplay();
      }
    };
    const url = location.pathname + '?display=1#' + token + (clicker ? '.' + clicker.key : '');
    if (mode === 'here') {
      layer = presentHere(url, () => {
        returnHere = !!state?.host;
        revoke();
        if (returnHere) {
          $('desk').open = true;
          $('showSlides')?.focus({ preventScroll: true });
          $('hostLiveBar').scrollIntoView({ block: 'start' });
        }
      });
      showFeedback();
    } else window.open(url, '_blank', 'noopener,noreferrer');
    timer = setInterval(() => {
      publish();
      clicker?.refresh();
    }, 3000);
    if($('closeDisplay'))$('closeDisplay').hidden = false;
  }
  // Remember only the display preference for this room, never either channel key.
  window.addEventListener('pagehide', () => {
    if ((layer || returnHere) && state?.host) {
      const mode = layer ? '' : 'desk/';
      try { sessionStorage.setItem('engg1001:slides', mode + state.expires); } catch { /* optional */ }
    }
    revoke();
  });
  function restoreSlides(s) {
    try {
      const saved = sessionStorage.getItem('engg1001:slides');
      sessionStorage.removeItem('engg1001:slides');
      if (saved === 'desk/' + s.expires) {
        returnHere = true;
        return;
      }
      if (saved !== String(s.expires)) return;
    } catch { return; }
    display('here');
  }
  window.addEventListener('pageshow', event => {
    if (event.persisted && state?.host) restoreSlides(state);
  });
  const present = (part, week = Number($('liveWeek').value)) =>
    send({ type: 'slide', part, week, step: state.segment?.id || 0 });
  function buildHost() {
    const close = action('closeDisplay', 'Stop projection', revoke);
    close.hidden = !channel;
    const buttons = group(...slides.map(([part, name]) => action('slide-' + part, name, () => present(part))));
    const select = node('select');
    select.id = 'fieldWeek';
    select.setAttribute('aria-label', 'Optimisation challenge');
    for (const w of contests) select.add(new Option('Week ' + w + ' · ' + fieldwork[w - 1].title, w));
    buttons.append(select, action('openField', 'Start optimisation challenge', () => present('field', Number(select.value))));
    buttons.id = 'slideControls';
    $('presentationActions').replaceChildren(action('showSlides', 'Present in this tab', () => display('here')),
      action('openDisplay', 'Open projector window', () => display(controls() ? 'window' : undefined)), close);
    $('teaching').replaceChildren(projectorNote,device.panel,
      buttons, note('Slides use Round mission below. During scored rounds the projector follows the vote and coding task.'));
  }
  function showFeedback() {
    if (!state?.host) return;
    const { explainCount = 0, questionCount = 0 } = state;
    const replies = state.prediction ? state.predictCount : state.replyCount;
    const text = [
      replies == null ? '' : replies + (replies === 1 ? ' response' : ' responses'),
      explainCount + (explainCount === 1 ? ' request' : ' requests') + ' to explain again',
    ].filter(Boolean).join(' · ');
    if ($('roomFeedback').textContent !== text) $('roomFeedback').textContent = text;
    $('reviewQueue').textContent = 'Review questions · ' + questionCount + ' pending';
    const leave = layer?.querySelector('#leaveSlides');
    // The host may be mirroring this tab. No question, signal count or
    // individual answer travels to the audience document.
    if (leave) leave.textContent = [
      explainCount ? 'Please explain again' : '', questionCount ? 'Question waiting' : '', 'Back to private desk',
    ].filter(Boolean).join(' · ');
  }
  $('reviewQueue').onclick = () => {
    if (!state?.host) return;
    $('desk').open = true;
    const panel = $('privateLesson');
    panel.tabIndex = -1;
    panel.focus({ preventScroll: true });
    panel.scrollIntoView({ block: 'center' });
  };
  function buildStudent() {
    const input = node('textarea', '', 'rover-notes');
    input.id = 'wallText';
    input.maxLength = 160;
    input.rows = 2;
    input.setAttribute('aria-label', 'Question for the lecturer');
    input.placeholder = 'What would you like explained?';
    const notice = status('questionStatus');
    const history = node('div', '', 'rover-stack');
    history.id = 'myQuestions';
    history.setAttribute('role', 'status');
    $('askField').replaceChildren(note('Up to three questions. Staff can publish them without your name. Leave out personal details.'),
      input, action('askQuestion', 'Send to lecturer', () => {
        if (pendingQuestion) return;
        if (!input.value.trim()) {
          notice.textContent = 'Type your question first.';
          input.focus();
          return;
        }
        if (state?.hold) {
          notice.textContent = 'Class paused. Your question is still here. Send it when class resumes.';
          return;
        }
        pendingQuestion = input.value;
        $('askQuestion').disabled = true;
        notice.textContent = 'Waiting for confirmation…';
        if (!send({ type: 'ask', question: input.value.trim() })) questionError();
      }), history, notice);
  }
  function update(s, id) {
    const resuming = (suspended || state?.hold) && !s.hold && state?.campaign?.id === s.campaign?.id;
    suspended = false;
    room = id;
    if (!state) {
      if (s.host) {
        restoreSlides(s);
        buildHost();
      }
      else buildStudent();
    }
    if (s.me && JSON.stringify(s.me.myQuestions) !== JSON.stringify(state?.me?.myQuestions)) {
      const messages = s.me.myQuestions || [];
      if (pendingQuestion && s.me.asked > (state?.me?.asked || 0)) {
        if ($('wallText').value === pendingQuestion) $('wallText').value = '';
        pendingQuestion = null;
      }
      const labels = {
        pending: 'Sent for review. Only staff can see it.',
        published: 'Published to the class.',
        removed: 'Closed by staff. No longer on the class board.',
      };
      const receipts = messages.map(({ status }, i) => 'Question ' + (i + 1) + ' · ' + labels[status]);
      $('myQuestions').replaceChildren(...receipts.slice(0, -1).map(note));
      $('questionStatus').textContent = receipts.at(-1) || '';
      $('askQuestion').disabled = !!pendingQuestion || messages.length >= 3;
      if (messages.length >= 3) $('askQuestion').textContent = 'All three questions sent';
    }
    if (isWelcome(state?.segment) && !isWelcome(s.segment)) practice.clear();
    state = s;
    const active = s.segment?.part && s.segment.part !== 'off';
    if (s.host) {
      $('slideControls').hidden = !['lobby', 'results'].includes(s.phase);
      showFeedback();
      publish();
      if (resuming) syncReplay();
    }
    const intro = isWelcome(s.segment);
    const key = [active ? s.segment.id : 'off', s.segment?.frame, !!s.segment?.results,
      intro && !!s.hold, JSON.stringify(s.field)].join('-');
    if (key !== slideKey) {
      practice.stop();
      slideKey = key;
      const area = $('currentSlide');
      const diagram = active && hasBoard(s.segment);
      const focus = area.contains(document.activeElement) && document.activeElement.id;
      area.setAttribute('aria-live', (diagram || isWelcome(s.segment)) && !s.host ? 'polite' : 'off');
      if (intro && !s.hold) {
        area.replaceChildren(welcomeSlide(s.segment, s.host ? null : send, s.me?.pollChoice,
          { practice: s.host ? null : practice }));
        if (!s.host && welcomeIndex(s.segment) === welcome.length - 1)
          area.append(group(action('roomWeekOne', 'Start Week 1 →', startWeekOne)));
      } else {
        area.replaceChildren(...(active ? [slide(s.segment, s.host ? null : send, s.me)] : []));
      }
      if (diagram && s.host) {
        const { id: step, frame: from } = s.segment;
        // All three entry points share these controls. Ignore repeat presses
        // until the new frame arrives, with a bounded retry for lost messages.
        let retryAt = 0;
        area.append(boardControls(s.segment, 'classFigure', (to) => {
          if (performance.now() < retryAt || !state?.host || state.hold ||
              state.segment?.id !== step || state.segment.frame !== from) return;
          if (send({ type: 'illustrate', step, from, to, pauseId: state.pauseId || 0 }))
            retryAt = performance.now() + 3500;
        }));
        if (focus === 'classFigureNext' || focus === 'classFigureBack') {
          const button = $(focus);
          (button.disabled ? area.querySelector('button:enabled') : button)?.focus({ preventScroll: true });
        }
      }
      if (s.host && active && !s.segment.results && prompts(s.segment).length) {
        const { id: step } = s.segment;
        let retryAt = 0;
        area.append(action('revealCheck', 'Close check and show results', () => {
          if (performance.now() < retryAt || !state?.host || state.hold || suspended ||
              state.segment?.id !== step || state.segment.results) return;
          if (send({ type: 'revealCheck', step, pauseId: state.pauseId || 0 }))
            retryAt = performance.now() + 7500;
        }));
      }
      if (s.host && s.segment?.part === 'opinion') {
        // The desk, clicker and slide all share this action. Wait for the
        // confirmed step, with a retry window longer than the slow room batch.
        const { id: step, week } = s.segment;
        let retryAt = 0;
        area.append(action('revealPoll', 'Close poll and reveal', () => {
          if (performance.now() < retryAt || !state?.host || state.hold || suspended ||
              state.segment?.id !== step || state.segment.part !== 'opinion') return;
          if (send({ type: 'slide', part: 'showTotals', step, week })) retryAt = performance.now() + 7500;
        }));
      }
      if (s.segment?.part === 'field') {
        const target = $('currentSlide');
        if (s.me) target.append(action('joinField', 'Open engineering challenge', () => joinField(s.segment.week)));
        target.append(note('Practice only · Submit numerical samples to compete. The best score for each rover counts.'));
        for (const entry of s.field || []) target.append(node('strong', entry.name + ' · ' + entry.score + ' pts'));
      }
    }
    if (s.me && s.segment?.part === 'opinion')
      surface.querySelector('.nd-ballot')?.confirmVote(s.me.pollChoice);
    if (s.me) $('currentSlide').firstElementChild?.confirmResponse?.(s.me);
    const wall = [...(s.wall || [])].sort((a, b) => b.votes - a.votes);
    $('wallBox').querySelector('summary').textContent = 'Class questions' +
      (wall.length ? ' · ' + wall.length + ' published' : '');
    const nextWall = JSON.stringify([wall, s.me?.stars]);
    if (wallKey !== nextWall) {
      wallKey = nextWall;
      $('questionWall').replaceChildren(...wall.map(q => {
        const item = box(node('span', q.text));
        if (s.host) item.append(note(q.votes + ' upvotes'));
        else {
          const btn = action('star-' + q.id, '▲ Upvote · ' + q.votes, () => send({ type: 'upvote', qid: q.id }));
          btn.disabled = s.me.stars?.includes(q.id);
          item.append(btn);
        }
        return item;
      }));
    }
    if (!s.host) return;
    const pending = s.pending || [];
    const nextDesk = JSON.stringify([s.responses, pending, s.wall, s.segment?.id, $('desk').open, s.rows?.length, s.misses]);
    if (deskKey === nextDesk && $('privateLesson').childElementCount) return;
    deskKey = nextDesk;
    const desk = $('privateLesson');
    desk.replaceChildren();
    if (!s.rows || !$('desk').open) return;
    if(s.responses?.poll)desk.append(note(s.responses.n+' voted · results hidden until you close the poll.'));
    else if (s.responses) {
      const w = s.segment.week;
      desk.append(insights(s.responses, w, () => {
        $('liveWeek').value = w;
        present('explain', w);
      }));
      if (s.responses.correct) desk.append(note('Reference outputs · ' + prompts(s.segment).map(q => q.answer).join(' · ')));
    }
    if (s.phase === 'results' && !s.custom && Math.max(...s.misses) >= 3) {
      desk.append(action('repairRound', 'Revisit Week ' + s.week + ' with a worked example', () => {
        $('liveWeek').value = s.week;
        present('explain', s.week);
      }));
    }
    const queue = node('div', '', 'rover-stack');
    queue.append(node('strong', 'Class questions · ' + pending.length + ' pending · ' + wall.length + ' / 8 published'));
    if (wall.length >= 8) queue.append(note('Remove a published question before publishing another.'));
    desk.prepend(queue);
    for (const q of [...pending, ...wall]) {
      const controls = group();
      const moderate = accept => send({ type: 'moderate', qid: q.id, accept });
      if (!q.approved) {
        const publish = action('approve-' + q.id, 'Publish', () => moderate(true));
        publish.disabled = wall.length >= 8;
        controls.append(publish);
      }
      controls.append(action('remove-' + q.id, q.approved ? 'Remove' : 'Dismiss', () => moderate(false)));
      queue.append(box(node('span', q.text), controls));
    }
  }
  function clear() {
    practice.clear();
    device.clear();
    revoke(!!state?.host);
    paired = false;
    returnHere = false;
    $('presentationActions').replaceChildren();
    $('roomFeedback').textContent = '';
    state = room = slideKey = wallKey = deskKey = pendingQuestion = null;
    for (const id of ['askField', 'questionWall', 'currentSlide', 'privateLesson', 'teaching']) $(id).replaceChildren();
    $('wallBox').open = false;
  }
  function returnToSlides() {
    if (!state?.host || suspended || layer || !returnHere) return false;
    display('here');
    return true;
  }
  return { update, clear, suspend, stop: practice.stop, questionError, display, returnToSlides, refreshSlides: () => clicker?.refresh() };
}
