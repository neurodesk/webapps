import { dispatch } from './voyage-data.js';
import { action, box, codeBlock, disclose, field, group, node, note, status } from './study-tools.js';
import { notebookCell, award, pick } from './practice-studio.js';
import { topic } from './study-bank.js';
import { lanes, reasoning, specimen, checkpoint, paperMap, nextDrill, matches } from './rescue-cases.js';
import { stationArt } from './station-art.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
const title = (s) => node('strong', s, 'rover-title');
export function results(task, values) {
  if (matches(values, task)) return 'All readings matched';
  if (!Array.isArray(values)) return 'Return a whole number for each reading.';
  const i = task.answer.findIndex((v, j) => v !== values[j]);
  if (i === task.inputs.length) return 'Check the largest value returned by audit.';
  if (i < 0) return 'Check the number of returned values.';
  return (
    'Check case ' +
    (i + 1) +
    ' · input ' +
    JSON.stringify(task.inputs[i]) +
    ' gave ' +
    String(values[i]) +
    ' · ' +
    task.guide
  );
}
export function cockpit(panel, ctx) {
  const data = ctx.player.data,
    rows = paperMap(data),
    best = nextDrill(data);
  const level = ['Collect evidence', 'Try without Python', 'Try the program', 'Both practised'];
  const list = node('div', '', 'rover-grid');
  const recap = latestRecord(data);
  panel.append(
    title('Exam readiness · practice evidence'),
    note(
      'Paper means an independent numeric prediction or a self-marked written answer. Code means passing an independent or extension task without opening its hints. This is not a grade forecast.',
    ),
    group(
      action('targetDrill', 'Next practice · W' + best.week + ' · ' + lanes[best.lane], () =>
        ctx.open('drill', best.week),
      ),
      action('myDates', 'Plan revision', () => ctx.open('revision')),
      action('myDebrief', 'Class recap', () => ctx.open('debrief', recap?.week || ctx.week)),
    ),
  );
  for (const r of rows) {
    const meter = node('progress');
    meter.max = 2;
    meter.value = Number(r.paper) + Number(r.independent);
    meter.setAttribute('aria-label', 'Week ' + r.week + ' · evidence types');
    list.append(
      box(
        node('strong', 'W' + r.week + ' · ' + r.name),
        meter,
        node('strong', r.trouble ? 'Review a missed question' : level[r.level]),
        note('Paper ' + (r.paper ? '✓' : '—') + ' · code ' + (r.independent ? '✓' : '—')),
        group(
          action('target' + r.week, 'Practise', () => ctx.open('drill', r.week)),
          action('write' + r.week, 'Handwrite', () => ctx.open('crossing', r.week)),
          action('tell' + r.week, 'Teach Pip', () => ctx.open('teach', r.week)),
        ),
      ),
    );
  }
  panel.append(list);
}
export function exercisePanel(panel, ctx) {
  const { player, week: w } = ctx,
    row = (player.data['drill-' + w] ??= {});
  const evidence = paperMap(player.data)[w - 1];
  let lane = row.guide ?? (evidence.level === 3 ? 2 : evidence.independent || evidence.paper ? 1 : 0);
  function render() {
    const seed = (w * 157 + (row.tries || 0) * 199) % 99991;
    const task = specimen(w, seed, lane, 1 + (seed % 2));
    const incident = incidentLog(task, seed);
    const paper = checkpoint(w, seed + 71, 2 - (seed % 2));
    const response = node('input');
    response.type = 'number';
    response.id = 'paperReading';
    response.setAttribute('aria-label', 'My prediction from paper');
    const result = status('drillResult'),
      feedback = status('paperEvidence');
    const code = notebookCell('drillCode', 'My rescue program', row.code ?? task.starter, (v) => {
      row.code = v;
      row.guide = lane;
      player.save();
      incident.compare();
      result.textContent = 'Edited. Run again.';
    });
    const key = disclose('Check my reasoning', note(task.guide), codeBlock(task.solution));
    const assist = () => {
      row.assisted = true;
      player.save();
    };
    key.addEventListener('toggle', () => {
      if (key.open) assist();
    });
    const help = action('hintDrill', 'See the first step', () => {
      assist();
      result.textContent = task.guide;
    });
    const reveal = action('markReading', 'Check paper prediction', () => {
      if (!response.value || !Number.isInteger(+response.value)) {
        feedback.textContent = 'Enter a whole number first.';
        return;
      }
      const hit = +response.value === paper.key;
      row.needsReview = !hit;
      row.markedSet = seed;
      if (hit) row.practised = true;
      response.disabled = reveal.disabled = true;
      feedback.textContent =
        (hit ? 'Correct' : 'Compare your working') + ' · ' + paper.key + ' · ' + reasoning[w - 1][0];
      player.save();
    });
    if (row.markedSet === seed) {
      response.disabled = reveal.disabled = true;
      feedback.textContent =
        'Already checked · ' + paper.key + ' · Generate a new set to make another prediction.';
    }
    const fresh = (l) => {
      if (
        row.code &&
        row.code !== task.starter &&
        !confirm('Replace this Python draft with a fresh case? Your earlier awards stay.')
      ) {
        document.getElementById('laneDrill').value = String(lane);
        return;
      }
      ctx.stop();
      lane = l;
      row.guide = l;
      row.tries = (row.tries || 0) + 1;
      delete row.code;
      row.assisted = false;
      delete row.markedSet;
      player.save();
      render();
    };
    const run = action('runDrill', 'Test my program', async () => {
      const source = code.value;
      const res = await ctx.execute(source + task.runner, result);
      if (!res || source !== code.value || !code.isConnected) return;
      const ok = matches(res.samples, task);
      if (ok) incident.compare(res.samples);
      if (ok && lane > 0 && !row.assisted && !key.open) row.stretched = true;
      result.textContent = results(task, res.samples) + (ok ? award(ctx, row) : '');
      if (!key.isConnected) panel.append(key);
    });

    panel.replaceChildren(
      title('Incident ' + w + ' · ' + task.site),
      note(
        'Practice set ' +
          ((row.tries || 0) + 1) +
          ' · ' +
          topic(w) +
          ' · First predict on paper. Code tests use different inputs.',
      ),
      box(
        node('strong', '1 · Without running Python'),
        node('p', paper.prompt),
        codeBlock('x = ' + paper.input),
        group(response, reveal),
        feedback,
      ),
      group(
        field(
          'laneDrill',
          'Support level',
          lanes.map((n, i) => [i, n]),
          lane,
          (v) => fresh(+v),
        ),
        action('anotherDrill', 'Generate another set', () => fresh(lane)),
      ),
      box(
        node('strong', '2 · Program the response'),
        note(task.goal),
        ...(lane === 0 ? [note(task.guide)] : []),
        codeBlock('Test inputs = ' + JSON.stringify(task.inputs)),
        code,
        group(run, action('stopDrill', 'Stop Python', ctx.stop), help),
        result,
      ),
      incident.panel,
      group(
        action('explainDrill', 'Teach Pip', () => ctx.open('teach', w)),
        action('recommendDrill', 'Find my next gap', () => ctx.open('evidence')),
      ),
    );
  }
  render();
}
export function teachPip(panel, ctx) {
  const { week: w, player } = ctx,
    row = (player.data['teaching-' + w] ??= {});
  const round = row.tries || 0,
    seed = 17 * w + round * 157;
  const [rule, trap, question, hint] = reasoning[w - 1],
    check = checkpoint(w, seed, 1),
    follow = checkpoint(w, seed + 5, 2);
  const draft = notebookCell(
    'explainPip',
    'My explanation to Pip',
    row.notes || '',
    (s) => {
      row.notes = s;
      player.save();
    },
    3,
  );
  const reply = status('pipReply'),
    later = box(),
    why = box();
  const input = node('input');
  input.type = 'number';
  input.id = 'pipNumber';
  input.setAttribute('aria-label', 'Result for Pip');
  let choice = -1;
  const right = (w + round) % 2;
  const scene = stationArt(
    w,
    paperMap(player.data).filter((r) => r.independent).length,
    1,
    'PIP   /   FIELD SCHOOL',
  );
  const send = action('teachPip', 'Explain my rule', () => {
    if (!draft.value.trim() || choice < 0) {
      reply.textContent = 'Write a sentence or two and choose the rule your explanation uses.';
      return;
    }
    if (choice !== right) {
      reply.textContent = 'Pip asks · ' + question + ' Try this example with your rule. ' + hint;
      later.hidden = true;
      return;
    }
    reply.textContent = 'Pip asks · ' + question;
    later.hidden = false;
    input.focus();
  });
  const test = action('pipAnswer', 'Show Pip what happens', () => {
    if (!input.value || !Number.isInteger(+input.value)) {
      reply.textContent = 'Try a whole number.';
      return;
    }
    if (+input.value !== follow.key) {
      reply.textContent = 'I still get a different value. ' + hint + ' Check the new conditions.';
      return;
    }
    const message = award(ctx, row);
    why.hidden = false;
    why.replaceChildren(
      node('strong', 'Pip can explain it now' + message),
      note(rule),
      note('Your explanation · ' + draft.value),
      note('What did your explanation leave out? Refine it above, then try the concept on paper.'),
      action('teachAgain', 'Teach a new example', () => {
        row.tries = round + 1;
        player.save();
        ctx.open('teach', w);
      }),
      action('pipPaper', 'Try a paper challenge', () => ctx.open('crossing', w)),
    );
  });
  later.append(
    node('strong', 'Pip · Can we test a new case?'),
    note(follow.prompt),
    codeBlock('x = ' + follow.input),
    group(input, test),
  );
  later.hidden = why.hidden = true;
  panel.append(
    title('Teach Pip · ' + topic(w)),
    scene.canvas,
    box(
      node('strong', 'Pip thinks · ' + trap),
      note(check.prompt),
      codeBlock('x = ' + check.input),
      note(
        'Explain the mistake in your own words. The rule and follow-up answer are checked locally. Your writing stays private and is for reflection.',
      ),
      draft,
      pick('pipRule', 'Which rule are you teaching?', right ? [trap, rule] : [rule, trap], (v) => {
        choice = v;
        later.hidden = why.hidden = true;
      }),
      send,
      reply,
    ),
    later,
    why,
  );
  return scene.stop;
}
export function latestRecord(data) {
  return paperMap(data)
    .map(({ week }) => ({ week, log: data['sortie-' + week]?.log }))
    .filter((x) => x.log)
    .sort((a, b) => b.log[0] - a.log[0] || b.log[1] - a.log[1])[0];
}
export function debrief(panel, ctx) {
  const w = ctx.week,
    data = ctx.player.data;
  const log = data['sortie-' + w]?.log;
  const latest = latestRecord(data);
  panel.append(
    title('My rescue debrief · Week ' + w),
    note('Your latest rescue for each week. Only this browser knows your practice history.'),
  );
  if (latest && latest.week !== w)
    panel.append(action('lastRescue', 'Latest · W' + latest.week, () => ctx.open('debrief', latest.week)));
  if (!log) {
    panel.append(
      note('Complete a live rescue stage to generate your review. Choose a previous week or practise solo.'),
      action('soloRescue', 'Try a generated case', () => ctx.open('drill', w)),
    );
    return;
  }
  const [, , seed, route, initial, work, final, lane, outcome] = log;
  const label = (x) => ['No result yet', 'Review', 'Correct'][x];
  const task = specimen(w, seed, lane, route || 1);
  const notes = [
    'ENGG1001 · W' + w + ' · ' + topic(w),
    task.site + ' · ' + (route ? dispatch(w, 0).choices[route - 1] : 'Awaiting class decision'),
    'First prediction · ' + label(initial),
    'Coding · ' + lanes[lane] + ' · ' + label(work),
    'Paper checkpoint · ' + label(final),
    outcome === 2 ? 'Station secured' : outcome === 1 ? 'Support convoy dispatched' : 'Reveal not received',
    reasoning[w - 1][0],
    work !== 2
      ? task.guide
      : final !== 2
      ? 'Try a fresh prediction before using Python.'
      : 'Try the extension and explain the rule to a partner.',
  ];
  const q = checkpoint(w, seed + 99);
  const suggestion = work !== 2 ? 'drill' : final !== 2 ? 'crossing' : 'teach';
  const url = new URL(location.pathname, location.origin);
  url.searchParams.set('today', suggestion);
  url.searchParams.set('week', w);
  const packet = [...notes, 'New problem', q.prompt, 'x = ' + q.input, 'Review on this device', url.href].join(
    '\n\n',
  );
  panel.append(
    box(...notes.map(note)),
    box(
      node('strong', 'One fresh problem'),
      note(q.prompt),
      codeBlock('x = ' + q.input),
      disclose('Compare after writing', note(String(q.key)), note(task.guide)),
    ),
    group(
      action(
        'nextPractice',
        'Continue · ' +
          { drill: 'guided practice', crossing: 'paper challenge', teach: 'teach Pip' }[suggestion],
        () => ctx.open(suggestion, w),
      ),
      action('saveDebrief', 'Download my recap', () =>
        downloadFile(new File([packet], 'ENGG1001-week-' + w + '-review.txt', { type: 'text/plain' })),
      ),
    ),
  );
}

