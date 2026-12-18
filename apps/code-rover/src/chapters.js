import {curate} from './review-lab.js';
import {annotated,memoryDiagram} from './clinic.js';
import { lensFor, lensPanel } from './lenses.js';
import { tutorHints } from './paired-lab.js';
import { series, enquiries } from './measurements.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { createEditor } from './editor.js';
import { action, box, codeBlock, disclose, field, group, node, note, status } from './study-tools.js';
import { topic, traceCard } from './study-bank.js';
import { explain } from './recall.js';
import { lectures } from './autopilot.js';
import { palette } from './voyage-art.js';
import { portfolio } from './passport.js';
import { transferState, marks } from './pathways.js';

export function chapter(panel, { player, week: w, open, execute, stop }) {
  const q = traceCard(w, 5),
    prediction = node('input'),
    result = status('chapterAnswer');
  prediction.id = 'chapterPrediction';
  prediction.setAttribute('aria-label', 'Predicted output');
  prediction.placeholder = 'What will Python print?';
  const steps = box(),
    cell = node('div', '', 'rover-cell'),
    out = status('chapterOutput');
  cell.id = 'chapterEditor';
  const data = (player.data['book-' + w] ??= {});
  const visual = lensPanel(lensFor(w));
  const coach = box();
  let attempts = 0;
  const run = async () => {
    const source = editor.read();
    const result = await execute(source, out);
    if (source !== editor.read() || !coach.isConnected) return;
    coach.replaceChildren();
    if (!result && /Error|time limit/i.test(out.textContent))
      coach.append(tutorHints(w, ++attempts, out.textContent));
    if (result) attempts = 0;
    const inspect=action('traceMyChapter','Explain my code · run with tracing',async()=>{
       const trace=await execute(source,out,[],{memory:true});
       if(!trace||!inspect.isConnected||source!==editor.read())return;
       const events=trace.events||[];
       const frame=box();
       const range=node('input');
       range.type='range';range.min=0;range.max=Math.max(0,events.length-1);range.setAttribute('aria-label','Recorded step');
       const first=events.findIndex(e=>e.event==='exception');
       range.value=first<0?range.max:first;
       range.oninput=()=>{
         const i=+range.value,e=events[i];
         if(!e)return;
         const diagram=memoryDiagram(e,events[i-1]);
         frame.replaceChildren(node('strong','Step '+(i+1)+' / '+events.length+' · '+e.event),codeBlock(annotated(source,e.line)),note(e.detail||'Read the highlighted line with these values.'),...(diagram?[diagram]:[]),codeBlock(e.output||'No output yet'));
       };
       range.oninput();
       inspect.replaceWith(note(trace.error||(trace.clipped?'Stopped at 200 recorded events.':'Move the slider to inspect the variable boxes.')),...(events.length?[range,frame]:[codeBlock(annotated(source,+trace.error?.match(/Line (\d+)/)?.[1]))]));
    });
    coach.append(inspect);
  };
  const editor = createEditor(cell, run, (code) => {
    coach.replaceChildren();
    data.code = code;
    player.save();
  });
  editor.open(data.code ?? q.code);
  let cursor = 0;
  const next = action('chapterStep', 'Explain the next line', () => {
    const [line, why] = q.steps[cursor++];
    steps.append(box(codeBlock(line), note(why)));
    next.disabled = cursor >= q.steps.length;
    if (next.disabled) next.textContent = 'All lines explained';
  });
  const nav = group();
  if (w > 1) nav.append(action('prevChapter', '← ' + topic(w - 1), () => open('book', w - 1)));
  nav.append(action('chapterApply', 'Try this on paper', () => open('paper', w)));
  if (w < 14) nav.append(action('nextChapter', topic(w + 1) + ' →', () => open('book', w + 1)));
  panel.append(
    node('strong', 'Chapter ' + w + ' · ' + topic(w), 'rover-title'),
    note(lectures[w - 1][0]),
    node('p', explain(w, 'concrete')),
    group(
      action('compareChapter', 'Predict two programs', () => open('compare', w)),
      action('chapterData', 'Investigate real measurements', () => open('datasets', w)),
    ),
    disclose('Explore an animated model', visual.root),
    box(
      node('strong', 'Predict the original output'),
      codeBlock(q.code),
      prediction,
      action('chapterCheck', 'Check prediction', () => {
        const match = prediction.value.trim() === q.answer;
        result.textContent = match
          ? 'Correct. Change a value in the editor and try again.'
          : 'Trace the original one line at a time. ' + explain(w, 'rule');
        if (match) {
          data.predicted = true;
          player.save();
        }
      }),
      result,
      next,
      steps,
    ),
    box(
      node('strong', 'Your experiment'),
      note('Change an input and predict what will be different. Your draft stays separate from the example.'),
      cell,
      group(
        action('chapterRun', 'Run experiment', run),
        action('chapterStop', 'Stop', stop),
        action('chapterReset', 'Restore example', () => editor.reset(q.code)),
      ),
      out,
      coach,
    ),
    action('chapterExam', 'Write, test and repair an exam answer', () => open('written', w)),
    nav,
  );
  return () => {
    visual.stop();
    editor.destroy();
  };
}

