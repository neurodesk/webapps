import { node, box, action, group, field, disclose, note, status, codeBlock } from './study-tools.js';
import { testContract, testRunner, difference } from './test-bench.js';
import { notebookCell } from './practice-studio.js';
import { jobs, forecast, targets, simulate, faults, worlds } from './world.js';
import { replay } from './world-panel.js';
import { revisionLevel } from './field-revision.js';

export function testBench(w, player, execute, stop) {
  const key = 'lens-' + w,
    q = testContract(w),
    feedback = status('testVerdict'),
    out = codeBlock('');
  const support = revisionLevel(player.data, w);
  let ticket = 0;
  const tests = notebookCell(
    'myAssertions',
    'My Python tests',
    player.data[key]?.tests ?? '# assert measure(input) == expected\n',
    (text) => {
      ticket++;
      stop();
      out.textContent = feedback.textContent = '';
      run.disabled = false;
      (player.data[key] ??= {}).tests = text;
      player.save();
    },
    5,
  );
  tests.maxLength = 1600;
  const run = action('checkTests', 'Run against four versions', async () => {
    if (!/^\s*assert\b/m.test(tests.value) || !tests.value.includes('measure(')) {
      feedback.textContent = 'Write at least one assert that calls measure.';
      return;
    }
    const t = ++ticket;
    run.disabled = true;
    feedback.textContent = '';
    const result = await execute(testRunner(w, tests.value), out);
    if (t !== ticket || !tests.isConnected) return;
    run.disabled = false;
    if (!result) return;
    const v = result.samples;
    if (v?.length !== 4 || v[0] !== 0) {
      feedback.textContent = 'A correct implementation failed your tests. Check each expected value first.';
      return;
    }
    const n = v.slice(1).reduce((a, b) => a + b, 0);
    const row = (player.data[key] ??= {});
    row.caught = Math.max(row.caught || 0, n);
    panel.querySelector('summary').textContent = title();
    player.save();
    feedback.textContent =
      'Reference passed · ' +
      n +
      '/3 faults detected. ' +
      v
        .slice(1)
        .map((x, i) => 'ABC'[i] + (x ? ' caught' : ' survived'))
        .join(' · ');
  });
  const hint = disclose(
    'Test strategy',
    note(
      'Try the ends of the range, an exact boundary and one ordinary input. Calculate expectations by hand.',
    ),
    codeBlock('# For a different rule, y = 2*x\nassert measure(3) == 6'),
  );
  hint.open = support === 2;
  const title = () => 'Test my code · Week ' + w + ' · best ' + (player.data[key]?.caught || 0) + '/3';
  const panel = disclose(
    title(),
    node('strong', 'measure(x) · ' + q.task),
    note(
      'Write Python assertions for whole inputs 0–12. Pass the reference and detect three faulty versions.',
    ),
    ...(support === 1 ? [note('Start with a boundary value.')] : []),
    tests,
    group(run, action('haltTests', 'Stop', stop)),
    feedback,
    out,
    hint,
  );
  return panel;
}
export function explainField(code, t, values, execute, stop) {
  const d = difference(t, values);
  if (!d) return note('Outputs match within tolerance. Review the feasibility constraints.');
  const boxOut = codeBlock(''),
    why = status('divergenceLine');
  const text =
    'Record ' +
    (d.i + 1) +
    ' · inputs ' +
    d.row.join(', ') +
    ' · previous reference ' +
    d.before.toFixed(3) +
    ' · model ' +
    d.expected.toFixed(3) +
    ' · your output ' +
    d.got.toFixed(3);
  const before = codeBlock(
    t.rows
      .slice(Math.max(0, d.i - 2), d.i + 1)
      .map((row, i) => {
        const n = Math.max(0, d.i - 2) + i;
        return (
          (n === d.i ? '→ ' : '  ') +
          (n + 1) +
          ' · ' +
          row.join(', ') +
          ' → ' +
          values[n].toFixed(4) +
          ' / ' +
          t.ref[n].toFixed(4)
        );
      })
      .join('\n'),
  );
  const watch = action('explainField', 'Explain my mistake · trace this result', async () => {
    watch.disabled = true;
    const source = code + '\nanswer = solve(' + JSON.stringify(t.rows) + ', ' + t.setting + ')';
    const result = await execute(source, boxOut, null, { watch: d.i });
    watch.disabled = false;
    if (!result?.events || !boxOut.isConnected) return;
    const index = result.events.findIndex((e) => e.produced?.some((n) => Math.abs(n - d.got) < 1e-5));
    if (index < 0) {
      why.textContent =
        'First output difference at record ' +
        (d.i + 1) +
        '. No matching list write observed in the first 200 events.';
      return;
    }
    const events = result.events;
    const line = events[index].writeLine;
    why.textContent =
      'Step ' +
      (index + 1) +
      ' · line ' +
      line +
      ' produced the differing value. Inspect the preceding calculations.';
    let pos = index;
    const show = () => {
      const ev = events[pos];
      boxOut.textContent =
        'Step ' +
        (pos + 1) +
        ' / ' +
        events.length +
        ' · ' +
        ev.event +
        ' at line ' +
        ev.line +
        '\n' +
        source
          .split('\n')
          .map((s, i) => (i + 1 === ev.line ? '→ ' : '  ') + (i + 1) + ' ' + s)
          .join('\n') +
        '\n' +
        JSON.stringify(ev.local);
    };
    show();
    watch.replaceWith(
      group(
        action('previousWrite', 'Previous step', () => {
          pos = Math.max(0, pos - 1);
          show();
        }),
        action('nextWrite', 'Next step', () => {
          pos = Math.min(events.length - 1, pos + 1);
          show();
        }),
      ),
    );
  });
  return box(
    node('strong', 'First difference · your output / reference'),
    note(text),
    before,
    note(
      'A different feasible design may still pass. Trace observes writes to a list called result in solve.',
    ),
    group(watch, action('haltFieldTrace', 'Stop replay', stop)),
    why,
    boxOut,
  );
}

