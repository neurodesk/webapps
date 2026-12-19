import { baseline, cascade, programme, rule, stations, validPolicy } from './connected-games.js';
import { served } from './outpost-season.js';
import { weatherAt, weatherNames, solarChange } from './terrain-course.js';
import { field, node, box, note, group, action, codeBlock, disclose, status } from './study-tools.js';

export function rewind(e, stage, hour) {
  const first = e.starts[stage];
  return {
    kind: 'relayRescue',
    week: e.week,
    stage,
    climate: true,
    carry: hour ? e.history[stage][hour - 1].slice() : first.slice(0, 4),
    works: '1'.repeat(first[4]),
    prompt: { demand: first.slice(5) },
    offset: hour,
  };
}
export function branchShift(e, stage, hour, desk, values) {
  const sim = rewind(e, stage, hour);
  const plans = stations.map((_, j) => (desk === j ? values : baseline(sim, j)));
  const run = cascade(sim, plans);
  const before = e.history[stage];
  const after = before.slice(0, hour).concat(run.rows);
  const count = (r) => r.filter(served).length;
  return {
    before,
    after,
    delta: count(after) - count(before),
    first: after.findIndex((row, i) => row.some((x, j) => x !== before[i][j])),
  };
}
export const weatherLine = (w, stage, h) => {
  const n = weatherAt(w, stage, h);
  return weatherNames[n] + ' · solar ' + (solarChange[n] > 0 ? '+' : '') + solarChange[n];
};
export function stationLab(e, area, run, stop) {
  let stage = 0,
    hour = 0,
    desk = 0,
    token = 0;
  const message = status('branchMessage'),
    result = node('div'),
    out = node('pre', '', 'rover-code'),
    conditions = note(''),
    task = note(''),
    cell = area('branchPython', 'Replacement controller · private');
  cell.value = e.week < 3 ? 'plan = [0, 0, 0, 0, 0, 0]' : 'def control(load):\n    return load';
  const clear = () => {
    ++token;
    stop();
    result.replaceChildren();
    out.textContent = message.textContent = '';
    test.disabled = false;
    const sim = rewind(e, stage, hour);
    conditions.textContent =
      'At the start of hour ' +
      (hour + 1) +
      ' · reserve / water faults / transit delays / radio faults · ' +
      sim.carry.join(' / ') +
      '. Loads for all six hours · ' +
      sim.prompt.demand.join(', ') +
      '.';
    task.textContent = rule(sim, desk);
  };
  const test = action('runBranch', 'Run changed shift', async () => {
    clear();
    const id = token;
    test.disabled = true;
    const sim = rewind(e, stage, hour);
    const reply = await run(programme(sim, cell.value), out);
    if (id !== token || !test.isConnected) return;
    test.disabled = false;
    if (!reply) return;
    if (!validPolicy(e.kind, reply.samples)) {
      message.textContent = 'Use six integers from 0 to 9.';
      return;
    }
    const { before, after, delta, first } = branchShift(e, stage, hour, desk, reply.samples);
    message.textContent =
      (first < 0 ? 'Same network states.' : 'First changed state at hour ' + (first + 1) + '.') +
      ' Healthy hours ' +
      (delta >= 0 ? '+' : '') +
      delta +
      ' · rations ' +
      (delta >= 0 ? '+' : '') +
      2 * delta +
      '.';
    const timeline = after.map(
      (row, i) =>
        'H' +
        (i + 1) +
        '  ' +
        before[i].join(' ') +
        '    ' +
        row.join(' ') +
        '   ' +
        (i < hour ? 'retained' : weatherLine(e.week, stage, i)),
    );
    result.replaceChildren(
      note('Each column shows reserve followed by water, transit and radio faults.'),
      codeBlock(['    Recorded   New shift', ...timeline].join('\n')),
    );
    const expected = baseline(sim, desk),
      miss = reply.samples.findIndex((v, i) => i >= hour && v !== expected[i]);
    result.append(
      note(
        miss < 0
          ? 'Your controller matched every remaining setting.'
          : 'Check hour ' +
              (miss + 1) +
              ' first. Load ' +
              sim.prompt.demand[miss] +
              ' gave ' +
              reply.samples[miss] +
              '. The reference controller gives ' +
              expected[miss] +
              '.',
      ),
    );
  });
  cell.oninput = clear;
  clear();
  return disclose(
    'Rewind a shift · change the Python',
    note(
      'Resume at any hour with the recorded reserve, faults, loads and weather. Other desks switch to reference controllers. Changes stay on this device and do not count towards construction.',
    ),
    group(
      field(
        'branchStage',
        'Shift',
        [
          [0, 'Blackout'],
          [1, 'Flooded rail'],
          [2, 'Lost signal'],
        ],
        0,
        (n) => {
          stage = +n;
          clear();
        },
      ),
      field(
        'branchHour',
        'Start before hour',
        Array.from({ length: 6 }, (_, i) => [i, i + 1]),
        0,
        (n) => {
          hour = +n;
          clear();
        },
      ),
      field(
        'branchDesk',
        'Replace',
        stations.map((s, i) => [i, s]),
        0,
        (n) => {
          desk = +n;
          clear();
        },
      ),
    ),
    box(conditions, task, cell, group(test, action('cancelBranch', 'Stop run', clear)), out, message, result),
  );
}
