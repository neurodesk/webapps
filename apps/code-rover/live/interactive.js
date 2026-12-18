import {
  championship,
  checkMarket,
  eventIndex,
  exchange,
  legalEntry,
  legWeeks,
  pipeline,
  stationTable,
} from '../src/interactive.js';
import { activeTactic, football, rivals } from '../src/football.js';
import { garages } from '../src/festival.js';

export function beginLecture(e, m, online) {
  e.extent = Math.max(12, ...online);
  e.width = Math.max(4, Math.min(40, Math.ceil(Math.sqrt(e.extent * 1.4))));
  if (
    Array.isArray(m.clubs) &&
    m.clubs.length === 8 &&
    m.clubs.every((v, i) => Number.isInteger(v) && v >= 0 && v <= (i < 4 ? 83 * 300 : 300))
  )
    e.clubs = m.clubs.slice();
  e.systems = [];
}

// Students receive only the program for their subsystem. Final numbers are recomputed here.
export function systems(n) {
  return [
    ['Fuel mass', 'print(' + n + ' * 3 + 1)', n * 3 + 1],
    ['Clock', 'ticks = "' + n + '"\nprint(int(ticks) + 5)', n + 5],
    ['Valves', 'def vent(p):\n    return p - 3\nprint(vent(' + n + '))', n - 3],
    ['Alarm', 'p = ' + n + '\nif p < 9:\n    p = p + 4\nprint(p)', n < 9 ? n + 4 : n],
    ['Cargo', 'a = [4, ' + n + ', 3]\nb = a\nb[1] += 2\nprint(a[1])', n + 2],
    ['Telemetry', 's = 0\nfor x in range(1, ' + n + ', 2):\n    s += x\nprint(s)', Math.floor(n / 2) ** 2],
    ['Filter', 'air = {"O2": ' + n + '}\nprint(air.get("N2", 4) + air["O2"])', 4 + n],
    [
      'Solar panel',
      'import numpy as np\na = np.array([[2, ' + n + '], [1, 3]])\nprint(a[:, 1].sum())',
      n + 3,
    ],
    ['Tank sensors', 'import numpy as np\nx = np.array([1, ' + n + ', 3])\nprint(x[x > 2].sum())', n + 3],
    ['Model drift', 'print(round(abs(' + n + ' - 20) / 20 * 100))', 5 * (20 - n)],
    ['Velocity', 'x = [2, 4, ' + (n * 2 + 4) + ']\nprint((x[2] - x[1]) / 2)', n],
    [
      'Battery',
      'class Pack:\n    def __init__(self):\n        self.q = ' + n + '\na = Pack()\na.q -= 2\nprint(a.q)',
      n - 2,
    ],
    [
      'Cooling',
      'water = 1\nfor flow in [-4, ' + n + ', -1]:\n    water = max(0, water + flow)\nprint(water)',
      n - 1,
    ],
    [
      'Guidance',
      'charge = ' +
        n +
        '\nfor cost in [2, 3, 20, 1]:\n    if cost > charge:\n        break\n    charge -= cost\nprint(charge)',
      n - 5,
    ],
  ];
}
function assignment(e, id) {
  const list = legWeeks[e.stage];
  return list[(id - 1) % list.length];
}
export function systemFor(e, id) {
  const week = assignment(e, id),
    [title, code] = systems(6 + (e.roll % 9))[week - 1];
  return { week, title, code };
}
export function lecturePrompt(e, roll) {
  const i = e.stage;
  if (e.kind === 'matrixLive') {
    const w = e.width,
      column = 1 + (roll % (w - 1)),
      limit = 4 + (roll % 4),
      shift = 1 + (roll % 3);
    const expr = ['a[:, ' + column + ']', 'a > ' + limit, 'a + np.arange(' + w + ') + ' + shift][i];
    return {
      title: [
        'Send 1 if your cell is selected, otherwise 0.',
        'Send your mask value as 1 or 0.',
        'Send your new cell value. The row vector repeats on each row.',
      ][i],
      code:
        'import numpy as np\nrows = ' +
        Math.ceil(e.extent / w) +
        '\na = np.arange(rows * ' +
        w +
        ').reshape(rows, ' +
        w +
        ') % 10\n' +
        expr,
      demand: [w, column, limit, shift, e.extent],
      starter: 'answer = -1  # replace with your prediction',
    };
  }
  if (e.kind === 'stockBots') {
    let state = roll;
    e.news = Array.from({ length: 16 }, (_, t) => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return [-2, -1, -1, 0, 1, 1, 2][state % 7] + (t < 4 ? [1, -1, 0][i] : t >= 12 ? [0, 1, 2][i] : 0);
    });
    return {
      title: [
        'Early demand for solar cells rises.',
        'An incoming storm depresses early prices.',
        'The settlement orders spare parts late.',
      ][i],
      code: 'Cash 30 · inventory 0–3 · 16 ticks · opening price 10\nband 0 below 9, 1 at 9–11, 2 above 11\nrising and holding are booleans. Return −1 sell, 0 hold, 1 buy.',
      starter:
        'def trade(band, rising, holding):\n    # Think about when to buy AND when to sell.\n    return 0',
    };
  }
  if (e.kind === 'pitchLeague')
    return {
      title: 'Program your keeper and striker. Crew decisions play both halves.',
      code:
        '0 wait · 1 chase · 2 shoot · 3 guard · 4 pass\nMatch ' +
        (i + 1) +
        ' of 3 · every crew meets every other crew once.',
    };
  if (e.kind === 'factoryLine')
    return {
      title: 'Build one function. Each station receives the last station’s output.',
      code: 'Inputs 0–5 → Feed → Cut → Coat → Inspect\nThe belt tests all six inputs. Compare the output with the specification.',
      starter: 'def station(x):\n    return 0  # replace this line',
    };
  if (e.kind === 'detectiveLab') {
    const base = 6 + (roll % 12),
      delta = 1 + ((roll >>> 6) % 5),
      bad = 1 + ((roll >>> 12) % 6);
    const observed = Array.from({ length: 8 }, (_, t) => base + t * delta);
    e.solution = [bad, observed[bad]];
    observed[bad] += [-observed[bad], delta + 1, -delta][i];
    return {
      title: [
        'An air sensor dropped a packet.',
        'A fuel gauge drifted above its calibration.',
        'A wheel encoder repeated a reading.',
      ][i],
      code:
        'One bad record. Times start at zero. Identify its index and the expected value.\nBase ' +
        base +
        ' · increase ' +
        delta +
        ' per second.',
      demand: observed,
      starter:
        'readings = [' +
        observed.join(', ') +
        ']\nbase, step = ' +
        base +
        ', ' +
        delta +
        '\nindex = -1\ncorrected = -1',
    };
  }
  e.tests = legWeeks[i].map(() => [0, 0]);
  return {
    title: 'Restore all 14 flight systems. Predict the number your subsystem prints.',
    code:
      'This stage · ' +
      legWeeks[i].map((w) => 'W' + w).join(' / ') +
      '\nRestore a majority of staffed systems for liftoff. Each needs three replies and more than half correct. Small groups use backup power.',
    starter: 'answer = -1  # work it out before running',
  };
}

