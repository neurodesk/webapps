import {stationLab} from './shift-replay.js';
import {selectCircuit} from './obstacle-editor.js';
import {demoVariants} from './lecture-run.js';
import {connectedGame} from './connected-games.js';
import {isWorld} from './world.js';
import {worldControls} from './world-panel.js';
import {plants,lessonTypes} from './dispatch.js';
import {cities} from './systems-lab.js';
import {rememberColony} from './freight.js';
import {defaultFormula,formulaResults,inOrbital} from './orbit-games.js';
import {inLecture,eventIndex,includePanel} from './interactive.js';
import {theatre,predictDesk,stageDirections} from './theatre.js';
import {festival,nextFestival} from './festival.js';
import {festivalBoard,enterFestival,milestone,catchUp} from './festival-ui.js';
import {inStudio,studioButton} from './live-rescue.js';
import {studioEntry,studioBoard,recordRescue,privateStudio} from './studio-ui.js';
import {matchBoard,matchEntry,compareDesk} from './match-ui.js';
import {odysseyGame,tutorials} from './odyssey-live.js';
import { settlementView, snapshotLink } from './settlement-view.js';
import { terrain } from './mission-control.js';
import {proposal} from './teaching-kit.js';
import {controlKind,advanceControl} from './mission-control.js';
import {controlLine,controlBoard,controlEntry} from './live-expedition.js';
import {isAcademy} from './academy-data.js';
import {academyLine,academyBoard,academyEntry,designDesk} from './academy-live.js';
import {inClass} from './campus.js';
import {campusBoard,campusEntry,summaryLine,recordCampus,radar} from './campus-ui.js';
import {duel,problems} from './class-challenges.js';
import {transferBoard} from './challenge-ui.js';
import {competition,isLeague,more,nextLabel} from './league.js';
import {leagueBoard,playLeague,recordLeague,trendBoard,receipt,reactions} from './league-ui.js';
import {holdRuns} from './kernel.js';
import {continuing,fleet} from './fleet.js';
import {fleetBoard,playFleet,reviewGallery} from './fleet-ui.js';
import {tournament,second} from './contests.js';
import {arena,enter} from './contest-ui.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import {
  campaigns,
  titleOf,
  relayTask,
  relayStations,
  squads,
  olympics,
  faulty,
  disciplinesOfPlay,
  codeTrade,
  usableDemo,
} from './campaign.js';
import { node, action, group, field, note, box, codeBlock, disclose, status, $, renderCellOutput } from './study-tools.js';
import { formula } from './lesson.js';
import { recordingTools } from './studio.js';
import { Notebook } from './kernel.js';

const is = (e, k) => e.kind === k;
const info = (e) =>
  e.kind==='compare'?(e.closed?'Discussion · closed':'Optional practice'):controlKind(e.kind)?controlLine(e):isAcademy(e.kind)?academyLine(e):inClass(e.kind)?summaryLine(e):e.kind==='tempest'?e.entries+' submitted · '+Math.min(e.target,e.entries)+' / '+e.target+' shield power':is(e, 'demo')
    ? 'Published revision ' + e.version+(e.closed?' · closed':'')
    : is(e, 'relay')
    ? e.entries +
      ' passes on this leg · ' +
      e.participants +
      ' contributors' +
      (e.week === 14 && !e.closed ? ' · ' + e.remaining + ' online still to contribute' : '')
    : e.entries + ' submitted' + (e.closed ? ' · closed' : '');
function podium(e) {
  if (!e.closed || !e.winners)
    return note(e.closed ? 'No entries.' : 'Entries are sealed. Earlier submissions win ties.');
  return box(
    ...e.winners.map(({ name, score }, i) =>
      node(
        'strong',
        is(e, 'breakCode')
          ? '#' + score + ' · ' + name
          : disciplinesOfPlay[i] + ' · ' + name + ' · ' + score + ' points',
      ),
    ),
  );
}
import { walkDemo } from './campus-lecture.js';
export function publicCampaign(e) {
  const panel = box(node('strong', 'Week ' + e.week + ' · ' + titleOf(e.kind), 'rover-title'));
  const counter = note(info(e));
  counter.dataset.info = '';
  panel.append(counter);
  if(tournament(e.kind)&&!e.goal){panel.append(note('Classroom version changed. Reopen the course and start a new activity.'));return panel;}
  if(!titleOf(e.kind)){panel.append(note('Reopen the course to see this activity.'));return panel;}
  if(festival(e.kind))panel.append(festivalBoard(e));
  else if(inStudio(e.kind))panel.append(studioBoard(e));
  else if(odysseyGame(e.kind))panel.append(matchBoard(e));
  else if(controlKind(e.kind))panel.append(controlBoard(e));
  else if(isAcademy(e.kind))panel.append(academyBoard(e));
  else if(inClass(e.kind))panel.append(campusBoard(e));
  else if(isLeague(e.kind))panel.append(leagueBoard(e));
  else if(fleet(e.kind))panel.append(fleetBoard(e));
  else if(tournament(e.kind))arena(panel,e);
  else if (is(e, 'relay')) {
    const q = relayTask(e);
    const list = relayStations.filter((_, i) => e.completed & (1 << i));
    panel.append(
      node(
        'strong',
        e.closed
          ? e.week === 14
            ? 'Liftoff!'
            : 'Station powered!'
          : 'Leg ' + (e.stage + 1) + ' / 3 · ' + squads[e.stage],
      ),
      note(relayStations[e.week - 1] + ' · ' + list.length + ' of 14 stations powered'),
      node('p', q.goal),
      codeBlock(q.prefix),
      note(
        e.closed
          ? 'Delivered to the engines · ' + e.handoff.join(', ')
          : 'The first valid list becomes the next team’s input. Everyone can contribute to every leg.' +
              (e.week === 14 ? ' All connected students must contribute at least once.' : ''),
      ),
    );
  } else if (is(e, 'breakCode')) {
    const q = faulty(e);
    panel.append(
      node('p', q.goal),
      codeBlock(q.code),
      note('Find a whole input from 0 to 60 and its correct output where this code fails.'),
      podium(e),
    );
    if (e.closed)
      panel.append(
        note(
          'An example · measure(' +
            q.example +
            ') returns ' +
            q.wrong(q.example) +
            ' but should return ' +
            q.correct(q.example) +
            '.',
        ),
      );
  } else if (is(e, 'olympics')) {
    const q = olympics(e);
    panel.append(
      node('p', q.goal),
      codeBlock(q.prefix),
      disclose(
        'Scoring rules',
        note(
          'D is 10 × absolute distance error. Accuracy = 100 − D. Efficiency = 300 − sum of squared speeds − D. Reliability = 200 − 10 × worst absolute error after losing one second − D. Creativity = 20 × distinct speeds − D.',
        ),
      ),
      podium(e),
    );
  } else if (is(e, 'diagnose')) {
    panel.append(
      note(
        'Your answers count towards group totals only. Your seat records participation. Results need three responses. With few students or changes in totals, others may infer a choice.',
      ),
    );
    e.cards.forEach((q, i) =>
      panel.append(
        codeBlock(q.code),
        note(
          e.summary
            ? 'Answer · ' + e.summary[i].answer + ' · ' + e.summary[i].why
            : q.options.map((s, j) => 'ABC'[j] + ' · ' + s).join('    '),
        ),
      ),
    );
    if (e.closed) panel.append(node('strong', e.advice || 'Fewer than three responses. Review these together.'));
  } else if (is(e, 'market')) {
    panel.append(
      note('Offer one reusable function. A lecturer checks it before sharing. Each one takes a number x.'),
    );
    for (const { n, expr } of e.tools) panel.append(codeBlock(codeTrade(n, expr)));
  } else {
    const block = codeBlock(e.code);
    block.dataset.demo = '';
    panel.append(block,stageDirections(e));
    const demo = walkDemo(e);
    if (demo) panel.append(demo);
  }
  return panel;
}
function text(id, label, type = 'text') {
  const el = node('input');
  el.id = id;
  el.type = type;
  el.setAttribute('aria-label', label);
  el.placeholder = label;
  return el;
}
function area(id, label) {
  const el = node('textarea', '', 'rover-notes');
  el.id = id;
  el.setAttribute('aria-label', label);
  el.rows = 8;
  el.maxLength = 6000;
  el.spellcheck = false;
  el.autocapitalize = 'off';
  return el;
}

