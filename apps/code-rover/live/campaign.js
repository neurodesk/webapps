import {validSeason} from '../src/outpost-season.js';
import {validHeats} from '../src/city-season.js';
import {connectedGame} from '../src/connected-games.js';
import {validAtlas} from '../src/mission-control.js';
import {validWorks} from '../src/world.js';
import {validDispatch} from './dispatch.js';
import {validGrid} from '../src/systems-lab.js';
import {isCrewGame} from '../src/constellation.js';
import {launchCrew,crewAction,privateCrew} from './constellation.js';
import {festival} from '../src/festival.js';
import {startFestival,playFestival,festivalSeat} from './festival.js';
import {inStudio} from '../src/live-rescue.js';
import {beginStudio,validStudio,playStudio,studioSeat,studioReport} from './studio.js';
import {odysseyGame} from '../src/odyssey-live.js';
import {validOrbit} from '../src/orbit-games.js';
import {beginGame,validGame,playGame,gameSeat,gameReport} from './odyssey.js';
import {controlKind} from '../src/mission-control.js';
import {validControl,beginControl,playControl} from './mission-control.js';
import {validModules,isAcademy} from '../src/academy-data.js';
import {beginAcademy,playAcademy,academySeat,academyReport} from './academy.js';
import {inClass} from '../src/campus.js';
import {foundation} from './colony.js';
import {startCampus,playCampus,campusSeat,campusReport} from './campus.js';
import {questionFor} from './questions.js';
import {validStart} from './class-challenges.js';
import {startLeague,leagueAction,ownLeague,react} from './league.js';
import {isLeague,validTable} from '../src/league.js';
import {fleet} from '../src/fleet.js';
import {fleetAction,initFleet,fleetSeat,galleryRoom} from './fleet.js';
import {traceCard} from '../src/study-bank.js';
import {tournament} from '../src/contests.js';
import {startContest,enterContest,sealContest} from './contests.js';
import {
  titleOf,
  relayTask,
  olympics,
  faulty,
  diagnosticSet,
  screenCampaign,
  usableDemo,
} from '../src/campaign.js';
import { explain } from '../src/recall.js';
import { formula } from '../src/lesson.js';

export const activeCampaign = (r) =>
  ['lobby', 'results'].includes(r.phase) && r.campaign?.id === r.segment?.id ? r.campaign : null;
const index = (i, n) => Number.isInteger(i) && i >= 0 && i < n;
const played = (s, e) =>
  s.cadet?.id === e.id &&
  s.cadet.stage === e.stage &&
  (e.kind !== 'market' || e.offers.some((t) => t.n === s.cadet.n) || e.tools.some((t) => t.n === s.cadet.n));
const missing = (e, seats, online) => seats.filter((s) => online.has(s.id) && s.cadet?.id !== e.id).length;
const done = (r) => (r.relays || 0) | (r.earlier || 0);