function addBallot(lane, v, low, high) {
  lane.options ??= v.map(() => Array(high - low + 1).fill(0));
  v.forEach((x, j) => lane.options[j][x - low]++);
}
function ballot(lane, low) {
  return lane.options.map((counts) => counts.indexOf(Math.max(...counts)) + low);
}
export function enterLecture(e, lane, slot, id, v) {
  if (!legalEntry(e.kind, v)) return null;
  switch (e.kind) {
    case 'matrixLive': {
      const [w, c, t, d] = e.prompt.demand;
      const x = (id - 1) % w,
        value = (id - 1) % 10;
      e.extent = Math.max(e.extent, id);
      return v[0] === [Number(x === c), Number(value > t), value + x + d][e.stage];
    }
    case 'stockBots':
      addBallot(lane, v, -1, 1);
      return exchange([v], checkMarket).wealth[0] > 30;
    case 'pitchLeague':
      if (!activeTactic(v)) return null;
      addBallot(lane, v, 0, 4);
      return football(v, rivals[e.stage], e.roll).points >= 50;
    case 'factoryLine':
      addBallot(lane, v, 0, 5);
      return stationTable(slot, e.stage).every((x, j) => v[j] === x);
    case 'detectiveLab':
      return v.every((x, j) => x === e.solution[j]);
    case 'earthLift': {
      const w = assignment(e, id);
      const correct = v[0] === systems(6 + (e.roll % 9))[w - 1][2];
      const bin = e.tests[legWeeks[e.stage].indexOf(w)];
      bin[0]++;
      if (correct) bin[1]++;
      return correct;
    }
  }
}

