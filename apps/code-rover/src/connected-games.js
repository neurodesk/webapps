import {solarChange,weatherAt} from './terrain-course.js';
// Public, deterministic training models. A room accepts numbers, never Python.
export const connectedGames = [
  ['relayRescue', 'Mars · cascading emergency'],
  ['roverConvoy', 'Autonomous rover league'],
];
export const connectedRounds = {
  relayRescue: ['Blackout', 'Flooded rail', 'Lost signal'],
  roverConvoy: ['Ridge survey', 'Heavy freight', 'Endurance final'],
};
export const connectedGame = (k) => Object.hasOwn(connectedRounds, k);
export const stations = ['Power', 'Water', 'Transit', 'Radio'];
export const connectedView = (e) => {
  if (!connectedGame(e.kind)) return {};
  const { atlas, works, carry, history } = e;
  return {
    atlas,
    works,
    ...(e.kind==='relayRescue'&&e.climate?{climate:true,...(e.closed?{starts:e.starts?.map(row=>row.slice())}:{})}:{}),
    carry: carry?.slice(),
    ...(e.kind==='relayRescue'&&e.habitat?{habitat:e.habitat}:{}),
    grid:e.grid?.slice(),
    ...(e.kind==='roverConvoy'&&e.history.length?{courses:e.courses?.map(r=>r.slice())}:{}),
    ...(e.closed&&e.board&&e.podium?{podium:e.podium.map(({club,qualifying,finish,points})=>({club,qualifying,finish,points}))}:{}),
    history: history.map((shift) => shift.map((row) => row.slice())),
  };
};
export function sensors(i) {
  return [Math.floor(i / 4), (i >> 1) % 2, i % 2];
}
export function limit(i, stage) {
  const [slope, load, dust] = sensors(i);
  return Math.max(1, 4 - slope - load * (stage === 1 ? 2 : 1) - dust * (stage === 2 ? 2 : 1));
}
export function service(load, desk, stage) {
  const boost = [0, 1, 3][stage];
  return Math.min(9, load + [2, 1, 0, 1][desk] + (stage && desk === boost ? 2 : 0));
}
export function rule(e, j) {
  if (e.kind === 'roverConvoy')
    return (
      (e.stage===2?'Recover for one extra second after overspeed. ':'')+'Start at 4 m/s. Subtract slope, ' +
      (e.stage === 1 ? 2 : 1) +
      ' per load and ' +
      (e.stage === 2 ? 2 : 1) +
      ' per dust flag. Minimum safe limit 1. Exceeding it stops the rover for that second. Aim for at least 90% of the ideal distance.'
    );
  return (
    stations[j] +
    ' · Add ' +
    service(0, j, e.stage) +
    ' to each load. Limit each setting to 9. Match all six loads. Power errors cost reserve. Other errors add faults.'
  );
}
export function programme(e, source) {
  return (
    source +
    (e.week < 3
      ? '\nsamples = list(plan)'
      : e.kind === 'roverConvoy'
        ? '\nsamples = [drive(s, l, d) for s, l, d in ' +
          JSON.stringify(Array.from({ length: 12 }, (_, i) => sensors(i))) +
          ']'
        : '\nsamples = [control(load) for load in ' + JSON.stringify(e.prompt.demand) + ']')
  );
}
export function starter(e) {
  const rover = e.kind === 'roverConvoy';
  if (e.week < 3)
    return (
      'plan = [' +
      Array(rover ? 12 : 6)
        .fill(-1)
        .join(', ') +
      ']'
    );
  return rover ? 'def drive(slope, load, dust):\n    return -1' : 'def control(load):\n    return -1';
}
export function validPolicy(k, v) {
  const rover = k === 'roverConvoy';
  if (!Array.isArray(v) || v.length !== (rover ? 12 : 6) || Object.keys(v).length !== v.length) return false;
  for (const n of v)
    if (!Number.isSafeInteger(n) || n < 0 || Object.is(n, -0) || n > (rover ? 4 : 9)) return false;
  return true;
}
// Each sector takes one second. Every sensor combination occurs at least once.
export function drive(e, v) {
  let recovering=false;
  let distance = 0,
    best = 0;
  const rows = e.prompt.demand.map((i) => {
    const safe = limit(i, e.stage),
      speed = v[i];
    best += safe;
    const stopped=recovering;
    distance += stopped||speed > safe ? 0 : speed;
    recovering = !stopped && speed>safe && e.stage===2 && e.prompt.demand.length===48;
    return [i, speed, safe, distance, best,stopped];
  });
  return { rows, heat:e.stage, points: Math.round((100 * distance) / best), ok: 10 * distance >= 9 * best };
}
export function baseline(e, j) {
  return e.prompt.demand.map((x) => service(x, j, e.stage));
}
// Six hours, four control desks. Stored energy and backlog are carried into the next shift.
// A repaired supply can clear two old faults per hour, even after a complete outage.
export function cascade(e, plans) {
  let [power, water, traffic, radio] = e.carry;
  const capacity = 6 + Math.min(4, [...e.works].filter(Number).length);
  const ideal = stations.map((_, j) => baseline(e, j));
  const rows = e.prompt.demand.map((_, h) => {
    if(h<(e.offset??0))return null;
    const [p, w, t, r] = plans.map((v, j) => Math.abs(v[h] - ideal[j][h]));
    const change=e.climate?solarChange[weatherAt(e.week,e.stage,h)]:0;
    power = Math.max(0, Math.min(capacity, power + 2 + change + Number(power === 0) - p - Number(radio > 0) - Number(traffic > 2)));
    water = Math.max(0, Math.min(4, water - 2 + w + 3 * Number(!power)));
    traffic = Math.max(0, Math.min(4, traffic - 2 + t + 3 * Number(water > 1)));
    radio = Math.max(0, Math.min(4, radio - 2 + r + 3 * Number(traffic > 1)));
    return [power, water, traffic, radio];
  });
  return { rows:rows.slice(e.offset??0), ok: power > 0 && water + traffic + radio === 0 };
}
export function connectedPractice(k, i, w) {
  const a = 2 + (w % 3);
  if (k === 'roverConvoy') {
    const cost = i ? 2 : 1;
    return {
      code: 'speed = 4 - 1 - ' + cost + '\nprint(speed)',
      answer: String(3 - cost),
      why:
        'Deduct the slope once and then the ' +
        (i === 2 ? 'dust' : 'load') +
        ' penalty. Check the safe limit before moving.',
    };
  }
  const n = service(0, [0, 1, 3][i], i);
  return {
    code: 'load = ' + a + '\nprint(load + ' + n + ')',
    answer: String(a + n),
    why:
      'Calculate the ' +
      ['power', 'pump', 'radio'][i] +
      ' setting before applying the cap. Explain what happens downstream if the desk falls short.',
  };
}