// Give the recorder an independent fault. The log appears before Python runs.
// The reference trace is shown only after the student's own model passes.
function incidentLog(task, seed) {
  const n = task.inputs.length,
    index = Math.floor(seed / 3) % n;
  const log = task.answer.slice(0, n);
  log[index] += ((seed % 5) + 2) * (seed % 2 ? 1 : -1);
  const diagram = node('canvas', '', 'nd-plot-canvas rover-plot');
  diagram.width = 690;
  diagram.height = 174;
  diagram.setAttribute('role', 'img');
  const feedback = status('incidentFeedback');
  const evidence = codeBlock('');
  let selected = -1,
    model;
  function draw() {
    const c = diagram.getContext('2d');
    const max = Math.max(0, ...log, ...(model || [])),
      min = Math.min(0, ...log, ...(model || []));
    const y = (v) => 134 - (94 * (v - min)) / Math.max(1, max - min);
    const x = (i) => 45 + ((i + 0.5) * 600) / n;
    c.fillStyle = '#111933';
    c.fillRect(0, 0, 690, 174);
    c.font = 'bold 15px monospace';
    c.fillStyle = '#ffc38e';
    c.fillText('RECORDER   /   ' + task.site.toUpperCase(), 20, 22);
    if (model) {
      c.fillStyle = '#75e6d0';
      c.fillText('● YOUR MODEL', 530, 22);
    }
    c.strokeStyle = '#8697b9';
    c.beginPath();
    c.moveTo(44, y(0));
    c.lineTo(646, y(0));
    c.stroke();
    if (model) {
      c.strokeStyle = '#75e6d0';
      c.lineWidth = 2;
      c.beginPath();
      model.forEach((v, i) => c.lineTo(x(i), y(v)));
      c.stroke();
    }
    log.forEach((v, i) => {
      c.fillStyle = '#ffc38e';
      c.fillRect(x(i) - 5, y(v) - 5, 10, 10);
      c.fillText('#' + (i + 1), x(i) - 9, 162);
      if (model) {
        c.strokeStyle = '#75e6d0';
        c.beginPath();
        c.arc(x(i), y(model[i]), 9, 0, Math.PI * 2);
        c.stroke();
      }
    });
    const readings = log
      .map(
        (v, i) =>
          '#' +
          (i + 1) +
          '  ' +
          JSON.stringify(task.inputs[i]) +
          ' → ' +
          v +
          (model ? '   model ' + model[i] : ''),
      )
      .join('\n');
    diagram.setAttribute('aria-label', 'Recorder readings by sample. Exact inputs and results follow.');
    evidence.textContent = readings;
  }
  draw();
  const choose = field(
    'suspect',
    'Which recorder sample is faulty?',
    [[-1, 'Choose a sample…'], ...log.map((v, i) => [i, '#' + (i + 1)])],
    -1,
    (v) => {
      selected = +v;
      feedback.textContent = '';
    },
  );
  const solve = action('diagnoseIncident', 'Check diagnosis', () => {
    feedback.textContent =
      selected < 0
        ? 'Choose one sample.'
        : !model
        ? 'Test your Python model first to check the recorder.'
        : selected === index
        ? 'Fault isolated · sample ' +
          (index + 1) +
          ' should read ' +
          model[index] +
          '. Recalibrate this channel.'
        : 'That reading agrees with the model. Look for a square outside its ring.';
  });
  const panel = box(
    node('strong', 'Find the corrupted sample'),
    note(
      'One logged output is wrong. Compare the square markers with your Python results. A correct model adds rings to the chart.',
    ),
    diagram,
    evidence,
    group(choose, solve),
    feedback,
  );
  return {
    panel,
    compare(values) {
      model = values?.slice(0, n);
      feedback.textContent = '';
      draw();
    },
  };
}