function match(a, b, roll) {
  const { goals, frames } = football(a, b, roll, true);
  // A bounded positional replay. No executable content, player identity or decision table.
  const film = frames
    .filter((f, i) => i % 6 === 0 || f.scored >= 0 || i === frames.length - 1)
    .map((f) =>
      String.fromCharCode(
        ...[...f.bots.flat(), f.x, f.y].map((n) => Math.max(0, Math.min(100, Math.round(n))) + 160),
      ),
    )
    .join('');
  return { goals, film };
}
function playMatches(e, broad, r, points) {
  const pairs = [
    [
      [0, 1],
      [2, 3],
    ],
    [
      [0, 2],
      [1, 3],
    ],
    [
      [0, 3],
      [1, 2],
    ],
  ][e.stage];
  r.frames = [];
  r.values = [];
  const teams = e.lanes.map((l, k) => (broad ? ballot(l, 0) : rivals[k % 3]));
  r.text = pairs
    .map(([a, b]) => {
      const {
        goals: [x, y],
        film,
      } = match(teams[a], teams[b], e.roll);
      r.frames.push(film);
      r.values.push(a, b, x, y);
      points[a] = x > y ? 100 : x === y ? 50 : 0;
      points[b] = y > x ? 100 : x === y ? 50 : 0;
      return garages[a] + ' ' + x + ' – ' + y + ' ' + garages[b];
    })
    .join(' · ');
}
function record(room, e) {
  const game = eventIndex(e.kind);
  const table = (room.raceTable ??= []);
  let row = table.find(([w, g]) => w === e.week && g === game);
  if (!row) {
    row = [e.week, game, 0, 0, 0, 0];
    table.push(row);
  }
  e.points.forEach((v, i) => (row[2 + i] = Math.max(row[2 + i], v)));
  const prior = e.clubs ?? Array(8).fill(0);
  e.totals = e.points.map((_, i) => prior[i] + Math.max(row[2 + i], prior[4 + i]));
}

export function settleLecture(room, e, broad) {
  const stage = e.stage;
  const r = (e.playback = { stage });
  const points = e.lanes.map((l) => (l.n ? Math.round((100 * l.correct) / l.n) : 0));
  if (e.kind === 'matrixLive') {
    r.values = [...e.prompt.demand.slice(0, 4), e.extent];
    r.text =
      e.prompt.code.split('\n').at(-1) +
      ' · ' +
      [
        'Select one column across every row.',
        'Equality does not pass this strict mask.',
        'Each column adds the same offset across all rows.',
      ][stage];
  } else if (e.kind === 'stockBots') {
    const tables = e.lanes.map((l) => (broad ? ballot(l, -1) : [1, 0, 1, 0, 0, 0, 0, 0, 0, -1, 0, -1]));
    const { series, wealth } = exchange(tables, e.news);
    r.values = series;
    r.text = 'Closing value · ' + wealth.map((v, k) => garages[k] + ' ' + v).join(' / ');
    wealth.forEach((v, k) => (points[k] = Math.min(100, Math.max(0, 50 + 3 * (v - 30)))));
    delete e.news;
  } else if (e.kind === 'pitchLeague') playMatches(e, broad, r, points);
  else if (e.kind === 'factoryLine') {
    const ideal = e.lanes.map((_, k) => stationTable(k, stage));
    const actual = broad ? e.lanes.map((l) => ballot(l, 0)) : ideal;
    const output = pipeline(actual),
      expected = pipeline(ideal);
    r.values = output.flat();
    r.text =
      'Outputs ' +
      output.map((v) => v.at(-1)).join(' / ') +
      ' · target ' +
      expected.map((v) => v.at(-1)).join(' / ') +
      ' · ' +
      output.filter((p, i) => p.at(-1) === expected[i].at(-1)).length +
      ' of 6 finished parts to spec.';
  } else if (e.kind === 'detectiveLab') {
    r.values = [...e.prompt.demand, ...e.solution];
    r.text =
      'At second ' +
      e.solution[0] +
      ' the instrument should have read ' +
      e.solution[1] +
      '. Compare each reading with base + step × time.';
  } else {
    for (const [n, correct] of e.tests) e.systems.push(n < 3 ? 0 : correct * 2 > n ? 2 : 1);
    r.values = e.systems.slice();
    r.text =
      e.systems.filter((v) => v === 2).length +
      ' restored · ' +
      e.systems.filter((v) => v === 1).length +
      ' on reserve · ' +
      e.systems.filter((v) => !v).length +
      ' on automatic backup.';
    delete e.tests;
  }
  if (!broad) e.friendly = true;
  e.reveal =
    (!broad
      ? 'Practice · ' +
        (['pitchLeague', 'stockBots', 'factoryLine'].includes(e.kind) ? 'example teams · ' : '')
      : '') + r.text;
  if (e.friendly) e.reveal += ' Standings need three entries per crew in every stage.';
  else {
    points.forEach((v, i) => (e.points[i] += v));
    e.board = e.points.map((points, club) => ({ club, points })).sort((a, b) => b.points - a.points);
  }
  if (e.friendly) delete e.board;
  if (stage === 2) {
    if (!e.friendly) record(room, e);
    e.ending = 'Three stages complete.';
    if (e.kind === 'earthLift') {
      const restored = e.systems.filter((x) => x === 2).length;
      const reserve = e.systems.filter((x) => x === 1).length;
      e.ending =
        restored + reserve === 0
          ? 'Training launch · all systems on automatic backup.'
          : restored <= reserve
            ? 'Launch on hold · repair the amber systems and try again.'
            : restored === 14
              ? 'All systems online · liftoff!'
              : 'Liftoff on backup power · revisit the amber systems.';
    }
    delete e.clubs;
  }
}
