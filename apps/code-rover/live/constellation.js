import {validGates} from '../src/terrain-course.js';
import {simKind,scenario as simulationScenario} from '../src/simulator.js';
import {scoreSimulation,settleSimulation} from './simulator.js';
import {connectedGame} from '../src/connected-games.js';
import {connectedPrompt,enterConnected,openConnected,closeConnected} from './connected-games.js';
import {isWorld} from '../src/world.js';
import {openWorld,worldPrompt,permitWorld,closeWorld,orderWorld} from './world.js';
import { dispatchGame } from '../src/dispatch.js';
import { prepareDispatch, dispatchPrompt, inject, enterDispatch, settleDispatch } from './dispatch.js';
import { isSystems } from '../src/systems-lab.js';
import { systemPrompt, launchSystems, closeSystem, enterSystem } from './systems-lab.js';
import {inOrbital} from '../src/orbit-games.js';
import {startOrbit,orbitPrompt,enterOrbit,settleOrbit} from './orbit-games.js';
import { inLecture } from '../src/interactive.js';
import { beginLecture,lecturePrompt,enterLecture,settleLecture,systemFor } from './interactive.js';
import { inCampus } from '../src/campus-games.js';
import { campusPrompt,campusSeat,enterCampus,settleCampus } from './campus-games.js';
import { cupRepair } from './cup-repairs.js';
import { beginIncident, scenario, enterIncident, closeIncident, sensor, mistakeIndex } from './incident.js';
import { incident, formulas, identifiers } from '../src/incident.js';
import { allGames, supply, completeRoad, isOffer } from '../src/constellation.js';
import { checkpoint } from '../src/rescue-cases.js';
import { garages } from '../src/festival.js';

const crew = (id) => (id - 1) % 4;
const four = () => [0, 0, 0, 0];
const sum = (a) => a.reduce((s, n) => s + n, 0);
const order = (a, i) => a.slice(i).concat(a.slice(0, i));
const number = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const winner = (v) => v.indexOf(Math.max(...v));
const bank = () =>
  [0, 1, 2, 3].map(() => ({ n: 0, correct: 0, total: 0, bids: [0, 0, 0], designs: [0, 0, 0] }));
