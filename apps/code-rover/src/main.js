import {bookmark,validPlace,predictionSource} from './student-path.js';
import {pipComparison} from './pip-compare.js';
import {personalCoach} from './flight-coach.js';
import {schedule} from './field-test.js';
import {soundDeck,cue} from './crew-audio.js';
import {coachPanel} from './lenses.js';
import { todayPanel } from './today.js';
import { voyage, companion } from './voyage.js';
import { noteMistake } from './learning-data.js';
import { portability, offlineControls } from './portable.js';
import { mountImagingWorkspace } from '@neurodesk/webapp-components/core/mount-imaging-workspace';
import { createConsole, createViewerToolbar, createInfoDialog, ProgressManager } from '@neurodesk/webapp-components/ui';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { APP } from './config.js';
import { missions } from './missions.js';
import { activity, hunts } from './bugs.js';
import { completion, score, explainError } from './flight.js';
import { bindRoutes, exportFile } from './routes.js';
import { landscape, paints } from './landscape.js';
import { Notebook } from './kernel.js';
import { createEditor } from './editor.js';
import { journal } from './journal.js';
import { classroom } from './classroom.js';
import { tutor } from './coaching.js';
import { visualiser } from './visualiser.js';
import { arcade } from './arcade.js';
import { builder } from './builder.js';
import { study } from './study.js';
import { mars } from './mars.js';
import { clinic } from './clinic.js';
import { passport } from './passport.js';

const $ = id => document.getElementById(id);
function element(tag, text, className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}
const button = text => element('button', text, 'nd-btn nd-btn-secondary');

mountImagingWorkspace({
  controls: '#controls', viewer: '#viewer', status: '#status',
  title: APP.title, controlsContract: { about: '#aboutBtn', privacy: '#privacyBtn' },
});
const info = createInfoDialog();
$('aboutBtn').onclick = () => info.open('About ' + APP.title, $('aboutContent'));
$('privacyBtn').onclick = () => info.open('Privacy', $('privacyContent'));
const progress = new ProgressManager();
const log = createConsole({ id: 'technicalLog', resizable: true });
const xp = element('strong', '', 'rover-reward');
xp.id = 'xp';
const views = ['today', 'mission', 'mars', 'live', 'voyage', 'arcade', 'study', 'map', 'paper', 'tutor'];
const courseSite=import.meta.env.BASE_URL==='/';
const more = element('details', '', 'rover-stack');
more.id = 'courseMenu';
const gamesLink = button('Games library');
gamesLink.dataset.view = 'arcade';
const staff = button('Teach');
staff.id = 'teach';
staff.setAttribute('aria-controls', 'tutor');
staff.dataset.view='tutor';
const tools=button('Tools');
tools.id='showTools';
tools.setAttribute('aria-controls','controls');
more.append(element('summary', 'More'), gamesLink, tools, staff);
const toolbar = createViewerToolbar({
  viewsLabel: 'Student navigation',
  views: [
    { id: 'live', label: 'Join class' },
    { id: 'mission', label: 'Learn', active: true },
    { id: 'paper', label: 'Revise' },
  ],
  actions: [more], contrast: false, window: false, overlay: false, colormap: false, download: false, screenshot: false,
});
const join = toolbar.querySelector('[data-view="live"]');
join.id = 'joinLive';
more.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    more.open = false;
    more.querySelector('summary').focus();
  }
});
function sidebar(show){
  $('controls').hidden=!show;
  tools.setAttribute('aria-expanded',String(show));
}
sidebar(!courseSite);
tools.onclick=()=>{
  more.open = false;
  sidebar($('controls').hidden);
  if(!$('controls').hidden){
    $('inputSection').querySelector('summary').focus();
    if(compact.matches)$('controls').scrollIntoView({block:'start'});
  } else more.querySelector('summary').focus();
};
$('map').querySelector('.rover-lab').prepend(xp);
toolbar.classList.add('nd-reading-toolbar');
$('viewer').prepend(toolbar);
if (courseSite) {
  // The shell mounts after the workspace. Keep the original controls and their handlers.
  const header = document.querySelector('nd-imaging-app-header');
  const foldLinks = () => {
    const nav = header.querySelector('.nd-app-bar__navigation');
    if (!nav) return;
    watcher.disconnect();
    const options = element('details', '', 'rover-stack');
    options.id = 'siteOptions';
    options.append(element('summary', 'About and settings'));
    nav.before(options);
    options.append(nav);
  };
  const watcher = new MutationObserver(foldLinks);
  watcher.observe(header, { childList: true });
  foldLinks();
}
$('viewer').append(log);
$('controls').append(soundDeck());
const player = journal($('remember'), $('saveLabel'));
let placeInTab;
function place(value){
  if(value){
    const next=validPlace(value);
    if(!next)return;
    if (placeInTab?.mode===next.mode && placeInTab.w===next.w && placeInTab.index===next.index) return placeInTab;
    placeInTab=next;
    bookmark($('remember').checked,next);
  }
  return placeInTab||bookmark($('remember').checked);
}
function forgetPlace(){
  placeInTab=undefined;
  bookmark(false);
}
$('remember').addEventListener('change',()=>{
  if (!$('remember').checked) forgetPlace();
  else if (placeInTab) bookmark(true,placeInTab);
});
const plain=button('Study mode');
plain.id='quietStudy';
plain.setAttribute('aria-pressed','false');
plain.onclick=()=>{
 const on=$('viewer').classList.toggle('rover-study');
 plain.setAttribute('aria-pressed',String(on));
 plain.textContent=on?'Show rover':'Study mode';
 if(on) sidebar(false);
};
const studyToggle=()=>plain;
const notebook = new Notebook();
const replay = visualiser(run);
const render = landscape($('landscape'));
let journey = [1, 0, false];
function drive(week, fraction, passed, animate) {
  journey = [week, fraction, passed];
  render(week, fraction, passed, animate, player.data.paint, player.data.gear);
}
const compact = matchMedia('(max-width: 780px)');
$('pairs').open = !compact.matches;
$('paging').hidden = compact.matches;
compact.addEventListener('change', () => { $('paging').hidden = compact.matches; });
let current;
let record;
let bonus;
let attempt;
let hints;
let runs = 0;
let timer;
function earn(badge) {
  if (player.data[badge]) return;
  player.data[badge] = true;
  player.save();
}
const games = arcade({ player, view, select, current: () => current, notebook, awards, toolbar, sidebar, busy: () => Boolean(attempt), earn,
  stopCell: () => attempt?.abort() });
