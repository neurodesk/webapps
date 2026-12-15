import { brief, checks } from './field-briefs.js';
import { traceCard } from './study-bank.js';
import {
  node,
  box,
  status,
  action,
  group,
  field,
  note,
  codeBlock,
  disclose,
  printSheet,
} from './study-tools.js';

export function notebookCell(id, label, text, onEdit = () => {}, rows = 7) {
  const el = node('textarea', '', 'rover-notes');
  el.rows = rows;
  el.spellcheck = false;
  el.id = id;
  el.setAttribute('aria-label', label);
  el.value = text;
  el.maxLength = 10000;
  el.oninput = () => onEdit(el.value);
  return el;
}
export function pick(id, title, options, handler) {
  return field(id, title, [['', 'Choose…'], ...options.map((o, i) => [i, o])], '', (v) =>
    handler(v === '' ? -1 : +v),
  );
}
export function award(ctx, row) {
  const fresh = !row.solved;
  row.solved = true;
  ctx.awards();
  ctx.player.save();
  return fresh ? ' · +20 XP' : ' · Already earned';
}
function contract(t, all = true) {
  return box(
    node('strong', t.title + ' · solve(x)'),
    node('p', t.goal),
    ...(t.prefix ? [codeBlock(t.prefix)] : []),
    codeBlock(t.tests),
    note('Use the given inputs in order. Return the result without printing inside solve.'),
    ...(all ? [note('Expected results · ' + t.answers.join(', '))] : []),
  );
}
const testsFor = (t) =>
  t.answers.map((_, i) => 'Input ' + (i + 1)).concat(t.cases.length > 4 ? ['Input unchanged'] : []);
