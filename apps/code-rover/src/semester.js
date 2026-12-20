import {validHeats,mergeHeats,rankings,cityBrief} from './city-season.js';
import {lecturePlan, lectureDurations} from './lecture-run.js';
import { promptsForWeek } from './lesson-guide.js';
import {teachWorkspace} from './teach.js';
import {teachingExample} from './tutorial.js';
import {connectedPlan,pilotBrief} from './connected-session.js';
import {presentation} from './flight-director.js';
import {validSites} from './mission-control.js';
import {validGrid,joinGrid} from './systems-lab.js';
import {teachingLibrary,approaches} from './faculty.js';
import {teachingReview} from './teaching-review.js';
import {classMaterials} from './lesson-pack.js';
import {validForecast} from './prediction.js';
import {forecastReview} from './prediction-panel.js';
import {weekSignals,recovery} from './adaptive-desk.js';
import {mergeSeason,validSeason,validLeague,census,cycleLine,supplyRule} from './outpost-season.js';
import {portfolio,validPortfolio,tournamentTools,semesterComparison} from './orbit-reports.js';
import {findings,evidencePanel,emergencyKit} from './teaching-desk.js';
import {pair,dragStep,forkEditor,validForks,teachingGuide} from './lesson-flow.js';
import {chronology,timeline,lecturerReport,cupPanel} from './director.js';
import {trialLines} from './odyssey-live.js';
import { validCup,validFixtures,validTrials,combineFixtures,resultsFor } from './odyssey-live.js';
import {snapshotLink} from './settlement-view.js';
import {kits,matchedReview} from './teaching-kit.js';
import {cityModel} from './connected-stage.js';
import {validAtlas,atlasFor} from './mission-control.js';
import {conceptPanel,tutorPractice,dressRehearsal} from './academy-teaching.js';
import {combineModules,validModules} from './academy-data.js';
import {validShields,shields} from './class-challenges.js';
import {stormBoard,transferBoard} from './challenge-ui.js';
import {rehearsal,recoveryPanel,validComparison} from './teaching-lab.js';
import {validTable,combineTables} from './league.js';
import {seasonBoard,trendBoard} from './league-ui.js';
import { previousEdits } from './upgrade.js';
import {sessionLauncher} from './session-tools.js';
import { weeklyLaunch, reflection } from './campus-lecture.js';
import {pulseLabels} from './fleet.js';
import {route,minutes,worldRoute} from './autopilot.js';
import {campaigns,relayStations} from './campaign.js';
import {classStudio} from './studio.js';
import {explain} from './recall.js';
import {operations} from './voyage-data.js';
import {retention,priorDecisions,courseReport,teachingLinks} from './recap.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { $, node, group, note, field, action, disclose, status, box, codeBlock } from './study-tools.js';
import { missions } from './missions.js';
import { modes, fields } from './orbit-data.js';
import { games, standings } from '../live/colony.js';

const legacyTerm='engg1001:semester:1';
const oldTerm='engg1001:semester:2';
const rescueTerm='engg1001:semester:3';
const frontierTerm='engg1001:semester:4';
const campusTerm='engg1001:semester:5';
const previousTerm='engg1001:semester:6';
const eleventhTerm='engg1001:semester:11';
const tenthTerm='engg1001:semester:10';
const ninthTerm='engg1001:semester:9';
const odysseyTerm='engg1001:semester:8';
const academyTerm='engg1001:semester:7';
import { semesterKey as key, previousSemester } from './save-keys.js';
import {trendPanel} from './teaching-trends.js';
import {rounds} from './constellation.js';
import {stageExercise} from './crew-practice.js';
import {traceCard} from './study-bank.js';
import {validPages,starterPage,editableStep,pilotPresentation} from './deck.js';
import {pageEditor,storyboard,incomplete} from './deck-editor.js';
import {trophyBook, tournamentPanel} from './trophy.js';
import {semesterBoard,semesterEvidence,classHeat} from './semester-board.js';
import {settlement,validWorks,bonus} from './world.js';
import {allGames} from './constellation.js';
import {garages} from './festival.js';
import {championship,validStandings} from './interactive.js';
const campus7Term='engg1001:semester:15';
const lecturesTerm='engg1001:semester:16';
const cooperativeTerm='engg1001:semester:14';
const constellationTerm='engg1001:semester:13';
const twelfthTerm='engg1001:semester:12';
const adaptiveTerm='engg1001:semester:22';
const connectedTerm='engg1001:semester:21';
const livingTerm='engg1001:semester:20';
const controlTerm='engg1001:semester:19';
const missionTerm = 'engg1001:semester:18';
const orbitTerm = 'engg1001:semester:17';
const sourceStamp = key + ':previous';
const topics = missions.map((m) => [m.week, 'Week ' + m.week + ' · ' + m.topic]);
export const choices = [
  ['intro', 'Objective'],
  ['brief','Presentation slide'],['opinion','Live class poll'],
  ['example', 'Trace together'],
  ['check', 'First check'],
  ['explain', 'Worked example'],
  ['retry', 'Second check'],
  ['vote', 'Coding rally'],
  ...modes.filter(([id]) => games.includes(id)),
  ...operations,
  ...campaigns,
  ['paper','Handwritten challenge'],
  ['exit', 'Exit ticket'],
  ['fork','Lecturer choice · reteach or extend'],
];
const empty = () => ({ schema: 1, records: {}, plans: {}, goal: 5 });
const valid = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
const scheduled = (value) =>
  typeof value === 'string' &&
  (!value || (/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value) && Number.isFinite(Date.parse(value))));
