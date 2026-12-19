import {clearClips} from './class-reel.js';
import {campusScene} from './campus-scene.js';
import {projectBench} from './studio-workspace.js';
import {studios} from './studio-projects.js';
import {mentor, paperJourney, dailyCard,dailyRoute} from './campus-learning.js';
import {flashcards} from "./revision-room.js";
import {mix,playlist} from './field-test.js';
import {trainingGrid} from './race-studio.js';
import {pairedLab,calibration} from './paired-lab.js';
import {cockpit, exercisePanel, teachPip, debrief,latestRecord} from './rescue-school.js';
import {headquarters} from './headquarters.js';
import {hands} from './hands-on.js';
import {proof,personalCoach} from './flight-coach.js';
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
import { node, group, box, note, field, action, disclose, $, renderCellOutput } from './study-tools.js';
import { names, nextWeek, weakest, atHome } from './recall.js';
import { pendingMock, clearMock, daily, readiness, marking, personalMock } from './exam-lab.js';
import { disciplines } from './engineering.js';
import { fieldwork, sorting, matrix } from './engineering-ui.js';
import { Notebook } from './kernel.js';
import { watchRecording } from './studio.js';

import {pendingWindow} from './retention.js';
import {dueReturn} from './control-review.js';
import {reviewList} from './after-class.js';
import {reviewLabel,reviewLab} from './review-lab.js';
import {clinic} from './clinic-ui.js';
import {freight} from './freight.js';
import {simulationLab} from './simulation-ui.js';
import {fieldLabs} from './field-labs.js';
import {practiceBook} from './field-notebook.js';
const modes = [
  ['fieldwork','Engineering field labs'],
  ['simulator','Simulation studio · city and racing'],
  ['mistakes','Misconception notebook · adaptive practice'],
  ['after','After class · personal revision'],
  ['clinic','Pip · repair lab and exam rescue'], ['freight','Mars · the supply line'],
  ['home', 'My day'], ['studio','Engineering notebooks'], ['mentor','Ask Pip'], ['papers','Written exam journey'], ['hands','Build visually'], ['proof','My independent record'],
  ['play','Play · choose a game'],['track','Python Grand Prix · test track'],
  ['mix','My revision playlist'],['compare','Compare Python programs'],
  ['confidence','Confidence record'],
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
  fieldwork:fieldLabs,
  simulator:simulationLab,
  mistakes:practiceBook,
  after:reviewLab,clinic,freight,
  hands,proof,
  mix,play:games, track:trainingGrid, compare:pairedLab, confidence:calibration,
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
  studio: projectBench,
  mentor,
  papers: paperJourney,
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
function activityFinder(open,w) {
  const search=node('input');
  search.type='search';
  search.id='activitySearch';
  search.placeholder='Try NumPy, race or paper';
  search.maxLength=64;
  const label=node('label','Find an activity');
  label.htmlFor=search.id;
  const results=group();
  results.id='activityMatches';
  search.setAttribute('aria-controls',results.id);
  const feedback=note('');
  feedback.setAttribute('role','status');
  const input=node('div','','nd-field');
  input.append(label,search);
  const paper=()=>{
    open('mistakes',w);
    const target=$('networkMock');
    if(target){
      target.closest('details').open=true;
      target.focus();
      target.scrollIntoView({block:'center'});
    }
  };
  const items=[['workbook','Personalised paper and workbook'],...modes.filter(([id])=>id!=='home')];
  search.oninput=()=>{
    const term=search.value.toLowerCase().trim();
    const found=term?items.filter(([,title])=>term.split(/\s+/).every(word=>title.toLowerCase().includes(word))):[];
    results.replaceChildren(...found.slice(0,7).map(([id,title])=>action('',title,id==='workbook'?paper:()=>open(id))));
    feedback.textContent=!term?'':!found.length?'No matching activity. Try another word.':found.length>7?'Showing 7 of '+found.length+' results. Refine your search.':found.length+' matching '+(found.length===1?'activity':'activities')+'.';
  };
  search.onkeydown=e=>{
    if(e.key==='Enter'&&!e.isComposing){e.preventDefault();results.querySelector('button')?.click()}
    if(e.key==='ArrowDown'){e.preventDefault();results.querySelector('button')?.focus()}
  };
  return box(group(input,action('personalToday','My paper and workbook',paper)),feedback,results);
}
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
    'Learn · '+(draft?'Resume my practice paper':(data['week-'+current]?.code?'Resume week ':'Start week ')+current),
    () => draft?open('mock'):mission(current),
  );
  cta.className = 'nd-btn nd-btn-primary';
  const simplified=data.simpleHome===1;
  const toggle=action('simpleHome',simplified?'Show all activities':'Show one recommendation',()=>{
    data.simpleHome=simplified?0:1;
    player.save();open('home',w);
    $('simpleHome')?.focus();
  });
  const review=reviewList(data)[0];
  const followWeek=names.findIndex((_,i)=>data['lens-'+(i+1)]?.follow?.some(r=>pendingWindow(r)))+1;
  const followLabel='Delayed prediction · Week '+followWeek;
  const dueWeek=names.findIndex((_,i)=>data['lens-'+(i+1)]?.returns?.some(r=>dueReturn(r)))+1;
  const revisit='Revisit a missed rule · Week '+dueWeek;
  if(simplified){
    const route=followWeek?{w:followWeek,mode:'mistakes',time:3,why:followLabel}:dueWeek?{w:dueWeek,mode:'after',time:3,why:revisit}:review&&review.rank<2?{w:review.w,mode:'after',time:3,why:reviewLabel(review)}:dailyRoute(data,w);
    const go=action('startDay',draft?'Resume practice paper':live?'Return to class':'Start · '+route.time+' min',()=>draft?open('mock'):live?view('live'):open(route.mode,route.w));
    go.className='nd-btn nd-btn-primary';
    const card=box(node('strong',draft?'Finish your paper':live?'Class in progress':names[route.w-1][1],'rover-title'),note(draft?'Your original timer is still running.':live?live.label:route.why),go);
    card.id='dayChoices';
    panel.append(card,group(toggle,...(live&&!draft?[]:[action('todayJoin','Live classroom',()=>view('live'))])));
    return;
  }
  const controls = node('div','','nd-stat-grid');
  controls.id='dayChoices';
  controls.append(
    cta,
    action('dayPlay', 'Practise · Games and challenges', () => open('play')),
    action('todayJoin', 'Live · '+ (live ? 'Rejoin '+live.code : 'Join a class'), () => view('live')),
    action('prepare', 'Exam · '+(draft?'Resume mock':'Papers and revision'), () => open(draft?'mock':'journey')),
  );

  [...controls.children].forEach((button,i)=>{
    const title=button.textContent.split(' · ');
    const label=node('span','','rover-stack');
    label.append(node('strong',title[0]),node('small',title[1]));
    button.replaceChildren(label);
  });
  const layout = node('div', '', 'rover-grid'),
    now = node('div', '', 'rover-stack');
  const focus = weakest(data, w, 1, undefined, w)[0];
  const later = Object.keys(data)
    .filter((k) => k.startsWith('trail-') && dueForLater(data[k]?.recall))
    .map((k) => Number(k.slice(6)))[0];
  const [lecture, practical] = weekPlan(ctx);
  const levels=personal(data);
  const next = box(
    node('strong', 'Flight briefing'),
    note(live ? live.label : atHome(data, w)),
    group(action('clinicToday','Trace and repair',()=>open('clinic',w)),action('classClips','My live examples',()=>open('notes',w)),action('openChapter','Interactive textbook',()=>open('book')),action('compareToday','Compare two programs',()=>open('compare'))),
    disclose('More practice',group(action('myMix','Revision playlist · '+playlist(data,w)[0].why,()=>open('mix'))),
    group(action('twinToday','3D engineering lab',()=>open('sandbox')),
      action('today-daily','Five-minute check-in · W'+focus.w,()=>open('daily',focus.w)),
      action('startSmall','Beginner mode',()=>open('beginner')))),
  );
  next.append(group(action('fieldToday','Engineering field labs',()=>open('fieldwork',w)),action('mistakeBook','My misconception notebook',()=>open('mistakes',w)),action('inspectNow','Execution microscope',()=>open('memory',w))));
  if(followWeek)next.prepend(action('returnTrace',followLabel,()=>open('mistakes',followWeek)));
  if(dueWeek)next.prepend(action('reviewRule',revisit,()=>open('after',dueWeek)));
  if(review)next.prepend(action('classReview',reviewLabel(review),()=>open('after',review.w)));
  next.append(group(action('afterPractice','After class · new exam case',()=>open('after',w)),action('portfolioHome','My engineering portfolio',()=>open('showcase',w))));
  if(later)next.prepend(action('dueFollow','Seven-day check due · Week '+later,()=>open('follow',later)));
  if(draft)next.prepend(action('resumeMock','Resume unfinished mock',()=>open('mock')));
  if(live)next.prepend(action('returnClass','Return to room '+live.code,()=>view('live')));
  const record=latestRecord(data);
  const panorama=headquarters(ctx);
  const campus=campusScene(ctx);
  const stationTitle=panorama.title;
  stationTitle.id='asterTitle';
  campus.canvas.id='asterScene';
  const featured=box(stationTitle,campus.canvas,campus.controls,campus.stage,campus.turn,campus.explorer,campus.pod,
    panorama.extras,disclose('Choose a planet · 14 missions',panorama.canvas,panorama.route),panorama.controls,group(action('todayGrid','Race W'+w+' · Python Grand Prix',()=>open('track',w)),action('incidentNow','Investigate a fault',()=>open('drill',w)),action('teachNow','Teach Pip',()=>open('teach',w))));
  const districts=soloLevels(data).filter(n=>n===100).length;
  featured.append(note(districts+' / 14 districts · '+levels.filter(Boolean).length+' / 14 flight systems'),companion(ctx));
  if(record)featured.append(action('reviewRescue','My rescue recap · W'+record.week,()=>open('debrief',record.week)));
  if(recent)next.append(action('lastLecture','My latest lecture recap · Week '+recent,()=>open('recap',recent)));
  next.append(personalCoach(ctx),flashcards(ctx),action('myRecord','My independent record',()=>open('proof',w)));
  now.append(featured,lecture);
  layout.append(now,box(dailyCard(ctx),next,practical));
  panel.append(controls,group(toggle),activityFinder(open,w),layout,directory('Learn · all activities', 'simulator fieldwork studio mentor hands book compare beginner visual examples notes review slides memory traceLab matrix graph time drill teach career datasets sandbox projects assignment ai detective capstone',open),directory('Prepare · exams and revision','mistakes after clinic papers proof mix confidence written daily evidence arena cup weekly paper transfer crossing follow journey readiness revision marker mock recap debrief',open),directory('My files and device','showcase recording playback ready',open));
  return ()=>{campus.stop();panorama.stop();};
}
function directory(title,ids,open){
 return disclose(title,group(...ids.split(' ').map(id=>action('today-'+id,modes.find(m=>m[0]===id)[1],()=>open(id)))));
}
function games(panel,ctx){
 const {week:w,player:{data},open,view}=ctx;
 const districts=soloLevels(data), completed=districts.filter(n=>n===100).length;
  const levels=personal(data);
  const art=settlementView(data['academy-1']?.world||freshWorld(),true);
  const story=box(node('strong','Mars Academy · '+levels.filter(Boolean).length+' / 14 flight systems'),art.canvas,
    group(action('freightToday','Run the Mars supply line',()=>open('freight')),action('exploreMars','Build on Mars',()=>open('world')),action('playStory','Emergency response · '+ending(data).count+'/14',()=>open('story'))),
    note(chapterLine(w)),companion(ctx),
    disclose('My original settlement · '+completed+' / 14 districts'+(completed===14?' · Launch!':''),settlement(districts,w),note('Mission passes, repairs and live contributions build your districts. Flight systems are separate engineering contracts.')),
    group(action('tryCareer','Engineer a system',()=>open('career')),action('friends','Play with friends',()=>open('friends'))));
  panel.append(node('strong','Play · Mars league','rover-title'),
    group(action('openSimulator','City and racing simulator',()=>open('simulator',w)),action('modelField','Solve an engineering lab',()=>open('fieldwork',w)),action('testTrack','Race Python rovers',()=>open('track')),action('grandPrixRoom','Join a live competition',()=>view('live')),action('garageNow','Build a robot',()=>open('circuit',w)),action('playFootball','Robot football',()=>open('football'))),
    story,group(action('growCreature','Code creatures',()=>open('critter')),action('classGames','Class challenges',()=>open('library'))),
    directory('Explore and race','valley creator race robots survey tycoon snapshot',open));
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
    selectedStudio,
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
  async function execute(code, target, check, trace = false, cells) {
    if (job) return;
    const run = (job = new AbortController());
    // Imported recordings get a disposable interpreter. Local exercises can reuse the warm kernel.
    const isolated = mode === 'clinic' || mode === 'mentor' || mode === 'notes' || mode === 'recording' || mode === 'compare' || !!cells;
    const lab = isolated ? new Notebook() : deps.notebook;
    target.textContent = 'Preparing Python…';
    try {
      const out = await lab.run(
        {
          checks: (Array.isArray(check) ? check : check ? [check] : []).map((test) => ['example', test]),
          cells,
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
      if (cells) {
        target.textContent = '';
        return out.outputs;
      }
      if (trace) {
        target.textContent = out.error || (out.clipped ? 'Replay stopped at the step limit.' : '');
        return out;
      }
      renderCellOutput(target, out);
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
    // A direct project link or a chosen teaching week takes precedence over auto-resume.
    if (mode === 'studio') {
      selectedStudio = Number.isInteger(i) && studios[i] ? i : preferred ? Math.floor((preferred - 1) / 2) : undefined;
    } else if (Number.isInteger(i) && disciplines[i]) index = i;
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
    // Keep deep links and the keyboard picker while grouping the long catalogue.
    const selector=tabs.querySelector('#todayMode');
    const options=[...selector.options];
    for (const [heading, ids] of [
      ['Start here','home mentor studio papers beginner book hands'],
      ['Class and projects','simulator fieldwork slides review projects career datasets capstone notes recap library creator showcase ready'],
      ['Play','play freight track circuit football critter world story friends race robots tycoon survey valley drill teach'],
      ['Revision','mistakes after clinic proof mix confidence evidence journey exam weekly daily paper written arena cup mock follow traceLab crossing'],
      ['Explore',''],
    ]) {
      const group=node('optgroup');
      group.label=heading;
      for(const option of options)if(option.parentNode===selector&&(!ids||ids.split(' ').includes(option.value)))group.append(option);
      selector.append(group);
    }
    selector.value=mode;
    if (mode !== 'home') tabs.prepend(action('dayHome', '← My day', () => open('home')));
    const panel = node('div', '', 'rover-stack');
    host.append(tabs, panel);
    if(mode==='beginner') { const focus=action('beginnerFocus','Focus on this step',()=>{tabs.hidden=!tabs.hidden;focus.textContent=tabs.hidden?'Show course controls':'Focus on this step';$('inputSection').open=!tabs.hidden;$('viewer').scrollIntoView({block:'start'})}); host.prepend(group(focus,action('beginnerExit','Exit beginner mode',()=>open('home')))); }
    if(mode==='journey')panel.append(group(action('repairNow','Trace and repair · seven-day rescue',()=>open('clinic')),action('mixNow','My revision playlist',()=>open('mix')),action('myConfidence','Confidence record',()=>open('confidence')),action('readinessNow','Exam readiness map',()=>open('evidence')),action('writeExam','Paper and Python',()=>open('written'))));
    if(!matchMedia('(prefers-reduced-motion: reduce)').matches)panel.animate?.([{opacity:.4,transform:'translateY(4px)'},{opacity:1,transform:'translateY(0)'}],{duration:180});
    function selectStudio(i) {
      selectedStudio = i;
      const url = new URL(location.href);
      url.searchParams.set('project', i + 1);
      history.replaceState(null, '', url);
    }
    cleanup = start[mode](panel, { ...deps, week, index, mode, execute, open, stop, selectedStudio, selectStudio });
    if(mode==='home'&&deps.player.data.simpleHome===1){
      tabs.hidden=true;
    }else if (mode === 'home') {
      const choices = panel.firstElementChild;
      choices.after(tabs);
      // Put the entry points first on a phone without hiding the shared example picker.
      const phone = matchMedia('(max-width: 780px)');
      const place = () => {
        const focused = choices.contains(document.activeElement) && document.activeElement;
        choices.className = phone.matches ? 'rover-stack' : 'nd-stat-grid';
        if (phone.matches) {
          if(!$('campusExplore')?.open)choices.prepend($('asterScene'));
          $('controls').prepend(choices);
        } else {
          if(!$('campusExplore')?.open)$('asterTitle').after($('asterScene'));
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
    if (mode === 'studio' && selectedStudio != null) url.searchParams.set('project', selectedStudio + 1);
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
    canFollow:()=>!job && ['home','play','confidence','world','freight','career','notes','creator','journey','readiness','friends','ready','mentor'].includes(mode),
    reset(erase = false) {
      hide();
      if (erase) {clearMock();clearClips();}
      preferred = undefined;
      index = 0;
      mode = 'home';
    },
  };
}
