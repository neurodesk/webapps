import {cockpit, exercisePanel, teachPip, debrief,latestRecord} from './rescue-school.js';
import {stationArt} from './station-art.js';
import {garage} from './circuit-ui.js';
import {graph,crossing} from './crossing.js';
import {traceLab} from './trace-lab.js';
import {companion} from './companion.js';
import { career, world, creator } from './academy.js';
import { machine } from './time-machine.js';
import { championship, notes } from './academy-paper.js';
import { freshWorld, personal } from './outpost.js';
import { settlementView, snapshot } from './settlement-view.js';
import { footballLab,critter,storyLab,library } from './odyssey-ui.js';
import { ending } from './odyssey.js';
import { weekPlan, chapterLine, soloLevels, settlement, interactiveSlides } from './weekly.js';
import { memoryLab } from './memory-lab.js';
import { sandbox } from './engineering-sandbox.js';
import { assignment, arenaExam } from './practice-studio.js';
import { capstone } from './rescue-base.js';
import { beginner, detective, examPro, revisionMission } from './practice-lab.js';
import { traverse } from './traverse.js';
import { animationLab } from './lenses.js';
import { follow, journey, dueForLater } from './follow-up.js';
import { playback } from './lecture.js';
import { recap, transfer, latestWeek } from './pathways.js';
import { chapter, datasets, showcase } from './chapters.js';
import { fade, examples, revision } from './teaching.js';
import { planetWalk } from './red-planet.js';
import { preflight } from './preflight.js';
import { node, group, box, note, field, action, disclose, $ } from './study-tools.js';
import { topic } from './study-bank.js';
import { names, nextWeek, weakest, atHome } from './recall.js';
import { pendingMock, clearMock, daily, readiness, marking, personalMock } from './exam-lab.js';
import { disciplines } from './engineering.js';
import { fieldwork, sorting, matrix } from './engineering-ui.js';
import { Notebook } from './kernel.js';
import { watchRecording } from './studio.js';