const author = builder({ view, select, notebook, busy: () => Boolean(attempt) });
const flight = mars({ player, notebook, progress, awards, view, explain: explainError });
$('toColony').onclick = () => flight.open('colony', current.week);
$('handPractice').onclick = () => learn.open('ink');
const home = voyage({ rescue:w=>launch.open("story",w), player, notebook, view, awards, current: () => current, mission: week => select(missions[week - 1]) });
$('beginVoyage').onclick = () => home.open('begin',1);
const live = classroom({ player, awards, onRoomChange:() => {
  $('backToCourse').textContent = live.context() ? 'Return to class' : 'Back to course';
  launch.refreshHome();
}, canFollow:()=>!games.active()&&!attempt&&(!$('mission').hidden||!$('map').hidden||!$('today').hidden&&launch.canFollow()), openPractice:(page,w)=>launch.open(page,w), view, select, current: () => current, notebook, earn, lesson: author.lesson,
  joinField: week => learn.open('play', week), joinFlight: flight.open, endFlight: flight.endEvent });
const coach = tutor(player, select, () => current, view);
const learn = study({ player, view, select, notebook, current: () => current, awards, progress, contest: live.contest });
const launch = todayPanel({ player, view, awards, notebook, voyage: home.open, room: live.context, learn: learn.open, place,studyToggle,
  mission: (week,choice,hunt=false) => select(activity(week,hunt),true,choice),
  mars: flight.open,
  paper: week=>{if(current.week!==week || current.hunt || current.custom)select(missions[week-1]);view('paper');} });
for (const [id, mode] of Object.entries({ walkthrough: 'guide', explore: 'play', revise: 'revise', studyBank: 'bank', studyQuiz: 'quiz' })) {
  $(id).onclick = () => learn.open(mode);
}