const check = (ok) => {
  if (!ok) throw new Error('Choose a valid lecturer semester backup.');
};
export function readTerm(text) {
  check(text.length <= 1000000);
  const input = JSON.parse(text);
  check((input?.schema === 1 || input?.schema === 14 || input?.schema === 15 || input?.schema === 16 || input?.schema === 17 || input?.schema === 18 || input?.schema === 19 || input?.schema === 20 || input?.schema === 21 || input?.schema === 22 || input?.schema === 23 || input?.schema === 24) && valid(input.goal, 1, 1200) && input.plans && input.records);
  const data = empty();
  data.goal = input.goal;
  if(input.coop!==undefined){check(validPortfolio(input.coop));data.coop=portfolio([input.coop]);}
  if(input.champs!==undefined){check(validCup(input.champs));data.champs=input.champs;}
  if(input.imported!==undefined){check(validCup(input.imported));data.imported=input.imported;}
  check(Object.keys(input.records).length <= 500);
  for (const [id, { habitat,rally,forecasts,closedChecks,heats,works,method,grid, stars, meet, stationBits, raceTable,championship,horizon,signals,sites,sequence,labReport,fixtures,trials,atlas,branches,modules, units, lessons, cups, decisions, insights,covered,relays,surveys,pulses,league,trends,shields,applications }] of Object.entries(input.records)) {
    check(
      /^\d{13}$/.test(id) && Array.isArray(units) && units.length === 14 && units.every((v) => valid(v, 0, 1200)),
    );
    check(Array.isArray(lessons) && lessons.length <= 28);
    if (cups !== undefined) check(Array.isArray(cups) && cups.length === 28 && cups.every((n) => valid(n, 0, 15)));
    if(decisions!==undefined)check(Array.isArray(decisions)&&decisions.length===14&&decisions.every(n=>valid(n,0,2)));
    if(insights!==undefined)check(Array.isArray(insights)&&insights.length<=42);
    if(covered!==undefined)check(Array.isArray(covered)&&covered.length<=14&&covered.every(w=>valid(w,1,14)));
    if(relays!==undefined)check(valid(relays,0,16383));
    if(surveys!==undefined)check(Array.isArray(surveys)&&surveys.length<=42&&surveys.every(row=>Array.isArray(row)&&row.length===5&&valid(row[0],1,14)&&valid(row[1],3,1200)&&row.slice(2).every(n=>valid(n,0,row[1]))));
    if(pulses!==undefined)check(Array.isArray(pulses)&&pulses.length<=42&&pulses.every(row=>Array.isArray(row)&&row.length===5&&valid(row[0],1,14)&&valid(row[1],3,1200)&&row.slice(2).every(n=>valid(n,row[1],5*row[1]))));
    if(league!==undefined)check(validTable(league));
    if(sequence!==undefined)check(typeof sequence==='string'&&/^[SIVB]{0,154}$/.test(sequence));
    if(stationBits!==undefined)check(valid(stationBits,0,63));
    if(grid!==undefined)check(validGrid(grid));
    if(stars!==undefined)check(valid(stars,0,16383));
    if(meet!==undefined)check(Array.isArray(meet)&&meet.length<=48&&meet.every(r=>Array.isArray(r)&&r.length===5&&valid(r[0],1,14)&&valid(r[1],0,23)&&r.slice(2).every(v=>valid(v,0,100))));
    if(raceTable!==undefined)check(validStandings(raceTable));
    if(championship!==undefined)check(validFixtures(championship));
    if(fixtures!==undefined)check(validFixtures(fixtures));
    if(trials!==undefined)check(validTrials(trials));
    if(horizon!==undefined)check(typeof horizon==='string' && /^[0-4]{14}$/.test(horizon));
    if(forecasts!==undefined)check(validForecast(forecasts));
    if(closedChecks!==undefined)check(Array.isArray(closedChecks)&&closedChecks.length<=42&&closedChecks.every(r=>Array.isArray(r)&&r.length===4&&valid(r[0],1,14)&&valid(r[1],0,2)&&valid(r[2],3,1200)&&valid(r[3],0,r[2])));
    if(habitat!==undefined)check(validSeason(habitat));
    if(rally!==undefined)check(validLeague(rally));
    if(heats!==undefined)check(validHeats(heats));
    if(works!==undefined)check(validWorks(works));
    if(signals!==undefined)check(Array.isArray(signals)&&signals.length<=42&&signals.every(row=>Array.isArray(row)&&row.length===5&&valid(row[0],1,14)&&valid(row[1],0,allGames.length-1)&&valid(row[2],0,2)&&valid(row[3],3,1200)&&valid(row[4],0,row[3])));
    if(sites!==undefined)check(validSites(sites));
    if(atlas!==undefined)check(validAtlas(atlas));
    if(branches!==undefined)check(Array.isArray(branches)&&branches.length<=42&&branches.every(row=>Array.isArray(row)&&row.length===4&&valid(row[0],1,14)&&valid(row[1],0,2)&&valid(row[2],3,1200)&&valid(row[3],0,row[2])));
    if(modules!==undefined)check(validModules(modules));
    if(shields!==undefined)check(validShields(shields));
    if(applications!==undefined)check(Array.isArray(applications)&&applications.length<=42&&applications.every(validComparison));
    if(trends!==undefined)check(Array.isArray(trends)&&trends.length<=42&&trends.every(row=>Array.isArray(row)&&row.length===5&&valid(row[0],1,14)&&valid(row[1],3,1200)&&row.slice(2).every((v,i)=>valid(v,i===2?-1:0,row[1]))));
    if(labReport!==undefined) check(Array.isArray(labReport)&&labReport.length<=30&&labReport.every(row=>Array.isArray(row)&&row.length===5&&valid(row[0],1,14)&&valid(row[1],0,4)&&valid(row[2],0,row[1]===4?4:2)&&valid(row[3],3,1200)&&valid(row[4],0,row[3])));
    if(method!==undefined)check(valid(method,0,approaches.length-1));
    data.records[id] = {
      ...(forecasts?.length?{forecasts}:{}),
      ...(closedChecks?.length?{closedChecks}:{}),
      ...(habitat?{habitat}:{}),
      ...(rally?.length?{rally}:{}),
      ...(heats?.length?{heats}:{}),
      ...(works?{works}:{}),
      ...(method?{method}:{}),
      ...(grid?{grid:grid.slice()}:{}),...(stars?{stars}:{}),...(meet?{meet}:{}),...(stationBits?{stationBits}:{}),
      ...(raceTable?{raceTable}:{}), ...(horizon?{horizon}:{}),
      ...(signals?{signals}:{}),...(championship?{championship}:{}),
      ...(sites?{sites:[...sites]}:{}),
      ...(labReport?{labReport}:{}),
      ...(sequence?{sequence}:{}),...(fixtures?{fixtures}:{}),...(trials?{trials}:{}),
      ...(atlas?{atlas}:{}),...(branches?{branches}:{}),...(modules?{modules}:{}),
      ...(shields?{shields}:{}),...(applications?{applications}:{}),
      ...(league?{league}:{}),...(trends?{trends}:{}),
      ...(pulses?{pulses}:{}),
      ...(relays?{relays}:{}),...(surveys?{surveys}:{}),
      ...(covered?{covered}:{}),
      ...(decisions?{decisions}:{}),
      ...(insights?{insights:insights.map(({week,level,votes,correct,day})=>{
        check(valid(week,1,14)&&valid(level,0,2)&&valid(votes,3,1200)&&valid(correct,0,votes)&&valid(day,1,100000));
        return {week,level,votes,correct,day};
      })}:{}),
      units,
      ...(cups ? { cups } : {}),
      lessons: lessons.map(({ week, votes, correct }) => {
        check(valid(week, 1, 14) && valid(votes, 3, 1200) && valid(correct, 0, votes));
        return { week, votes, correct };
      }),
    };
  }
  resultsFor(data);trophyBook(data);
  for (const [week, plan] of Object.entries(input.plans)) {
    check(/^(?:[1-9]|1[0-4])$/.test(week) && Array.isArray(plan.steps) && valid(plan.steps.length, 1, 24));
    check(plan.steps.every((id) => choices.some((c) => c[0] === id)) && valid(plan.discipline, 0, 5));
    check(scheduled(plan.when));
    check(plan.forks===undefined?!plan.steps.includes('fork'):validForks(plan.steps,plan.forks));
    check(plan.pages===undefined||validPages(plan.steps,plan.pages));
    data.plans[week] = { ...(plan.pages?{pages:plan.pages}:{}),steps: plan.steps, when: plan.when, discipline: plan.discipline, ...(plan.forks?{forks:plan.forks}:{}) };
  }
  return data;
}
export const relaysCompleted=data=>Object.values(data.records).reduce((mask,r)=>mask|(r.relays||0),0);
export function obstacles(data){
  return topics.map(([w,label])=>{
    const sets=Object.values(data.records).map(r=>(r.surveys||[]).filter(a=>a[0]===w)).filter(a=>a.length);
    const low=sets.filter(rows=>rows.some(([,n,...counts])=>Math.min(...counts)<.7*n)).length;
    return {w,label,low,sessions:sets.length};
  }).filter(r=>r.sessions).sort((a,b)=>b.low-a.low);
}
export function pennants(data, skip) {
  const out = Array(28).fill(0);
  for (const [key, rec] of Object.entries(data.records)) {
    if (key !== String(skip))
      rec.cups?.forEach((mask, i) => {
        out[i] |= mask;
      });
  }
  return out;
}
// Keep the strongest rescue per chapter across all rooms.
export function universeHistory(records,skip){
 const road=Array(14).fill('0');
 for(const id of Object.keys(records).sort()){
   if(id===String(skip))continue;
   [...(records[id].horizon||'')].forEach((v,i)=>{if(+v>+road[i])road[i]=v});
 }
 return road.join('');
}
export function totals(data, skip) {
  const list = missions.map(({ week }) => ({ week, units: 0, correct: 0, votes: 0 }));
  for (const [key, rec] of Object.entries(data.records)) {
    if (key === String(skip)) continue;
    rec.units.forEach((n, i) => {
      list[i].units += n;
    });
    for (const { week, votes, correct } of rec.lessons) {
      list[week - 1].votes += votes;
      list[week - 1].correct += correct;
    }
  }
  return list;
}
export function semester(start, current, active) {
  let data = empty(),
    available = true,
    planWeek = 1,
    ready = false;
  const savedWorks = id => settlement({...data.records,combined:data.coop||{}},id);
  const habitat = id => mergeSeason(data.coop?.habitat,...Object.entries(data.records).filter(([k])=>k!==String(id)).map(([,r])=>r.habitat));
  const races = id => mergeHeats(data.coop?.heats,...Object.entries(data.records).filter(([k])=>k!==String(id)).map(([,r])=>r.heats));
  const circuits=()=>Object.values(data.records).reduce((carry,r)=>joinGrid(carry,r.grid),joinGrid(data.coop?.grid));
  const savedMap = id => atlasFor({...data.records,...(data.coop?{combined:data.coop}:{})},id);
  const feedback = status('plannerNote');
  const summary = node('div', '', 'rover-stack');
  const editor = node('div', '', 'rover-stack');
  const templates = disclose('Lecture authoring · templates and teaching tools');
  templates.id = 'teachTemplates';
  const library = node('div', '', 'rover-stack');
  templates.append(library);
  let workspace, designer;
  const memoryOnly = 'Working in memory. Export before leaving. The saved file could not be opened.';
  let stamp;
  function readStored() {
    const stored = localStorage.getItem(key);
    const prior = localStorage.getItem(previousSemester) ?? localStorage.getItem(adaptiveTerm) ?? localStorage.getItem(connectedTerm) ?? localStorage.getItem(livingTerm) ?? localStorage.getItem(controlTerm) ?? localStorage.getItem(missionTerm) ?? localStorage.getItem(orbitTerm) ?? localStorage.getItem(lecturesTerm) ?? localStorage.getItem(campus7Term) ?? localStorage.getItem(cooperativeTerm) ?? localStorage.getItem(constellationTerm) ?? localStorage.getItem(twelfthTerm) ?? localStorage.getItem(eleventhTerm) ?? localStorage.getItem(tenthTerm) ?? localStorage.getItem(ninthTerm) ?? localStorage.getItem(odysseyTerm) ?? localStorage.getItem(academyTerm) ?? localStorage.getItem(previousTerm) ?? localStorage.getItem(campusTerm) ?? localStorage.getItem(frontierTerm) ?? localStorage.getItem(rescueTerm) ?? localStorage.getItem(oldTerm) ?? localStorage.getItem(legacyTerm);
    const current = stored === null ? empty() : readTerm(stored);
    stamp = undefined;
    try {
      const before = prior === null ? empty() : readTerm(prior);
      const delta = previousEdits(before, current, localStorage.getItem(sourceStamp));
      if (stored === null || !Object.keys(delta.edits).length) {
        stamp = delta.stamp;
        return stored === null ? before : current;
      }
      const next = { ...current, records:{...current.records}, plans:{...current.plans, ...delta.edits.plans} };
      if (delta.edits.goal !== undefined) next.goal = delta.edits.goal;
      // The delta can contain just one field of a tutorial portfolio.
      // Merge the validated previous book only when it actually changed.
      if (delta.edits.coop) next.coop = portfolio([current.coop, before.coop]);
      for (const name of ['champs','imported']) {
        if (delta.edits[name]) next[name] = combineFixtures(current[name] || {}, delta.edits[name]);
      }
      for (const [id, row] of Object.entries(delta.edits.records || {})) {
        next.records[id] = { ...current.records[id], ...row };
      }
      // Only mark the previous changes consumed once the combined file is valid.
      const checked = readTerm(JSON.stringify(next));
      stamp = delta.stamp;
      return checked;
    } catch (error) {
      if (stored === null) throw error;
      feedback.textContent = 'Could not combine the earlier semester with this one. Both copies remain on this device.';
    }
    return current;
  }
  try {
    data = readStored();
  } catch {
    available = false;
    feedback.textContent = memoryOnly;
  }
  function save(change) {
    if (!available) {
      feedback.textContent = memoryOnly;
      return;
    }
    try {
      // A stale tab can only modify its own plan, setting or active session.
      if (change) {
        const next = readStored();
        if(change.fill)for(let w=1;w<=14;w++)next.plans[w]??={steps:worldRoute(w),discipline:0,when:''};
        if (change.swap) {
          for(const [w,plan] of Object.entries(change.swap)){
            if(JSON.stringify(data.plans[w])!==JSON.stringify(next.plans[w])){
              feedback.textContent='This plan changed in another tab. Refresh before swapping.';
              return;
            }
            next.plans[w]=plan;
          }
          Object.assign(next,readTerm(JSON.stringify(next)));
        }
        if (change.week) next.plans[change.week] = data.plans[change.week];
        if (change.goal) next.goal = data.goal;
        if (change.id) {
          const method=next.records[change.id]?.method;
          const roomRecord={...data.records[change.id]};
          if(method)roomRecord.method=method;
          else delete roomRecord.method;
          next.records[change.id] = roomRecord;
        }
        if(change.label && next.records[change.label]){
          if(change.method) next.records[change.label].method=change.method;
          else delete next.records[change.label].method;
        }
        if(change.coop)next.coop=portfolio([next.coop,change.coop]);
        if(change.champs)next.champs=combineFixtures(next.champs||{},change.champs);
        if(change.imported)next.imported=combineFixtures(next.imported||{},change.imported);
        resultsFor(next);trophyBook(next);
        data = next;
      }
      const serialized = JSON.stringify(data);
      check(new Blob([serialized]).size < 1000000);
      localStorage.setItem(key, serialized);
      if(!change){localStorage.removeItem(sourceStamp);localStorage.removeItem(previousSemester);localStorage.removeItem(previousSemester+':previous');localStorage.removeItem(adaptiveTerm);localStorage.removeItem(adaptiveTerm+':previous');localStorage.removeItem(connectedTerm);localStorage.removeItem(connectedTerm+':previous');localStorage.removeItem(livingTerm);localStorage.removeItem(livingTerm+':previous');localStorage.removeItem(controlTerm);localStorage.removeItem(controlTerm+':previous');localStorage.removeItem(missionTerm);localStorage.removeItem(missionTerm+':previous');localStorage.removeItem(orbitTerm);localStorage.removeItem(orbitTerm+':previous');localStorage.removeItem(lecturesTerm);localStorage.removeItem(lecturesTerm+':previous');localStorage.removeItem(campus7Term);localStorage.removeItem(campus7Term+':previous');localStorage.removeItem(cooperativeTerm);localStorage.removeItem(cooperativeTerm+':previous');localStorage.removeItem(constellationTerm);localStorage.removeItem(constellationTerm+':previous');localStorage.removeItem(twelfthTerm);localStorage.removeItem(twelfthTerm+':previous');localStorage.removeItem(eleventhTerm);localStorage.removeItem(eleventhTerm+':previous');localStorage.removeItem(tenthTerm);localStorage.removeItem(tenthTerm+':previous');localStorage.removeItem(ninthTerm);localStorage.removeItem(ninthTerm+':previous');localStorage.removeItem(odysseyTerm);localStorage.removeItem(odysseyTerm+':previous');localStorage.removeItem(academyTerm);localStorage.removeItem(academyTerm+':previous');localStorage.removeItem(campusTerm);localStorage.removeItem(campusTerm+':previous');localStorage.removeItem(previousTerm);localStorage.removeItem(previousTerm+':previous');localStorage.removeItem(frontierTerm);localStorage.removeItem(frontierTerm+':previous');localStorage.removeItem(rescueTerm);localStorage.removeItem(rescueTerm+':previous');localStorage.removeItem(oldTerm);localStorage.removeItem(legacyTerm);}
      else if (stamp !== undefined) localStorage.setItem(sourceStamp, stamp);
    } catch {
      available = false;
      feedback.textContent = 'Unable to save on this device. Export a semester backup.';
    }
  }
  window.addEventListener('storage', (event) => {
    if (event.key !== key || !available) return;
    try {
      const next = readStored();
      const changed = JSON.stringify(next.plans[planWeek]) !== JSON.stringify(data.plans[planWeek]);
      data = next;
      if (!ready) return;
      if (changed) configure(planWeek);
      else {
        $('classTarget').value = data.goal;
        designer.refresh();
      }
      report();
    } catch {
      available = false;
      feedback.textContent = memoryOnly;
    }
  });
  function plan(w) {
    const src = data.plans[w] || { steps: route(w), when: '', discipline: 0 };
    return { week:w,...structuredClone(src) };
  }
  // Keep the original activity route available for "Load weekly plan" in a manual room.
  function draft(w) {
    return data.plans[w] ? plan(w) : lecturePlan(w);
  }
  function nearest() {
    const now = Date.now();
    const dates = Object.keys(data.plans).filter(
      (w) => data.plans[w].when && Date.parse(data.plans[w].when) >= now - 3 * 3600000,
    );
    dates.sort(
      (a, b) => Math.abs(Date.parse(data.plans[a].when) - now) - Math.abs(Date.parse(data.plans[b].when) - now),
    );
    return draft(Number(dates[0]) || planWeek);
  }
  function updateSchedule() {
    $('startScheduled').textContent = 'Start planned lecture · Week ' + nearest().week;
  }
  const league=skip=>combineTables(...Object.entries(data.records).filter(([id])=>id!==String(skip)).map(([,r])=>r.league));
  const shieldHistory=skip=>shields(...Object.entries(data.records).filter(([id])=>id!==String(skip)).map(([,r])=>r.shields));
  function report() {
    workspace?.refreshResults();
    const rows = totals(data);
    const count = Object.keys(data.records).length;
    summary.replaceChildren(node('strong', count + ' sessions · aggregate class progress'));
    const download=action('reviewCourse','Download lecture-by-lecture report',()=>downloadFile(new File([lecturerReport(data)],'ENGG1001-review.txt',{type:'text/plain'})));
    const input=node('input');
    input.type='file';input.accept='.json';input.id='importCup';input.dataset.neurodeskInput='metadata';
    input.setAttribute('aria-label','Merge tutorial results');
    input.onchange=async()=>{
      const f=input.files[0];input.value='';
      if(!f)return;
      try{
        if(active())throw Error('Finish class before merging cup results.');
        if(f.size>1000000)throw Error('Choose a file under 1 MB.');
        const value=JSON.parse(await f.text());
        check(value?.format==='ENGG1001-friendly-cup-1'&&validCup(value.rooms));
        const updated=combineFixtures(resultsFor(data),value.rooms);
        const imported=combineFixtures(data.imported||{},value.rooms);
        check(new Blob([JSON.stringify({...data,imported})]).size<=1000000);
        if(!active()&&window.confirm('Merge these friendly results? The combined cup will have '+Object.keys(updated).length+' rooms. Duplicate rounds count once.')){
          save({imported:value.rooms});report();
          if(available)feedback.textContent='Cup results merged.';
        }
      }catch{feedback.textContent='Could not merge. End any active class and choose a valid cup file under 1 MB with consistent room results.'}
    };
    const latest=Object.keys(data.records).sort().at(-1);
    summary.append(forecastReview(data.records),semesterEvidence(data,findings));
    if(latest)summary.append(classMaterials(weekSignals([data.records[latest]],findings),recovery,'saved'),classHeat(findings(data.records[latest]),data.records[latest].covered?.at(-1)||1,'last'));
    const heats=races(),grid=circuits();
    summary.append(disclose('Autonomous rover championship · '+heats.filter(r=>r[0]!==14).length+' qualifying weeks',
      note('Weeks 1–13 · best three weekly crew totals divided by three, with skipped weeks scoring zero. Week 14 adds twice the best final result. Ties share the place. Crews are assigned by seat each class.'),
      node('strong',heats.some(r=>r[0]===14)?'Season results':'Awaiting the Week 14 final'),
      ...rankings(heats).map(r=>note(garages[r.club]+' · '+r.qualifying+' qualifying + 2 × '+r.finish+' final = '+r.points+' / 900')),
      ...heats.map(([w,...v])=>note('W'+w+' · '+v.map((n,j)=>garages[j]+' '+n).join(' · ')))));
    const residents=census(habitat());
    summary.append(disclose('Mars population · '+residents.residents+' residents · '+residents.food+' rations',
      note('Best fully staffed week across combined tutorial files. Missing weeks consume nothing.'),
      ...residents.weeks.map(r=>note(cycleLine(r))),note(supplyRule)));
    const colony=savedWorks();
    summary.append(disclose('Mars civilisation · '+bonus(colony)+' / 42 upgrades',note('Best successful shifts by teaching week'),codeBlock([...colony].map((v,i)=>'W'+(i+1)+' · '+v).join('   '))));
    summary.append(tournamentTools(data,coop=>{save({coop});report();},active),semesterComparison(data,findings,retention(data)));
    if(latest)summary.append(disclose('Latest class · teaching report',evidencePanel(data.records[latest],'savePreviousNotes')));
    const clubs=championship(data.records).slice(0,4);
    summary.append(disclose('Semester crew championship',
      ...clubs.map((score,i)=>({score,name:garages[i]})).sort((a,b)=>b.score-a.score).map(row=>node('strong',row.name+' · '+row.score+' points')),
      note('The best score per crew, week and interactive game counts once. Crew membership is assigned by seat in each room. A match needs three entries in every crew at every stage.')));
    summary.append(tournamentPanel(data,active,rows=>{save({champs:rows});report();},feedback));
    summary.append(download,cupPanel(resultsFor(data),()=>downloadFile(new File([JSON.stringify({format:'ENGG1001-friendly-cup-1',rooms:resultsFor(data)})],'ENGG1001-cup.json',{type:'application/json'})),input));
    const planRepair=({week,label,advice,game,stage})=>{
      if(active()){feedback.textContent='Finish teaching before replacing a plan.';return;}
      if(data.plans[week]&&!window.confirm('Replace the planned activities for Week '+week+' with a targeted tutorial?'))return;
      const kind=game||Object.keys(rounds).find(k=>rounds[k].includes(label));
      const q=kind?stageExercise(kind,stage??rounds[kind].indexOf(label),week):traceCard(week,9);
      data.plans[week]={steps:['brief','demo','opinion','fork','paper','exit'],forks:[null,null,null,pair(),null,null],pages:[advice,q.code,starterPage('opinion'),null,null,null],discipline:data.plans[week]?.discipline??0,when:data.plans[week]?.when??''};
      save({week});configure(week);feedback.textContent='Follow-up saved. Preview it in Present a lecture.';
    };
    function setMethod(label,method){
      if(active()){feedback.textContent='Finish teaching before labelling a session.';report();return;}
      save({label,method});report();
      const select=document.getElementById('approachRoom');
      if(select){
        for(let p=select.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;
        select.value=label;select.onchange();select.focus();
      }
    }
    summary.append(teachingLibrary(),teachingReview(data,findings,retention(data),planRepair,setMethod),trendPanel(data.records,planRepair));
    const trials=Object.values(data.records).flatMap(r=>r.trials||[]);
    if(trials.length)summary.append(disclose('Explanation comparisons · matched volunteers',note('Each group needs five completers. Participation and drop-out can affect results. No causal conclusions.'),...trials.slice(-42).map(r=>box(node('strong','Week '+r[0]),...trialLines(r).map(note)))));
    const atlas=savedMap();
    const works=savedWorks();
    if(/[1-9a]/.test(atlas)||/[1-3]/.test(works)||grid.some(Boolean))summary.append(disclose('Shared Mars · saved class map',node('strong',cityBrief(grid)),cityModel({atlas,works,grid}),note('Snapshot links include buildings only.'),snapshotLink(atlas)));
    summary.append(reflection(data.records),matchedReview(data),conceptPanel(data),recoveryPanel(data,start,active,feedback),courseReport(data));
    const applied=Object.values(data.records).flatMap(r=>r.applications||[]);
    if(applied.length)summary.append(disclose('Learning transfer · matched responses',...applied.slice(-42).reverse().map(transferBoard)));
    const shield=shieldHistory();
    if(shield.some(Boolean))summary.append(disclose('Great Dust Storm · classroom boss',stormBoard(shield),note(shield.map((v,i)=>'W'+(i+1)+' '+v+'%').join(' / '))));
    const scores=league();
    if(scores.some(row=>row.some(Boolean)))summary.append(seasonBoard(scores));
    const comparisons=Object.values(data.records).flatMap(r=>r.trends||[]);
    if(comparisons.length)summary.append(disclose('Teaching review · matched responses',note('Each sample includes at least three responses. Separate checks can involve different students.'),...comparisons.slice(-42).reverse().map(trendBoard)));
    const ratings=Object.values(data.records).flatMap(r=>r.pulses||[]);
    if(ratings.length){
      const trends=box(node('strong','Weekly feedback · scores out of 5'),note('Each poll needs three responses. Respondents may differ week to week.'));
      for(const [w,label] of topics){
        const set=ratings.filter(row=>row[0]===w);
        const count=set.reduce((n,row)=>n+row[1],0);
        if(!count)continue;
        trends.append(node('strong',label+' · '+count+' responses'));
        pulseLabels.forEach((title,i)=>{
          const avg=set.reduce((n,row)=>n+row[i+2],0)/count;
          const meter=node('meter');
          meter.max=5;meter.value=avg;meter.setAttribute('aria-label',title);
          trends.append(group(note(title),meter,note(avg.toFixed(1))));
        });
      }
      summary.append(trends);
    }
    const complete=relayStations.filter((_,i)=>relaysCompleted(data)&(1<<i));
    summary.append(node('strong','Mission Relay · '+complete.length+' / 14 stations'),note(complete.join(' · ')||'Run a relay in class to power a station.'));
    const gaps=obstacles(data);
    if(gaps.length)summary.append(disclose('Recurring pre-lecture difficulties',note('Sessions with any question below 70% correct. Each check needs at least three responses. Groups can differ between sessions.'),
      ...gaps.map(r=>node('p',r.label+' · '+r.low+' / '+r.sessions+' sessions. '+(r.low>=2?'Recurring. ':'')+(r.low?explain(r.w,'concrete'):'Try an extension.')))));
    const cups = pennants(data);
    if (cups.some(Boolean))
      summary.append(
        note(
          'Semester pennants · ' +
            standings(cups)
              .map((r) => r.name + ' ' + r.points)
              .join(' · '),
        ),
      );
    const weak = rows
      .filter((r) => r.votes && r.correct / r.votes < 0.7)
      .sort((a, b) => a.correct / a.votes - b.correct / b.votes);
    if (weak.length)
      summary.append(
        note(
          'Revisit ' +
            weak.map((r) => 'Week ' + r.week).join(', ') +
            ' · fewer than 70% correct on the scored ballot.',
        ),
      );
    for (const r of rows) {
      const bar = node('progress');
      bar.setAttribute('aria-label', 'Week ' + r.week + ' contributions');
      bar.max = data.goal;
      bar.value = Math.min(r.units, data.goal);
      summary.append(
        group(
          node('strong', 'W' + r.week),
          bar,
          node(
            'span',
            r.units +
              ' contributions · ' +
              (r.votes ? r.correct + ' / ' + r.votes + ' votes correct' : 'No class results'),
          ),
        ),
      );
    }
    summary.append(
      note(
        'Only completed weekly rounds with three or more votes count. Repeat attempts in different rounds count again. Activity totals do not identify unique people or measure learning gains.',
      ),
    );
    updateSchedule();
  }
  function clearStepWarning() {
    if (feedback.textContent.startsWith('Complete step ')) feedback.textContent = '';
  }
  function configure(week) {
    clearStepWarning();
    planWeek = week;
    updateSchedule();
    const dataForWeek = draft(week);
    const authored=dataForWeek.steps;
    const pages=dataForWeek.pages||authored.map(()=>null);
    let forks=dataForWeek.forks||dataForWeek.steps.map(()=>null);
    const timing=note('');
    const describe = () => {
      const total = lectureDurations(dataForWeek).reduce((n, t) => n + t, 0);
      timing.textContent = dataForWeek.steps.length + ' steps · ' + total + ' min suggested';
    };
    describe();
    const savePlan = () => {
      clearStepWarning();
      const { steps, discipline, when } = dataForWeek;
      if(steps===authored&&pages.some(p=>p!==null))dataForWeek.pages=structuredClone(pages);
      else delete dataForWeek.pages;
      if(steps.includes('fork'))dataForWeek.forks=structuredClone(forks);
      else delete dataForWeek.forks;
      data.plans[week] = { ...(dataForWeek.pages?{pages:dataForWeek.pages}:{}),steps: [...steps], discipline, when,...(dataForWeek.forks?{forks:dataForWeek.forks}:{}) };
      save({ week });
      workspace.edited();
      designer.refresh(week);
      describe();
      builder.refresh();
      report();
    };
    const date = node('input');
    date.type = 'datetime-local';
    date.max = '9999-12-31T23:59';
    date.id = 'lectureDate';
    date.value = dataForWeek.when;
    date.setAttribute('aria-label', 'Scheduled local date and time');
    date.onchange = () => {
      if (!date.validity.valid || !scheduled(date.value)) {
        date.value = dataForWeek.when;
        feedback.textContent =
          'Enter a valid local date with a four-digit year. The previous schedule is unchanged.';
        return;
      }
      dataForWeek.when = date.value;
      if (available) feedback.textContent = '';
      savePlan();
    };
    const goal = node('input');
    goal.type = 'number';
    goal.min = 1;
    goal.max = 1200;
    goal.value = data.goal;
    goal.id = 'classTarget';
    goal.setAttribute('aria-label', 'Contributions to build a station');
    goal.onchange = () => {
      if (valid(Number(goal.value), 1, 1200)) {
        data.goal = Number(goal.value);
        save({ goal: true });
        report();
      } else goal.value = data.goal;
    };
    const outline = node('div', '', 'rover-stack');
    function list() {
      const items = dataForWeek.steps;
      function move(i, j) {
        if (i<0 || i>=items.length || j < 0 || j >= items.length) return;
        for(const values of [items,forks,pages])values.splice(j,0,...values.splice(i,1));
        savePlan();
        list();
        $('step' + j)?.focus();
      }
      outline.replaceChildren(
        ...items.map((id, i) => {
          const select = field('step' + i, 'Step ' + (i + 1), choices, id, (value) => {
            const previous=items[i];
            if(value===previous)return;
            items[i]=value;
            pages[i]=['brief','opinion'].includes(value)?starterPage(value):null;
            forks[i]=value==='fork'?pair():null;
            savePlan();
            if(previous==='fork'||value==='fork'||editableStep(value)||editableStep(previous)){list();$('step'+i)?.focus()}
          });
          const up = action('', '↑', () => move(i, i - 1)),
            down = action('', '↓', () => move(i, i + 1));
          const remove = action('', 'Remove', () => {
            items.splice(i, 1);forks.splice(i,1);pages.splice(i,1);
            savePlan();
            list();
          });
          up.setAttribute('aria-label', 'Move step ' + (i + 1) + ' earlier');
          down.setAttribute('aria-label', 'Move step ' + (i + 1) + ' later');
          up.disabled = !i;
          down.disabled = i === items.length - 1;
          remove.disabled = items.length === 1;
          const bar = node('div', '', 'rover-header');
          select.classList.add('rover-goal');
          bar.append(select, group(up, down, remove));
          const row = box(bar);
          if(editableStep(id))row.append(pageEditor(id,i,pages,savePlan,week));
          if(id==='fork')row.append(forkEditor(i,forks[i],savePlan));
          return dragStep(row,i,move);
        }),
      );
    }
    list();
    const add = action('addStep', 'Add activity', () => {
      if (dataForWeek.steps.length < 24) {
        dataForWeek.steps.push('example');forks.push(null);pages.push(null);
        list();
        savePlan();
      } else feedback.textContent = 'A plan can contain up to 24 activities.';
    });
    function present(project=false) {
      launch(dataForWeek, false, project);
    }
    const builder=storyboard(dataForWeek,choices,()=>present(true),id=>{
      if(authored.length>=24){feedback.textContent='A plan holds at most 24 steps.';return;}
      authored.push(id);forks.push(null);pages.push(['brief','opinion'].includes(id)?starterPage(id):null);
      list();savePlan();$('step'+(authored.length-1)).focus();
    });
    const run = action('runPlan', 'Start without projector', () => present());
    designer = semesterBoard(draft, week, choices, configure, swap => {
      if (active()) {
        feedback.textContent = 'Finish the current lecture before swapping plans.';
        return;
      }
      save({ swap });
      configure(week);
      report();
    }, () => savedWorks());
    library.replaceChildren(
      group(action('connectedLaunch','Teach Week '+week+' with timed cues',()=>{
        if(active()){feedback.textContent='Finish the current class first.';return}
        start({week,steps:connectedPlan(week),discipline:dataForWeek.discipline,when:''},true);
      })),
      note(connectedPlan(week).map(id=>choices.find(c=>c[0]===id)?.[1]||id).join(' → ')),
      designer.panel,
      presentation(week,choices,steps=>{
        if(active()){feedback.textContent='Finish the current class first.';return}
        start({week,steps,discipline:dataForWeek.discipline,when:''},true);
      }),
      disclose('Living World · complete teaching sequences',
        note('Launch one week directly with a projector, or add the full sequence to unplanned weeks. Your existing plans and dates stay intact.'),
        action('worldLaunch','Start Living World · Week '+week,()=>{
          if(active()){feedback.textContent='Finish the current class first.';return}
          start({week,steps:worldRoute(week),discipline:dataForWeek.discipline,when:''},true);
        }),
        ...Array.from({length:14},(_,i)=>note('W'+(i+1)+' · '+worldRoute(i+1).reduce((sum,id)=>sum+minutes(id),0)+' min · '+worldRoute(i+1).map(id=>choices.find(c=>c[0]===id)[1]).join(' → ')+(data.plans[i+1]?' · plan kept':''))),
        action('worldSeason','Fill unplanned weeks',()=>{
          for(let w=1;w<=14;w++)data.plans[w]??={steps:worldRoute(w),discipline:0,when:''};
          save({fill:true});configure(week);report();
          if(available)feedback.textContent='All 14 weeks have a plan. Previously saved plans were kept.';
        })),
      teachingGuide(week),emergencyKit(week),
      action('adventurePlan','Use the 40-minute Mars adventure',()=>{
        if(!window.confirm('Replace this week’s plan with five lecturer-paced decisions and challenges?'))return;
        dataForWeek.steps=['mayday'];
        forks=[null];
        savePlan();configure(week);
      }),
      action('rescuePlan','Use Aster Station lecture · Week '+week,()=>{
        if(!window.confirm('Replace this week’s activities with the live rescue, a teaching choice, code demonstration, championship and exit ticket?'))return;
        dataForWeek.steps=['lifeline','fork','demo','grandprix','exit'];
        forks=[null,pair(),null,null,null];
        savePlan();configure(week);
      }),
      kits(week),
      rehearsal(week),
      dressRehearsal(week,dataForWeek,choices),
      tutorPractice(week),
      action('academyPlan','Use spacecraft campaign for W'+week,()=>{
        if(!window.confirm('Use the weekly route with a spacecraft contract in place of the final game?'))return;
        dataForWeek.steps=route(week);dataForWeek.steps.splice(-3,1,'spaceport');savePlan();configure(week);
      }),
      sessionLauncher(week,start,active,feedback),
      weeklyLaunch(week,start,active,feedback),
      disclose('Week 8 · engineering pilot',
        note('Open a separate projector for the briefing, poll, NumPy demo, station emergency, robot arena, paper task and exit ticket. Your saved plan stays intact. Results count as a class session once students participate.'),
        action('launchPilot','Start engineering pilot',()=>{
          if(active()){feedback.textContent='Finish the current class first.';return;}
          start(pilotPresentation(),true);
        })),
    );
    const schedule=disclose('Schedule and project settings',
      node('span', 'Scheduled start · local time'),
      date,
      note('Start planned lecture uses the closest scheduled time. You open the room.'),
      field(
        'lectureDiscipline',
        'Discipline for project rounds',
        fields.map((v, i) => [i, v]),
        dataForWeek.discipline,
        (v) => {
          dataForWeek.discipline = Number(v);
          savePlan();
        },
      ),
      node('span', 'Contributions per station · same goal across the colony'),
      goal,
    );
    schedule.id = 'teachSchedule';
    const reset = disclose('Replace this plan',
      group(action('restoreFifty', 'Use the 50-minute lecture', () => {
        if (data.plans[week] && !window.confirm('Replace the activities and slides for Week ' + week + '? The date stays in place.')) return;
        const { steps, pages, discipline } = lecturePlan(week, dataForWeek.discipline);
        data.plans[week] = { steps, pages, discipline, when: dataForWeek.when };
        save({ week });
        configure(week);
      }),action('resetLecture','Use weekly activity plan',()=>{
        if(data.plans[week]&&!window.confirm('Replace the activities for this week with the course plan?'))return;
        dataForWeek.steps=route(week);savePlan();configure(week);
      })),
    );
    reset.id = 'teachReset';
    editor.replaceChildren(
      node('strong', promptsForWeek[week - 1][0]),
      timing,
      note('Edits save on this device. Drag steps or use the arrows to move them.'),
      builder, schedule, templates, reset,
      outline,
      group(add,action('addBranch','Add lecturer choice',()=>{
        if(dataForWeek.steps.length>=24){feedback.textContent='A plan can contain up to 24 activities.';return}
        dataForWeek.steps.push('fork');forks.push(pair());pages.push(null);list();savePlan();
      })),
      group(action('launchLecture','Present with projector and teaching pack',()=>present(true)),run),
    );
    workspace.configurePlan(dataForWeek);
    teachingExample(current()?.week === week ? current() : missions[week - 1]);
    $('teachLinks').replaceChildren(teachingLinks(week), classStudio(week));
  }
  function launch(sequence, practice, projected = true) {
    if (active()) {
      feedback.textContent = 'Return to class and finish the current room first.';
      return;
    }
    const missing = incomplete(sequence);
    if (missing >= 0) {
      workspace.select('prepare');
      feedback.textContent = 'Complete step ' + (missing + 1) + ' before opening a room.';
      const field = $('deckText' + missing + '-0');
      if (field) {
        field.closest('details').open = true;
        field.focus();
      }
      return;
    }
    if (available) feedback.textContent = '';
    start(structuredClone(sequence), projected, practice);
  }
  const file = node('input');
  file.type = 'file';
  file.id = 'semesterImport';
  file.accept = '.json';
  file.dataset.neurodeskInput = 'metadata';
  file.setAttribute('aria-label', 'Import semester backup');
  const confirm = node('div', '', 'rover-stack');
  let ticket = 0;
  function replace(next) {
    if (active()) {
      feedback.textContent = 'Leave the current room first.';
      return;
    }
    data = next;
    available = true;
    feedback.textContent = '';
    ticket++;
    save();
    configure(planWeek);
    report();
    confirm.replaceChildren();
    file.value = '';
  }
  function offer(next) {
    confirm.replaceChildren(
      note(
        'Replace all plans and class totals with ' +
          Object.keys(next.plans).length +
          ' plans and ' +
          Object.keys(next.records).length +
          ' sessions? Export your existing copy first.',
      ),
      group(
        action('confirmTerm', 'Replace semester', () => replace(next)),
        action('', 'Cancel', () => confirm.replaceChildren()),
      ),
    );
  }
  file.onchange = async () => {
    const f = file.files?.[0];
    const mine = ++ticket;
    confirm.replaceChildren();
    try {
      check(f && f.size <= 1000000);
      const next = readTerm(await f.text());
      if (mine === ticket) offer(next);
    } catch {
      feedback.textContent = 'Choose a semester backup from this or an earlier release, up to 1 MB.';
    }
  };
  const saveFile = action('exportTerm', 'Export semester', () =>
    downloadFile(new File([JSON.stringify({...data,schema:24})], 'ENGG1001-semester.json', { type: 'application/json' })),
  );
  const reset = action('clearTerm', 'New semester', () => {
    ticket++;
    offer(empty());
  });
  function init() {
    if (ready) return;
    ready = true;
    const venue = disclose('Week 8 · venue rehearsal', pilotBrief(),
      action('startRehearsal', 'Rehearse Week 8 in a separate room', () =>
        launch({week:8,steps:['intro','check','demo','floodWatch','designStorm','explain','retry','paper','exit'],discipline:0,when:''},true)),
    );
    venue.id = 'venuePilot';
    const analytics = disclose('Semester analytics and backup', group(saveFile, reset), file, confirm,
      note('Export before changing devices. Keep your previous backup for rollback.'), summary);
    workspace = teachWorkspace({
      topics, configure, editor, feedback, analytics, venue, clearStepWarning,
      label: id => choices.find(([key]) => key === id)?.[1] || id,
      start: launch,
      readWorks: () => savedWorks(),
      readRecords: () => data.records,
      extract: findings,
      example: recovery,
    });
    $('planner').replaceChildren(workspace.root);
    configure(current()?.week || 1);
    report();
  }
  let last = '';
  function receive(s) {
    if (!s.term || !s.host || s.practiceRoom) return;
    const id = String(s.expires);
    const covered=new Set(data.records[id]?.covered || []);
    for(const w of [s.week,s.segment?.week,s.voyage?.week,s.campaign?.week,s.hold?.week]){
      if(valid(w,1,14))covered.add(w);
    }
    if(s.voyage?.kind==='return')for(let i=1;i<=13;i++)covered.add(i);
    const sample = {...s.term,covered:[...covered]};
    if(data.records[id]?.method)sample.method=data.records[id].method;
    const sequence=chronology(sample,data.records[id]?.sequence);
    if(sequence)sample.sequence=sequence;
    // A lecturer can rehearse a plan alone. Do not make that empty room the latest class.
    if ((!covered.size || !s.joined) && !sample.lessons.length && !sample.units.some(Boolean) &&
      !sample.habitat && !sample.rally?.length && !sample.forecasts?.length && !sample.closedChecks?.length && !sample.heats?.length && !sample.works && !sample.grid && !sample.stars && !sample.meet?.length && !sample.stationBits && !sample.raceTable?.length && !sample.championship?.length && !sample.horizon && !sample.signals?.length && !sample.labReport?.length && !sample.fixtures?.length && !sample.trials?.length && !sample.atlas && !sample.branches?.length && !sample.shields && !sample.applications?.length && !sample.league && !sample.trends?.length && !sample.relays && !sample.surveys?.length && !sample.pulses?.length && !sample.decisions && !sample.insights?.length && !data.records[id]) return;
    const signature = id + JSON.stringify(sample);
    if (signature === last) return;
    last = signature;
    data.records[id] = sample;
    save({ id });
    if (ready) report();
  }
  return {
    init,
    teach(mode, week) {
      if (valid(week, 1, 14) && week !== planWeek) configure(week);
      if (mode) workspace.select(mode, week);
    },
    receive,
    completed:id=>Object.keys(data.records).sort().filter(k=>k!==String(id)).map(k=>data.records[k]),
    timeline:id=>timeline(data.records[String(id)]||{}),
    startScheduled(openEditor) {
      if (active()) return;
      const next = nearest();
      if (incomplete(next) >= 0) {
        openEditor();
        configure(next.week);
      }
      launch(next, false, false);
    },
    plan,
    league,
    grid:circuits,
    races,habitat,
    stars:()=>Object.values(data.records).reduce((bits,r)=>bits|(r.stars||0),data.coop?.stars||0),
    orbital:()=>Object.values(data.records).reduce((bits,r)=>bits|(r.stationBits||0),data.coop?.stationBits||0),
    standings:(week,game)=>championship(data.records,week,game),
    horizon:id=>universeHistory(data.records,id),
    sites:id=>Object.keys(data.records).filter(k=>k!==String(id)&&data.records[k].sites).sort().map(k=>data.records[k].sites).at(-1)??[14,14,14,14],
    works:id=>savedWorks(id),
    atlas:savedMap,
    modules:id=>combineModules(data.records,id),
    shields:shieldHistory,
    relays: () => relaysCompleted(data),
    routes: () => priorDecisions(data),
    goal: () => data.goal,
    prior: (id) => totals(data, id).map((r) => r.units),
    cups: (id) => pennants(data, id),
  };
}