const modes = [
  ['home', 'My day'],
  ['circuit','Robot workshop · Gale Circuit'],
  ['drill','Incident practice · generated cases'],
  ['teach','Teach Pip'],
  ['evidence','Exam readiness map'],
  ['debrief','My rescue debrief'],
  ['graph','My knowledge graph'],
  ['crossing','Transfer to paper'],
  ['story','Radio story · Emergency response'],
  ['football','Robot football'],
  ['critter','Code creatures'],
  ['library','Class challenge library'],
  ['snapshot','Shared Mars snapshot'],
  ['world','Explore Mars · Python builder'],
  ['career','Engineering careers'],
  ['time','Programming Time Machine'],
  ['traceLab','First mistake · trace by hand'],
  ['cup','Exam Championship'],
  ['notes','My lecture notebook'],
  ['creator','Student challenge creator'],
  ['slides', 'Interactive slides'],
  ['review', 'Personal lecture replay'],
  ['memory', 'Memory Playground'],
  ['sandbox', 'Engineering Sandbox · Digital twins'],
  ['assignment', 'Assignment Detective'],
  ['ai', 'AI Reality Check'],
  ['arena', 'Exam Arena'],
  ['beginner', 'Beginner mode'],
  ['capstone', 'Mars Engineering Capstone'],
  ['detective', 'Python Detective'],
  ['written', 'Exam Simulator Pro'],
  ['weekly', 'Personalised revision mission'],
  ['friends', 'Play with friends'],
  ['valley', 'Drive on Mars'],
  ['visual', 'Visual explanations'],
  ['follow', 'Seven-day check'],
  ['journey', 'My revision journey'],
  ['playback', 'Lecture replay'],
  ['daily', 'Five-minute check-in'],
  ['readiness', 'My evidence'],
  ['marker', 'Be the marker'],
  ['mock', 'Personal mock exam'],
  ['matrix', 'NumPy playground'],
  ['race', 'Algorithm race'],
  ['robots', 'Program two robots'],
  ['projects', 'Engineering projects'],
  ['tycoon', 'Mars Tycoon'],
  ['recording', 'Coding replay'],
  ['examples', 'Worked examples'],
  ['paper', 'Python to paper'],
  ['revision', 'Revision planner'],
  ['survey', 'Explore Mars in 3D'],
  ['ready', 'Check my device'],
  ['book', 'Interactive textbook'],
  ['transfer', 'Python and paper record'],
  ['recap', 'My lecture recap'],
  ['datasets', 'Real engineering data'],
  ['showcase', 'My portfolio'],
];
const start = {
  circuit:garage, drill:exercisePanel, teach:teachPip, evidence:cockpit, debrief,
  graph,crossing,football:footballLab,critter,story:storyLab,library,snapshot,
  traceLab, world, career, time:machine, cup:championship, notes, creator,
  memory: memoryLab,
  sandbox,
  assignment,
  ai: assignment,
  arena: arenaExam,
  slides: interactiveSlides,
  review: interactiveSlides,
  capstone,
  beginner,
  detective,
  written: examPro,
  weekly: revisionMission,
  friends,
  valley: traverse,
  visual: animationLab,
  follow,
  journey,
  playback,
  book: chapter,
  transfer,
  recap,
  datasets,
  showcase,
  home: overview,
  examples,
  paper: fade,
  revision,
  survey: planetWalk,
  ready: preflight,
  daily,
  readiness,
  marker: marking,
  mock: personalMock,
  matrix,
  race: sorting,
  robots: fieldwork,
  projects: fieldwork,
  tycoon: fieldwork,
  recording: watchRecording,
};
function overview(panel, ctx) {
  const { week: w, player, view, open, mission, room } = ctx;
  const data = player.data,
    live = room(),
    draft = pendingMock(),
    recent = latestWeek(data);
  const solved = data['week-' + w]?.solved;
  const current = solved ? nextWeek(data) : w;
  const cta = action(
    'startDay',
    'Play and learn · ' +
      (live ? 'Return to room ' + live.code : draft ? 'Resume my mock' : 'Start week ' + current),
    () => (live ? view('live') : draft ? open('mock') : mission(current)),
  );
  cta.className = 'nd-btn nd-btn-primary';
  const controls = node('div','','nd-stat-grid');
  controls.id='dayChoices';
  controls.append(
    cta,
    action('todayJoin', live ? 'Rejoin class' : 'Join today’s class', () => view('live')),
    action('prepare', 'Prepare for exams', () => open('journey')),
  );
  const subtitles=['Open the next mission','Vote and code together','Paper drills and medals'];
  [...controls.children].forEach((button,i)=>{
    const title=button.textContent.split(' · ');
    const label=node('span','','rover-stack');
    label.append(node('strong',title[0]),node('small',title[1]||subtitles[i]));
    button.replaceChildren(label);
  });
  const layout = node('div', '', 'rover-grid'),
    now = node('div', '', 'rover-stack');
  const focus = weakest(data, w, 1, undefined, w)[0];
  const later = Object.keys(data)
    .filter((k) => k.startsWith('trail-') && dueForLater(data[k]?.recall))
    .map((k) => Number(k.slice(6)))[0];
  const [lecture, practical] = weekPlan(ctx);
  const districts=soloLevels(data), completed=districts.filter(n=>n===100).length;
  const levels=personal(data);
  const art=settlementView(data['academy-1']?.world||freshWorld(),true);
  const story=box(node('strong','Mars Academy · '+levels.filter(Boolean).length+' / 14 flight systems'),art.canvas,
    group(action('exploreMars','Build on Mars',()=>open('world')),action('playStory','Emergency response · '+ending(data).count+'/14',()=>open('story'))),
    note(chapterLine(w)),companion(ctx),
    disclose('My original settlement · '+completed+' / 14 districts'+(completed===14?' · Launch!':''),settlement(districts,w),note('Mission passes, repairs and live contributions build your districts. Flight systems are separate engineering contracts.')),
    group(action('tryCareer','Engineer a system',()=>open('career')),action('friends','Play with friends',()=>open('friends'))));
  const next = box(
    node('strong', 'Week ' + w + ' · ' + topic(w)),
    note(live ? live.label : atHome(data, w)),
    group(action('playFootball','Robot football',()=>open('football')),action('growCreature','Code creatures',()=>open('critter')),action('classGames','Class challenges',()=>open('library'))),
    group(
      later
        ? action('dueFollow', 'Seven-day check due · Week ' + later, () => open('follow', later))
        : action('today-daily', 'Five-minute check-in · W' + focus.w, () => open('daily', focus.w)),
      action('startSmall', 'Beginner mode', () => open('beginner')),
    ),
    disclose('Review a lecture or a concept',group(
      action('myGraph','Concept map',()=>open('graph')),
      action('lectureNotes','My notes',()=>open('notes')),
      action('openMachine','Time Machine',()=>open('time')),
      action('weeklyReview', 'Personal lecture replay', () => open('review')),
    )),
  );
  if (recent)
    next.append(action('lastLecture', 'My latest lecture recap · Week ' + recent, () => open('recap', recent)));
  const record=latestRecord(data);
  const panorama=stationArt(w,levels.filter(Boolean).length,record?.log[3]);
  const stationTitle=node('strong','Aster Station · week '+w,'rover-title');
  stationTitle.id='asterTitle';
  panorama.canvas.id='asterScene';
  const featured=box(stationTitle,panorama.canvas,
    group(action('garageNow','Build a robot',()=>open('circuit',w)),action('incidentNow','Investigate a fault',()=>open('drill',w))),
    group(action('teachNow','Teach Pip',()=>open('teach',w)),action('readinessNow','Exam readiness map',()=>open('evidence',w))));
  if(record)featured.append(action('reviewRescue','My rescue recap · W'+record.week,()=>open('debrief',record.week)));
  now.append(featured,story,lecture);
  const other = node('div', '', 'rover-stack');
  other.append(next, practical);
  layout.append(now, other);
  const list = (label, ids) =>
    disclose(
      label,
      group(
        ...ids.split(' ').map((id) => action('today-' + id, modes.find((m) => m[0] === id)[1], () => open(id))),
      ),
    );
  panel.append(
    controls,
    layout,
    list('More coding and debugging', 'traceLab memory sandbox assignment ai visual book detective creator'),
    list('More Mars missions','valley capstone'),
    list(
      'Study and revision',
      'arena cup weekly written examples paper transfer crossing graph follow readiness revision marker mock recap',
    ),
    list('Engineering, projects and portfolio', 'matrix race robots projects datasets tycoon survey showcase'),
    list('Recordings and device setup', 'recording playback ready'),
  );
  return panorama.stop;
}
function friends(panel, { view, open, player }) {
  const record = (player.data['trail-1'] ??= {});
  const clubs = field(
    'clubPicker',
    'Your championship club',
    [
      [0, 'Aurora'],
      [1, 'Comet'],
      [2, 'Pulsar'],
      [3, 'Eclipse'],
    ],
    record.club ?? 0,
    (v) => {
      record.club = +v;
      player.save();
    },
  );
  panel.append(
    node('strong', 'Play with friends', 'rover-title'),
    box(
      node('strong', 'Escape Lab and Code Battles'),
      note('Join a room together. The host launches either game in Classroom campaign.'),
      action('playCampus', 'Open Live', () => view('live')),
    ),
    clubs,
    note('Use the same club across sessions. Your first round entry fixes it for the room.'),
    group(
      action('friendJoin', 'Join or host a room', () => {
        record.club = +clubs.querySelector('select').value;
        player.save();
        view('live');
      }),
      action('friendScout', 'Program a scout together', () => open('valley')),
    ),
    box(
      node('strong', 'Hosting a game'),
      note('Create a room and share its QR code. Open Classroom campaign and launch a game.'),
      note(
        'Try Settlement league, Debugging outbreak or the Championship final. A second device can join as a player.',
      ),
    ),
  );
}