export function liveCampaign(send, book, notebook, refreshPlan, player, openPractice, awards, warmed) {
  let stormPanel;
  let refreshOffer,state,
    sealTimer,
    selected = 'diagnose',
    signature,
    privateSig,
    cleanup,
    job,
    controls,
    display,
    card;
  const control = $('campaignControl'),
    stage = $('campaignStage'),
    desk = $('campaignDesk');
  // Keep local drafts outside the activity that the lecturer replaces.
  // Nothing here is sent to the room or the one-way display.
  let previous, recorder, toolbox;
  const history = node('div', '', 'rover-stack');
  const copies = disclose(
    'Your last copies · private',
    note('Download before reloading or leaving the room.'),
    history,
  );
  copies.id = 'campaignCopies';
  copies.hidden = true;
  stage.after(copies);
  function preserve(next) {
    if (!previous) return;
    const label =
      titleOf(previous.kind) +
      ' · Week ' +
      previous.week +
      ' · activity ' +
      previous.id +
      (is(previous,'commons') ? ' · shift ' + (previous.stage + 1) : is(previous,'medley') ? ' · event ' + (previous.stage + 1) : '') +
      (is(previous, 'relay') ? ' · leg ' + (previous.stage + 1) : '');
    const draft = stage.querySelector('#codeAlong, #tradeCell, #campaignPython, #slideCode');
    const file = recorder?.file();
    recorder = null;
    if (file)
      history.prepend(action('savedReplay' + previous.id, 'Download replay · ' + label, () => downloadFile(file)));
    if (draft?.id === 'tradeCell' && next?.id === previous.id) toolbox = draft.value;
    else if (draft?.value.trim()) {
      const text = draft.value;
      const previousFile = previous.id + '-' + previous.stage;
      history.prepend(
        disclose(
          label,
          codeBlock(text),
          action('', 'Save Python file', () =>
            downloadFile(new File([text], 'class-' + previousFile + '.py', { type: 'text/plain' })),
          ),
        ),
      );
    }
    copies.hidden = !history.childElementCount;
  }
  function stop() {
    job?.abort();
  }
  async function run(code, output, trace=false) {
    if (job) return;
    const isolated = ['demo', 'market'].includes(state.campaign.kind);
    const ticket = (job = new AbortController()),
      runtime = isolated ? new Notebook() : notebook;
    output.textContent = 'Preparing Python…';
    try {
      const res = await runtime.run(
        { checks: [], telemetry: true },
        code,
        ticket.signal,
        () => (output.textContent = 'Running Python…'), '',trace,
      );
      if (ticket.signal.aborted || !output.isConnected) return;
      if (!isolated) warmed();
      renderCellOutput(output, res);
      if (!res.error||trace) return res;
    } catch (error) {
      output.textContent = ticket.signal.aborted ? 'Stopped.' : error.message;
    } finally {
      if (isolated) runtime.dispose();
      if (job === ticket) job = null;
    }
  }
  const sealing = () => sealTimer != null;
  function resetSeal() {
    clearTimeout(sealTimer);
    sealTimer = null;
  }
  function launch(kind, week, focus, setup={}) {
    if (sealing()) return false;
    if(kind==='grandTour')setup.telemetry=1;
    if(inLecture(kind))setup.clubs=book.standings(week,eventIndex(kind));
    if(connectedGame(kind)){
      setup.atlas=book.atlas(state.expires);
      setup.grid=book.grid();
      if(kind==='roverConvoy')setup.seasonBook=book.races(state.expires);
      else setup.habitat=book.habitat(state.expires);
    }
    if(kind==='marsWorks'||connectedGame(kind))setup.works=book.works(state.expires);
    if(kind==='universe')setup.road=book.horizon(state.expires);
    if(kind==='lifeline')setup.routes=book.routes();
    if(kind==='compare'){
      if(!confirm('Start the optional two-explanation comparison? Confirm local requirements for consent and use of results first. Students can watch without submitting.'))return false;
      setup.optIn=true;
    }
    if(kind==='duelLive'){
      setup.formula=$('duelFormula').value.trim();
      if(!formulaResults(setup.formula)||$('campaignGame').value!==kind){
        $('otherActivities').open=true;
        controls.open=true;
        $('campaignGame').value=kind;
        $('campaignGame').dispatchEvent(new Event('change'));
        $('duelFormula').focus();
        return false;
      }
    }
    if(['districts','gridOps','allSystems'].includes(kind)) setup.grid=book.grid();
    if(kind==='allSystems')setup.heritage=book.stars()|book.relays();
    if(kind==='operations')setup.plant=Number($('operationsPlant')?.value||0);
    if(kind==='proveLab')setup.bug=Number($('lecturerBug')?.value||0);
    if(inOrbital(kind))setup.stars=book.stars();
    if(kind==='orbitalBuild')setup.stationBits=book.orbital();
    if(['football','decathlon','fieldMeet','orbitalBuild','districts'].includes(kind)){
      const picker=$('tutorialGroup');
      if(!picker?.value){
        $('otherActivities').open=true;
        controls.open=true;
        $('campaignGame').value=kind;
        $('campaignGame').dispatchEvent(new Event('change'));
        $('cupNotice').textContent='Choose a tutorial before launching. For a planned match, then press Next activity again.';
        picker.focus();
        return false;
      }
      setup.group=Number(picker.value);
    }
    return send({ type: 'campaign', kind, week, focus, step: state.segment?.id || 0, earlier: book.relays(), ...setup,...(kind==='commons'?{atlas:book.atlas(state.expires),sites:book.sites?.(state.expires)}:{}),...(kind==='spaceport'?{modules:book.modules(state.expires)}:{}),...(inClass(kind)?{goal:book.goal(),prior:book.prior(state.expires),cups:book.cups(state.expires)}:{}),...(kind==='tempest'?{shields:book.shields(state.expires)}:{}), ...(competition(kind)?{season:book.league(state.expires)}:{}) });
  }
  function hideDesk() {
    desk.replaceChildren();
    privateSig = null;
  }
  function clear() {
    holdRuns(false);
    resetSeal();
    try{sessionStorage.removeItem('engg1001:tutorial');sessionStorage.removeItem('engg1001:lab-draft');}catch{/* memory only */}
    cleanup?.();
    stop();
    hideDesk();
    history.replaceChildren();
    copies.hidden = true;
    copies.open = false;
    refreshOffer=null;
    stormPanel = previous = recorder = toolbox = null;
    signature = controls = card = cleanup = display = state = null;
    stage.replaceChildren();
    control.replaceChildren();
  }
  function configure() {
    const sample=codeBlock('');
    const preview=()=>{const q=duel(+$('duelRule').value,+$('duelLimit').value,+$('duelEdit').value);
      sample.textContent=q.brief+'\n'+q.code;};
    const settings=box(group(field('duelRule','Lecturer solution',problems.map((p,i)=>[i,p]),0,preview),
      field('duelLimit','Parameter',Array.from({length:28},(_,i)=>[i+3,i+3]),10,preview),
      field('duelEdit','Implementation',[[0,'Version A'],[1,'Version B']],0,preview)),sample,
      note('Edit this template, then launch it. Launching a revision starts a fresh challenge.'));
    let chosen=state.cupGroup??'';
    try{
      const saved=JSON.parse(sessionStorage.getItem('engg1001:tutorial'));
      if(saved?.[0]===state.expires&&tutorials[saved[1]])chosen=saved[1];
    }catch{ /* Require a fresh selection when storage is unavailable. */ }
    const formula=node('input','','nd-input');
    formula.id='duelFormula';formula.value=defaultFormula;formula.maxLength=64;
    const formulaLabel=node('label','Your Python return expression');
    formulaLabel.htmlFor=formula.id;
    const feedback=status('formulaFeedback');
    formula.oninput=()=>{feedback.textContent=formulaResults(formula.value.trim())?'Ready · each range contains a counterexample.':'Include a failing input in each range. Check the arithmetic and avoid division by zero.';};
    formula.oninput();
    const formulaBox=box(note('Goal: 2 * x + 3. Write a faulty version using x, integers, parentheses and + − * // % for the class to break. Inputs range from −8 to −3, −2 to 3 and 4 to 9.'), formulaLabel,formula,feedback,note('For a planned duel, check the expression and press Next activity again.'));
    formulaBox.hidden=selected!=='duelLive';
    const plant=field('operationsPlant','Control room',plants.map((p,i)=>[i,p[0]]),0,()=>{});
    const bug=field('lecturerBug','First defect',lessonTypes.map((t,i)=>[i,t]),0,()=>{});
    plant.hidden=selected!=='operations';
    bug.hidden=selected!=='proveLab';
    const tutorial=field('tutorialGroup','Tutorial group',[['','Choose tutorial…'],...tutorials],chosen,v=>{
      $('cupNotice').textContent='';
      try{sessionStorage.setItem('engg1001:tutorial',JSON.stringify([state.expires,v]))}catch{ /* This screen still has the choice. */ }
    });
    tutorial.append(status('cupNotice'));
    const raceTutorial=field('raceTutorial','Inter-tutorial rover league',[['','Crew race only'],...tutorials],'',()=>{});
    raceTutorial.hidden=selected!=='roverConvoy';
    tutorial.hidden=!['football','decathlon','fieldMeet','orbitalBuild','districts'].includes(selected);
    settings.hidden=selected!=='duel';
    const go = action('launchCampaign', 'Launch activity', () => launch(selected, Number($('liveWeek').value),undefined,
      selected==='roverConvoy'&&$('raceTutorial').value!==''?{raceGroup:Number($('raceTutorial').value)}:selected==='duel'?{edit:+$('duelEdit').value,rule:+$('duelRule').value,limit:+$('duelLimit').value}:{}));
    controls = disclose(
      'Classroom campaign',
      field('campaignGame', 'Activity', campaigns, selected, (v) => {selected=v;raceTutorial.hidden=v!=='roverConvoy';tutorial.hidden=!['football','decathlon','fieldMeet','orbitalBuild','districts'].includes(v);settings.hidden=v!=='duel';formulaBox.hidden=v!=='duelLive';plant.hidden=v!=='operations';bug.hidden=v!=='proveLab';}),
      settings,formulaBox,tutorial,raceTutorial,plant,bug,
      note('Uses Round mission for the week. Launch between rounds. Starting another activity replaces this one.'),
      go,
    );
    controls.id = 'campaignSetup';
    control.append(controls);preview();
  }
  function build(e, host) {
    const drafts=new Map();
    const base = { step: e.id, stage: e.stage };
    const transmit = (type, payload = {}) => send({ type, ...base, ...payload });
    display = publicCampaign(includePanel(e, state.me?.id));
    const workspace = node('div', '', 'rover-stack'),
      output = status('campaignFeedback'),
      badge = status('campaignReceipt');
    stage.replaceChildren(display, workspace, badge);
    let showDemo, dispose = () => {};
    if (!host && is(e, 'demo')) {
      const done = note('Demo complete. Your next activity will appear here.');
      if (e.closed) workspace.append(done);
      const slides = $('readSlides');
      showDemo = () => {
        display.hidden = !slides.checked && !state.campaign?.spot?.startsWith('Predict');
        done.hidden = !display.hidden;
      };
      showDemo();
      slides.addEventListener('change', showDemo);
      dispose = () => slides.removeEventListener('change', showDemo);
    }
    let lastAtlas = e.atlas, positions=e.sites?.join(), city, link;
    if(e.kind==='commons'){
      city = settlementView(terrain(lastAtlas),false,e);
      link = snapshotLink(lastAtlas);
      const cityPanel=disclose('Explore the shared settlement in 3D',city.panel,link);
      cityPanel.open=!!e.sites;
      stage.insertBefore(cityPanel,workspace);
    }
    if(!host && e.kind==='makers' && e.stage && e.parts){
      const save=action('saveDesign','Save published design for Week '+e.week,()=>{
        const key='peer-'+e.week, old=player.data[key];
        if(old?.parts?.join()!==e.parts.join()){
          if(old && !confirm('Replace the saved design and your draft for this week?')) return;
          player.data[key]={parts:[...e.parts],solved:!!old?.solved};
          player.save();
        }
        save.textContent='Added to Play · Class challenges';
      });
      stage.append(save);
    }
    if(!titleOf(e.kind)||tournament(e.kind)&&!e.goal)return ()=>{};
    if(!host&&e.kind==='football'&&e.closed&&state.me?.cadet?.matchPoints!=null)workspace.append(note('My match score · '+state.me.cadet.matchPoints+' / 100'));
    const submit = action('sendCampaign', 'Submit', () => {});
    const contribute = (payload) => {
      const sent = transmit('contribute', payload);
      output.textContent = sent ? 'Waiting for confirmation…' : 'Reconnect and try again.';
      return sent;
    };
    let onUpdate = () => {},
      disable = () => {};
    if (host && !e.closed) {
      const controls = isWorld(e.kind) ? worldControls(e,workspace) : e.kind==='roverConvoy'&&!e.stage?selectCircuit(workspace):null;
      stormPanel = controls?.review;
      const advance = action(
        'sealCampaign',
        festival(e.kind)?nextFestival(e):inStudio(e.kind)?studioButton(e):e.kind==='compare'&&!e.stage?'Send explanations and open second prediction':advanceControl(e)?(e.kind==='commons'?'Settle trades and advance':'Lock event and advance'):e.kind==='spaceport'&&e.week===14?'Launch spacecraft':e.kind==='disaster'&&e.stage<2?'Advance to next shift':e.kind==='makers'&&!e.stage?'Close without publishing':e.kind==='lecture'&&e.stage<2?(e.stage?'Open the next prediction':'Reveal and experiment'):more(e)?nextLabel(e):continuing(e)?({gallery:'Open vote on approved excerpts',signal:'Swap pilot and navigator',orbit:'Next wave'})[e.kind]:
        second(e)?(e.kind==='court'?'Hear arguments and open vote':'Settle auction and start coding'):is(e, 'relay') && e.stage < 2 ? 'Pass to ' + squads[e.stage + 1] : 'Close activity and reveal',
        () => {
          if(sealing())return;
          const confirmGroup=state.cupGroup;
          const finalMatch=(e.kind==='roverConvoy'&&e.stage===2&&confirmGroup!=null)||e.kind==='football'||(['decathlon','fieldMeet','orbitalBuild','districts'].includes(e.kind)&&e.stage===2);
          if(finalMatch){
            const tutorial=tutorials[confirmGroup]?.[1];
            const rule=e.kind==='roverConvoy'?'All four crews need three entries in every heat. The mean of the four crew totals counts for this tutorial.':e.kind==='districts'
              ? 'Each heat needs at least three entries and at least half correct to connect '+cities[confirmGroup%4]+'.'
              : 'At least three entries will record the result permanently.';
            if(!tutorial || !confirm('Close Week '+e.week+(e.kind==='football'?' football':e.kind==='districts'?' city connection':e.kind==='orbitalBuild'?' station build':e.kind==='fieldMeet'?' engineering relay':' championship')+' for '+tutorial+'? '+rule+' If the tutorial is wrong, cancel, select the right tutorial and relaunch. Students will need to resubmit.'))return;
          }
          const fault = e.kind==='operations' && e.stage<2 ? Number($('nextFault').value) : undefined;
          const payload=controls?controls.payload():finalMatch?{confirmGroup}:{fault};
          if (!payload || !transmit('sealCampaign',payload)) return;
          // Only a changed stage or closed flag confirms this request. A tally
          // update can still describe the open activity while the reply travels.
          sealTimer = setTimeout(() => {
            resetSeal();
            advance.textContent = label;
            $('launchCampaign').disabled = false;
            disable(state.campaign);
            refreshPlan();
          }, 7500);
          advance.textContent = 'Waiting for the room…';
          advance.disabled = $('launchCampaign').disabled = true;
          refreshPlan();
        },
      );
      const label = advance.textContent;
      if(e.kind==='operations'&&e.stage<2){
        const names=plants[e.dispatch.plant];
        workspace.append(field('nextFault','Inject on the next shift',[[0,'Routine operation'],...names.slice(5).map((name,j)=>[j+1,name])],e.stage+1,()=>{}));
      }
      workspace.append(advance);
      if(e.kind==='mayday'&&e.stage<4)workspace.append(action('skipVoyage','Emergency extraction · end story',()=>{
       if(!sealing()&&!state.hold&&confirm('End the adventure now with an emergency extraction?'))transmit('sealCampaign',{extract:true});
      }));
      if(e.kind==='grandprix'&&!e.stage)workspace.append(note('Review courses in Lecturer desk → Live. Decline all to use the standard course.'));
      if(e.kind==='gallery'&&!e.stage)workspace.append(note('In Lecturer desk → Live, select at least two solutions before voting.'));
      disable = (latest) => {
        advance.disabled =
          sealing() || !!state.hold || (latest.kind==='grandprix'&&!latest.stage&&latest.entries>0) || (latest.kind==='makers'&&!latest.stage&&latest.entries>0) || (latest.kind==='spaceport'&&latest.week===14&&latest.modules.includes(0))|| (second(e)&&!latest.entries)||
          (is(e, 'relay') && (!latest.entries || (e.week === 14 && e.stage === 2 && latest.remaining > 0)));
      };
    }
    if (is(e, 'demo') && !e.closed) {
      const editor = area('codeAlong', host ? 'Code to publish' : 'My private copy'),
        line = note('');
      let timer,
        dirty = false,
        waiting = null,
        last = e.version;
      recorder = host ? recordingTools(() => editor.value) : null;
      const publish = () => {
        clearTimeout(timer);
        if (!dirty || waiting !== null || state.hold) return;
        if (!usableDemo(editor.value) || JSON.stringify(editor.value).length > 7200) {
          line.textContent = 'Use 1–3,200 characters and remove control characters.';
          return;
        }
        if (transmit('publishDemo', { code: editor.value, version: last })) {
          waiting = last;
          line.textContent = 'Publishing…';
          timer = setTimeout(() => {
            waiting = null;
            line.textContent = 'Check the published revision. Use Publish now to retry.';
          }, 6000);
        }
      };
      if (host) {
        editor.value = e.code;
        editor.maxLength = 3200;
        const sync = text('syncDemo', 'Publish edits as I type', 'checkbox');
        const label = node('label', 'Publish while typing · ');
        label.htmlFor = sync.id;
        label.append(sync);
        sync.onchange = () => {
          clearTimeout(timer);
          if (sync.checked) publish();
        };
        const liveTrace=theatre({editor,sync,run,stop,send:transmit,current:()=>last});
        editor.oninput = () => {
          dirty = true;
          if (waiting === null && sync.checked) {
            clearTimeout(timer);
            timer = setTimeout(publish, 950);
          }
        };
        workspace.append(
          note('Published Python goes to every student and the projector. Keep personal information out.'),
          editor,
          group(
            label,
            action('broadcastDemo', 'Publish now', () => {
              dirty = true;
              publish();
            }),
          ),
          line,
          recorder.controls,liveTrace.panel,
        );
        onUpdate = (latest) => {
          if (latest.version === last) return;
          last = latest.version;
          waiting = null;
          clearTimeout(timer);
          liveTrace.update(latest);
          recorder.add(latest.code);
          dirty = editor.value !== latest.code;
          line.textContent = 'Published revision ' + last + (dirty ? ' · newer edits in progress' : '');
          if (dirty && sync.checked) timer = setTimeout(publish, 950);
        };
        dispose = () => clearTimeout(timer);
      } else {
        editor.hidden = true;
        const preview = action('runFork', 'Run my copy', () => run(editor.value, output));
        preview.hidden = true;
        const predictions=predictDesk(e);
        onUpdate=predictions.update;
        workspace.append(predictions.target,
          note(
            'Try the demo yourself. Read the code before you run it. Your edits stay private.',
          ),
          action('forkDemo', 'Copy code to try it', () => {
            if (
              !editor.hidden &&
              editor.value !== state.campaign.code &&
              !confirm('Replace your edits with the latest revision?')
            )
              return;
            editor.value = state.campaign.code;
            editor.hidden = preview.hidden = false;
            editor.dispatchEvent(new Event('input'));
            line.textContent = 'Private copy · revision ' + state.campaign.version;
          }),
          editor,
          line,
          preview,
        );
      }
      editor.addEventListener('input', () => {
        stop();
        output.replaceChildren();
      });
      workspace.append(demoVariants(e.week,editor,host));
      if (host) workspace.append(action('runDemo', 'Run locally', () => run(editor.value, output)));
      workspace.append(output);
    }
    if (!host && is(e, 'market')) {
      const scratch = area('tradeCell', 'My Python toolbox');
      scratch.value = toolbox ?? '# Add a tool, then try it here.\n';
      toolbox = null;
      const buttons = group();
      let tools = '';
      onUpdate = (latest) => {
        const key = latest.tools.map((t) => t.n).join('/');
        if (tools === key) return;
        tools = key;
        const refreshed = publicCampaign(latest);
        display.replaceWith(refreshed);
        display = refreshed;
        buttons.replaceChildren(
          ...latest.tools.map(({ n, expr }) =>
            action('copyTool' + n, 'Add tool ' + n, () => {
              scratch.value = codeTrade(n, expr) + '\n\n' + scratch.value + '\nprint(tool_' + n + '(5))\n';
              scratch.dispatchEvent(new Event('input'));
              scratch.focus();
            }),
          ),
        );
      };
      workspace.append(
        buttons,
        scratch,
        group(
          action('testTools', 'Run my toolbox', () => run(scratch.value, output)),
          action('keepTools', 'Save Python file', () =>
            downloadFile(new File([scratch.value], 'my-tools.py', { type: 'text/plain' })),
          ),
        ),
        output,
      );
    }
    if(!host&&festival(e.kind)){
     const last=state.me?.cadet?.last;
     if(last){
       workspace.append(note('Your last entry · '+(last.points!=null?last.points+' points':last.passed?'Accepted':'Review the last challenge')));
     }
     const settled=e.closed?e.stage:e.stage-1;
     const ballot=(e.kind==='designStorm'&&settled<2)||(['sabotage','universe'].includes(e.kind)&&settled===0)||e.kind==='mayday'&&[0,3].includes(settled);
     if(settled>=0&&!ballot&&(last?.stage!==settled||!last.passed))
       workspace.append(catchUp(e.week,'Private catch-up · try one short practice case',e.kind,settled));
     if(e.closed&&state.me?.cadet?.pieces)workspace.append(note('Your team’s final key · '+state.me.cadet.pieces.key));
    }
    if(!host&&e.kind==='lifeline'&&e.stage>0&&!e.closed){
      const c=state.me?.cadet;
      if((e.stage===1?c?.initial:c?.work)!==2)workspace.append(catchUp(e.week,'Catch up on the previous stage · private practice'));
    }
    if(!host&&e.closed&&e.kind==='lifeline')workspace.append(action('openDebrief','My personalised recap',()=>openPractice('debrief',e.week)));
    if(!host&&e.closed&&e.kind==='grandprix'&&state.me?.cadet?.points!=null)workspace.append(node('strong','My qualifier · '+state.me.cadet.points+' points'));
    if(!host&&e.closed){
      const panel=box(node('strong','How did that feel?'),note('Optional. Your lecturer sees totals from three replies.'),group(...reactions.map((label,value)=>action('react'+value,label,()=>transmit('react',{value})))));
      workspace.append(panel);
      const updateTools=onUpdate;
      onUpdate=latest=>{updateTools(latest);panel.hidden=!!state.me.cadet?.reacted};
    }
    if(inClass(e.kind)&&!e.closed){
      const panel=(isAcademy(e.kind)?academyEntry:campusEntry)({e,host,me:state.me,workspace,area,output,run,stop,submit,contribute,player,openPractice,awards});
      refreshOffer=panel.refresh;
      onUpdate=latest=>{
        panel.update?.(latest,state.me?.cadet,state);
        const clock=display.querySelector('[data-escape-clock]');
        if(clock)clock.dataset.until=String(latest.deadline+(Date.now()-state.now));
      };
      dispose=panel.dispose||dispose;
    }else if (!host && !e.closed && !is(e, 'demo')) {
      const entry = box();
      if(festival(e.kind)){
        const update=enterFestival({e,me:state.me,entry,area,output,run,stop,submit,contribute,player});
        if(update)onUpdate=latest=>update(latest,state.me?.cadet);
      }else if(inStudio(e.kind)){
        const update=studioEntry({e,drafts,me:state.me,entry,area,output,run,stop,submit,contribute,transmit,workspace,player});
        if(update)onUpdate=latest=>update(latest,state.me?.cadet);
      }
      else if(odysseyGame(e.kind))matchEntry({e,me:state.me,entry,area,output,run,stop,submit,contribute,player});
      else if(controlKind(e.kind))controlEntry({e,me:state.me,entry,area,output,run,stop,submit,contribute});
      else if(isLeague(e.kind))playLeague({e,me:state.me,entry,area,output,run,stop,submit,contribute,player});
      else if(fleet(e.kind)){
        const refresh=playFleet({e,me:state.me,entry,area,output,run,stop,submit,contribute,transmit});
        onUpdate=latest=>refresh(latest,state.me);
      }
      else if(tournament(e.kind)) enter({e,id:state.me.id,entry,area,output,run,stop,submit,contribute});
      else if (is(e, 'diagnose')) {
        const choices = [-1, -1, -1];
        e.cards.forEach((q, i) =>
          entry.append(
            field(
              'prePick' + i,
              'Output ' + (i + 1),
              [[-1, 'Choose…'], ...q.options.map((s, j) => [j, s])],
              -1,
              (v) => (choices[i] = +v),
            ),
          ),
        );
        submit.onclick = () =>
          choices.includes(-1)
            ? (output.textContent = 'Choose all three predictions.')
            : contribute({ picks: choices });
      } else if (is(e, 'breakCode')) {
        const x = text('testX', 'Input x', 'number'),
          y = text('testY', 'Expected result', 'number');
        entry.append(
          group(x, y),
          action('tryCounter', 'Run this input', () => {
            if (
              x.value !== '' &&
              Number.isInteger(x.valueAsNumber) &&
              x.valueAsNumber >= 0 &&
              x.valueAsNumber <= 60
            )
              run(faulty(e).code + '\nprint(measure(' + x.valueAsNumber + '))', output);
            else output.textContent = 'Use an integer from 0 to 60.';
          }),
        );
        submit.onclick = () => {
          if (!faulty(e).ok(x.valueAsNumber, y.valueAsNumber))
            output.textContent =
              'Check the expected output and find an input where Python gives a different result.';
          else contribute({ x: x.valueAsNumber, y: y.valueAsNumber });
        };
      } else if (is(e, 'market')) {
        const expr = text('offerExpr', 'Return expression, e.g. x * 2 + 1');
        expr.maxLength = 96;
        function check() {
          try {
            return formula(expr.value);
          } catch (error) {
            output.textContent = error.message;
          }
        }
        entry.append(
          note(
            'Use x, decimal numbers, brackets and + − * / // % only. The lecturer sees your expression for moderation.',
          ),
          expr,
          action('tryExpr', 'Test at x = 5', () => {
            const f = check();
            if (f) run(codeTrade(0, f) + '\nprint(tool_0(5))', output);
          }),
        );
        submit.onclick = () => {
          const f = check();
          if (f) contribute({ expr: f });
        };
      } else {
        const relay = is(e, 'relay'),
          task = relay ? relayTask(e) : olympics(e),
          cell = area('campaignPython', 'Python for ' + titleOf(e.kind));
        if (relay) entry.append(note('Your team · ' + squads[(state.me.id - 1) % 3] + '. Help on any leg.'));
        let submitted;
        cell.value = task.starter;
        cell.oninput = () => {
          stop();
          submitted = null;
          submit.disabled = true;
          output.textContent = '';
        };
        submit.disabled = true;
        entry.append(
          cell,
          action('runCampaign', 'Run Python', async () => {
            const out = await run(task.prefix + cell.value, output);
            if (!out?.samples) {
              if (out) output.textContent = 'Return a numeric list called samples.';
              return;
            }
            const result = relay ? task.accepts(out.samples) : task.scores(out.samples);
            if (!result) {
              output.textContent = 'Revisit the limits and the sequence. Received ' + out.samples.join(', ');
              return;
            }
            submitted = out.samples;
            submit.disabled = false;
            output.textContent =
              (relay
                ? 'Ready for handoff · '
                : disciplinesOfPlay.map((name, i) => name + ' ' + result[i]).join(' / ') + ' · ') +
              submitted.join(', ');
          }),
        );
        submit.onclick = () => {
          if (submitted) contribute({ values: submitted });
        };
      }
      entry.append(submit);
      if (!is(e, 'market')) entry.append(output);
      workspace.prepend(entry);
      disable = (latest) => {
        entry.hidden = !!state.me.cadet?.sent && !(['gallery','grandprix'].includes(e.kind)&&!e.stage);
        if (is(latest, 'market')) submit.disabled = !!latest.full;
        if (state.me.cadet?.contributed && output.textContent === 'Waiting for confirmation…')
          output.textContent = '';
      };
    }
    if(e.closed&&e.kind==='relayRescue'&&e.starts?.length===3)workspace.append(stationLab(e,area,run,stop));
    // Restore local edits for this room and stage only. Never execute or publish a recovered draft.
    const edit=workspace.querySelector('#codeAlong,#tradeCell,#campaignPython,#slideCode');
    if(edit&&e.kind!=='spaceport'){
      const storage='engg1001:lab-draft';
      const tag=[state.expires,e.id,e.stage,state.me?.id||0,edit.id].join('/');
      try{
        const saved=JSON.parse(sessionStorage.getItem(storage));
        if(saved?.tag===tag&&typeof saved.code==='string'&&saved.code.length<=edit.maxLength){
          if(e.kind==='rescue'&&/^(?:[0-9]|1[0-3])$/.test(saved.system)){
            $('repairSystem').value=saved.system;
            $('repairSystem').dispatchEvent(new Event('change'));
          }
          if(e.kind==='lifeline'&&$('myLane')&&/^[012]$/.test(saved.lane)){
            for(const i of [0,1,2]){
              const code=saved.levels?.[i];
              if(typeof code==='string'&&code.length<=edit.maxLength)drafts.set(i,code);
            }
            edit.value=drafts.get(+$('myLane').value)??edit.value;
            $('myLane').value=saved.lane;
            $('myLane').dispatchEvent(new Event('change'));
          }
          edit.value=saved.code;
          if(edit.id==='codeAlong'&&!host){
            edit.hidden=false;
            workspace.querySelector('#runFork').hidden=false;
          }
          workspace.append(note('Recovered your last edit in this tab. Review it before running or publishing.'));
        }
      }catch{/* memory only */}
      edit.addEventListener('input',()=>{
        try{
          const lane=$('myLane')?.value;
          if(e.kind==='lifeline'&&lane!=null)drafts.set(+lane,edit.value);
          const levels=drafts.size?[0,1,2].map(i=>drafts.get(i)):undefined;
          sessionStorage.setItem(storage,JSON.stringify({tag,code:edit.value,lane,levels,system:$('repairSystem')?.value}));
        }catch{/* memory only */}
      });
    }
    let lastEntries=e.entries,lastMask=e.mask,lastModules=e.modules?.join();
    cleanup = dispose;
    return (latest) => {
      if(city && (latest.atlas!==lastAtlas||latest.sites?.join()!==positions)){positions=latest.sites?.join();lastAtlas=latest.atlas;city.update(terrain(lastAtlas),latest);link.href=snapshotLink(lastAtlas).href}
      if((['blocks','rescue','signal','disaster','commons'].includes(e.kind)&&lastEntries!==latest.entries)||lastMask!==latest.mask||lastModules!==latest.modules?.join()){
        lastModules=latest.modules?.join();
        lastMask=latest.mask;
        lastEntries=latest.entries;
        const next=publicCampaign(latest);
        const stations = display.querySelector('details');
        const focused = stations?.contains(document.activeElement);
        if (stations) next.querySelector('details').open = stations.open;
        display.replaceWith(next);
        display=next;
        if (focused) display.querySelector('summary')?.focus({preventScroll:true});
      }
      if(festival(latest.kind))milestone(display,latest,state.quiet,state.hold);
      const infoLine = display.querySelector('[data-info]');
      const label = info(latest);
      if (infoLine.textContent !== label) infoLine.textContent = label;
      const block = display.querySelector('[data-demo]');
      showDemo?.();
      const spotlight=display.querySelector('[data-spot]');
      if(spotlight&&spotlight.textContent!==(latest.spot||'')){spotlight.textContent=latest.spot||'';spotlight.hidden=!latest.spot}
      if (block && block.textContent !== latest.code) {
        block.textContent = latest.code;
        display.querySelector('[data-walk]')?.remove();
        const demo = walkDemo(latest);
        if (demo) block.after(demo);
      }
      if (host && is(e, 'market') && display.querySelectorAll('pre').length !== latest.tools.length) {
        const next = publicCampaign(latest);
        display.replaceWith(next);
        display = next;
      }
      disable(latest);
      onUpdate(latest);
      const lectureVote = e.stage === 2 ? state.me?.cadet?.after : state.me?.cadet?.before;
      const message = e.kind === 'lecture'
        ? (e.stage === 1 || e.closed) && lectureVote ? '✓ Your vote · ' + 'ABC'[lectureVote - 1] : ''
        : ['gallery','grandprix'].includes(e.kind)&&!e.stage?'':state.me?.cadet?.sent
        ? 'Contribution recorded.'
        : is(latest, 'market') && !latest.closed
        ? latest.full ||
          (state.me?.cadet?.contributed ? 'Offer declined. Revise the expression to try again.' : '')
        : '';
      const labelText=[message,receipt(state.me?.cadet)].filter(Boolean).join(' · ');
      if(badge.textContent!==labelText)badge.textContent=labelText;
    };
  }
  function update(s) {
    state = s;
    if (s.host && !controls) configure();
    if (controls) controls.hidden = !!s.hold || !['lobby', 'results'].includes(s.phase);
    const e = s.campaign;
    holdRuns(!s.host && e && !e.closed && ['blackout','later'].includes(e.kind));
    if(!s.host&&e&&(inOrbital(e.kind)||e.kind==='commons'))rememberColony(player,e);
    if(!s.host&&e&&inClass(e.kind))recordCampus(player,e,s.me.cadet,s.expires);
    if(!s.host&&e?.kind==='lifeline')recordRescue(e,s.me.cadet,s.expires,player,awards);
    if(!s.host&&e&&isLeague(e.kind))recordLeague(player,e,s.me.cadet);
    const key = e ? [e.id, e.stage, e.closed,!!e.goal].join('/') : '';
    if (signature !== key) {
      resetSeal();
      if (s.host) $('launchCampaign').disabled = false;
      preserve(e);
      previous = e;
      refreshOffer=null;
      cleanup?.();
      cleanup = null;
      stop();
      stage.replaceChildren();
      signature = key;
      stormPanel = null;
      card = e ? build(e, s.host) : null;
    }
    stage.hidden = !e || !!s.hold;
    if (e) card(e);
    const priv = s.campaignDesk;
    if (!s.host || !priv || !$('desk').open || s.hold) return hideDesk();
    const next = key + JSON.stringify(priv);
    if (next === privateSig) return;
    privateSig = next;
    const active = desk.contains(document.activeElement) ? document.activeElement.id : null;
    desk.replaceChildren();
    if(priv.circuits&&stormPanel)desk.append(stormPanel(priv.circuits));
    if (priv.shortlist && stormPanel) desk.append(stormPanel(priv.shortlist));
    if(e&&inStudio(e.kind))privateStudio(e,priv,desk,send);
    if(priv.tutorial!=null)desk.append(node('strong',(e?.kind==='roverConvoy'?'Rover league · ':e?.kind==='districts'?'City connection · ':e?.kind==='orbitalBuild'?'Station module · ':'Cup entry · ')+tutorials[priv.tutorial][1]));
    if(priv.turnout)desk.append(note('Optional comparison · '+priv.turnout[0]+' started'+(e.stage?' · '+priv.turnout[1]+' completed':'')));
    if(priv.trial)desk.append(compareDesk(priv.trial));
    else if(e?.kind==='compare'&&e.closed)desk.append(note('Matched comparison withheld. Each explanation needs five complete pairs.'));
    const branch=proposal(e,priv,launch);
    if(branch)desk.append(branch);
    if(priv.designs&&e)designDesk(desk,e,priv.designs,send);
    if(priv.radar&&e)radar(desk,e,priv.radar,launch);
    if(priv.branch)desk.append(note('Branch result · '+priv.branch[1]+' / '+priv.branch[0]+' correct.'));
    if(priv.matched)desk.append(transferBoard(priv.matched));
    if(priv.trend)desk.append(trendBoard(priv.trend));
    if(priv.reactions)desk.append(node('strong','Instant feedback'),note(priv.reactions.map((n,i)=>reactions[i]+' '+n).join(' · ')));
    if(e)reviewGallery(desk,e,priv,send);
    if (priv.waiting?.length)
      desk.append(disclose(priv.waiting.length + ' still to contribute · private', note(priv.waiting.join(', '))));
    if (priv.rates)
      desk.append(
        node('strong', 'Diagnostic · correct by question'),
        note(priv.rates.map((n, i) => 'Q' + (i + 1) + ' · ' + n + '%').join(' / ')),
        note(priv.advice),
      );
    if (!e.closed && priv.pending?.length) {
      desk.append(node('strong', 'Review functions · private'));
      for (const { n, expr } of priv.pending) {
        const moderate = (accept) => send({ type: 'moderateTool', step: e.id, stage: e.stage, n, accept });
        desk.append(
          box(
            codeBlock(codeTrade(n, expr)),
            group(
              action('approveTool' + n, 'Share tool ' + n, () => moderate(true)),
              action('rejectTool' + n, 'Decline tool ' + n, () => moderate(false)),
            ),
          ),
        );
      }
    }
    if (active) ($(active) || desk.querySelector('button'))?.focus({ preventScroll: true });
  }
  return { refreshOffer:()=>refreshOffer?.(), launch, update, clear, hideDesk, stop, sealing };
}
