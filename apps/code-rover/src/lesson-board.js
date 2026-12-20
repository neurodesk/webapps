import { action, box, codeBlock, disclose, field, group, node, note } from './study-tools.js';
import { firstFrame, lastFrame } from './deck.js';
import { lessons, exampleCode, boardPage } from './illustrated-lessons.js';
import { illustration } from './lesson-art.js';
import { traceCard } from './study-bank.js';

const stages = ['Predict', 'Trace', 'Result', 'Change one thing', 'Compare'];
const forward = ['Trace the example', 'Reveal result', 'Change one thing', 'Reveal comparison', 'Example complete'];

function program(item, changed) {
  const code = exampleCode(item, changed);
  const result = codeBlock(code);
  if (changed) {
    const source = item.code.split('\n');
    const lines = code.split('\n');
    result.replaceChildren(...lines.map((line, i) =>
      node(source[i] === line ? 'span' : 'mark', line + (i + 1 === lines.length ? '' : '\n'))));
  }
  return result;
}

// Build just the selected frame. No hidden future steps, keys or private
// prompts in the document shown to the audience.
export function boardContent(seg) {
  const { week, board, frame, page } = seg;
  const item = lessons[week - 1][board];
  const panel = box();
  panel.classList.add('nd-illustrated-example');
  panel.dataset.lesson = week + '/' + board + '/' + frame;
  if (frame === -1) {
    const check = traceCard(week, 5);
    const trace = node('div', '', 'rover-stack');
    for (const [i, [, why]] of check.steps.entries()) trace.append(node('span', (i + 1) + ' · ' + why));
    const columns = node('div', '', 'nd-example-pair');
    columns.append(codeBlock(check.code), trace);
    panel.append(node('strong', 'Week ' + week + ' · Practise in pairs', 'rover-title'), columns,
      node('strong', 'First check · Python prints ' + check.answer + '.'));
    return panel;
  }
  const changed = frame >= 3;
  const title = node('strong', item.title, 'rover-title');
  const badge = node('span', 'Week ' + week + '  ·  ' + (frame + 1) + ' / 5  ·  ' + stages[frame], 'rover-reward');
  const layout = node('div', '', 'nd-example-pair');
  layout.append(illustration(week, board, frame), program(item, changed));
  if (!frame && page && page !== boardPage(week, board)) panel.append(note(page));
  const caption = [
    item.ask, item.rule, item.why, item.change, item.because,
  ][frame];
  panel.append(badge, title, node('div', '\n' + caption), layout);
  if (frame === 1) panel.append(node('div', item.work));
  if (frame === 2 || frame === 4)
    panel.append(node('strong', 'Python prints ' + (changed ? item.other : item.output), 'rover-title'));
  return panel;
}

export function boardControls(segment, prefix, move) {
  const { frame, part } = segment;
  const back = action(prefix + 'Back', '← Previous frame', () => move(frame - 1));
  const name = frame < 0 ? 'Open second example' : forward[frame];
  const next = action(prefix + 'Next', name + (frame < lastFrame ? ' →' : ''), () => move(frame + 1));
  if (prefix !== 'studyFigure') {
    back.setAttribute('aria-keyshortcuts', 'ArrowLeft');
    next.setAttribute('aria-keyshortcuts', 'ArrowRight');
  }
  back.disabled = frame === firstFrame(part);
  next.disabled = frame === lastFrame;
  return group(back, next);
}

// A self-paced copy for planning, self-study and offline use. The live
// lecturer view instead waits for a server-confirmed change before rendering.
export function exploreBoard(segment, prefix, execute, cancel) {
  const root = node('div', '', 'rover-stack');
  const frame = node('div');
  frame.setAttribute('aria-live', 'polite');
  frame.setAttribute('aria-atomic', 'true');
  const nav = node('div');
  const output = node('div', '', 'rover-stack');
  root.append(frame, nav, output);
  function show(index) {
    cancel?.();
    const seg = { ...segment, frame: index };
    const back = index < segment.frame;
    segment = seg;
    frame.replaceChildren(boardContent(seg));
    const buttons = boardControls(seg, prefix, show);
    const focused = nav.contains(document.activeElement);
    nav.replaceChildren(buttons);
    if (focused) {
      const [a, b] = buttons.children;
      (b.disabled || (back && !a.disabled) ? a : b).focus({ preventScroll: true });
    }
    output.replaceChildren();
    if (execute) {
      const target = box();
      target.setAttribute('role', 'status');
      const run = action(prefix + 'Run', 'Run this example', async () => {
        run.disabled = true;
        try {
          await execute(exampleCode(lessons[seg.week - 1][seg.board], index >= 3), target);
        } finally {
          run.disabled = false;
        }
      });
      output.append(run, target);
    }
  }
  show(segment.frame);
  return root;
}

export function studyBoards(week, { execute, stop, running }) {
  const area = node('div');
  // A week can also have a separate exercise running in the shared notebook.
  // Only cancel a job launched by this example.
  let active;
  function cancel() {
    if (active) stop();
    active = null;
  }
  async function run(code, target) {
    if (running()) {
      target.textContent = 'Wait for the current Python run to finish, then try again.';
      return;
    }
    active = target;
    try { await execute(code, target); } finally { if (active === target) active = null; }
  }
  function select(index) {
    area.replaceChildren(exploreBoard({ week, part: 'brief', board: Number(index), frame: 0 }, 'studyFigure', run, cancel));
  }
  const choice = field('studyCase', 'Worked example', lessons[week - 1].map((item, i) => [i, item.title]), 0, select);
  const panel = disclose('Illustrated examples · predict, trace and run', choice, area);
  panel.ontoggle = () => {
    if (panel.open && !area.firstChild) select(0);
  };
  return panel;
}
