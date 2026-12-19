import { action, box, group, codeBlock, note, node, disclose, status } from './study-tools.js';
import {returnPanel} from './control-review.js';
import { today, topic } from './study-bank.js';
import { transferCase } from './systems-lab.js';
import { recordReview, reviewList } from './after-class.js';
import { stageExercise } from './crew-practice.js';
import { allGames, rounds } from './constellation.js';
import { traceProblem, replay } from './trace-clinic.js';
import { studios, notebookExport } from './studio-projects.js';
import { reelNotebook, classClips } from './class-reel.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';

function entry(id, title) {
  const input = node('input', '', 'rover-notes');
  input.id = id;
  input.maxLength = 144;
  input.setAttribute('aria-label', title);
  input.placeholder = title;
  input.autocomplete = 'off';
  return input;
}
export function reviewLabel(r) {
  return (
    'Week ' +
    r.w +
    ' · ' +
    (r.rank === 0
      ? 'Seven-day field challenge due'
      : r.rank === 1
        ? 'Repair a classroom mistake'
        : r.rank === 2
          ? 'Field challenge in ' + r.due + (r.due === 1 ? ' day' : ' days')
          : r.outcome === 2
            ? 'First field prediction correct'
            : 'First field prediction missed')
  );
}
export function reviewLab(panel, { week: w, open, player }) {
  const list = reviewList(player.data);
  panel.append(
    node('strong', 'After class · my revision', 'rover-title'),
    note(
      'Private, ungraded practice on this device. A new problem opens seven calendar days after you attend a lecture. A later retry keeps your first result. Turn on saving or export your progress to keep this list.',
    ),
  );
  panel.append(returnPanel(player));
  if (!list.length) panel.append(note('Join a live class and open an activity to start your schedule.'));
  function prompt(id, q, mark) {
    const input = entry(id, 'My prediction');
    const outcome = status(id + 'Result');
    const check = action(id + 'Check', 'Check prediction', () => {
      const value = input.value.trim();
      if (!value) {
        outcome.textContent = 'Make a prediction first.';
        input.focus();
        return;
      }
      const ok = value === String(q.answer) || (Number.isFinite(+q.answer) && +value === +q.answer);
      const saved = mark?.(ok);
      outcome.textContent =
        (ok ? 'Correct. ' : 'Try again. ') +
        q.why +
        (ok && q.follow ? ' ' + q.follow : '') +
        (saved ? ' ' + saved : '');
      if (ok) {
        input.readOnly = true;
        check.disabled = true;
      }
    });
    input.onkeydown = (e) => {
      if (e.key === 'Enter') check.click();
    };
    return box(
      q.code ? codeBlock(q.code) : node('p', q.name + ' · ' + q.prompt),
      note(q.code ? 'What will Python print?' : 'Solve on paper. Enter just the number.'),
      input,
      check,
      outcome,
    );
  }
  const history = node('div', '', 'rover-stack');
  const select = (r) => {
    const date = new Date(r.start * 86400000).toISOString().slice(0, 10);
    const body = disclose(reviewLabel(r) + ' · ' + date, note(topic(r.w)));
    function updateLabel() {
      const fresh = reviewList(player.data).find((x) => x.tag === r.tag && x.w === r.w);
      if (fresh) body.querySelector('summary').textContent = reviewLabel(fresh) + ' · ' + date;
    }
    let mounted = false;
    function load() {
      if (mounted || !body.open) return;
      mounted = true;
      if (r.due <= 0) {
        let done = r.outcome;
        body.append(
          node('strong', 'One week later · new application'),
          prompt('delayed' + r.tag + 'w' + r.w, transferCase(r.w, (r.tag + 13) % 1000), (ok) => {
            if (done) return '';
            recordReview(player, r.w, r.tag, null, ok);
            done = ok ? 2 : 1;
            updateLabel();
            return 'First prediction recorded.';
          }),
        );
      } else
        body.append(
          note(
            'The delayed problem opens on ' +
              new Date((r.start + 7) * 86400000).toISOString().slice(0, 10) +
              '.',
          ),
        );
      if (r.items.length) body.append(node('strong', 'From my missed checks'));
      for (const [id, ok] of r.items) {
        const finale = id > 1000 ? id - 1000 : 0;
        const game = allGames[Math.floor((id - 1) / 3)];
        const stage = id ? (id - 1) % 3 : 0;
        const q = stageExercise(game?.[0] || 'solo', stage, finale || r.w);
        const heading = note(
          (ok ? 'Repaired · ' : '') +
            (finale
              ? 'Home port · Week ' + finale + ' · ' + topic(finale)
              : game
                ? game[1] + ' · ' + rounds[game[0]][stage]
                : 'Coding rally · weekly trace'),
        );
        body.append(
          heading,
          prompt('repair' + r.tag + 'w' + r.w + 'n' + id, q, (passed) => {
            if (passed && !ok) {
              recordReview(player, r.w, r.tag, id, true);
              heading.textContent = 'Repaired · ' + heading.textContent;
              updateLabel();
            }
          }),
        );
      }
      body.append(
        group(
          action('talk' + r.tag + 'w' + r.w, 'Explain my reasoning to Pip', () => open('mentor', r.w)),
          action('paper' + r.tag + 'w' + r.w, 'Practise the written method', () => open('clinic', r.w)),
        ),
      );
    }
    body.ontoggle = load;
    if (r === list[0] && r.rank < 2) {
      body.open = true;
      load();
    }
    return body;
  };
  for (const r of list) history.append(select(r));
  const fresh = box();
  let variant = today() + Math.floor(Math.random() * 999);
  function generate() {
    fresh.replaceChildren(
      node('strong', 'Exam transfer · Week ' + w + ' · ' + topic(w)),
      note(
        'Use a familiar idea in a different engineering context. Extra practice is separate from the seven-day result.',
      ),
      prompt('freshApplication', transferCase(w, variant)),
      action('nextApplication', 'Change the case', () => {
        variant += 9;
        generate();
        fresh.querySelector('input').focus();
      }),
      action('showWork', 'Write a full solution on paper', () => open('crossing', w)),
    );
  }
  generate();
  panel.append(
    history,
    fresh,
    group(
      action('makePortfolio', 'Curate my portfolio', () => open('showcase', w)),
      action('myPip', 'Debug with Pip', () => open('mentor', w)),
    ),
  );
}

