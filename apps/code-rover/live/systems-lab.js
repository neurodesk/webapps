import {
  cities,
  joinGrid,
  countLinks,
  roleIndex,
  chapterStart,
  systemsRounds,
  validEntry,
  driveCycle,
  transferCase,
} from '../src/systems-lab.js';

export function launchSystems(room, e, m) {
  const r = e.seed;
  e.grid = joinGrid(m.grid, room.grid);
  if (e.kind === 'districts') e.group = m.group;
  e.baton = 0;
  if (e.kind === 'inquiry') {
    const start = 12 + (r % 10),
      step = 2 + ((r >>> 5) % 4),
      at = (r >>> 10) % 6,
      drift = (((r >>> 16) % 5) + 1) * (r & 1 ? 1 : -1);
    const readings = Array.from({ length: 6 }, (_, j) => start + step * j + (j === at ? drift : 0));
    e.incident = { at, drift, readings, start, step };
  }
  if (e.kind === 'examCrew') {
    const rows = 4 + (r % 6),
      cols = 5 + ((r >>> 6) % 5);
    // LCM(3..7) exceeds every possible replacement count, including 60.
    const sizes = [3, 4, 5, 6, 7].filter((c) => (rows * cols - 3) % c !== 0);
    e.exam = [rows, cols, sizes[(r >>> 11) % sizes.length]];
  }
  if (e.kind === 'allSystems') {
    e.dispatch={prior:(m.heritage||0)|(room.relays||0)|(room.stars||0)|e.grid.reduce((a,b)=>a|b,0),repairs:0};
    e.restored = 0;
    e.reserve = 0;
  }
}
const names = [
  'Strain gauges on a model bridge · microstrain',
  'Satellite telemetry · signal units',
  'Power station meter bank · kW',
];
const equation = (i, a, b, x) => [a * x + b, a + x * b, x + b - a][i];
export function systemPrompt(e, r) {
  const i = e.stage,
    k = e.kind,
    a = 3 + (r % 7),
    b = 2 + ((r >>> 6) % 4);
  const p = { title: systemsRounds[k][i], starter: 'answer = None' };
  if (k === 'inquiry') {
    const { at, drift, readings, start, step } = e.incident;
    const incident = names[(e.week - 1) % 3];
    const tasks = [
      'Which instrument index is off the reference line?',
      'Find its signed bias (observed minus expected).',
      'The same faulty meter now reads ' + (30 + a) + '. Correct the reading using its bias.',
    ];
    p.code =
      incident +
      '\nSynthetic readings, indices 0 to 5\n' +
      readings.join('   ') +
      '\nExpected at j = ' +
      start +
      ' + ' +
      step +
      ' * j. Exactly one instrument has a constant bias.\n' +
      tasks[i];
    if (e.week >= 5)
      p.starter =
        'readings = [' + readings.join(', ') + ']\nstart = ' + start + '\nstep = ' + step + '\nanswer = None';
    e.solution = [at, drift, 30 + a - drift][i];
    e.reason = [
      'Compare each sample with the reference at the same index.',
      'At index ' + at + ' subtract ' + (start + at * step) + ' from ' + readings[at] + '.',
      'Remove the offset, including its sign.',
    ][i];
  } else if (k === 'refute') {
    p.code =
      'Find an integer x from −12 to 12 where the two outputs differ. Send x in answer.\n' +
      [
        'Expected: int(x >= ' + a + ')\nCandidate: int(x > ' + a + ')',
        'Expected: abs(x - ' + a + ')\nCandidate: x - ' + a,
        'Expected: (abs(x) + ' + (b - 1) + ') // ' + b + '\nCandidate: abs(x) // ' + b,
      ][i];
    e.solution = Array.from({ length: 25 }, (_, j) => j - 12).filter(
      (x) => [x === a, x < a, Math.abs(x) % b !== 0][i],
    );
    e.reason = [
      'Check exactly at the threshold.',
      'Below the reference the signed difference is negative.',
      'A remainder needs an extra container.',
    ][i];
    p.starter = 'x = 0\n# Change x and send the test input\nanswer = None';
  } else if (k === 'gridOps') {
    const input = i ? e.baton : 20 + a + countLinks(e.grid[0]);
    p.code =
      [
        'Solar array delivers ' +
          input +
          ' units. Protect ' +
          b +
          ' for life support. How many can run the pumps?',
        'Pumps have ' +
          input +
          ' power units. Each produces ' +
          b +
          ' litres. Set aside ' +
          a +
          ' litres for cooling. How many litres remain?',
        'Electrolysis has ' +
          input +
          ' litres. One full tank takes ' +
          b +
          ' litres. How many full tanks can ship?',
      ][i] + '\nThe class controls the next supply. A missed target uses a smaller reserve.';
    p.starter = 'supply = ' + input + '\nanswer = None';
    e.solution = [input - b, input * b - a, Math.floor(input / b)][i];
    e.reason = [
      'Protect the reserve before dispatch.',
      'Multiply by yield before deducting cooling water.',
      'Ignore a partial tank.',
    ][i];
  } else if (k === 'relayLab') {
    const x = i ? e.baton : a;
    // Leave at least one payload unit even if every channel handed off a backup.
    const cost = i === 2 ? Math.min(a, x + b - 1) : a;
    p.code =
      'Calculate your assigned channel. Each channel with at least three entries and half correct passes its result to the next leg. Otherwise it passes one backup unit.';
    p.choices = ['Port', 'Centre', 'Starboard'].map(
      (name, j) =>
        name +
        ' · ' +
        [a + j + ' * ' + x + ' + ' + b, a + ' + ' + x + ' * ' + (b + j), x + ' + ' + (b + j) + ' - ' + cost][
          i
        ],
    );
    e.solution = [0, 1, 2].map((j) => equation(i, i === 0 ? a + j : cost, i === 0 ? b : b + j, x));
    e.roles = [0, 0, 0].map(() => [0, 0]);
    e.reason = 'Compute each channel separately, then add the three handoffs.';
  } else if (k === 'examCrew') {
    const [l, w, capacity] = e.exam;
    const remaining = l * w - 3;
    p.code =
      'A ' +
      l +
      ' by ' +
      w +
      ' instrument grid needs one cable per cell. Three cells have working cables. A shuttle holds ' +
      capacity +
      ' cables.\n' +
      [
        'How many cells are there?',
        'How many full shuttle loads of replacement cables are required, excluding a partial load?',
        'How many trips deliver all replacement cables, including a partial load?',
      ][i];
    e.solution = [l * w, Math.floor(remaining / capacity), Math.ceil(remaining / capacity)][i];
    e.reason = [
      'Count all grid cells first.',
      'Exclude the three working cells and use floor division.',
      'Include an extra trip only when there is a remainder.',
    ][i];
  } else if (k === 'autoRover') {
    const wind = (r >>> 7) % 3;
    p.demand = [wind];
    p.code =
      'Write drive(surface, low) for the autonomous rover. Surface codes are 0, 1, 2. Low charge is 1 or 0. Today’s wind offset is ' +
      wind +
      '.\nHazard = (surface + offset) % 3. Maximum progress at speed 2 minus hazard minus low, with a floor of 0. Return an integer speed 0–2. Each of six states earns 10, 4 or 0 points for a speed error of 0, 1 or 2. Target 54/60.';
    p.starter = 'def drive(surface, low):\n    offset = ' + wind + '\n    return None';
    e.reason =
      i === 2
        ? 'One perfect policy uses max(0, 2 - (surface + offset) % 3 - low).'
        : 'Wrap the hazard before subtracting the low-charge penalty.';
  } else if (k === 'districts') {
    const district = e.group % 4,
      source = (district + 3) % 4;
    const links = countLinks(e.grid[source]);
    const supply = a + links;
    p.code =
      cities[district] +
      ' receives from ' +
      cities[source] +
      '.\n' +
      links +
      (links === 1 ? ' existing connection and ' : ' existing connections and ') +
      a +
      ' backup crates. ' +
      [
        'How many crates arrive in total?',
        'Lose ' + b + ' units after unloading 2 units per crate. How many units remain?',
        'Each crate becomes 3 units. How many complete routes can you run at ' + b + ' units per route?',
      ][i] +
      '\nPass the three heats as a class to link this city for Week ' +
      e.week +
      '.';
    e.solution = [supply, supply * 2 - b, Math.floor((supply * 3) / b)][i];
    e.reason = [
      'Combine existing connections with backup crates.',
      'Apply the loss after conversion.',
      'Divide the converted supply into whole routes.',
    ][i];
  } else if (k === 'allSystems') {
    const count = i === 2 ? 4 : 5;
    const questions = Array.from({ length: count }, (_, j) =>
      transferCase(chapterStart(i) + j, (r >>> j) % 1000),
    );
    p.choices = questions.map((q, j) => 'W' + (chapterStart(i) + j) + ' · ' + q.name + ' · ' + q.prompt);
    p.code =
      'All 14 weekly systems must reach home port. Solve the system assigned to you. A small or missing group gets a reserve system.';
    e.solution = questions.map((q) => q.answer);
    e.roles = questions.map(() => [0, 0]);
    e.reason = 'Review the released values before docking the next systems.';
  }
  return p;
}

