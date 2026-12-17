import {crewGames} from './constellation.js';
import {festival,festivalGames,festivalView} from './festival.js';
import {inStudio,studioGames,studioScreen} from './live-rescue.js';
import {odysseyGame,screenOdyssey} from './odyssey-live.js';
import {controlGames,controlKind,publicControl} from './mission-control.js';
import {classrooms,inClass,campusView} from './campus.js';
import {isLeague,activityView,events} from './league.js';
import {activities, fleet, fleetView} from './fleet.js';
import {tournament,contestView,contests} from './contests.js';
import { diagnostic } from './voyage-data.js';

export const campaigns = [
  ['diagnose', 'Pre-lecture check'],
  ['demo', 'Code along'],
  ['relay', 'Mission Relay'],
  ['breakCode', 'Break My Code'],
  ['olympics', 'Rover Olympics'],
  ...contests,
  ['market', 'Code Trading'],
  ...activities,
  ...events,
  ...classrooms, ...controlGames,
  ['football','Robot football · tutorial cup'],
  ['compare','Two explanations · opt-in comparison'],
  ...studioGames, ...festivalGames, ...crewGames,
];
export const titleOf = (kind) => campaigns.find(([k]) => k === kind)?.[1];
export const squads = ['Sensors', 'Modelling', 'Flight control'];
export {relayStations, relayTask} from './relay.js';

export function faulty({ seed, week }) {
  const n = 5 + (seed % 17);
  const tests = [
    [
      'Charge one credit per started block of ' + n + ' units. Zero needs no credits.',
      '(x + ' + (n - 2) + ') // ' + n,
      (x) => Math.ceil(x / n),
      (x) => Math.floor((x + n - 2) / n),
    ],
    [
      'Flag with 1 exactly when the reading is at least ' + n + '. Otherwise return 0.',
      'int(x > ' + n + ')',
      (x) => +(x >= n),
      (x) => +(x > n),
    ],
    [
      'Limit output to ' + n + ' even at overload.',
      'x if x <= ' + n + ' else ' + (n - 1),
      (x) => Math.min(n, x),
      (x) => (x <= n ? x : n - 1),
    ],
    [
      'Every ' + n + 'th day is a maintenance day, including day 0. Return 1 on maintenance days, else 0.',
      'int(x > 0 and x % ' + n + ' == 0)',
      (x) => +(x % n === 0),
      (x) => +(x > 0 && x % n === 0),
    ],
    ['Use the distance from ' + n + ' in either direction.', 'x - ' + n, (x) => Math.abs(x - n), (x) => x - n],
  ];
  const [goal, expr, correct, wrong] = tests[(seed + week) % tests.length];
  const ok = (x, y) => Number.isInteger(x) && x >= 0 && x <= 60 && correct(x) === y && wrong(x) !== y;
  const example = Array.from({ length: 61 }, (_, i) => i).find((x) => ok(x, correct(x)));
  return { code: 'def measure(x):\n    return ' + expr, goal, correct, wrong, ok, example };
}
export const disciplinesOfPlay = ['Accuracy', 'Efficiency', 'Reliability', 'Creativity'];
export function olympics(e) {
  const target = 24 + ((e.seed + e.week) % 17);
  const prefix = 'goal = ' + target + '\n';
  const goal =
    'Land near ' +
    target +
    ' m in eight seconds. Set samples to eight whole speeds from 1 to 7 m/s. Accuracy rewards distance, efficiency penalises squared speed, reliability tests each one-second engine outage and creativity rewards distinct speeds. All four penalise missing the target.';
  function scores(a) {
    if (!Array.isArray(a) || a.length !== 8 || !a.every((v) => Number.isInteger(v) && v >= 1 && v <= 7))
      return null;
    const distance = a.reduce((s, v) => s + v, 0);
    const miss = 10 * Math.abs(distance - target);
    const penalty = a.reduce((s, v) => s + v * v, 0);
    const maxLoss = Math.max(...a.map((v) => Math.abs(distance - v - target)));
    return [100 - miss, 300 - penalty - miss, 200 - 10 * maxLoss - miss, 20 * new Set(a).size - miss];
  }
  return {
    prefix,
    goal,
    scores,
    starter: 'samples = [3] * 8',
    solution: 'samples = [goal // 8 + int(i < goal % 8) for i in range(8)]',
  };
}

export const diagnosticSet = (e) => [0, 1, 2].map((i) => diagnostic(e.week, (e.seed + i) % 3));
export function codeTrade(n, expr) {
  return 'def tool_' + n + '(x):\n    return ' + expr;
}
export const usableDemo = (code) =>
  typeof code === 'string' &&
  code.length <= 3200 &&
  code.trim().length > 0 &&
  !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(code.replace(/[\n\t]/g, ''));

// Explicit allowlist shared by the student feed and the one-way projector.
export function screenCampaign(e) {
  const { id, kind, week, stage, closed, participants, entries } = e;
  const out = { id, kind, week, stage, closed, participants, entries };
  if(festival(kind))return festivalView(e);
  if(inStudio(kind))return studioScreen(e);
  if(odysseyGame(kind))return screenOdyssey(e);
  if(controlKind(kind))return {...out,...publicControl(e)};
  if(inClass(kind))return {...out,...campusView(e)};
  if(isLeague(kind))return {...out,...activityView(e)};
  if(fleet(kind))return {...out,...fleetView(e)};
  if(tournament(kind))return {...out,...contestView(e)};
  if (kind === 'demo') return { ...out, code: e.code, version: e.version, ...(e.spot?{spot:e.spot}:{}) };
  if (kind === 'market') return { ...out, full: e.full, tools: e.tools.map(({ n, expr }) => ({ n, expr })) };
  if (kind === 'diagnose') {
    const cards = e.cards.map(({ code, options }) => ({ code, options }));
    return {
      ...out,
      cards,
      ...(closed && e.summary
        ? { summary: e.summary.map(({ answer, why }) => ({ answer, why })), advice: e.advice }
        : {}),
    };
  }
  if(!['relay','olympics','breakCode'].includes(kind))return out;
  out.seed = e.seed;
  if (kind === 'relay')
    return { ...out, input: e.input, completed: e.completed, remaining: e.remaining, handoff: e.handoff };
  if (closed && e.winners) out.winners = e.winners.map(({ name, score }) => ({ name, score }));
  return out;
}