export function fieldLink(week, schedule) {
  let job = 0,
    kind = 'floodWatch',
    fault = 1;
  const view = box();
  const show = () => {
    const rows = forecast(week, 0, kind);
    const reference = jobs.map((_, j) => targets(rows, j)),
      plans = reference.map((p, i) => (i === job ? schedule : p));
    const state = {
      rows,
      plans,
      fault,
      works: kind === 'marsWorks' ? '0'.repeat(14) : undefined,
      initial: [0, 6, 0],
      delta: [0, 0, 0, 0],
      peak: 2,
    };
    const a = simulate(state),
      b = simulate({ ...state, plans: reference });
    view.replaceChildren(
      node('strong', 'Your design / all reference controllers'),
      codeBlock(
        'Reliable hours   ' +
          a.reliable +
          ' / ' +
          b.reliable +
          '\nEnergy (kWh)     ' +
          a.energy +
          ' / ' +
          b.energy +
          '\nOperating cost   ' +
          a.cost +
          ' / ' +
          b.cost +
          '\nVehicles per kWh ' +
          (a.served / Math.max(a.energy, 1)).toFixed(2) +
          ' / ' +
          (b.served / Math.max(1, b.energy)).toFixed(2),
      ),
      replay([state]),
    );
  };
  const panel = disclose(
    'Test these levels in a shared world',
    note(
      'Scale each block of three readings by its largest absolute value relative to the whole series. The resulting eight levels are a control exercise. Lab units do not carry over.',
    ),
    codeBlock('plan = ' + JSON.stringify(schedule)),
    note('In Live choose Use lab levels to try the same schedule before submitting it.'),
    group(
      field('labWorld', 'Simulation', worlds.slice(0, 3), kind, (v) => {
        kind = v;
        show();
      }),
      field(
        'labRole',
        'Desk',
        jobs.map((n, i) => [i, n]),
        job,
        (v) => {
          job = +v;
          show();
        },
      ),
      field(
        'labEvent',
        'Event',
        faults.map((n, i) => [i, n]),
        fault,
        (v) => {
          fault = +v;
          show();
        },
      ),
    ),
    view,
  );
  panel.ontoggle = () => {
    if (panel.open && !view.childElementCount) show();
  };
  return panel;
}
