import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { action, box, group, codeBlock, field, node, note, disclose, status } from './study-tools.js';
import { checks17, problem, mistake } from './prediction.js';
import { simKind } from './simulator.js';
import { traceCard } from './study-bank.js';

function number(id, label, x, max) {
  const wrap = node('label', label, 'nd-field');
  const el = node('input');
  el.type = 'number';
  el.id = id;
  el.min = 1;
  el.max = max;
  el.value = x;
  wrap.append(el);
  return [wrap, el];
}
export function predictControls(read, send) {
  const [a, x] = number('predictStock', 'Starting stock', 10, 999);
  const [b, y] = number('predictUse', 'Units used', 4, 999);
  const [t, tick] = number('predictIndex', 'Hour or turn', 1, 24);
  const args = group(a, b);
  const error = status('predictError');
  let mode = 'auto';
  const fieldset = field(
    'predictKind',
    'Prediction',
    [
      ['auto', 'Current simulation or stock change'],
      ['2', 'Change in stock'],
      ['3', '7-day check-in'],
      ['4', '28-day check-in'],
    ],
    mode,
    (v) => {
      mode = v;
      refresh();
    },
  );
  const start = action('predictPause', 'Pause and predict', () => {
    const s = read(),
      e = s.campaign;
    const topic = selected();
    const week =
      e?.week ||
      s.voyage?.week ||
      s.colony?.week ||
      (s.segment?.part !== 'off' && s.segment?.week) ||
      s.week ||
      +document.getElementById('liveWeek').value;
    if (
      (topic === 2 &&
        (!x.checkValidity() || !y.checkValidity() || !+x.value || !+y.value || +y.value > +x.value)) ||
      (topic < 2 && (!+tick.value || !tick.checkValidity()))
    ) {
      error.textContent = 'Choose a whole step in range or use between one and all of the starting units.';
      return;
    }
    error.textContent = '';
    send('predictPause', {
      topic,
      week,
      stage: e?.stage ?? null,
      tick: +tick.value - 1,
      x: +x.value,
      y: +y.value,
    });
  });
  function selected() {
    const e = read().campaign;
    return mode === 'auto' ? (simKind(e?.kind) ? +(e.kind === 'pitLane') : 2) : +mode;
  }
  let last;
  function refresh() {
    const s = read(),
      e = s.campaign,
      topic = selected(),
      k = [e?.id, e?.stage, topic].join('/');
    if (last !== k) {
      last = k;
      tick.value = 1;
      tick.max = topic < 2 ? e.prompt.demand.length : 1;
      t.hidden = topic >= 2;
      args.hidden = topic !== 2;
      tick.setAttribute('aria-label', 'Step 1 to ' + tick.max);
      error.textContent =
        topic < 2
          ? 'Choose step 1–' + tick.max + ' on the public forecast.'
          : topic === 2
          ? 'Use two numbers from the model on screen.'
          : 'Ask only volunteers with a first attempt in that window.';
    }
    start.disabled = !!s.hold;
  }
  return { panel: disclose('Freeze a simulation · ask the room', fieldset, t, args, error, start), refresh };
}
export function predictionPanel(p, s, send, run) {
  const q = problem(p.topic, p.x, p.y);
  const survey = p.topic >= 3;
  const card = box(
    node(
      'strong',
      'Week ' + p.week + ' · ' + checks17[p.topic] + (p.tick != null ? ' · Step ' + (p.tick + 1) : ''),
      'rover-title',
    ),
  );
  card.id = 'livePredictionPanel';
  if (p.topic === 0)
    card.append(
      node(
        'p',
        'Use this hour’s solar output. Set generation equal to water demand. Find new energy before reserves.',
      ),
    );
  if (p.topic === 1)
    card.append(
      node('p', 'Start at the uphill-adjusted pace. Deduct the combined bend and weather penalty.'),
    );
  card.append(codeBlock(q.code));
  const result = status('predictionStatus');
  const choices = group();
  const list = q.options.map((v, i) => {
    const title = String.fromCharCode(65 + i) + ' · ' + v;
    if (!p.closed && s?.me)
      return action('predictOption' + i, title, () => {
        if (send('forecast', { choice: i, poll: p.id })) {
          list.forEach((el) => (el.disabled = true));
          result.textContent = 'Sending…';
        }
      });
    return node('p', title + (p.counts ? ' · ' + p.counts[i] + ' replies' : ''));
  });
  choices.append(...list);
  card.append(choices, result);
  if (!p.closed) {
    if (s?.host)
      card.append(
        action('closePrediction', 'Close predictions', () => send('closePrediction', { poll: p.id })),
      );
    card.append(
      note('Optional · one reply. Only group totals are shown, after closing with at least three replies.'),
    );
    card.refreshPrediction = (state) => {
      if (state.me?.forecast === p.id) {
        list.forEach((el) => (el.disabled = true));
        result.textContent = 'Reply recorded.';
      } else if (state.host && state.predictCount != null)
        result.textContent = state.predictCount + ' replies';
    };
    if (s) card.refreshPrediction(s);
    return card;
  }
  if (!p.counts) result.textContent = 'Fewer than three replies. Distribution withheld.';
  if (!survey) {
    const i = mistake(p);
    if (i >= 0)
      card.append(
        node('p', 'Common detour'),
        codeBlock(q.lines[i] + ' → ' + q.options[i]),
        node('p', q.why[i]),
      );
    card.append(node('strong', q.why[q.correct] + ' Result = ' + q.options[q.correct]));
    if (p.ran)
      card.append(
        codeBlock('Python output\n' + q.options[q.correct]),
        node('p', 'Apply the same rule to your own controller when the room resumes.'),
      );
    else if (s?.host) {
      const test = action('runCorrection', 'Run corrected Python for the room', async () => {
        test.disabled = true;
        const out = await run(q.code + '\nsamples = [result]', result, true);
        test.disabled = false;
        if (!test.isConnected || !out) return;
        if (out.samples?.[0] !== q.options[q.correct]) {
          result.textContent = 'Check the output before continuing.';
          return;
        }
        send('runCorrection', { poll: p.id, output: out.samples[0] });
      });
      card.append(test);
    }
  }
  if (s?.host)
    card.append(
      action('resumePrediction', 'Resume simulation', () => send('hold', { mode: 'resume', week: p.week })),
    );
  return card;
}
export function forecastText(records) {
  const rows = Object.values(records)
    .flatMap((r) => r.forecasts || [])
    .filter((r) => r[2] >= 3);
  const grouped = new Map();
  for (const [w, t, n, h, x, y, j] of rows) {
    const key = w * 5 + t;
    const g = grouped.get(key) || { w, t, total: 0, correct: 0, notes: new Set() };
    g.total += n;
    g.correct += h;
    if (t < 3 && j >= 0) g.notes.add(problem(t, x, y).why[j]);
    grouped.set(key, g);
  }
  const lines = [],
    tasks = [],
    guide = [];
  for (const g of [...grouped.values()].sort((a, b) => a.correct / a.total - b.correct / b.total)) {
    const { w, t, correct, total, notes } = g;
    const title = 'Week ' + w + ' · ' + checks17[t];
    lines.push(
      title +
        ' · ' +
        correct +
        '/' +
        total +
        (t < 3 ? ' correct' : ' reported correct on first try') +
        ' ' +
        [...notes].join(' '),
    );
    if (total === correct) continue;
    const q = t < 3 ? problem(t, 5 + (w % 3), 1 + (w % 2)) : traceCard(w, 28 + t);
    tasks.push(title + '\n' + q.code + '\nPredict the output. Change one input and explain the difference.');
    guide.push(
      title +
        ' · ' +
        (t < 3
          ? q.options[q.correct] + ' · ' + q.why[q.correct]
          : q.answer + ' · ' + q.steps.map((v) => v[1]).join(' ')),
    );
  }
  return { lines, tasks, guide };
}
export function forecastReview(records) {
  const { lines, tasks, guide } = forecastText(records);
  const p = disclose(
    'Semester predictions and delayed practice',
    note(
      'Each closed poll needs three replies. Totals count responses across classes. Delayed checks are voluntary self-reports from different groups and cannot show individual gains.',
    ),
  );
  if (!lines.length) p.append(note('Use Pause and predict in a live room to collect the first group check.'));
  else p.append(codeBlock(lines.join('\n')));
  function save(id, title, parts) {
    return action(id, title, () =>
      downloadFile(
        new File([parts.join('\n\n')], 'ENGG1001-' + id + '.txt', { type: 'text/plain;charset=utf-8' }),
      ),
    );
  }
  if (lines.length) p.append(save('forecastReport', 'Save group report', lines));
  if (tasks.length)
    p.append(
      group(
        save('forecastTutorial', 'Save student tutorial', tasks),
        save('forecastGuide', 'Save lecturer guide', guide),
      ),
    );
  return p;
}
