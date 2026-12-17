import {gate,verified} from '../src/telemetry.js';
import {
  adventure,
  allocation,
  decipher,
  designGoal,
  driveLap,
  facultyTest,
  garages,
  locks,
  raceGuide,
  startingLap,
  stages,
  validVector,
  festival,
} from '../src/festival.js';
import { specimen, checkpoint, matches } from '../src/rescue-cases.js';

const crew = (id) => (id - 1) % 4;
const int = (x, max) => Number.isInteger(x) && x >= 0 && x <= max;
const table = () => garages.map((_, club) => ({ club, points: 0 }));
const revealScore = (e) => e.standings.slice().sort((a, b) => b.points - a.points);
function assignment(online) {
  const ids = [...online].filter((x) => x > 0).sort((a, b) => a - b);
  // Split the last four 2+2 so a single student is never left over.
  const out = {};
  let n = 1;
  for (let i = 0; i < ids.length; ) {
    const size = ids.length - i === 4 ? 2 : Math.min(3, ids.length - i);
    for (let j = 0; j < size; j++) out[ids[i + j]] = [n, j, size];
    i += size;
    n++;
  }
  return out;
}
function clues(e, id) {
  const [team, part, size] = e.teams[id] || [1000 + id, 0, 1];
  const triple = (stage) => [0, 1, 2].map((i) => 2 + ((e.seed + team * (i + 3) + stage * 17 + i * 31) % 17));
  let previous = 0;
  for (let j = 0; j < e.stage; j++) previous = decipher(j, triple(j), previous);
  const digits = triple(e.stage);
  return { team, previous, digits, part, size, key: decipher(e.stage, digits, previous) };
}
// A 24-pack design must always be able to reach the 85-point target.
export function gridDemand({ kind, stage, route, charge }, roll) {
  const demand = [7 + (roll % 4), 8 + (Math.floor(roll / 7) % 4), 7 + (Math.floor(roll / 13) % 4)];
  if (kind === 'survival') demand[roll % 3] += Math.min(5, stage * 4);
  else demand[route - 1] += charge > 0 ? 2 : 5;
  return demand;
}
function challenge(e, random) {
  e.firsts = 0;
  e.hits = 0;
  e.entries = 0;
  e.best = [];
  e.chosen = [];
  e.count = 0;
  const { kind, stage: i, week } = e;
  const roll = random() % 99991;
  e.roll = roll;
  if (kind === 'grandTour') {
    const limits = Array.from(
      { length: 10 },
      (_, j) => 2 + ((Math.floor(roll / (j + 1)) + j * 7 + j * j + i) % 5),
    );
    return { title: raceGuide, limits, starter: startingLap(week) };
  }
  if (kind === 'survival' || (kind === 'mayday' && i === 2)) {
    const j = roll % 3;
    const demand = gridDemand(e, roll);
    const situation =
      kind === 'mayday'
        ? adventure[2][0]
        : i
        ? ['Air pump fault', 'Ice shortage', 'Relay overload'][j] + ' · new load on system ' + (j + 1) + '.'
        : 'Your crew has just arrived.';
    return {
      title: situation + ' ' + designGoal,
      demand,
      starter: 'samples = [8, 8, 8]  # air, water, communications',
    };
  }
  if (kind === 'faculty') {
    const n = 3 + (roll % 8),
      task = facultyTest(i, n);
    return { title: task.goal, code: task.code, problem: n };
  }
  if (kind === 'cipher')
    return {
      title:
        'Find your team by number. Exchange the three readings and each enter the same key. The previous key feeds the next lock.',
      lock: locks[i],
    };
  if (i === 0 || i === 3) return { title: adventure[i][0], choices: adventure[i].slice(1) };
  if (i === 1) {
    const { goal, starter, runner, inputs } = specimen(week, roll, 1, e.route);
    return { title: adventure[i][0] + ' ' + goal, starter, runner, count: inputs.length };
  }
  const q = checkpoint(week, roll, e.cargo, 24);
  return { title: adventure[4][0] + ' ' + q.prompt, input: q.input };
}
export function startFestival(e, online, random) {
  e.goal = Math.max(3, Math.ceil(online.size / 2));
  if (e.kind === 'faculty') e.goal = Math.min(5, Math.max(1, Math.ceil(online.size / 2)));
  if (e.kind === 'cipher') e.teams = assignment(online);
  if (['survival', 'grandTour'].includes(e.kind)) e.standings = table();
  if (e.kind === 'survival') for (const row of e.standings) row.lives = 2;
  e.charge = 0;
  e.results = [];
  e.prompt = challenge(e, random);
}
function settle(room, e, random, early) {
  const { week, kind, stage: i, entries: n, hits } = e;
  const success = n > 0 && hits >= Math.ceil(n / 2);
  e.debuts = e.firsts;
  if (e.standings) {
    // The best entry represents each crew. A first attempt can never subtract points.
    for (const row of e.standings) {
      const points = e.best[row.club]?.score || 0;
      if (kind === 'survival') {
        // Knocked out crews can earn their way back on the next redesign.
        const old = row.lives;
        row.lives = Math.min(2, Math.max(0, old + (points >= 85 ? 1 : -1)));
      }
      row.points += points;
    }
    if (kind === 'grandTour') e.replay = e.best.filter(Boolean);
    e.reveal =
      kind === 'grandTour'
        ? 'Best scoring lap from each participating crew.'
        : 'Highest scoring allocation per crew added to the standings.';
  } else if (kind === 'mayday') {
    if (i === 0 || i === 3) {
      const choice = e.count * 2 > n ? 2 : 1;
      if (i === 0) e.route = choice;
      else e.cargo = choice;
      e.reveal =
        'Course decision · ' +
        adventure[i][choice] +
        (e.count * 2 === n ? ' · default for a tie or empty ballot' : '');
    } else {
      if (success) e.charge++;
      e.reveal =
        (success ? 'Power restored.' : 'Use the backup circuit.') +
        (i === 4 ? ' Reading · ' + checkpoint(week, e.roll, e.cargo, 24).key : '');
    }
  } else if (kind === 'faculty') {
    const f = facultyTest(i, e.prompt.problem);
    const sample =
      e.chosen[0] ?? Array.from({ length: 61 }, (_, j) => j).find((x) => f.correct(x) !== f.wrong(x));
    e.reveal =
      (e.chosen.length >= e.goal ? 'Class takes this round. ' : 'Lecturer holds this round. ') +
      e.chosen.length +
      ' distinct cases. At ' +
      sample +
      ', expected ' +
      f.correct(sample) +
      ', got ' +
      f.wrong(sample) +
      '.';
    if (e.chosen.length >= e.goal) e.charge++;
  } else e.reveal = 'Lock ' + (i + 1) + ' settled. The next lock inherits each team’s key.';
  if (n >= 3 && !(kind === 'mayday' && [0, 3].includes(i))) {
    const report = [week, Object.keys(stages).indexOf(kind), i, n, hits];
    e.results.push(report);
    (room.labReport ??= []).push(report);
    if (room.labReport.length > 30) room.labReport.shift();
  }
  if (early || i + 1 === stages[kind].length) {
    e.closed = true;
    if (e.standings) {
      const eligible = revealScore(e).filter((row) => kind !== 'survival' || row.lives);
      const ranked = eligible.length ? eligible : revealScore(e);
      const winners = ranked.filter((row) => row.points === ranked[0].points);
      e.ending = !eligible.length
        ? 'No surviving crews · try a more even allocation.'
        : ranked[0].points
        ? winners.map((x) => garages[x.club]).join(' + ') +
          (winners.length > 1 ? ' share first place' : ' takes the cup')
        : 'No scoring crews yet.';
    } else if (kind === 'mayday') {
      e.ending = early
        ? 'Emergency extraction · the lander returns using its reserve.'
        : [
            'Shelter in place. The rover becomes a temporary base.',
            'Orbital tow. The crew gets home on reserve power.',
            'Safe return. The crew completes the rescue.',
            'Perfect landing. A new outpost opens.',
          ][e.charge] +
          ' ' +
          (e.cargo === 1 ? 'The seed vault supplies the next garden.' : 'The mast links the crew to Earth.');
    } else
      e.ending =
        kind === 'faculty'
          ? 'Class wins ' + e.charge + ' of 3 challenges.'
          : 'The airlock cycle is complete. Check your personal key.';
  } else {
    e.stage++;
    e.prompt = challenge(e, random);
  }
}
export function playFestival(room, seat, m, random) {
  const e = room.campaign;
  if (!seat) {
    if (m.type !== 'sealCampaign' || (m.extract !== undefined && (e.kind !== 'mayday' || m.extract !== true)))
      return false;
    settle(room, e, random, m.extract);
    return 'room';
  }
  const prior = seat.cadet?.id === e.id ? seat.cadet : null;
  if (m.type !== 'contribute' || prior?.stage === e.stage) return false;
  if (m.move !== undefined) {
    if (e.kind !== 'cipher' || m.move !== 'backup' || seat.cipherHelp === e.id * 10 + e.stage) return false;
    seat.cipherHelp = e.id * 10 + e.stage;
    return 'both';
  }
  const { kind, stage: i, prompt } = e;
  const next = { id: e.id, stage: i };
  let good = false;
  if (kind === 'grandTour' || kind === 'survival' || (kind === 'mayday' && i === 2)) {
    if (kind === 'grandTour' && e.telemetry && !verified(gate(e.week,prompt.limits),m.reading)) return false;
    const result =
      kind === 'grandTour' ? driveLap(prompt.limits, m.values) : allocation(prompt.demand, m.values);
    if (!result) return false;
    const club = crew(seat.id);
    good = kind === 'grandTour' ? result.sectors === 10 : result.score >= 85;
    if (e.standings && (!e.best[club] || result.score > e.best[club].score)) e.best[club] = { club, ...result };
    next.points = result.score;
  } else if (kind === 'faculty') {
    if (!int(m.x, 60) || !int(m.y, 100)) return false;
    const task = facultyTest(i, prompt.problem);
    good = task.correct(m.x) === m.y && task.wrong(m.x) !== m.y;
    if (good && !e.chosen.includes(m.x)) e.chosen.push(m.x);
  } else if (kind === 'cipher') {
    if (!int(m.x, 99999)) return false;
    good = m.x === clues(e, seat.id).key;
  } else if (i === 0 || i === 3) {
    if (!int(m.pick, 1)) return false;
    e.count += m.pick;
    good = true;
  } else if (i === 1) {
    const task = specimen(e.week, e.roll, 1, e.route);
    if (!validVector(m.values, task.answer.length, 1000000, -1000000)) return false;
    good = matches(m.values, task);
  } else {
    if (!Number.isSafeInteger(m.x) || Math.abs(m.x) > 1e6) return false;
    good = m.x === checkpoint(e.week, e.roll, e.cargo, 24).key;
  }
  if (!prior) e.participants++;
  e.entries++;
  if (good) e.hits++;
  const counted = good && !prompt.choices;
  if (counted && !prior?.achieved) e.firsts++;
  seat.cadet = { ...next, passed: good, achieved: !!prior?.achieved || counted };
  return 'both';
}
export function festivalSeat(e, s) {
  if (!festival(e.kind)) return {};
  const local = {},
    c = s.cadet;
  if (e.kind === 'cipher') {
    const { team, digits, part, size, previous, key } = clues(e, s.id);
    local.pieces = {
      team,
      previous,
      mine: digits.map((v, i) => (i % size === part || s.cipherHelp === e.id * 10 + e.stage ? v : null)),
      ...(e.closed ? { key } : {}),
    };
  }
  if (c?.id === e.id && (c.stage < e.stage || e.closed))
    local.last = { stage: c.stage, passed: c.passed, points: c.points };
  return local;
}