export function enterSystem(e, lane, id, v) {
  if (!validEntry(e.kind, v)) return null;
  if (e.kind === 'autoRover') {
    const points = driveCycle(v, e.prompt.demand[0]).reduce((a, b) => a + b, 0);
    lane.total += points;
    return points >= 54;
  }
  if (e.roles) {
    const j = roleIndex(id, e.stage, e.roles.length),
      hit = e.solution[j] === v[0];
    e.roles[j][0]++;
    e.roles[j][1] += Number(hit);
    return hit;
  }
  return e.kind === 'refute' ? e.solution.includes(v[0]) : v[0] === e.solution;
}

export function closeSystem(room, e, broad) {
  const i = e.stage,
    k = e.kind,
    end = i === 2,
    success = e.entries >= 3 && 2 * e.hits >= e.entries;
  if (!broad) e.friendly = true;
  if (!e.friendly) {
    e.points = e.points.map(
      (p, j) =>
        p +
        Math.round(
          k === 'autoRover' ? e.lanes[j].total / e.lanes[j].n : (100 * e.lanes[j].correct) / e.lanes[j].n,
        ),
    );
    e.board = e.points.map((points, club) => ({ club, points })).sort((a, b) => b.points - a.points);
  } else delete e.board;
  const key =
    k === 'refute'
      ? 'One counterexample · ' + e.solution[0]
      : k === 'autoRover'
        ? 'Heat complete'
        : 'Reference · ' + [e.solution].flat().join(' / ');
  e.reveal = key + '. ' + e.reason;
  if (k === 'gridOps') {
    e.baton = success ? e.solution : Math.max(1, Math.floor(e.solution * 0.75));
    e.reveal += ' ' + (success ? 'Full output' : 'Backup output') + ' · ' + e.baton + '.';
    if (end) e.ending = e.baton + ' oxygen tanks ready for dispatch.';
  }
  if (e.roles) {
    const ok = e.roles.map(([n, h]) => n >= 3 && h * 2 >= n);
    if (k === 'relayLab') {
      e.baton = e.solution.reduce((t, x, j) => t + (ok[j] ? x : 1), 0);
      e.reveal +=
        ' Payload ' +
        e.baton +
        ' · each channel with fewer than three entries or below half correct passes one backup unit.';
      if (end) e.ending = 'Relay complete · combined launch payload ' + e.baton + '.';
    } else {
      ok.forEach((hit,j)=>{
        if (hit) {
          e.restored++;
          if(e.dispatch)e.dispatch.repairs|=1<<(chapterStart(i)+j-1);
        }else e.reserve++;
      });
      // Count semester spares only for systems already checked this flight.
      const completed=(1 << (chapterStart(i)-1+ok.length))-1;
      const mask=completed & (e.dispatch?.prior || 0) & ~(e.dispatch?.repairs || 0);
      const spares=mask.toString(2).split('1').length-1;
      const report=e.restored+' live repairs · '+spares+' semester spares · '+(e.reserve-spares)+' reserve systems.';
      if (end) e.ending='Home port reached · all 14 systems covered. '+report;
      else e.reveal+=' '+report;
    }
    delete e.roles;
  }
  if (end) {
    if (k === 'districts') {
      const city = e.group % 4;
      if (e.results.length === 3 && e.results.every((r) => r[4] * 2 >= r[3])) {
        room.grid = joinGrid(room.grid);
        room.grid[city] |= 1 << (e.week - 1);
        e.grid = joinGrid(e.grid, room.grid);
        e.ending =
          cities[city] + ' connected for Week ' + e.week + '. Export the city network for the next tutorial.';
      } else e.ending = 'Practice link only. Each stage needs three entries and half correct.';
    }
    if (!e.ending)
      e.ending =
        k === 'autoRover'
          ? 'Rover Cup complete. Best total mean distance wins.'
          : 'Mission complete. Try a fresh application after class.';
    delete e.incident;
    delete e.exam;
  }
  if (e.friendly) e.reveal += ' Friendly mode. Standings need at least three per crew every heat.';
}