// Reasoning stays in this view only. Compare checkpoints, never grade prose.
export function debugTalk(w, prior, open) {
  let seed = prior?.[0] ?? today();
  const talk = box();
  const start = () => {
    const q = traceProblem(w, seed);
    const predictions = ['a', 'b', 'result'].map((name, j) => entry('pipPoint' + j, 'Value of ' + name));
    const why = node('textarea', '', 'rover-notes');
    why.id = 'pipReason';
    why.maxLength = 1000;
    why.rows = 3;
    why.setAttribute('aria-label', 'Explain your reasoning');
    const message = status('pipDebugStatus');
    const compare = action('pipExplain', 'Explain my reasoning', () => {
      const values = predictions.map((x) => +x.value);
      const missing = predictions.find((x) => x.value.trim() === '' || !Number.isFinite(+x.value));
      if (missing) {
        message.textContent = 'Write a number for each checkpoint.';
        missing.focus();
        return;
      }
      const r = replay(q, values);
      const name = ['a', 'b', 'result'][r.at] || 'result';
      const ask =
        r.at < 0
          ? 'Explain why the final line works. What would change with a different input?'
          : 'Start at ' + name + '. Which earlier value affects it? Describe the rule you used.';
      predictions.forEach((x) => (x.readOnly = true));
      message.textContent = ask;
      compare.replaceWith(
        why,
        action('pipCompare', 'Compare with the trace', () => {
          if (!why.value.trim()) {
            message.textContent = 'Describe your rule in your own words before comparing.';
            why.focus();
            return;
          }
          const reflection = note('Your explanation · ' + why.value);
          const next = traceProblem(w, seed + 49);
          const answer = entry('pipRetry', 'New result');
          const response = status('pipRetryStatus');
          talk.replaceChildren(
            reflection,
            codeBlock(q.code),
            note(r.at < 0 ? q.why : r.text),
            note('a, b, result → ' + q.values.join(', ')),
            node('strong', 'Test your rule with changed inputs'),
            codeBlock(next.code),
            answer,
            action('pipTestRule', 'Test my rule', () => {
              if (!answer.value.trim()) return answer.focus();
              const ok = +answer.value === next.values[2];
              response.textContent = ok ? 'Correct. ' + next.why : 'Check a and b in order. ' + next.why;
            }),
            response,
            group(
              action('pipRestart', 'Try a new trace', () => {
                seed += 49;
                start();
              }),
              action('pipClinic', 'Work through the repair lab', () => open('clinic', w)),
            ),
          );
          answer.focus();
        }),
      );
      why.focus();
    });
    talk.replaceChildren(
      note(
        'Predict three values, explain one decision and test your rule. Pip checks numbers only. Your words stay here until you leave.',
      ),
      codeBlock(q.code),
      ...predictions,
      message,
      compare,
    );
  };
  start();
  return disclose('Debug with Pip · predict, explain and retry', talk);
}