export function campaignAction(room, seat, m, seats, online, random, now=Date.now()) {
  const step = room.segment?.id || 0;
  if (
    room.hold ||
    !['lobby', 'results'].includes(room.phase) ||
    room.weeks.length !== m.round ||
    m.phase !== room.phase ||
    m.step !== step
  )
    return false;
  if (!seat && m.type === 'campaign') {
    const { kind, week } = m;
    if (
      !index(week - 1, 14) ||
      !Number.isInteger(week) ||
      !titleOf(kind) ||
      (m.habitat!==undefined && (kind!=='relayRescue'||!validSeason(m.habitat))) ||
      (m.raceGroup!==undefined && (kind!=='roverConvoy'||!index(m.raceGroup,24))) ||
      (m.seasonBook!==undefined&&(kind!=='roverConvoy'||!validHeats(m.seasonBook))) ||
      (connectedGame(kind)&&m.atlas!==undefined&&!validAtlas(m.atlas)) || (m.works!==undefined && ((kind!=='marsWorks'&&!connectedGame(kind))||!validWorks(m.works))) || !validDispatch(m) || (m.grid!==undefined&&!validGrid(m.grid)) || !validOrbit(m) || (m.page!==undefined&&(kind!=='demo'||!usableDemo(m.page))) ||
      (kind==='universe' && m.road!==undefined && !(typeof m.road==='string' && /^[0-4]{14}$/.test(m.road))) || !validStudio(m) || !validGame(m) || !validControl(m) || (kind==='spaceport'&&m.modules!==undefined&&!validModules(m.modules)) || !validStart(m) || (m.season!==undefined&&!validTable(m.season)) ||
      step >= 500 ||
      !index(m.earlier, 16384)
    )
      return false;
    if(inClass(kind)&&!foundation(room,m))return false;
    room.earlier = m.earlier;
    // Preserve the reference to the first prediction during same-week demonstrations and games.
    const baseline=room.segment?.week===week ? room.segment.baseline : undefined;
    room.segment = { id: step + 1, part: 'off', week, ...(baseline ? { baseline } : {}) };
    const e = (room.campaign = {
      kind,
      week,
      id: step + 1,
      stage: 0,
      closed: false,
      seed: random(),
      completed: done(room),
      participants: 0,
      entries: 0,
    });
    if(kind==='grandTour'&&m.telemetry===1)e.telemetry=1;
    if(isCrewGame(kind))launchCrew(room,e,m,online??new Set(),random);
    else if(festival(kind))startFestival(e,online??new Set(),random);
    else if(inStudio(kind))beginStudio(room,e,m,random);
    else if(odysseyGame(kind))beginGame(e,m);
    else if(controlKind(kind))beginControl(room,e,m,online);
    else if(isAcademy(kind))beginAcademy(e,m,online);
    else if(inClass(kind))startCampus(e,now);
    if (kind === 'market') Object.assign(e, { offers: [], tools: [], next: 1 });
    if(tournament(kind))startContest(e,online?.size||1);
    if(isLeague(kind))startLeague(room,e,m,online?.size);
    if(fleet(kind))initFleet(e);
    if(kind==='detective'&&index(m.focus,8))e.focus=m.focus;
    if(kind==='demo')Object.assign(e,{code:m.page||'# Week '+week+'\n'+traceCard(week,[11,15,19].includes(m.example)?m.example:4).code,version:0});
    if (kind === 'diagnose') e.correct = [0, 0, 0];
    return 'room';
  }
  const e = activeCampaign(room);
  if(e&&m.type==='react'&&m.stage===e.stage)return react(room,e,seat,m);
  if (!e || e.closed || m.stage !== e.stage) return false;
  const kind = e.kind;
  if(isCrewGame(kind))return crewAction(room,seat,m,random);
  if(festival(kind))return playFestival(room,seat,m,random);
  if(inStudio(kind))return playStudio(room,seat,m,random);
  if(odysseyGame(kind))return playGame(room,seat,m,random);
  if(controlKind(kind))return playControl(room,seat,m);
  if(isAcademy(kind))return playAcademy(room,seat,m);
  if(inClass(kind))return playCampus(room,seat,m,random,now);
  if(isLeague(kind))return leagueAction(room,seat,m);
  if(fleet(kind))return fleetAction(room,seat,m);
  if (!seat) {
    if (m.type === 'publishDemo' && kind === 'demo' && m.version === e.version && usableDemo(m.code)) {
      if(m.spot!==undefined&&(!usableDemo(m.spot)||m.spot.length>600))return false;
      if(m.spot)e.spot=m.spot;else delete e.spot;
      e.code = m.code;
      e.version++;
      return 'room';
    }
    if (m.type === 'moderateTool' && kind === 'market' && typeof m.accept === 'boolean') {
      const pos = e.offers.findIndex((o) => o.n === m.n);
      if (pos < 0 || (m.accept && e.tools.length >= 10)) return false;
      const [item] = e.offers.splice(pos, 1);
      if (m.accept) e.tools.push(item);
      else e.entries--;
      return 'room';
    }
    if (m.type !== 'sealCampaign') return false;
    if(tournament(kind))return sealContest(e)?'room':false;
    if (kind === 'relay') {
      if (!e.entries) return false;
      if (e.stage < 2) {
        e.input = e.first;
        e.first = null;
        e.entries = 0;
        e.stage++;
        return 'room';
      }
      if (e.week === 14 && missing(e, seats, online)) return false;
      room.relays = (room.relays || 0) | (1 << (e.week - 1));
    }
    if (kind === 'diagnose' && e.entries >= 3) {
      const results = (room.surveys ??= []);
      if (results.length < 42) results.push([e.week, e.entries, ...e.correct]);
    }
    e.closed = true;
    return 'room';
  }
  if (m.type !== 'contribute' || played(seat, e) || kind === 'demo') return false;
  if(tournament(kind)){
    if(!enterContest(e,seat.id,m.values))return false;
  } else if (kind === 'relay') {
    if (!relayTask(e).accepts(m.values)) return false;
    e.first ??= m.values;
  } else if (kind === 'breakCode') {
    if (!faulty(e).ok(m.x, m.y)) return false;
    (e.winners ??= []).length < 5 && e.winners.push({ name: seat.name, score: e.entries + 1 });
  } else if (kind === 'olympics') {
    const scores = olympics(e).scores(m.values);
    if (!scores) return false;
    e.winners = scores.map((score, i) =>
      !e.winners || score > e.winners[i].score ? { name: seat.name, score } : e.winners[i],
    );
  } else if (kind === 'diagnose') {
    if (!Array.isArray(m.picks) || m.picks.length !== 3 || !m.picks.every((n) => index(n, 3))) return false;
    const q = diagnosticSet(e);
    m.picks.forEach((p, i) => {
      if (p === q[i].key) e.correct[i]++;
    });
  } else if (kind === 'market') {
    if (e.offers.length >= 12 || e.tools.length >= 10) return false;
    let expr;
    try {
      expr = formula(m.expr);
    } catch {
      return false;
    }
    e.offers.push({ n: e.next++, expr });
  } else return false;
  if (seat.cadet?.id !== e.id) e.participants++;
  // No submitted code, individual answers, test inputs or scores go in the seat.
  seat.cadet = { id: e.id, stage: e.stage, ...(kind === 'market' ? { n: e.next - 1 } : {}) };
  e.entries++;
  return 'both';
}
export function ownCampaign(r, s) {
  const e = activeCampaign(r);
  return { cadet: e ? { sent: played(s, e), contributed: s.cadet?.id === e.id, ...(isCrewGame(e.kind)?privateCrew(e,s):festivalSeat(e,s)),...gameSeat(e,s),...studioSeat(e,s), ...fleetSeat(e,s), ...ownLeague(e,s),...(isAcademy(e.kind)?academySeat(e,s,s.cadet?.id===e.id?s.cadet:null):inClass(e.kind)?campusSeat(e,s):{}) } : null };
}
export function campaignTerm(r) {
  return { ...(r.habitat?{habitat:r.habitat}:{}),...(r.rally?.length?{rally:r.rally}:{}),...(r.heats?.length?{heats:r.heats}:{}), ...(r.forecasts?.length?{forecasts:r.forecasts}:{}),...(r.closedChecks?.length?{closedChecks:r.closedChecks}:{}), ...(r.works?{works:r.works}:{}), ...(r.grid?{grid:r.grid.slice()}:{}), ...(r.stars?{stars:r.stars}:{}),...(r.meet?.length?{meet:r.meet}:{}),...(r.stationBits?{stationBits:r.stationBits}:{}),...(r.raceTable?.length?{raceTable:r.raceTable}:{}), ...(r.championship?.length?{championship:r.championship}:{}), ...(r.horizon?{horizon:r.horizon}:{}), ...(r.signals?.length?{signals:r.signals}:{}), ...(r.sites?{sites:[...r.sites]}:{}),...(r.labReport?.length?{labReport:r.labReport}:{}),...(r.fixtures?.length?{fixtures:r.fixtures}:{}),...(r.trials?.length?{trials:r.trials}:{}),...(r.atlas?{atlas:r.atlas}:{}),...(r.branches?.length?{branches:r.branches}:{}), ...(r.modules?{modules:r.modules}:{}), ...(r.shields?{shields:r.shields}:{}),...(r.applications?.length?{applications:r.applications}:{}),...(r.league?{league:r.league}:{}), ...(r.trends?.length?{trends:r.trends}:{}), ...(r.pulses?.length ? {pulses:r.pulses}:{}), ...(r.relays ? { relays: r.relays } : {}), ...(r.surveys?.length ? { surveys: r.surveys } : {}) };
}
export function campaignReport(room, seats, online) {
  const e = activeCampaign(room);
  if (!e) return { public: null };
  const view = { ...e },
    desk = {};
  if(e.kind==='roverConvoy'&&!e.stage&&!e.closed&&e.offers)desk.circuits=e.offers.map(row=>row.slice());
  if(e.kind==='designStorm'&&!e.stage&&!e.closed)desk.shortlist=e.proposals.flatMap((n,i)=>n?[i]:[]);
  if(isCrewGame(e.kind)&&e.results.length){
    desk.released=e.results;
    if(e.cause>=0)desk.cause=e.cause;
  }
  if(festival(e.kind)&&!isCrewGame(e.kind))desk.festival=e.results;
  if(['decathlon','fieldMeet','orbitalBuild','districts'].includes(e.kind)||e.kind==='roverConvoy'&&e.group!==undefined)desk.tutorial=e.group;
  studioReport(e,view,desk);
  gameReport(e,view,desk);
  if(e.kind==='detour'&&e.closed&&e.summary)desk.branch=e.summary;
  if (inClass(e.kind)) campusReport(room,e,view,desk);
  if(isAcademy(e.kind))academyReport(room,e,view,desk);
  if (e.kind === 'reasons' || e.kind === 'apply') view.card = questionFor(e);
  if (e.kind === 'apply' && e.closed) view.initial = questionFor(e, 0);
  if(e.kind==='apply'&&e.closed&&e.matched[1]>=3)desk.matched=e.matched;
  if(e.closed&&e.trend?.[1]>=3)desk.trend=e.trend;
  if(e.closed&&e.reactions?.reduce((a,b)=>a+b,0)>=3)desk.reactions=e.reactions;
  if(e.kind==='gallery'&&!e.stage){
    desk.gallery=[...e.pending.map(({n,code})=>({n,code})),...e.items.map(({n,code})=>({n,code,approved:true}))];
    view.space=galleryRoom(e);
  }
  if(e.kind==='pulse'&&e.closed&&e.entries>=3)desk.pulse=e.totals.map(n=>n/e.entries);
  if (e.kind === 'relay')
    Object.assign(view, {
      completed: done(room),
      remaining: e.closed ? 0 : missing(e, seats, online),
      handoff: e.closed ? e.first : undefined,
    });
  if (e.kind === 'relay' && e.week === 14 && !e.closed) {
    desk.waiting = seats.filter((s) => online.has(s.id) && s.cadet?.id !== e.id).map((s) => s.name);
  }
  if (e.kind === 'market') {
    desk.pending = e.offers;
    view.full =
      e.tools.length >= 10
        ? 'All ten tools have been shared.'
        : e.offers.length >= 12
        ? 'Review queue full. Try again after the lecturer reviews an offer.'
        : '';
  }
  if (e.kind === 'diagnose') {
    view.cards = diagnosticSet(e);
    if (e.entries >= 3) {
      const low = Math.min(...e.correct) / e.entries;
      const method = low < 0.5 ? 'concrete' : low < 0.75 ? 'rule' : 'check';
      desk.lowest=Math.min(...e.correct);
      desk.rates = e.correct.map((n) => Math.round((100 * n) / e.entries));
      desk.advice =
        (method === 'check'
          ? 'Extend it · '
          : method === 'concrete'
          ? 'Use a physical model · '
          : 'Try a second explanation · ') + explain(e.week, method);
      if (e.closed) view.advice = desk.advice;
    }
    // Reveal teaching material for small tutorials too. Keep group rates private.
    if (e.closed) view.summary = view.cards.map((q) => ({ answer: q.options[q.key], why: q.why }));
  }
  return { public: screenCampaign(view), desk };
}