export function assignment(panel, ctx) {
  const { player, week: w, execute, mode, open } = ctx;
  const ai = mode === 'ai';
  const t = brief(w, ai);
  const row = (player.data[mode + '-' + w] ??= {});
  const receipt = status('briefStatus'),
    out = codeBlock(''),
    controls = box();
  const lines = testsFor(t);
  let example = -1,
    policy = -1,
    found = false;
  const [scenario, answers, key] = checks[(w - 1) % checks.length];
  const cell = notebookCell('repairCell', 'Repair solve', row.code ?? (ai ? t.fault : t.starter), (s) => {
    row.code = s;
    player.save();
    out.textContent = '';
    receipt.textContent = '';
  });
  const check = action('checkRepair', 'Run my solution', async () => {
    const code = cell.value;
    check.disabled = true;
    const result = await execute(t.prefix + code + t.runner, out, t.cases);
    check.disabled = false;
    if (!result || code !== cell.value || !panel.isConnected) return;
    const misses = lines.filter((_, i) => !result.checks[i]);
    receipt.textContent = misses.length
      ? 'Revisit ' + misses.join(', ') + '. ' + t.why
      : 'All checks passed' + award(ctx, row);
  });
  function unlock() {
    found = true;
    controls.replaceChildren(
      node('strong', ai ? 'Repair the suggestion' : 'Implement the brief'),
      cell,
      check,
      action('compareBrief', 'Compare two approaches', () => {
        explanation.hidden = false;
      }),
    );
  }
  const explanation = box(note(t.why), ...t.solutions.map(codeBlock));
  explanation.hidden = true;
  const investigate = action('findWitness', 'Test my evidence', async () => {
    if (ai && policy !== key) {
      receipt.textContent = 'Choose a response that protects private work and checks the task rules.';
      return;
    }
    if (example < 0) {
      receipt.textContent = 'Choose the check you expect to fail.';
      return;
    }
    const chosen = example;
    investigate.disabled = true;
    const result = await execute(t.prefix + t.fault + t.runner, out, t.cases);
    investigate.disabled = false;
    if (!result || !panel.isConnected || found || chosen !== example) return;
    const broken = !result.checks[chosen];
    if (!broken) {
      receipt.textContent = 'That check passes. Try a boundary or an unintended side effect.';
      return;
    }
    receipt.textContent = 'Counterexample confirmed. ' + t.why;
    unlock();
  });
  panel.append(
    node('strong', (ai ? 'AI Reality Check' : 'Assignment Detective') + ' · Week ' + w, 'rover-title'),
    contract(t),
    note(
      ai
        ? 'Simulated AI response. No external model or account.'
        : 'Fictional practice brief. Only these test cases and the stated requirements apply.',
    ),
    codeBlock(t.fault),
    ...(ai ? [pick('ethics', scenario, answers, (i) => (policy = i))] : []),
    pick('witness', 'Which check exposes the flaw?', lines, (i) => (example = i)),
    investigate,
    controls,
    out,
    receipt,
    explanation,
    action('reviewIdea', 'Trace a related example', () => open('beginner', w)),
  );
}
export function arenaExam(panel, ctx) {
  const { player, week: w, execute } = ctx;
  const row = (player.data['arena-' + w] ??= {});
  const q = traceCard(w, 9);
  const t = brief(w);
  const report = status('arenaStatus');
  const body = box();
  function render() {
    const recall = notebookCell(
      'arenaTrace',
      'Printed output',
      row.notes ?? '',
      (s) => {
        row.notes = s;
        player.save();
      },
      2,
    );
    const design = notebookCell(
      'arenaPlan',
      'Explain a failing case',
      row.labCode ?? '',
      (s) => {
        row.labCode = s;
        player.save();
      },
      3,
    );
    const answer = notebookCell('arenaCode', 'Transcribe the paper answer', row.code ?? '', (s) => {
      row.code = s;
      player.save();
    });
    const sheet = () => [
      node('strong', '1 · Predict the output'),
      codeBlock(q.code),
      node('strong', '2 · Find the bug'),
      contract(t, false),
      codeBlock(t.fault),
      note('Describe a failing example and why it fails.'),
      node('strong', '3 · Build a solution'),
      note('Write solve(x) from scratch. Keep logic and syntax marks separate.'),
    ];
    const items = sheet();
    if (!row.sealed) {
      body.replaceChildren(
        ...items.slice(0, 2),
        recall,
        ...items.slice(2, 6),
        design,
        ...items.slice(6),
        answer,
        action('submitArena', 'Hand in for practice feedback', () => {
          if (
            [recall, design, answer].some((el) => !el.value.trim()) &&
            !window.confirm('Reveal the worked answers with an unfinished section?')
          )
            return;
          Object.assign(row, {
            sealed: true,
            notes: recall.value,
            labCode: design.value,
            code: answer.value,
            handScore: 0,
          });
          player.save();
          render();
        }),
      );
      return;
    }
    const result = codeBlock(''),
      score = status('arenaMarks');
    const traceOK = row.notes?.trim() === q.answer;
    const calculate = () => {
      const total = Number(traceOK) + [1, 2, 4, 8].filter((bit) => row.handScore & bit).length;
      score.textContent =
        total +
        ' / 5 practice marks · ' +
        (total < 3 ? 'Focus on tracing and logic.' : 'Try the next week’s brief.');
    };
    const criteria = [
      'I identified a failing case.',
      'I explained why it fails.',
      'My algorithm handles the stated inputs and boundaries.',
      'My Python syntax and return value are valid.',
    ];
    const marks = criteria.map((text, i) => {
      const el = node('input');
      el.type = 'checkbox';
      el.checked = !!(row.handScore & (1 << i));
      el.onchange = () => {
        row.handScore ^= 1 << i;
        player.save();
        calculate();
      };
      const label = node('label', text, 'nd-check');
      label.prepend(el);
      return label;
    });
    calculate();
    body.replaceChildren(
      node('strong', 'My paper · Week ' + w),
      codeBlock([row.notes, row.labCode, row.code].join('\n\n')),
      note('Trace · ' + q.answer + (traceOK ? ' ✓' : ' · compare with your prediction.')),
      note(t.why),
      action('testArena', 'Run my transcription', async () => {
        const out = await execute(t.prefix + row.code + t.runner, result, t.cases);
        if (out)
          report.textContent = testsFor(t)
            .map((name, i) => name + (out.checks[i] ? ' ✓' : ' ×'))
            .join(' · ');
      }),
      result,
      disclose('Two worked approaches', contract(t), ...t.solutions.map(codeBlock)),
      node('strong', 'Self-marking guide · unofficial practice only'),
      ...marks,
      score,
      action('resetArena', 'Clear this paper and try again', () => {
        if (!window.confirm('Clear your transcription and marks for this week?')) return;
        Object.assign(row, { sealed: false, code: '', labCode: '', notes: '', handScore: 0 });
        player.save();
        report.textContent = '';
        render();
      }),
    );
  }
  panel.append(
    node('strong', 'Exam Arena · Week ' + w, 'rover-title'),
    note('Allow 12 minutes. Write on paper first, then transcribe exactly.'),
    action('printArena', 'Print blank paper', () => {
      const sheet = node('article');
      sheet.append(
        node('strong', 'ENGG1001 · Practice only · Week ' + w),
        node('p', '1. Predict the output.'),
        codeBlock(q.code),
        node('p', '2. Explain one failing input.'),
        contract(t, false),
        codeBlock(t.fault),
        node('p', '3. Write solve(x).'),
        codeBlock('___________________________\n'.repeat(10)),
      );
      if (!printSheet(sheet)) report.textContent = 'Allow pop-ups to print the paper.';
    }),
    body,
    report,
  );
  render();
}