export function todayPanel(deps) {
  const host = $('launchPanel');
  let mode = 'home',
    preferred,
    capstoneWeek,
    index = 0,
    cleanup,
    job;
  const stop = () => job?.abort();
  function hide() {
    stop();
    cleanup?.();
    cleanup = null;
    host.replaceChildren();
  }
  async function execute(code, target, check, trace = false) {
    if (job) return;
    const run = (job = new AbortController());
    // Imported recordings get a disposable interpreter. Local exercises can reuse the warm kernel.
    const isolated = mode === 'recording';
    const lab = isolated ? new Notebook() : deps.notebook;
    target.textContent = 'Preparing Python…';
    try {
      const out = await lab.run(
        {
          checks: (Array.isArray(check) ? check : check ? [check] : []).map((test) => ['example', test]),
          telemetry: true,
        },
        code,
        run.signal,
        () => {
          target.textContent = 'Running Python…';
        },
        '',
        trace,
      );
      if (run.signal.aborted || !target.isConnected) return;
      if (trace) {
        target.textContent = out.error || (out.clipped ? 'Replay stopped at the step limit.' : '');
        return out;
      }
      target.textContent = out.error || out.text || 'Python finished.';
      if (!out.error) return out;
    } catch (e) {
      target.textContent = run.signal.aborted ? 'Stopped.' : e.message;
    } finally {
      if (isolated) lab.dispose();
      if (job === run) job = null;
    }
  }
  function open(m = 'home', w, i) {
    if (m === 'capstone')
      capstoneWeek = Math.max(8, nextWeek(deps.player.data, w || preferred || deps.room()?.week));
    mode = modes.some((a) => a[0] === m) ? m : 'home';
    if (w && m !== 'capstone') preferred = nextWeek(deps.player.data, w);
    if (Number.isInteger(i) && disciplines[i]) index = i;
    deps.view('today');
  }
  function render() {
    hide();
    const week =
      mode === 'capstone' ? capstoneWeek : nextWeek(deps.player.data, preferred || deps.room()?.week);
    const tabs = group(
      field('todayMode', 'Today', modes, mode, (m) => open(m)),
      field('todayWeek', 'Teaching week', mode === 'capstone' ? names.slice(7) : names, week, (v) =>
        open(mode, +v),
      ),
    );
    if (mode !== 'home') tabs.prepend(action('dayHome', '← My day', () => open('home')));
    const panel = node('div', '', 'rover-stack');
    host.append(tabs, panel);
    cleanup = start[mode](panel, { ...deps, week, index, mode, execute, open, stop });
    if (mode === 'home') {
      const choices = panel.firstElementChild;
      choices.after(tabs);
      // Put the entry points first on a phone without hiding the shared example picker.
      const phone = matchMedia('(max-width: 780px)');
      const place = () => {
        const focused = choices.contains(document.activeElement) && document.activeElement;
        choices.className = phone.matches ? 'rover-stack' : 'nd-stat-grid';
        if (phone.matches) {
          choices.prepend($('asterScene'));
          $('controls').prepend(choices);
        } else {
          $('asterTitle').after($('asterScene'));
          tabs.before(choices);
        }
        if (focused) focused.focus({ preventScroll: true });
      };
      place();
      if (phone.matches) choices.scrollIntoView({ block: 'nearest' });
      phone.addEventListener('change', place);
      const stopScene=cleanup;
      cleanup = () => {
        stopScene?.();
        phone.removeEventListener('change', place);
        choices.remove();
      };
    }
    $('today').scrollTop = 0;
    if (mode !== 'home' && matchMedia('(max-width: 780px)').matches)
      $('viewer').scrollIntoView({ block: 'start' });
    const url = new URL(location.href);
    for (const key of [
      'arcade',
      'mars',
      'learn',
      'quiz',
      'voyage',
      'lab',
      'hunt',
      'builder',
      'live',
      'project',
    ])
      url.searchParams.delete(key);
    if(mode!=='snapshot' && url.hash.startsWith('#map='))url.hash='';
    url.searchParams.set('today', mode);
    if (preferred || mode === 'capstone') url.searchParams.set('week', week);
    else url.searchParams.delete('week');
    if (mode === 'projects') url.searchParams.set('project', index + 1);
    history.replaceState(null, '', url);
  }
  window.addEventListener('hashchange',()=>{
    if(mode==='snapshot'&&!$('today').hidden)render();
  });
  return {
    open,
    render,
    hide,
    stop,
    canFollow:()=>!job && ['home','world','career','notes','creator','journey','readiness','friends','ready'].includes(mode),
    reset(erase = false) {
      hide();
      if (erase) clearMock();
      preferred = undefined;
      index = 0;
      mode = 'home';
    },
  };
}