export function curatedNotebook(data, projects, clips, description, weeks=[]) {
  const book = notebookExport(data, projects);
  const text = (source) => ({ cell_type: 'raw', metadata: {}, source });
  book.cells.unshift(text('My ENGG1001 engineering portfolio\n' + description));
  if (clips)
    book.cells.push(text('My local lecture demonstrations and notes'), ...JSON.parse(reelNotebook()).cells);
  for(const w of new Set(weeks)){
    if(!Number.isInteger(w)||w<1||w>14)continue;
    const row=data['lens-'+w]||{};
    for(const [title,source] of [['Mission',data['week-'+w]?.code],['Field model',row.fieldCode],['Test bench',row.tests]]){
      if(!source?.trim())continue;
      book.cells.push(text('Week '+w+' · '+topic(w)+' · '+title+'\nSaved draft. Run only after checking dependencies and inputs.'),{cell_type:'code',source,outputs:[],execution_count:null,metadata:{}});
    }
  }
  return book;
}
export function curate(player) {
  const summary = entry('portfolioSummary', 'What did I build, test and change?');
  const controls = box(
    note(
      'Choose projects and demonstrations. Each project includes setup and your current drafts, with starter code for untouched steps. Check for personal details before sharing.',
    ),
  );
  const opts = [],weeks=[];
  const preview = disclose('Preview the selected cells');
  const alert = status('portfolioMessage');
  const actionBtn = action('exportExhibits', 'Download selected work', () => {
    const book = current();
    if (book.cells.length < 2) {
      alert.textContent = 'Select at least one project, week or demonstration.';
      return;
    }
    if(new Blob([JSON.stringify(book)]).size>4000000){alert.textContent='Choose fewer cells to keep this file under 4 MB.';return}
    downloadFile(
      new File([JSON.stringify(book)], 'ENGG1001-engineering-showcase.ipynb', {
        type: 'application/x-ipynb+json',
      }),
    );
  });
  function current() {
    return curatedNotebook(
      player.data,
      opts.flatMap((x, i) => (x.checked && i < studios.length ? [i] : [])),
      opts[studios.length]?.checked,
      summary.value,
      weeks.filter(x=>x.checked).map(x=>+x.value),
    );
  }
  function refresh() {
    const book = current();
    alert.textContent =
      book.cells.length - 1 + ' cells selected. Code is exported without execution or output.';
    preview.replaceChildren(
      node('summary', 'Preview the selected cells'),
      ...book.cells.map((c) => codeBlock(Array.isArray(c.source) ? c.source.join('') : c.source)),
    );
  }
  function option(i, title) {
    const el = node('label', title, 'nd-field'),
      check = node('input');
    check.type = 'checkbox';
    check.id = 'portfolioItem' + i;
    check.onchange = refresh;
    el.prepend(check);
    opts.push(check);
    controls.append(el);
  }
  studios.forEach((p, i) =>
    option(
      i,
      p.title +
        ' · ' +
        Object.keys(player.data['studio-' + (i + 1)] || {}).filter((k) => k.startsWith('cell')).length +
        ' saved drafts',
    ),
  );
  if (classClips().length) option(studios.length, 'My lecture demonstrations and notes from this tab');
  else controls.append(note('Attend a published demo or slide to include your lecture examples.'));
  for(let w=1;w<=14;w++){
    const r=player.data['lens-'+w];
    if(![player.data['week-'+w]?.code,r?.fieldCode,r?.tests].some(c=>c?.trim()))continue;
    const control=node('input'),label=node('label','Week '+w+' · '+topic(w)+' · saved mission, field model and test bench drafts');
    control.type='checkbox';control.value=String(w);control.id='portfolioWeek'+w;control.onchange=refresh;
    label.prepend(control);weeks.push(control);controls.append(label);
  }
  if(weeks.length)controls.append(action('choosePortfolioWeeks','Select all saved teaching weeks',()=>{weeks.forEach(c=>c.checked=true);refresh()}));
  summary.oninput = refresh;
  controls.append(summary, alert, preview, actionBtn);
  refresh();
  return disclose('Build a portfolio from selected projects and demos', controls);
}