export function registersFor(e, id) {
  const column = (crew(id) + e.stage) % 4;
  const value = e.stage === 0 ? 1 + ((e.seed + id * 7) % 13) : e.registers[column];
  return { column, value };
}
export function compute(e, id) {
  const { value } = registersFor(e, id);
  if (e.stage === 0) return 2 * value + e.week;
  if (e.stage === 1) return e.rules===6&&e.week<4 ? value+2 : value % 2 ? value + 1 : value / 2;
  return sum(e.registers);
}
function prompt(e, roll) {
  const i = e.stage;
  e.lanes = bank();
  e.misreads=[0,0,0];
  e.hits = e.entries = 0;
  e.votes = [0, 0];
  e.roll = roll;
  if(simKind(e.kind))return simulationScenario(e.kind,i,roll);
  if(connectedGame(e.kind))return connectedPrompt(e,roll);
  if(isWorld(e.kind))return worldPrompt(e);
  if(dispatchGame(e.kind))return dispatchPrompt(e,roll);
  if(isSystems(e.kind))return systemPrompt(e,roll);
  if(inOrbital(e.kind))return orbitPrompt(e,roll);
  if(inLecture(e.kind))return lecturePrompt(e,roll);
  if(inCampus(e.kind))return campusPrompt(e,roll);
  if(incident(e.kind))return scenario(e,roll);
  if (e.kind === 'human') {
    const tasks = [
      [
        'You are a variable. Read your private input. Write the result to your assigned register.',
        'result = x * 2 + ' + e.week,
      ],
      [
        'You are a processor. Rotate to the next register. If its input is odd, increment it. Otherwise halve it.',
        'result = x + 1 if x % 2 else x // 2',
      ],
      [
        'You are the accumulator. Combine the four registers in order.',
        'result = 0\nfor x in registers:\n    result += x',
      ],
    ];
    if(e.rules===6&&e.week<4)tasks[1]=['Your signal moved to the next register. Add two to its value.','result = x + 2'];
    if(e.rules===6&&e.week<6)tasks[2]=['Add the four registers in order.','result = a + b + c + d'];
    return { title: tasks[i][0], code: tasks[i][1] + '\nprint(result)' };
  }
  if (e.kind === 'metropolis') {
    const d = order([5 + (roll % 3), 7 + (Math.floor(roll / 5) % 2), 8 + i], i);
    return {
      title:
        'Use up to 24 whole units for air, water and power. Maximise the lowest percentage supplied. Reach 90% to earn a service star. Each crew builds one district from its average plan.',
      demand: d,
      starter: e.week<5 ? formulas(e.week,'metropolis',identifiers.metropolis,[6,6,6]):'demand = [' + d.join(', ') + ']\n# Plan one allocation per service\nsamples = [6, 6, 6]',
    };
  }
  if (e.kind === 'energyBid') {
    const n = 6 + (roll % 7);
    const options = [
      [
        ['n * 3', n * 3],
        ['n + 9', n + 9],
        ['n * 2 + 4', n * 2 + 4],
      ],
      [
        e.week<6?['n * 2 + 1',n*2+1]:['sum(range(n))', (n * (n - 1)) / 2],
        ['n + 12', n + 12],
        ['2 * n', 2 * n],
      ],
      [
        ['n ** 2', n * n],
        ['5 * n', 5 * n],
        ['n * 3 + 19', n * 3 + 19],
      ],
    ][i];
    const sorted = order(options, Math.floor(roll / 19) % 3);
    e.costs = sorted.map((x) => x[1]);
    return {
      title:
        'Bid up to 12 energy on one algorithm. The fewest operations give the biggest payout. Your crew backs the most popular choice with its average bid. The highest positive bid for each algorithm buys it. Winners pay, ties share access at full price. Unspent energy counts at the finish.',
      code:
        'n = ' +
        n +
        '\n# Work in operations\n' +
        sorted.map(([expr], j) => 'print(' + expr + ')  # ' + 'ABC'[j]).join('\n'),
      choices: sorted.map(([expr]) => expr),
    };
  }
  if (e.kind === 'worldCup') {
    const { question, solution } = cupRepair(e.week, i, roll);
    e.solution = solution;
    return question;
  }
  if (!i)
    return {
      title:
        'Choose a route for Week ' +
        e.week +
        '. Previous rescues contribute one shield each. A tie or fewer than three votes takes the orbital route.',
      choices: ['Orbit · gain one shield', 'Surface · double this chapter’s rescue reward'],
    };
  const q = checkpoint(e.week, roll, e.route, i === 1 ? 12 : 24);
  e.solution = q.key;
  return {
    title: (e.route === 1 ? 'Orbit' : 'Surface') + ' · ' + e.shields + ' shields · ' + q.prompt,
    code: 'Input · ' + q.input,
  };
}
export function launchCrew(room, e, m, online, random) {
  e.rules=6;
  e.goal = Math.max(3, Math.ceil(online.size / 2));
  e.results = [];
  if(connectedGame(e.kind))openConnected(room,e,m);
  if(isWorld(e.kind))openWorld(room,e,m);
  if(dispatchGame(e.kind))prepareDispatch(e,m);
  if(isSystems(e.kind))launchSystems(room,e,m);
  if(inOrbital(e.kind))startOrbit(room,e,m);
  if(inLecture(e.kind))beginLecture(e,m,online);
  if(incident(e.kind))beginIncident(e,m);
  e.points = four();
  if (e.kind === 'worldCup') e.tiebreak = order([0, 1, 2, 3], e.seed % 4);
  if (e.kind === 'metropolis') e.city = bank().map((x) => x.designs);
  if (e.kind === 'energyBid') e.balances = four().fill(30);
  if (e.kind === 'universe') {
    e.road = completeRoad(m.road, room.horizon);
    e.shields = [...e.road].reduce(
      (n, c, j) => n + (j === e.week - 1 ? 0 : c === '3' ? 1 : c === '4' ? 2 : 0),
      0,
    );
  }
  e.prompt = prompt(e, random());
}
function playoffs(e) {
  const score = (j) => (e.lanes[j].n ? (100 * e.lanes[j].correct) / e.lanes[j].n : -1);
  const percentages = e.lanes.map((_, j) => (score(j) < 0 ? 0 : Math.round(score(j))));
  percentages.forEach((v, j) => (e.points[j] += v));
  const rank = (ids) =>
    [...ids].sort((a, b) => score(b) - score(a) || e.tiebreak.indexOf(a) - e.tiebreak.indexOf(b));
  if (!e.stage) {
    const [a, b, c, d] = rank([0, 1, 2, 3]);
    e.bracket = [a, d, b, c];
    e.tiebreak = [a, b, c, d];
    return;
  }
  const [a, b] = rank(e.bracket.slice(0, 2)),
    [c, d] = rank(e.bracket.slice(2));
  e.bracket = e.stage === 1 ? [a, c, b, d] : [a, b, c, d];
}
// Only closed cohorts can contribute to the private teaching report.
function settle(room, e, random) {
  const i = e.stage;
  const outcome = e.entries >= 3 && e.hits * 2 >= e.entries;
  const openVote = (e.kind==='designStorm'&&i<2)||['universe','sabotage'].includes(e.kind) && !i;
  if (e.entries >= 3 && !openVote) {
    const signal = [e.week, allGames.findIndex(([id]) => id === e.kind), i, e.entries, e.hits];
    e.results.push(signal);
    (room.signals ??= []).push(signal);
    if (room.signals.length > 42) room.signals.shift();
  }
  // Never publish a small team's total. Use a complete practice grid if a
  // register is under-subscribed. It also lets one tester rehearse every step.
  const common=Math.max(0,...(e.misreads||[]));
  e.cause=common>=3?e.misreads.indexOf(common):-1;
  delete e.misreads;
  const broad = e.lanes.every((l) => l.n >= 3);
  const end = i === 2;
  const ranks = () => e.points.map((points, club) => ({ club, points })).sort((a, b) => b.points - a.points);
  if(simKind(e.kind))settleSimulation(e,broad);
  else if(connectedGame(e.kind))closeConnected(room,e,broad);
  else if(isWorld(e.kind))closeWorld(room,e);
  else if(dispatchGame(e.kind))settleDispatch(e);
  else if(isSystems(e.kind))closeSystem(room,e,broad);
  else if(inOrbital(e.kind))settleOrbit(room,e,broad);
  else if(inLecture(e.kind))settleLecture(room,e,broad);
  else if(inCampus(e.kind))settleCampus(e,broad);
  else if(incident(e.kind))closeIncident(room,e,broad);
  else if (e.kind === 'human') {
    if (!end) {
      e.registers = broad ? e.lanes.map((l) => l.total) : [3 + i, 8 + i, 12 + i, 17 + i];
      e.reveal = broad
        ? 'Correct signals were added into each register.'
        : 'Practice registers supplied. Each needs three inputs to use class totals.';
    } else {
      e.reveal = 'The accumulator prints ' + sum(e.registers) + '.';
      e.ending = outcome
        ? 'Pipeline online · the class restored the relay.'
        : 'Pipeline complete · walk through the four additions.';
    }
  } else if (e.kind === 'metropolis') {
    const pooled = [0, 1, 2].map((k) =>
      e.entries < 3 ? 6 : Math.floor(sum(e.lanes.map((l) => l.designs[k])) / e.entries),
    );
    const built = e.lanes.map((l, j) => {
      const blocks = broad ? l.designs.map((x) => Math.floor(x / l.n)) : pooled;
      const grade = supply(blocks, e.prompt.demand);
      for (const [k, b] of blocks.entries()) e.city[j][k] += b;
      e.points[j] += grade;
      return grade;
    });
    if (!broad) {
      e.reveal =
        e.entries < 3
          ? 'Practice blocks supplied. A class design needs three entries.'
          : 'Class build · each district adds the class average, rounded down · ' +
            pooled.join(' / ') +
            ' · coverage ' +
            built[0] +
            '%.';
    } else
      e.reveal =
        'District coverage · ' +
        built.map((v, j) => garages[j] + ' ' + v + '%').join(' · ') +
        '. Whole blocks round down, so crew coverage can fall below every individual result.';
    if (end) e.ending = 'Mars settlement complete · inspect the three service towers in each district.';
  } else if (e.kind === 'energyBid') {
    const bids = e.lanes.map((l) => (l.n ? Math.round(l.total / l.n) : 0));
    const pick = e.lanes.map((l) => winner(l.bids));
    const sold = [];
    // A practice exchange in small groups makes budget changes independent of private bids.
    if (!broad) {
      bids.forEach((_, j) => {
        bids[j] = Math.min(e.balances[j], 5);
      });
      pick.splice(0, 4, 0, 1, 2, i);
    }
    for (let j = 0; j < 3; j++) {
      const price = Math.max(...bids.map((v, k) => (pick[k] === j ? v : 0)));
      if (!price) continue;
      pick.forEach((choice, k) => {
        if (choice !== j || bids[k] !== price || e.balances[k] < price) return;
        e.balances[k] -= price;
        e.points[k] += Math.round((24 * Math.min(...e.costs)) / e.costs[j]);
        sold.push(garages[k] + ' buys ' + 'ABC'[j] + ' for ' + price);
      });
    }
    e.reveal =
      (broad ? '' : 'Practice exchange · ') +
      'Operations A/B/C · ' +
      e.costs.join(' / ') +
      '. ' +
      (sold.join(' · ') || 'No sales.');
    if (end) {
      e.points = e.points.map((v, j) => v + e.balances[j]);
      e.ending = 'Exchange closed · remaining energy added to points.';
    }
  } else if (e.kind === 'worldCup') {
    if (broad) playoffs(e);
    else {
      e.bracket = [...e.tiebreak];
      e.friendly = true;
    }
    e.reveal = 'Repair · ' + e.prompt.choices[e.solution] + '.';
    if (end)
      e.ending = e.friendly
        ? 'Practice bracket completed.'
        : 'Cup champions · ' + garages[e.bracket[0]] + ' · bronze · ' + garages[e.bracket[2]];
  } else {
    if (!i) {
      e.route = e.entries < 3 ? 1 : winner(e.votes) + 1;
      e.shields += Number(e.route === 1);
      e.reveal =
        e.route === 1
          ? 'Orbit chosen. A spare shield is fitted.'
          : 'Surface chosen. A successful rescue earns double.';
    } else {
      e.shields += e.entries < 3 ? 0 : outcome ? 1 : -1;
      e.reveal =
        'Reference result · ' +
        e.solution +
        '. ' +
        (e.entries < 3 ? 'Practice step.' : outcome ? 'Shield gained.' : 'A shield was spent.');
      if (end) {
        const rescue = e.shields >= 1 && e.results.some(([, , , entries, hits]) => hits * 2 >= entries);
        if (e.results.length === 2) {
          const flags = [...(room.horizon || '0'.repeat(14))];
          flags[e.week - 1] = String(Math.max(+flags[e.week - 1], e.route + (rescue ? 2 : 0)));
          room.horizon = flags.join('');
          e.road = completeRoad(e.road, room.horizon);
        }
        e.ending =
          (e.results.length < 2
            ? 'Practice only · no semester change. '
            : rescue
            ? 'Rescued! '
            : 'Emergency tow · try this week again. ') +
          [...e.road].filter((v) => +v >= 3).length +
          ' / 14 systems restored.';
      }
    }
  }
  if (['energyBid', 'metropolis', 'worldCup'].includes(e.kind)) {
    if (!broad) e.friendly = true;
    e.board = e.friendly || e.kind === 'worldCup' ? undefined : ranks();
    if (e.friendly) e.reveal += ' Friendly round · standings need three entries per crew in each stage.';
  }
  if (end) {
    e.closed = true;
    delete e.lanes;
    delete e.votes;
    delete e.costs;
    delete e.solution;
  } else {
    e.stage++;
    e.prompt = prompt(e, random());
  }
}
export function crewAction(room, seat, m, random) {
  const e = room.campaign;
  if (!seat) {
    if (m.type !== 'sealCampaign' || m.extract !== undefined) return false;
    if(['decathlon','fieldMeet','orbitalBuild','districts'].includes(e.kind)&&e.stage===2&&e.group!==m.confirmGroup)return false;
    if(e.kind==='roverConvoy' && e.group!==undefined && e.stage===2 && e.group!==m.confirmGroup)return false;
    if(m.course!==undefined&&(e.kind!=='roverConvoy'||e.stage!==0||!Number.isSafeInteger(m.course)||m.course<0||!e.offers?.[m.course]))return false;
    if(!inject(e,m))return false;
    if(isWorld(e.kind)&&!permitWorld(e,m))return false;
    if(e.kind==='roverConvoy'&&e.stage===0){
      if(m.course!==undefined)e.gates=e.offers[m.course].slice();
      delete e.offers;
    }
    settle(room, e, random);
    return 'room';
  }
  if (m.type !== 'contribute' || m.move !== undefined) return false;
  const current = seat.cadet?.id === e.id;
  if (current && seat.cadet.stage === e.stage) return false;
  const slot = crew(seat.id);
  const lane = e.lanes[e.kind === 'human' ? registersFor(e, seat.id).column : slot];
  let ok;
  if(simKind(e.kind)){
    ok=scoreSimulation(e,lane,m);
    if(ok===null)return false;
  }else if(connectedGame(e.kind)){
    if(m.gates!==undefined && (e.kind!=='roverConvoy'||e.stage!==0||m.consent!==true||!validGates(m.gates)))return false;
    ok=enterConnected(e,lane,slot,m.values);
    if(ok===null)return false;
    if(m.gates&&e.offers?.length<12&&!e.offers.some(g=>g.every((v,i)=>v===m.gates[i])))e.offers.push(m.gates.slice());
  }else if(isWorld(e.kind)){
    ok=orderWorld(e,m,lane,slot);
    if(ok===null)return false;
  }else if(dispatchGame(e.kind)){
    ok=enterDispatch(e,seat.id,m.values);
    if(ok===null)return false;
  }else if(isSystems(e.kind)){
    ok=enterSystem(e,lane,seat.id,m.values);
    if(ok===null)return false;
  }else if(inOrbital(e.kind)){
    ok=enterOrbit(e,lane,slot,m.values);
    if(ok===null)return false;
  }else if(inLecture(e.kind)){
    ok=enterLecture(e,lane,slot,seat.id,m.values);
    if(ok===null)return false;
  }else if(inCampus(e.kind)){
    ok=enterCampus(e,lane,slot,m.values);
    if(ok===null)return false;
  }else if(incident(e.kind)){
    ok=enterIncident(e,m,slot,lane);
    if(ok===null)return false;
  }else if (e.kind === 'human') {
    if (!number(m.x, 0, 10000000)) return false;
    ok = m.x === compute(e, seat.id);
    if (ok) lane.total += m.x;
  } else if (e.kind === 'metropolis') {
    const score = supply(m.values, e.prompt.demand);
    if (score === null) return false;
    ok = score >= 90;
    m.values.forEach((x, j) => (lane.designs[j] += x));
  } else if (e.kind === 'energyBid') {
    if (!Array.isArray(m.values) || !isOffer(m.values, e) || m.values[1] > e.balances[slot]) return false;
    lane.total += m.values[1];
    lane.bids[m.values[0]]++;
    ok = e.costs[m.values[0]] === Math.min(...e.costs);
  } else if (e.kind === 'worldCup') {
    if (!number(m.pick, 0, 2)) return false;
    ok = m.pick === e.solution;
  } else if (!e.stage) {
    if (!number(m.pick, 0, 1)) return false;
    e.votes[m.pick]++;
    ok = true;
  } else {
    if (!number(m.x, -1000000, 1000000)) return false;
    ok = m.x === e.solution;
  }
  if(!ok&&e.misreads&&!simKind(e.kind)&&!connectedGame(e.kind)&&!isWorld(e.kind)&&!dispatchGame(e.kind)&&!inLecture(e.kind)&&!inOrbital(e.kind)&&!isSystems(e.kind)){
    const category=mistakeIndex(e,m,slot);
    if(category>=0)e.misreads[category]++;
  }
  e.entries++;
  lane.n++;
  e.hits += Number(ok);
  lane.correct += Number(ok);
  if (!current) e.participants++;
  seat.cadet = { id: e.id, stage: e.stage, passed: ok };
  return 'both';
}
export function privateCrew(e, s) {
  const c = s.cadet;
  return {
    ...(e.kind==='earthLift'&&!e.closed?{subsystem:systemFor(e,s.id)}:{}),
    ...(inCampus(e.kind)?campusSeat(e,crew(s.id)):{}),
    ...(e.kind==='sabotage' && e.stage && !e.closed ? {readings:Array.from({length:9},(_,x)=>sensor(e,crew(s.id),x))}:{}),
    ...(e.kind === 'human' && !e.closed ? { register: registersFor(e, s.id) } : {}),
    ...(c?.id === e.id && (c.stage < e.stage || e.closed)
      ? { last: { stage: c.stage, passed: c.passed } }
      : {}),
  };
}
