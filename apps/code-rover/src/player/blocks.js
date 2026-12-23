// The only place that knows the three kinds of block. The self-paced page, the
// live student, the desk and the projector all draw a lecture through it.
//
// state = {
//   mode,      // 'student', 'desk' or 'screen'
//   notes,     // show the lecturer's notes
//   choice,    // the option this reader picked, if any
//   revealed,  // whether the answer is shown
//   totals,    // votes per option, or null
//   code,      // the edited program, if it differs from the starter
//   result,    // what the last run printed, raised or plotted
//   busy,      // this block's program is running
//   running,   // some program on this page is running
// }
// actions = { answer(choice), edit(code), run(code, input) }. A block without
// answer cannot be voted on.
import { createEditor, showCode } from '../editor.js';
import { button, el, inline } from './dom.js';

const letter = i => 'ABCD'[i];
const paragraph = (text, props = {}) => el('p', props, ...inline(text));
const list = (tag, items) => el(tag, {}, items.map(item => el('li', {}, ...inline(item))));
const needsInput = code => /\binput\s*\(/.test(code);

function codeView(code) {
  const host = el('div', { class: 'nd-code-block', 'data-code': '' });
  const view = showCode(host, code);
  return { node: host, set: view.set, destroy: view.destroy };
}

function table([head, ...rows]) {
  return el('div', { class: 'nd-table-scroll' }, el('table', { class: 'nd-data-table' },
    el('thead', {}, el('tr', {}, head.map(cell => el('th', {}, ...inline(cell))))),
    el('tbody', {}, rows.map(row => el('tr', {}, row.map(cell => el('td', {}, ...inline(cell))))))));
}

// One bar per option, the correct one marked. `spelled` writes each option beside
// its bar, for a view that shows the bars in place of the choices.
export function totalsBars(options, counts, correct, spelled = false) {
  const sum = counts.reduce((total, count) => total + count, 0);
  return el('div', { class: 'nd-report-stack', 'data-totals': '' }, options.map((option, i) =>
    el('div', { class: spelled ? 'nd-metric-row nd-metric-labelled' : 'nd-metric-row' },
      el('span', {}, letter(i), spelled && ['. ', ...inline(option)], correct === i ? ' ✓' : ''),
      el('progress', { max: sum || 1, value: counts[i], 'aria-label': 'Votes for ' + letter(i) }),
      el('span', {}, String(counts[i])))));
}

function slide(node, block) {
  const code = block.code && codeView(block.code);
  node.append(...[
    ...(block.text || []).map(text => paragraph(text)),
    block.points && list('ul', block.points),
    code && code.node,
    block.table && table(block.table),
  ].filter(Boolean));
  return { destroy: code?.destroy };
}

function question(node, block, state, actions) {
  const code = block.code && codeView(block.code);
  const choices = block.options.map((option, i) => button('', { onclick: () => actions.answer(i) }));
  const answer = el('div', { class: 'nd-report-stack', 'aria-live': 'polite', 'data-answer': '' });
  const ballot = el('div', { class: 'nd-ballot nd-ballot-shown', role: 'group', 'aria-label': 'Answers' }, choices);
  node.append(paragraph(block.prompt));
  if (code) node.append(code.node);
  node.append(ballot, answer);
  return {
    destroy: code?.destroy,
    update({ mode, choice, revealed, totals }) {
      // A projector cannot be scrolled from the room, so its bars replace the choices.
      const spelled = mode === 'screen' && revealed && Boolean(totals);
      ballot.hidden = spelled;
      choices.forEach((choiceButton, i) => {
        choiceButton.replaceChildren(el('span', {}, letter(i) + '. ', ...inline(block.options[i]), revealed && block.answer === i ? ' ✓' : ''));
        choiceButton.setAttribute('aria-pressed', String(choice === i));
        choiceButton.disabled = revealed || !actions.answer;
      });
      if (!revealed) {
        const receipt = choice === undefined ? '' : 'Vote received · ' + letter(choice) + '. Select another option to change it.';
        if (answer.textContent !== receipt) answer.textContent = receipt;
        return;
      }
      const verdict = spelled || block.answer === null ? null : choice === block.answer ? 'Correct.' : 'The answer is ' + letter(block.answer) + '.';
      answer.replaceChildren(...[
        verdict && el('strong', { 'data-verdict': '' }, verdict),
        totals && totalsBars(block.options, totals, block.answer, spelled),
        paragraph(block.why, { 'data-why': '' }),
      ].filter(Boolean));
    },
  };
}

// The text, error and plot of one run.
function results() {
  const text = el('pre', { class: 'nd-code-output', 'data-output': '', hidden: true });
  const error = el('pre', { class: 'nd-code-output nd-code-error', role: 'alert', hidden: true });
  const plot = el('img', { class: 'nd-code-plot', alt: 'Plot drawn by the program', hidden: true });
  return {
    nodes: [text, error, plot],
    show(result) {
      const printed = result?.text?.trimEnd() || '';
      const silent = result && !result.error && !result.image && !printed;
      text.textContent = silent ? 'The program finished and printed nothing.' : printed;
      text.hidden = !text.textContent;
      const line = result?.traceback?.match(/line (\d+)/)?.[1];
      error.textContent = result?.error ? (line ? 'Line ' + line + ' · ' : '') + result.error : '';
      error.hidden = !error.textContent;
      plot.hidden = !result?.image;
      if (result?.image) plot.src = 'data:image/png;base64,' + result.image;
    },
  };
}

function code(node, block, state, actions) {
  const output = results();
  node.append(paragraph(block.prompt));
  if (state.mode === 'screen') {
    const view = codeView(block.code);
    node.append(view.node, ...output.nodes);
    return {
      destroy: view.destroy,
      update({ code: edited, result }) {
        view.set(edited ?? block.code);
        output.show(result);
      },
    };
  }
  const host = el('div', { class: 'nd-code-block', 'data-editor': '' });
  const input = el('textarea', { rows: 3, spellcheck: 'false' });
  input.value = block.stdin || '';
  const inputField = el('label', { class: 'nd-field' }, 'Python input, one line for each input() call', input);
  const editor = createEditor(host, () => run.click(), edited => {
    inputField.hidden = block.stdin === undefined && !needsInput(edited);
    actions.edit(edited);
  });
  const start = state.code ?? block.code;
  editor.open(start);
  inputField.hidden = block.stdin === undefined && !needsInput(start);
  const run = button('Run', { title: 'Shift+Enter', 'data-run': '', onclick: () => actions.run(editor.read(), input.value) });
  const reset = button('Reset', {
    onclick: () => {
      input.value = block.stdin || '';
      editor.reset(block.code);
    },
  });
  node.append(host, inputField, el('div', { class: 'nd-row' }, run, reset), ...output.nodes,
    el('strong', {}, 'Try these'), list('ol', block.tasks));
  return {
    destroy: editor.destroy,
    update({ result, busy, running }) {
      run.disabled = running;
      run.textContent = busy ? 'Running…' : 'Run';
      output.show(result);
    },
  };
}

const kinds = { slide, question, code };

export function renderBlock(block, state, actions) {
  const node = el('article', { class: 'nd-report-stack nd-prose', 'data-block': block.type }, el('h2', {}, ...inline(block.title)));
  const drawn = kinds[block.type](node, block, state, actions);
  if (state.notes) node.append(el('aside', { class: 'nd-message', 'aria-label': 'Lecturer notes' }, ...inline(block.notes)));
  drawn.update?.(state);
  return { node, update: next => drawn.update?.(next), destroy: () => drawn.destroy?.() };
}

// Keeps one block on the page. The same block is updated in place, so an editor
// keeps its cursor while the room changes around it.
export function createStage(lecture, stateFor, actionsFor) {
  const node = el('div');
  let shown;
  let block;
  return {
    node,
    // Returns true when a different block came on screen.
    show(index) {
      const changed = index !== shown;
      if (changed) {
        block?.destroy();
        shown = index;
        block = renderBlock(lecture.blocks[index], stateFor(index), actionsFor(index));
        node.replaceChildren(block.node);
      } else block.update(stateFor(index));
      return changed;
    },
  };
}