function plot(values, description) {
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot');
  canvas.width = 720;
  canvas.height = 190;
  const c = canvas.getContext('2d'),
    max = Math.max(...values.map(Math.abs)),
    low = values.some((n) => n < 0),
    zero = low ? 100 : 155;
  c.fillStyle = palette[0];
  c.fillRect(0, 0, 720, 190);
  const dx = 684 / values.length;
  c.textAlign = 'center';
  c.font = '14px sans-serif';
  values.forEach((v, i) => {
    const x = 18 + dx * (i + 0.5),
      height = ((v || 0) * (low ? 63 : 110)) / (max || 1);
    c.fillStyle = palette[v == null ? 6 : v < 0 ? 4 : 5];
    c.fillRect(x - dx * 0.3, zero, dx * 0.6, -height);
    c.fillStyle = palette[3];
    c.fillText(v == null ? '—' : String(+v.toFixed(2)), x, zero - height + (height < 0 ? 16 : -8));
    c.fillStyle = palette[2];
    c.fillText(String(i + 1), x, 184);
  });
  canvas.setAttribute('role', 'img');
  const alt = values.map((v) => (v == null ? 'missing' : String(+v.toFixed(4)))).join(', ');
  canvas.setAttribute('aria-label', description + ' · ' + alt);
  return box(canvas, note(description + ' · ' + alt));
}
export function datasets(panel, ctx) {
  const { player, execute, stop } = ctx;
  let editor,
    selected = Math.min(ctx.index, series.length - 1);
  function draw(i, fieldTest = false) {
    stop();
    editor?.destroy();
    selected = i;
    const item = fieldTest ? enquiries[i] : series[i],
      record = (player.data['field-' + (i + 1)] ??= {});
    const key = fieldTest ? 'labCode' : 'code';
    let attempts = 0;
    const advice = box();
    const source = node('a', 'R datasets · ' + item.source);
    source.href = 'https://stat.ethz.ch/R-manual/R-devel/library/datasets/html/' + item.source + '.html';
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
    const out = status('dataFeedback'),
      chart = box(),
      cell = node('div', '', 'rover-cell');
    cell.id = 'dataEditor';
    async function run() {
      const code = editor.read();
      const r = await execute(code, out);
      if (!out.isConnected || editor.read() !== code) return;
      advice.replaceChildren();
      if (!r) {
        if (/Error|time limit/i.test(out.textContent))
          advice.append(tutorHints(ctx.week, ++attempts, out.textContent));
        return;
      }
      const a = r.samples;
      if (!a?.length) {
        out.textContent = 'Store a nonempty numeric list in samples.';
        return;
      }
      chart.replaceChildren(plot(a, 'Your output by position'));
      const passed =
        a.length === item.expected.length && a.every((n, j) => Math.abs(n - item.expected[j]) < 1e-6);
      out.textContent = passed
        ? 'Checks passed. ' + (fieldTest ? 'Explain one decision to a partner.' : item.question)
        : 'Check the units, length and starting index. Try a smaller slice first.';
      if (passed) {
        record[fieldTest ? 'stretched' : 'solved'] = true;
        player.save();
      } else {
        const first = item.expected.findIndex((x, j) => Math.abs(x - a[j]) >= 1e-6);
        advice.append(
          tutorHints(
            ctx.week,
            ++attempts,
            '',
            a.length !== item.expected.length
              ? 'Expected ' +
                  item.expected.length +
                  ' readings, received ' +
                  a.length +
                  '. Check how missing samples affect positions.'
              : 'Recheck output ' + (first + 1) + '. ' + (item.hint || item.question),
          ),
        );
      }
    }
    editor = createEditor(cell, run, (code) => {
      record[key] = code;
      advice.replaceChildren();
      chart.replaceChildren();
      out.textContent = '';
      player.save();
    });
    editor.open(record[key] ?? item.starter);
    panel.replaceChildren(
      node('strong', 'From measurements to Python', 'rover-title'),
      field(
        'dataTrack',
        'Discipline',
        series.map(({ name }, i) => [i, name]),
        selected,
        (v) => draw(+v, fieldTest),
      ),
      box(
        node('strong', series[i].title),
        action(
          'switchEnquiry',
          fieldTest ? 'Return to core analysis' : 'Open design brief · ' + enquiries[i].title,
          () => draw(i, !fieldTest),
        ),
        source,
        note('Historical observations for programming practice. Gaps represent missing data.'),
        plot(item.values, 'Input by position'),
        action('dataCsv', 'Download these data', () =>
          downloadFile(
            new File(
              ['position,reading\n' + item.values.map((v, j) => j + 1 + ',' + (v ?? '')).join('\n')],
              'ENGG1001-' + item.name + '.csv',
              { type: 'text/csv' },
            ),
          ),
        ),
      ),
      node('p', item.prompt),
      cell,
      group(action('dataRun', 'Check my analysis', run), action('dataStop', 'Stop', stop)),
      out,
      chart,
      advice,
      disclose('Compare a worked example', codeBlock(item.solution), note(item.question)),
    );
  }
  draw(selected);
  return () => editor?.destroy();
}
export function showcase(panel, { player, open }) {
  const data = player.data;
  const summary = node('div', '', 'rover-grid');
  const total = (prefix) =>
    Array.from({ length: 14 }, (_, i) => data[prefix + (i + 1)]).filter((x) => x?.solved).length;
  for (const [label, count, max] of [
    ['Missions', total('week-'), 14],
    ['Bug repairs', total('bug-'), 14],
    ['Engineering data', total('field-'), 5],
  ]) {
    const bar = node('progress');
    bar.max = max;
    bar.value = count;
    bar.setAttribute('aria-label', label);
    summary.append(box(node('strong', label + ' · ' + count + ' / ' + max), bar));
  }
  panel.append(
    node('strong', 'My engineering portfolio', 'rover-title'),
    summary,
    curate(player),
    note(
      'A private notebook with practice milestones, projects and unexecuted Python drafts. Check the code for personal details before sharing.',
    ),
    action('downloadShowcase', 'Download Jupyter portfolio', () =>
      downloadFile(
        new File([portfolio(data)], 'ENGG1001-portfolio.ipynb', { type: 'application/x-ipynb+json' }),
      ),
    ),
  );
  for (let w = 1; w <= 14; w++) {
    const r = data['week-' + w],
      t = transferState(data, w);
    if (!r?.code && !r?.solved && !t.paper && !data['book-' + w]?.predicted) continue;
    panel.append(
      disclose(
        'Week ' + w + ' · ' + topic(w),
        note(
          [
            r?.solved ? 'Mission passed' : 'In progress',
            data['book-' + w]?.predicted ? 'Prediction correct' : '',
            t.paper ? 'Paper self-check ' + marks(t.mask) + '/3' : '',
          ]
            .filter(Boolean)
            .join(' · '),
        ),
        codeBlock(r?.code || 'No saved mission draft.'),
        action('portfolioReview' + w, 'Review chapter', () => open('book', w)),
      ),
    );
  }
}