const routes = bindRoutes($('routeInput'), $('exampleControl'), (message, error) => {
  if (error) progress.setError(message);
  else progress.setText(message);
}, (lesson, name) => {
  bonus = lesson;
  $('fileInfo').textContent = name;
  $('fileInfo').hidden = false;
  openMission(bonus);
});
const editor = createEditor($('editor'), run, code => {
  $('standardInput').hidden = !/\binput\s*\(/.test(code);
  record.code = code;
  if(current.week&&!live.context())place({mode:current.hunt?'hunt':'mission',w:current.week});
  if (current.week) player.save();
  if (attempt) attempt.abort();
  clearResult();
  if (!attempt) progress.reset('Ready to run');
});

function view(id) {
  if (games.active()) return;
  const fromTutor=!$('tutor').hidden;
  if (id !== 'tutor') author.close();
  if (fromTutor && id === 'live' && !live.context()) {
    const url = new URL(location.href);
    url.searchParams.delete('teach');
    if (!url.searchParams.has('room') && !url.searchParams.has('builder')) {
      url.searchParams.set('live', '1');
      history.replaceState(null, '', url);
    }
  }
  games.onView(id);
  if (id !== 'mission') replay.pause();
  for (const name of views) $(name).hidden = id !== name;
  more.open = false;
  toolbar.hidden = id === 'tutor';
  log.hidden = id === 'tutor';
  $('engine').parentElement.hidden = id === 'tutor';
  const tab = { mission:'mission', study:'mission', map:'mission', live:'live', paper:'paper' };
  toolbar.setActive(id === 'today' ? launch.destination() : tab[id]);
  staff.setAttribute('aria-pressed', String(id === 'tutor'));
  if(id==='mission')$('lessonDisplay').append(plain);
  if(id==='live'&&!live.context())$('staffRoom').hidden=!(staffEntry||fromTutor);
  if(id!=='live')staffEntry=false;
  if(!initialising && id!=='today' && compact.matches)$('viewer').scrollIntoView({block:'start'});
  live.onView(id);
  primaryAction(id);
  if (id === 'today') launch.render();
  else launch.hide();
  if (id !== 'mars') flight.hide();
  if (id === 'voyage') home.render();
  else home.hide();
  $('pairs').hidden = id!=='mission';
  if (id === 'study') learn.render();
  else {
    $('taskSection').hidden = !['mission','arcade'].includes(id);
    learn.stop();
  }
  if (id === 'mars') flight.render();
  if (id === 'map') drawMap();
  if (id === 'mission' && !attempt) drive(...journey);
  if (id !== 'tutor') resetTimer();
}
let staffEntry=false;
staff.onclick = () => {
  const week = !$('today').hidden ? Number($('todayWeek')?.value) : !$('mission').hidden ? current?.week : null;
  if (courseSite) sidebar(false);
  view('tutor');
  live.teach('present', week);
  $('lectureWeek')?.focus({ preventScroll: true });
  $('tutor').scrollTop = 0;
};
$('backToCourse').onclick = () => {
  if (live.context()) {
    view('live');
    if (!live.returnToClass()) $('joinLive').focus({ preventScroll: true });
    return;
  }
  launch.open('course', Number($('lectureWeek').value));
  $('todayWeek').focus({ preventScroll: true });
};
gamesLink.onclick = () => {
  if (courseSite) sidebar(false);
  launch.open('play', !$('mission').hidden ? current.week : undefined);
  $('todayWeek')?.focus({ preventScroll: true });
};
const openStaff=()=>{staffEntry=true;view('live')};
$('goLive').onclick = openStaff;
toolbar.addEventListener('nd-view-change',e=>{
  if(games.active())return;
  if (e.detail.value === 'live') {
    if (courseSite) sidebar(false);
    staffEntry = false;
    view('live');
    $('staffRoom').hidden = true;
    if (live.context()) live.returnToClass();
    if (!live.context() && !$('joinClass').hidden) $('roomCode').focus();
    return;
  }
  const mode = { mission:'course', paper:'revise' }[e.detail.value];
  if(courseSite)sidebar(false);
  if(mode)launch.open(mode,!$('mission').hidden?current.week:undefined);
});

function awards() {
  const { xp: points, rank } = score(player.data);
  xp.textContent = '★ ' + points + ' XP · ' + rank;
  $('reward').textContent = current.custom ? (record.solved ? '✓ Checks passed' : 'Class practice') : !current.week ? 'Bonus' : current.hunt
    ? record.solved ? '✓ Bug repaired' : '★ +30 XP' : record.solved ? '✓ Mission complete' : '★ +50 XP';
  $('swapHunt').hidden = !current.week;
  $('openScramble').hidden = !current.week;
  $('walkthrough').hidden = $('explore').hidden = $('toColony').hidden = !current.week;
  $('predictionStep').hidden = $('predictionPanel').hidden = $('lessonAnswer').hidden = Boolean(current.custom);
  $('swapHunt').textContent = current.hunt ? 'Back to mission' : 'Bug Hunt';
  $('predictionLabel').textContent = current.hunt ? 'Find the bug' : 'Predict first';
  $('predictPoints').textContent = !current.week ? '' : record.predicted ? '✓ +10 XP' : '+10 XP';
  $('week').replaceChildren(...missions.map(m => new Option(
    (player.data[activity(m.week, current.hunt).id]?.solved ? '✓ ' : '') + 'Week ' + m.week + ' · ' + m.topic, m.id,
  )));
  if (bonus) $('week').add(new Option('Bonus · Microscope route', bonus.id));
  if (current.custom) $('week').add(new Option('Class · ' + current.title, current.id));
  $('week').value = current.week ? 'week-' + current.week : current.id;
  $('next').textContent = current.hunt ? 'Next hunt →' : 'Next mission →';
}

function drawMap() {
  coach.path();
  passport($('skillMap'),player.data,learn.open,flight.open);
  const stops = missions.filter(m => player.data[m.id]?.expedition).length;
  $('expeditionCount').textContent = 'Expedition · ' + stops + ' / 14 field samples';
  $('expeditionStops').replaceChildren(...missions.map(m => {
    const b = button((player.data[m.id]?.expedition ? '★ ' : '') + m.week);
    b.setAttribute('aria-label', 'Expedition ' + m.week + ' · ' + m.topic + (player.data[m.id]?.expedition ? ' complete' : ''));
    b.onclick = () => learn.open('play', m.week);
    return b;
  }));
  const totals = score(player.data);
  const fixed = hunts.filter(m => player.data[m.id]?.solved).length;
  $('huntTotal').textContent = fixed === hunts.length ? '★ Chief mechanic · 14/14' : fixed + ' of 14 repaired';
  $('huntMap').replaceChildren(...hunts.map(m => {
    const option = button((player.data[m.id]?.solved ? '✓ ' : '') + m.week);
    option.title = m.title;
    option.setAttribute('aria-label', 'Bug Hunt ' + m.week + ' · ' + m.title);
    option.onclick = () => select(m);
    return option;
  }));
  $('total').textContent = totals.solved + ' of 14 missions · ' + totals.predicted + ' predictions';
  $('badges').replaceChildren(...completion(player.data).map(([label, goal, earned]) => {
    const badge = element('div', '', 'rover-badge');
    badge.append(element('strong', (earned ? '★ ' : '☆ ') + label, earned ? 'rover-reward' : ''), element('small', goal));
    return badge;
  }));
  $('paint').replaceChildren(...paints.map((paint, i) => {
    const unlocked = totals.solved >= paint.missions;
    const option = button(paint.name + (unlocked ? '' : ' · ' + paint.missions + ' wins'));
    option.disabled = !unlocked;
    option.setAttribute('aria-pressed', String(i === (player.data.paint || 0)));
    option.onclick = () => {
      player.data.paint = i;
      player.save();
      view('mission');
      $('mission').scrollTop = 0;
      drive(current.week || 1, 0);
      $('meter').textContent = '';
      if (!attempt) progress.setText('Rover paint · ' + paint.name);
    };
    return option;
  }));
  $('routes').replaceChildren(...missions.map(m => {
    const entry = player.data[m.id];
    const item = button('');
    item.append(element('strong', 'Week ' + m.week + ' · ' + m.title), element('span', m.topic),
      element('small', (entry?.solved ? '✓ Solved' : 'Open') + (entry?.predicted ? ' · Predicted' : '')));
    item.setAttribute('aria-pressed', String(m === current));
    item.onclick = () => select(m);
    return item;
  }));
}

$('lessonHint').onclick=()=>$('hintButton').click();
$('lessonDownload').onclick=()=>$('download').click();
$('lessonAnswer').onclick=()=>$('answerButton').click();
function writeCode(){
  $('codeStep').hidden=false;
  $('goCode').hidden=true;
  $('predictionStep').open=false;
  $('predictionStep').querySelector('summary').textContent='Review your prediction';
  $('goal').focus({preventScroll:true});
}
$('goCode').onclick=writeCode;
function choosePrediction(i) {
  const right=i===current.predict[2];
  if(current.week && !right && !record.predicted){
    noteMistake(player,current.week,null);
    record.misread=true;
    player.save();
    coach.render();
  }
  predict(i);
  if(current.week&&!live.context())place({mode:current.hunt?'hunt':'mission',w:current.week});
  if(!record.solved && !current.hunt && current.week===1){
    drive(1,7/12,false,true);
    $('meter').textContent='7 / 12 m';
  }
  $('lessonExplanation').hidden = !right;
  if (!right) {
    // Keep the question and hint in sight. Students can retry or go straight to coding.
    $('predictionStep').open = true;
    $('choices').children[i].focus({ preventScroll: true });
    return;
  }
  writeCode();
  $('lessonExplanation').textContent = 'Correct. ' + current.predict[3];
}
function predict(selected) {
  const [question, options, correct, reason] = current.predict;
  $('question').textContent = question;
  $('questionStarter').textContent = predictionSource(current);
  const right = selected === correct;
  if (right && !record.predicted) {
    record.predicted = true;
    if (current.week) player.save();
    awards();
  }
  $('choices').replaceChildren(...options.map((value, i) => {
    const choice = button((i === selected ? (right ? '✓ ' : '↻ ') : '') + value);
    choice.onclick=()=>choosePrediction(i);
    choice.setAttribute('aria-pressed', String(selected === i));
    return choice;
  }));
  $('reason').hidden = selected === undefined;
  $('reason').textContent = right ? reason : 'Try again. ' + current.idea;
}

function checks(results) {
  $('checks').replaceChildren(...current.checks.map(([label], i) => {
    const mark = !results ? '○ ' : results[i] ? '✓ ' : '↻ ';
    return element('div', mark + label, results?.[i] ? 'rover-success' : '');
  }));
}

// Promote a single next action as a lesson moves from editing to completion.
function primaryAction(viewId) {
  const next = viewId === 'live' ? 'joinRoom' : !$('mission').hidden && ($('advance').hidden ? 'quickRun' : 'advance');
  for (const id of ['joinRoom', 'quickRun', 'advance']) {
    $(id).className = id === next ? 'nd-btn nd-btn-primary' : 'nd-btn nd-btn-secondary';
  }
}
function clearResult() {
  $('pipResponse').hidden = true;
  $('pipScene').replaceChildren();
  $('errorClinic').replaceChildren();
  $('coachLink').hidden = true;
  replay.clear();
  $('output').textContent = '';
  $('plot').hidden = true;
  $('plot').removeAttribute('src');
  $('feedback').textContent = 'Run the cell to test your idea.';
  $('feedback').className = 'rover-meta';
  $('advance').hidden = true;
  primaryAction();
  $('tryPractice').hidden = true;
  $('cellNumber').textContent = '[ ]';
  $('meter').textContent = '';
  checks();
}

function openMission(mission,guided=false,choice) {
  attempt?.abort();
  current = mission;
  record = mission.week ? player.data[mission.id] ??= {} : mission.custom ? mission.draft ??= {} : {};
  hints = 0;
  const caption = (mission.week ? 'Week ' + mission.week : mission.custom ? 'Live' : 'Bonus lab') + ' · ' + mission.site;
  $('location').textContent = caption;
  $('title').textContent = mission.title;
  $('goal').textContent = mission.target && !mission.hunt ? 'Drive 4 metres per second for 3 seconds. Change + to * to multiply, then run the code.' : mission.goal;
  $('concept').textContent = mission.idea;
  $('pair').textContent = mission.pair;
  $('previous').disabled = mission.week === 1;
  $('next').disabled = mission.week === missions.length || Boolean(mission.custom);
  $('copyLink').disabled = !mission.week;
  $('link').hidden = true;
  $('notes').value = record.notes || '';
  $('reveal').open = false;
  $('debrief').open = false;
  $('paperWeek').textContent = caption + ' · ' + mission.topic;
  $('paperPrompt').textContent = mission.paper[0];
  $('paperAnswer').textContent = mission.paper[1];
  editor.open(record.code ?? mission.starter);
  $('stdin').value = mission.stdin || '';
  $('standardInput').hidden = !/\binput\s*\(/.test(editor.read());
  awards();
  predict(record.predicted ? mission.predict[2] : undefined);
  coach.render();
  clearResult();
  $('meter').textContent = mission.target ? '0 / 12 m' : '';
  drive(mission.week || 1, 0);
  $('lessonExplanation').hidden=true;
  const asking = guided && !record.predicted && !record.solved && record.code == null;
  $('predictionStep').open=asking;
  $('predictionStep').querySelector('summary').textContent=asking?'Make a prediction':'Predict the result';
  $('predictionStep').ontoggle=()=>{if(!$('predictionStep').open)$('codeStep').hidden=false};
  $('codeStep').hidden=asking;
  $('goCode').hidden=!asking;
  $('missionExtras').open=$('codeTools').open=$('lessonHelp').open=false;
  view('mission');
  if (choice !== undefined) choosePrediction(choice);
  else if (asking) $('predictionStep').querySelector('summary').focus({ preventScroll: true });
  $('mission').scrollTop = 0;
  const url = new URL(location.href);
  for (const key of ['today','arcade','voyage','mars','lab','learn','quiz','builder','project','teach'])url.searchParams.delete(key);
  if (mission.week) url.searchParams.set('week', mission.week);
  else url.searchParams.delete('week');
  if (mission.hunt) url.searchParams.set('hunt', '1');
  else url.searchParams.delete('hunt');
  if(!initialising) history.replaceState(null, '', url);
  if (mission.week) progress.reset();
}

function select(mission,guided=false,choice) {
  routes.cancel();
  openMission(mission,guided,choice);
  if (compact.matches) $('viewer').scrollIntoView({ block: 'start' });
}
$('swapHunt').onclick = () => select(activity(current.week, !current.hunt));
$('week').onchange = () => {
  const m = missions.find(m => m.id === $('week').value);
  select(m ? activity(m.week, current.hunt) : bonus);
};
$('next').onclick = () => select(activity((current.week || 0) + 1, current.hunt));
$('previous').onclick = () => select(activity(current.week ? current.week - 1 : 1, current.hunt));
$('advance').onclick = () => current.week && current.week < missions.length ? select(activity(current.week+1,current.hunt),true) : view('map');
$('back').onclick = () => view('mission');
$('notes').oninput = () => {
  record.notes = $('notes').value;
  if (current.week) player.save();
};

function displayResult(result,source) {
  $('cellNumber').textContent = '[' + (++runs) + ']';
  $('output').textContent = result.text.trimEnd();
  if (result.image) {
    $('plot').alt = 'Matplotlib output from your Python cell';
    $('plot').src = 'data:image/png;base64,' + result.image;
    $('plot').hidden = false;
  }
  if (result.error) {
    log.log(result.traceback || result.error, 'error');
    const line = result.traceback.match(/line (\d+)/)?.[1];
    $('output').textContent += (result.text ? '\n' : '') + (line ? 'Line ' + line + ' · ' : '') + result.error;
    $('feedback').textContent = explainError(result.error);
    clinic(result.error,result.traceback,()=>run(true,explainError(result.error)),source);
    progress.end('Check your Python', { success: false });
    return;
  }
  const passed = result.checks.every(Boolean);
  const count = result.checks.filter(Boolean).length;
  const fraction = current.target ? result.position / current.target : count / result.checks.length;
  drive(current.week || 1, fraction, passed, true);
  $('meter').textContent = current.target ? result.position + ' / 12 m' : count + ' / ' + result.checks.length + ' checks';
  checks(result.checks);
  const first = !record.solved;
  if (passed) {
    record.solved = true;
    if(current.week&&!current.hunt)schedule(player.data,current.week);
    if (current.week) player.save();
    awards();
    $('advance').hidden = false;
    primaryAction();
    $('advance').textContent = current.week && current.week < missions.length ? $('next').textContent : 'View mission map';
  }
  cue(passed);
  const unlock = first && passed && current.week && !current.hunt && paints.find(p => p.missions === score(player.data).solved);
  const reward = current.hunt ? 'Bug fixed! +30 XP' : 'Beacon reached! +50 XP';
  const message = passed ? (first && current.week ? reward : 'All checks passed!') : 'Try another run';
  let advice = 'Try this next · ' + current.checks[result.checks.indexOf(false)]?.[0];
  if (!passed && current.target && result.checks[0]) {
    const miss = current.target - result.position;
    advice = Math.abs(miss) + (miss > 0 ? ' m short.' : ' m past the beacon.') + ' How many groups of 4 m do you need?';
  }
  $('feedback').textContent = passed ? ($('viewer').classList.contains('rover-study')?'All checks passed. ':message + ' · ') + current.why : advice;
  if(!passed){
    const explain=button('Explain this run step by step');
    explain.id='explainRun';
    explain.onclick=()=>run(true,advice);
    $('errorClinic').append(explain);
    if(current.week&&!current.hunt)$('errorClinic').append(pipComparison(current.week,player,compareDraft,expr=>run({memory:true},'Compare '+expr,expr),()=>attempt?.abort()));
  }
  if (unlock && !$('viewer').classList.contains('rover-study')) {
    const paint = button('New paint · ' + unlock.name + ' →');
    paint.onclick = () => view('map');
    $('feedback').append(document.createElement('br'), paint);
  }
  $('feedback').classList.toggle('rover-success', passed);
  progress.end(message, { success: passed });
}

async function compareDraft(prepare){
  if(attempt||games.active())return;
  // Reset the existing interpreter as for a regular run. Keep one WASM heap on a phone.
  const job=new AbortController();
  attempt=job;
  const controls=['visualise','runButton','quickRun','routeInput'].map($);
  const disabled=controls.map(b=>b.disabled);
  controls.forEach(b=>b.disabled=true);
  routes.disable(true);
  try {
    const result=await notebook.run({checks:[],telemetry:true,imports:current.imports},prepare(editor.read()),job.signal,()=>{},$('stdin').value);
    if (!job.signal.aborted) live.warmed();
    return result;
  }catch(error){
    return {error:job.signal.aborted?'Stopped.':error.message};
  }finally{
    if(attempt===job){
      attempt=null;
      routes.disable(false);
      controls.forEach((b,i)=>b.disabled=disabled[i]);
    }
  }
}
async function run(trace = false, focus, probe) {
  if (attempt || games.active()) return;
  routes.cancel();
  view('mission');
  if ($('codeStep').hidden) writeCode();
  clearResult();
  const ticket = !trace && live.capture();
  const job = new AbortController();
  attempt = job;
  $('visualise').disabled = $('runButton').disabled = $('quickRun').disabled = true;
  $('routeInput').disabled = true;
  routes.disable(true);
  $('feedback').textContent = '';
  if (compact.matches) $('viewer').scrollIntoView({ block: 'start' });
  progress.begin(notebook.worker ? 'Preparing cell…' : 'Starting JupyterLite · the first run takes a moment…');
  try {
    const code = editor.read()+(probe?'\n# Pip · local checkpoint\nprint('+probe+')':'');
    const result = await notebook.run(current, code, job.signal,
      () => progress.setIndeterminate(trace ? 'Recording Python steps…' : 'Running Python…'), $('stdin').value, trace ? {...(trace===true?{}:trace),motion:true}:false);
    if (job.signal.aborted) return;
    if (trace) {
      if (result.events.length) earn('explored');
      replay.show(code, result,focus);
      $('feedback').textContent = 'Use Run for mission checks.';
      progress.end(result.error || 'Python replay ready', { success: !result.error });
      return;
    }
    live.warmed();
    displayResult(result,code);
    learn.observe(current, result, code);
    if (current.week) {
      const passed = !result.error && result.checks.every(Boolean);
      if (!passed) noteMistake(player,current.week,result.error || '');
      $('pipResponse').hidden = false;
      $('pipSays').textContent = passed ? 'Pip · Mission cleared!' : 'Pip · Try tracing one step';
      companion($('pipScene'),current.week,passed?'win':'think',player.data,passed?'We made it!':'Look at the first check that needs work.');
      $('pipScene').append(button('Open my retry notebook'));
      $('pipScene').lastChild.onclick = () => home.open('mistakes',current.week);
      const clues=coachPanel(current,result,code,(m,w)=>launch.open(m,w));
      if(clues)$('pipScene').prepend(clues);
      if(!passed)$('pipScene').append(personalCoach({week:current.week,player,open:launch.open}));
      if(passed&&!current.hunt){
        const paper=button('Try this idea on paper');
        paper.id='writeTransfer';
        paper.onclick=()=>launch.open('crossing',current.week);
        $('pipScene').prepend(paper);
      }
    }
    coach.attempted(!result.error && result.checks.every(Boolean));
    live.report(ticket, result.checks || [], result.error);
    // Wait for the plot to take up space before scrolling to the feedback.
    if (result.image) await $('plot').decode().catch(() => {
      if (!job.signal.aborted) $('plot').alt = 'Plot unavailable. Try running the cell again.';
    });
  } catch (error) {
    if (job.signal.aborted) {
      progress.reset('Run stopped');
    } else if (!trace && error.message.includes('Time limit')) {
      displayResult({ error: error.message, text: '', traceback: '' });
      $('feedback').textContent = error.message;
      if (current.week) {
        noteMistake(player,current.week,error.message);
        $('pipResponse').hidden=false;
        $('pipSays').textContent='Pip · Check the stopping condition';
        $('pipScene').replaceChildren(coachPanel(current,{error:error.message},editor.read(),(m,w)=>launch.open(m,w)));
      }
      coach.attempted(false);
      live.report(ticket, [], error.message);
    } else {
      log.log(error.message, 'error');
      progress.end('Run interrupted', { success: false });
      $('feedback').textContent = (error.message.includes('Time limit') || error.message.includes('Python is paused')) ? error.message : 'Python could not finish. Run again to restart the kernel. Details are in the console.';
    }
  } finally {
    attempt = null;
    $('visualise').disabled = $('runButton').disabled = $('quickRun').disabled = false;
    $('routeInput').disabled = false;
    routes.disable(false);
    if (!job.signal.aborted && !$('mission').hidden && $('trace').hidden) $('feedback').scrollIntoView({ block: 'nearest' });
  }
}

$('stdin').oninput = () => {
  attempt?.abort();
  clearResult();
};
$('runButton').onclick = $('quickRun').onclick = () => {
  if (!$('today').hidden) return $('runToday')?.click();
  if (!$('voyage').hidden) return $('runVoyage')?.click();
  if (!$('study').hidden) return $('runLab')?.click();
  if (!$('arcade').hidden && !$('scramble').hidden) $('checkPieces').click();
  else run();
};
$('visualise').onclick = () => run(true);
$('runToLine').onclick = () => {
  const pause = Number($('pauseLine').value);
  if (Number.isInteger(pause) && pause >= 1 && pause <= 1000) run({pause});
  else $('feedback').textContent = 'Choose a whole line number between 1 and 1,000.';
};
$('cancelButton').onclick = () => {
  attempt?.abort();
  home.stop();
  launch.stop();
  live.stop();
  flight.stop();
  learn.stop();
};
$('reset').onclick = () => {
  $('stdin').value = current.stdin || '';
  editor.reset(current.starter);
  clearResult();
  drive(current.week || 1, 0);
  $('meter').textContent = current.target ? '0 / 12 m' : '';
  if (!attempt) progress.reset('Starter restored · Undo to recover your edit');
};
$('download').onclick = () => {
  const lab = learn.lab();
  downloadFile(exportFile(lab || current, lab?.code ?? editor.read()));
};
$('hintButton').onclick = () => {
  const lab = learn.lab();
  if (lab) return info.open('Hint · ' + lab.title, element('p', lab.hint));
  if (!$('arcade').hidden && !$('scramble').hidden) return $('pieceHint').click();
  const body = element('div', '', 'rover-stack');
  hints = Math.min(hints + 1, current.hints.length);
  for (const hint of current.hints.slice(0, hints)) body.append(element('p', hint));
  if (hints < current.hints.length) {
    const more = button('Another hint');
    more.onclick = () => $('hintButton').click();
    body.append(more);
  }
  info.open('Hint · ' + current.title, body);
};
$('answerButton').onclick = () => {
  const lab = learn.lab();
  if (lab) return info.open('Worked solution · ' + lab.title, element('pre', lab.solution, 'rover-code'));
  if (!$('arcade').hidden && !$('scramble').hidden) {
    info.open('One working order', element('pre', games.solution(), 'rover-code'));
    return;
  }
  const body = element('div', '', 'rover-block');
  body.append(element('pre', current.solution, 'rover-code'), element('p', current.why));
  info.open('Worked solution · ' + current.title, body);
};

$('copyLink').onclick = async () => {
  const link = new URL(location.pathname, location.origin);
  link.searchParams.set('week', current.week);
  if (current.hunt) link.searchParams.set('hunt', '1');
  try {
    await navigator.clipboard.writeText(link.href);
    if (!attempt) progress.setText('Class link copied · week only');
  } catch {
    $('link').value = link.href;
    $('link').hidden = false;
    $('link').select();
  }
};
const clearImport = portability(player, () => {
  home.reset();
  launch.reset();
  flight.reset();
  games.reset();
  learn.reset();
  forgetPlace();
  select(missions[0]);
  launch.open('home');
});
offlineControls();
$('forget').onclick = () => { $('confirm').hidden = false; };
$('keep').onclick = () => { $('confirm').hidden = true; };
$('erase').onclick = () => {
  attempt?.abort();
  live.stop();
  player.clear();
  home.reset();
  launch.reset(true);
  flight.reset();
  clearImport();
  learn.reset();
  games.reset();
  author.clear();
  live.clearDraft();
  $('confirm').hidden = true;
  $('fileInfo').hidden = true;
  $('fileInfo').textContent = '';
  bonus = null;
  forgetPlace();
  select(missions[0]);
  launch.open('home');
  notebook.dispose();
  log.clear();
};
function resetTimer() {
  clearInterval(timer);
  $('timer').textContent = '';
  $('stopTimer').hidden = true;
  $('timerButton').disabled = false;
}
$('stopTimer').onclick = resetTimer;
$('timerButton').onclick = () => {
  const end = Date.now() + 120000;
  $('stopTimer').hidden = false;
  $('timerButton').disabled = true;
  const refresh = () => {
    const secs = Math.max(0, Math.ceil((end - Date.now()) / 1000));
    $('timer').textContent = secs ? Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0') : 'Swap roles!';
    if (!secs) clearInterval(timer);
  };
  refresh();
  timer = setInterval(refresh, 250);
};

$('emptyState').hidden = true;
let initialising=true;
const initialParams = new URL(location.href).searchParams;

const week = Number(initialParams.get('week'));
openMission(activity(week, new URL(location.href).searchParams.get('hunt') === '1') || missions[0]);
initialising=false;
const params = new URL(location.href).searchParams;
games.init(params);
if (!games.active() && params.has('mars')) flight.open(params.get('mars'), current.week);
if (!games.active() && params.has('learn')) {
  const number = Number(params.get('quiz'));
  learn.open(params.get('learn'), current.week, Number.isInteger(number) && number >= 1 && number <= 10 ? number : undefined);
}
if (!games.active() && params.has('voyage')) home.open(params.get('voyage'),current.week,Number(params.get('lab')));
if (!games.active() && (initialParams.has('today') || !['room','live','week','hunt','builder','teach','voyage','learn','arcade','mars'].some(k => initialParams.has(k)))) {
  launch.open(initialParams.get('today') || 'home', week, Number(initialParams.get('project')) - 1);
}
staffEntry=initialParams.has('live')&&!initialParams.has('room');
live.init();
if (params.get('builder') === '1' && !games.active() && $('live').hidden) author.open();
if (initialParams.has('teach') && !games.active() && $('live').hidden &&
    !['room', 'live', 'today', 'builder', 'assist', 'remote', 'display', 'arcade', 'voyage', 'learn', 'mars', 'hunt'].some(k => initialParams.has(k))) {
  staff.click();
  live.teach(initialParams.get('teach') || 'present', initialParams.get('week') === '0' ? 0 : undefined);
}
window.addEventListener('pagehide', () => {
  live.stop();
  home.hide();
  launch.hide();
  flight.hide();
  learn.stop();
  games.stop();
  attempt?.abort();
  notebook.dispose();
  routes.destroy();
  resetTimer();
});
