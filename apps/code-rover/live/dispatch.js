import { dispatchRounds, plants } from '../src/dispatch.js';
import { roleIndex } from '../src/systems-lab.js';
export function validDispatch(m) {
  if (m.plant !== undefined && !(m.kind === 'operations' && Number.isInteger(m.plant) && plants[m.plant]))
    return false;
  if (m.bug !== undefined && !(m.kind === 'proveLab' && Number.isInteger(m.bug) && m.bug >= 0 && m.bug <= 2))
    return false;
  if (
    m.heritage !== undefined &&
    !(m.kind === 'allSystems' && Number.isInteger(m.heritage) && m.heritage >= 0 && m.heritage < 16384)
  )
    return false;
  return true;
}
export function prepareDispatch(e, m) {
  if (e.kind === 'operations') {
    e.dispatch = { plant: m.plant ?? (e.week - 1) % 3, history: [] };
    e.reserve = 4;
    e.fault = 0;
  }
  if (e.kind === 'proveLab') e.bug = m.bug ?? e.seed % 3;
  e.wins = 0;
  if (e.kind === 'tribunal') {
    const r = e.seed;
    e.report = [
      (r >>> 1) % 3,
      (r & 1 ? 1 : -1) * (2 + ((r >>> 4) % 6)),
      12 + ((r >>> 8) % 10),
      (r >>> 12) % 3,
    ];
  }
}
// A fault is chosen at a lecturer-confirmed boundary. No open answer changes.
export function inject(e, m) {
  if (
    m.fault !== undefined &&
    (e.kind !== 'operations' || e.stage >= 2 || !Number.isInteger(m.fault) || m.fault < 0 || m.fault > 3)
  )
    return false;
  if (e.kind === 'operations' && e.stage < 2) e.nextFault = m.fault ?? 1 + ((e.seed + e.stage) % 3);
  return true;
}
export function dispatchPrompt(e, r) {
  const { kind: k, stage: i } = e;
  const p = { title: dispatchRounds[k][i], starter: 'answer = None' };
  if (k === 'operations') {
    const [name, unit, a, b, c, ...events] = plants[e.dispatch.plant];
    const loss = 2 + ((r >>> 5) % 3) + (e.fault === 2 ? 6 : 0);
    const supply = 16 + (r % 7) - (e.fault === 1 ? 7 : 0);
    const demand = 26 + ((r >>> 12) % 7) + (e.fault === 3 ? 9 : 0);
    const net = supply - loss;
    const gap = demand - net;
    // Base dispatch, transfer and reserve are independently checked at the close.
    p.code =
      name +
      ' · ' +
      (e.fault ? events[e.fault - 1] : 'routine operation') +
      '\nSupply ' +
      supply +
      ' · loss ' +
      loss +
      ' · demand ' +
      demand +
      ' · reserve ' +
      e.reserve +
      ' ' +
      unit +
      '\nEach desk needs three replies and half correct. Otherwise the controller uses a reduced fallback.';
    p.choices = [
      a + ' · total supply required including loss',
      b + ' · delivery after loss, before reserve',
      c + ' · extra supply still needed after all reserve',
    ];
    p.starter =
      'supply = ' +
      supply +
      '\nloss = ' +
      loss +
      '\ndemand = ' +
      demand +
      '\nreserve = ' +
      e.reserve +
      '\nanswer = None';
    e.solution = [demand + loss, net, Math.max(0, gap - e.reserve)];
    e.desks = [
      [0, 0],
      [0, 0],
      [0, 0],
    ];
    e.loads = [supply, loss, demand];
    e.reason = 'Required supply includes loss. Reduce demand by delivery and reserve to find the shortfall.';
  } else if (k === 'proveLab') {
    const a = 3 + (r % 6),
      b = 2 + ((r >>> 6) % 4);
    const problems = [
      [
        ['int(x >= ' + a + ')', 'int(x > ' + a + ')', (x) => +(x >= a), (x) => +(x > a)],
        ['abs(x - ' + a + ')', 'x - ' + a, (x) => Math.abs(x - a), (x) => x - a],
        ['x * ' + a, 'x * ' + (a - 1), (x) => x * a, (x) => x * (a - 1)],
      ],
      [
        [
          '(x + ' + a + ') // ' + b,
          '(x + ' + (a - 1) + ') // ' + b,
          (x) => Math.floor((x + a) / b),
          (x) => Math.floor((x + a - 1) / b),
        ],
        ['(x - ' + a + ') * ' + b, '(x + ' + a + ') * ' + b, (x) => (x - a) * b, (x) => (x + a) * b],
        ['x * ' + b + ' + ' + a, '(x + ' + a + ') * ' + b, (x) => x * b + a, (x) => (x + a) * b],
      ],
      [
        [
          '(abs(x) + ' + (b - 1) + ') // ' + b,
          'abs(x) // ' + b,
          (x) => Math.ceil(Math.abs(x) / b),
          (x) => Math.floor(Math.abs(x) / b),
        ],
        ['abs(x) + ' + b, 'x + ' + b, (x) => Math.abs(x) + b, (x) => x + b],
        ['(x + ' + b + ') * ' + a, 'x + ' + b + ' * ' + a, (x) => (x + b) * a, (x) => x + b * a],
      ],
    ];
    const [spec, impl, expected, actual] = problems[i][(e.bug + i) % 3];
    p.code =
      'Write a failing test for the lecturer. Use an integer x from −12 to 12. Compute the required output yourself.\nSpecification · ' +
      spec +
      '\nLecturer · ' +
      impl;
    p.starter = 'x = 0\nexpected = None';
    e.solution = [];
    for (let x = -12; x <= 12; x++)
      if (expected(x) !== actual(x)) e.solution.push([x, expected(x), actual(x)]);
    e.reason = 'A test must predict the specified output and distinguish the two implementations.';
  } else {
    const [bad, offset, base, proof] = e.report;
    const reference = [base, base + 5, base + 2];
    const rows = ['A', 'B', 'C'].map(
      (id, j) => id + ' · ' + reference.map((x) => x + (j === bad ? offset : 0)).join('    '),
    );
    const evidence = [
      'A single reading is the largest.',
      'Two channels agree at all three times and the third has the same signed residual.',
      'The last reading is lower than the second.',
    ];
    const request = [
      'Exactly one flow meter has a constant offset. Identify it with A = 1, B = 2 or C = 3.',
      'What signed correction must be added to the faulty meter in L/min?',
      'Which evidence best supports an offset instead of a real change of flow? Choose 1, 2 or 3. Defend your claim to a partner using the readings.',
    ][i];
    p.code =
      'Pump test · three meters on the same line, in L/min at minutes 0, 1 and 2. The operator reports a surge.' +
      '\n' +
      rows.join('\n') +
      '\n' +
      request;
    if (i === 2) p.code += '\n' + [0, 1, 2].map((j) => j + 1 + ' · ' + evidence[(j + proof) % 3]).join('\n');
    e.solution = [bad + 1, -offset, 1 + ((4 - proof) % 3)][i];
    e.reason = [
      'Compare the channels at each time, including after the surge.',
      'Add the negative of the offset to remove it.',
      'A real change affects all meters together. Only a constant difference explains the outlier.',
    ][i];
  }
  return p;
}
export function enterDispatch(e, id, v) {
  if (
    !Array.isArray(v) ||
    v.length !== (e.kind === 'proveLab' ? 2 : 1) ||
    !v.every((x) => Number.isSafeInteger(x) && Math.abs(x) <= 1000000)
  )
    return null;
  if (e.kind === 'proveLab') {
    if (Math.abs(v[0]) > 12) return null;
    return e.solution.some(([x, y]) => x === v[0] && y === v[1]);
  }
  if (e.kind !== 'operations') return e.solution === v[0];
  const j = roleIndex(id, e.stage, 3);
  const pass = e.solution[j] === v[0];
  e.desks[j][0]++;
  e.desks[j][1] += Number(pass);
  return pass;
}
export function settleDispatch(e) {
  const passed = e.entries >= 3 && e.hits * 2 >= e.entries;
  const counted = e.entries >= 3;
  e.wins += Number(passed);
  e.played = (e.played || 0) + Number(counted);
  if (e.kind === 'operations') {
    const [supply, loss, demand] = e.loads;
    const [source, transfer, load] = e.desks.map(([n, h]) => n >= 3 && h * 2 >= n);
    const available =
      supply - loss + (source ? Math.max(0, demand + loss - supply - e.reserve) : 0) - (transfer ? 0 : 2);
    const delivered = Math.min(demand, Math.max(0, available + (load ? e.reserve : 0)));
    e.reserve = source && transfer && load ? 6 : Math.max(0, e.reserve - 2);
    e.dispatch.history.push([e.fault, demand, delivered, e.reserve]);
    e.reveal =
      'Desk checks · ' +
      e.solution.join(' / ') +
      '. Delivered ' +
      delivered +
      '/' +
      demand +
      ' ' +
      plants[e.dispatch.plant][1] +
      '. Next reserve ' +
      e.reserve +
      '.';
    if (e.stage === 2)
      e.ending =
        'Operations complete · ' +
        e.dispatch.history.filter(([, d, n]) => n === d).length +
        ' of 3 shifts fully supplied.';
    e.fault = e.nextFault;
    delete e.desks;
    delete e.loads;
  } else {
    if (e.kind === 'proveLab') {
      const [x, y, z] = e.solution[0];
      e.reveal = 'One failing test · x = ' + x + ' expects ' + y + ' but the lecturer returns ' + z + '. ';
    } else e.reveal = 'Finding · ' + e.solution + '. ';
    e.reveal += e.reason;
    if (e.stage === 2) {
      e.ending =
        e.kind === 'proveLab'
          ? e.played < 3
            ? 'Practice match · three entries needed in each round.'
            : 'Class ' +
              e.wins +
              ' · Lecturer ' +
              (3 - e.wins) +
              ' · ' +
              (e.wins >= 2 ? 'Class wins' : 'Lecturer wins')
          : 'Investigation closed · compare your evidence with the reference explanation.';
      delete e.report;
    }
  }
}
