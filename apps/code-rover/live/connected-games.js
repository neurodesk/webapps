import {forecastText,raceCourse} from '../src/terrain-course.js';
import {census, emptySeason, mergeSeason, serviceHours, mergeLeague} from '../src/outpost-season.js';
import {joinGrid} from '../src/systems-lab.js';
import {mergeHeats,rankings,shock,bridges} from '../src/city-season.js';
import { combineAtlas, emptyAtlas } from '../src/mission-control.js';
import { united } from '../src/world.js';
import { validPolicy, baseline, drive, cascade, connectedRounds } from '../src/connected-games.js';
export function openConnected(room, e, m) {
  e.atlas = combineAtlas(m.atlas, room.atlas);
  e.works = united(m.works, room.works);
  e.grid=joinGrid(m.grid,room.grid);
  e.history = [];
  if(e.kind==='roverConvoy'){
    if (m.raceGroup !== undefined) e.group = m.raceGroup;
    e.courses=[];
    e.offers=[];
    e.seasonBook=mergeHeats(m.seasonBook,room.heats);
  }
  if (e.kind === 'relayRescue') {
    e.habitat = mergeSeason(m.habitat,room.habitat);
    e.starts=[];
    e.carry = [census(e.habitat,e.week-1).reserve, 0, 0, 0];
  }
}
export function connectedPrompt(e, roll) {
  const title = connectedRounds[e.kind][e.stage];
  if (e.kind === 'roverConvoy') {
    const demand = raceCourse(roll,e.stage,e.gates);
    return {
      title,
      demand,
      code: (e.week===14?'Championship final · double points':'Week '+e.week+' qualifier')+' · '+['Rocky ridge','Loaded dunes','Endurance final'][e.stage]+'\n'+
        (e.stage===2?'Three laps of 16 seconds. Overspeed also costs the next second.':'16 sectors · one second each.')+
        (e.gates?' Approved obstacles at each fourth sector.':'')+' Program 12 sensor decisions. Each crew earns its mean percentage of ideal distance.',
    };
  }
  const disaster=shock(e);
  e.carry=disaster.carry;
  e.climate=true;
  const loads = [1, 3, 5, 6, 7, 8];
  const demand = loads.map((_, i) => loads[(i + (roll >>> 3)) % 6]);
  return {
    title,
    demand,
    code: (e.week===14?'Semester rescue · ':'')+disaster.label+'\nLoads · ' + demand.join('  ') + '\nPower → water → transit → radio → power\nSolar adjustment · '+forecastText(e.week,e.stage),
  };
}
// Score one bounded run per committed seat. Only sums survive until settlement.
export function enterConnected(e, lane, j, v) {
  if (!validPolicy(e.kind, v)) return null;
  const rover = e.kind === 'roverConvoy';
  const lap = rover ? drive(e, v) : null;
  const values = rover ? lap.rows.map((r) => r[3]) : v;
  lane.path ??= values.map(() => 0);
  values.forEach((n, h) => (lane.path[h] += n));
  if (rover) {
    lane.total += lap.points;
    return lap.ok;
  }
  return baseline(e, j).every((n, h) => v[h] === n);
}
function build(room, e) {
  // Persist only the room's additions. Older tutorial maps stay in the semester file.
  const cells = [...(room.atlas || emptyAtlas)],
    bank = [...united(room.works)];
  const plot = ((e.week - 1) * 2 + e.stage * 11) % 35;
  const height = 1 + Math.floor((e.week - 1) / 5);
  const tile = (2 + 3 * (height - 1) + e.stage).toString(11);
  if (cells[plot] < tile) cells[plot] = tile;
  bank[e.week - 1] = String(Math.max(+bank[e.week - 1], 1 + e.stage));
  room.atlas = cells.join('');
  room.works = bank.join('');
  e.atlas = combineAtlas(e.atlas, room.atlas);
  e.works = united(e.works, room.works);
}
export function closeConnected(room, e, broad) {
  if (e.kind === 'roverConvoy') {
    if (!broad) e.friendly = true;
    if (!e.friendly) {
      for (const [j, l] of e.lanes.entries()) e.points[j] += Math.round(l.total / l.n);
      e.board = e.points.map((points, club) => ({ club, points })).sort((a, b) => b.points - a.points);
      (e.courses??=[]).push(e.prompt.demand.slice());
      e.history.push(e.lanes.map((l) => l.path.map((x) => Math.round((10 * x) / l.n) / 10)));
      e.reveal =
        'Crew means · cumulative points out of ' + 100 * (e.stage + 1) + '. Equal points share a place.';
    } else {
      delete e.board;
      e.courses=[];
    e.offers=[];
      e.history = [];
      e.reveal = 'Practice race. Results need at least three entries from every crew in every heat.';
    }
    if(e.stage===2&&!e.friendly){
      room.heats=mergeHeats(room.heats,[[e.week,...e.points]]);
      if(e.group!==undefined){
        const mean=Math.round(e.points.reduce((a,b)=>a+b,0)/4);
        room.rally=mergeLeague(room.rally,[[e.week,e.group,mean]]);
      }
      const season=mergeHeats(e.seasonBook,room.heats);
      e.podium=rankings(season.filter(([w])=>w<=e.week));
    }
    if (e.stage === 2)
      e.ending = e.friendly
        ? 'Finish · review your private run.'
        : 'Finish · ' + e.board[0].points + ' points leads the field.';
    return;
  }
  if(!broad) e.reserveCrew=true;
  const plans = e.lanes.map((l, j) => (l.n < 3 ? baseline(e, j) : l.path.map((x) => Math.round(x / l.n))));
  // Record only public initial conditions and loads. No desk policies in replays.
  (e.starts??=[]).push([...e.carry,Math.min(4,[...e.works].filter(Number).length),...e.prompt.demand]);
  const result = cascade(e, plans);
  e.carry = result.rows.at(-1);
  e.history.push(result.rows);
  const earned = result.ok && broad && 2 * e.hits >= e.entries;
  if (earned) build(room, e);
  if(earned)e.restored=(e.restored||0)+1;
  e.reveal =
    (result.ok ? 'Network restored. ' : 'Faults remain. ') +
    (earned
      ? 'Construction secured.'
      : !broad
        ? 'Backup controls used. No construction.'
        : 'Review the control errors.');
  if (e.stage === 2)
    e.ending =
      'Final reserve · ' +
      e.carry[0] +
      ' units. Outstanding faults · ' +
      e.carry.slice(1).reduce((a, b) => a + b, 0) +
      '.';
  if(e.stage===2){
    if(!e.reserveCrew){
      const week=[...emptySeason];
      const hours=serviceHours(e.history);
      week[e.week-1]=hours.toString(19);
      room.habitat=mergeSeason(room.habitat,week.join(''));
      e.habitat=mergeSeason(e.habitat,room.habitat);
      e.ending+=' '+hours+'/18 hours with all services online. Best week retained.';
    } else e.ending+=' Reserve crew used. No population change.';
  }
  if(e.stage===2&&e.week===14){
    const colony=census(e.habitat);
    e.ending+=' Semester settlement · '+colony.weeks.length+' weeks recorded · '+colony.residents+' residents · '+colony.food+' rations. '+(colony.food>=colony.residents?'One complete week in reserve.':'Plan a resupply flight.');
    const batteries=[...e.works].filter(Number).length,links=bridges(e.grid).filter(Boolean).length;
    e.ending+=' Semester finale · '+(result.ok?(earned?'City online':'Reserve crews online'):'Repair crews dispatched')+' · '+(e.restored||0)+' / 3 shifts secured · '+batteries+' battery sites and '+links+' viaducts. '+(14-batteries)+' temporary generators and '+(14-links)+' shuttle links cover missing weeks.';
  }
}
