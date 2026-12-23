// A lecture on a student's own screen, read alone or following a live class.
import { paceLabels } from '../class-pace.js';
import { lectureById, lectures } from '../lectures/index.js';
import { validRoomCode } from '../route.js';
import { createStage } from './blocks.js';
import { button, el, primary } from './dom.js';
import { gone } from './gone.js';
import { blankProgress, lectureProgress, saveProgress } from './progress.js';
import { connect, seatId } from './room.js';
import { createRunner } from './runner.js';

// What a step is called in the step list. An opening step named after its
// lecture would only repeat the page heading.
function stepName(lecture, i, answered) {
  const { type, title } = lecture.blocks[i];
  const name = i === 0 && title === lecture.title ? 'Introduction' : title.replaceAll('`', '');
  const kind = { question: 'Question: ', code: 'Python: ' }[type] || '';
  return (i + 1) + '. ' + kind + name + (answered ? ' · answered' : '');
}

// `live` is { code, room, send } in a class. `notes` makes it the lecturer's
// preview, which keeps nothing.
function reader({ page, progress, technicalLog }, lecture, { notes = false, live } = {}) {
  const last = lecture.blocks.length - 1;
  const saved = (!notes && lectureProgress(lecture.id)) || blankProgress();
  let room = live?.room;
  let index = room ? room.index : Math.min(saved.index, last);
  let ended = false;
  // Questions being tried again on this visit. The saved answer stays until a
  // new one replaces it, so leaving halfway loses nothing.
  const retrying = new Set();

  const store = () => !notes && saveProgress(lecture.id, saved);
  const runner = createRunner({ progress, log: technicalLog(), changed: () => stage.show(index) });
  document.getElementById('cancelButton').onclick = () => runner.stop();

  const send = message => {
    if (live.send(message)) return true;
    progress.setError('Not connected to the class. Try again in a moment.');
    return false;
  };
  const choice = block => (room ? room.answers[block] : retrying.has(block) ? undefined : saved.answers[block]);
  const unanswered = () => lecture.blocks.flatMap((block, i) => (block.type === 'question' && saved.answers[i] === undefined ? [i] : []));
  const stage = createStage(lecture, block => ({
    mode: 'student',
    notes,
    choice: choice(block),
    revealed: room ? room.revealed.includes(block) : choice(block) !== undefined,
    totals: room?.totals[block],
    code: saved.code[block],
    result: runner.result(block),
    busy: runner.running() === block,
    running: runner.running() !== undefined,
  }), block => ({
    answer(option) {
      if (room && !send({ type: 'answer', index: block, choice: option })) return;
      saved.answers[block] = option;
      store();
      if (room) return;
      retrying.delete(block);
      render();
      // The options are now disabled, which would drop the keyboard focus.
      focusHeading();
    },
    edit(code) {
      if (code === lecture.blocks[block].code) delete saved.code[block];
      else saved.code[block] = code;
      store();
    },
    async run(code, input) {
      if (await runner.run(block, code, input) && room && !ended) live.send({ type: 'ran', index: block });
    },
  }));

  const position = el('span', { class: 'nd-hint', 'data-position': '' });
  const previous = button('Previous', { onclick: () => go(index - 1) });
  const next = primary('Next', { onclick: () => go(index + 1) });
  const navigation = el('nav', { class: 'nd-row', 'aria-label': 'Lecture steps' }, previous, next);

  // Reading alone, every step is open: jump to one, try a question again, go on.
  // The list stays folded away, since its current entry repeats the step's heading.
  // Arrow keys change the step at every press, so only a pointer's choice folds it.
  let typing = false;
  const steps = !live && el('select', {
    'aria-label': 'Go to step',
    onkeydown: () => (typing = true),
    onpointerdown: () => (typing = false),
    onchange: () => {
      go(Number(steps.value), { listOpen: typing });
      if (!typing) stepSummary.focus({ preventScroll: true });
    },
  }, lecture.blocks.map((block, i) => el('option', { value: i })));
  const stepSummary = !live && el('summary', {}, position, el('span', { class: 'nd-hint' }, ' · Jump to step'));
  const stepList = !live && el('details', {}, stepSummary, steps);
  const leave = !live && el('div', {}, el('a', { href: notes ? '?lecturer' : './' }, notes ? 'Back to the lecturer table' : 'All lectures'));
  const retry = !live && button('Try again', {
    onclick: () => {
      retrying.add(index);
      render();
      stage.node.querySelector('[role=group] button').focus();
    },
  });
  const following = lectures[lectures.findIndex(({ id }) => id === lecture.id) + 1];
  const outcome = el('p');
  const missed = button('Go to first unanswered question', {
    onclick: () => {
      go(unanswered()[0]);
      focusHeading();
    },
  });
  const finish = !live && el('section', { class: 'nd-prose', 'aria-label': 'End of lecture' },
    outcome,
    el('div', { class: 'nd-link-list' },
      missed,
      following && el('a', { class: 'nd-btn nd-btn-primary', href: '?lecture=' + following.id + (notes ? '&notes' : '') },
        'Next lecture: ' + following.title),
      el('a', { class: 'nd-btn nd-btn-secondary', href: notes ? '?lecturer' : './' }, notes ? 'Back to the lecturer table' : 'All lectures')));

  const back = button('Back to the lecturer', { onclick: () => go(room.index) });
  const again = button('Please explain again', { onclick: () => send({ type: 'lost', on: !room.lost }) });
  const paceTitle = el('summary', {}, 'Class pace');
  const receipt = el('span', { class: 'nd-hint', role: 'status' });
  const signals = paceLabels.map((label, i) => button(label, {
    onclick: () => send({ type: 'pace', value: room.pace === i ? null : i }),
  }));
  const pace = el('details', { class: 'nd-prose' }, paceTitle,
    el('div', { class: 'nd-row', role: 'group', 'aria-label': 'Class pace' }, signals),
    receipt,
    el('div', { class: 'nd-hint' }, 'Only your lecturer sees the totals, even with one response. Tap again to withdraw.'));
  const text = el('input', { maxlength: 200, 'aria-label': 'Ask a question', placeholder: 'Ask a question' });
  const ask = button('Ask', { type: 'submit' });
  const form = el('form', {
    class: 'nd-row',
    onsubmit: event => {
      event.preventDefault();
      if (text.disabled || !text.value.trim() || !send({ type: 'ask', text: text.value })) return;
      text.value = '';
      progress.setText('Question sent to your lecturer.');
    },
  }, text, ask);
  const askNote = el('div', { role: 'status', id: 'askNote', class: 'nd-hint', hidden: true });
  text.setAttribute('aria-describedby', askNote.id);
  const classControls = live && el('div', { class: 'nd-report-stack' }, back, again, pace, form, askNote);

  page.replaceChildren(el('div', { class: 'nd-report-column nd-report-stack' },
    el('header', { class: 'nd-prose' },
      el('strong', { role: 'heading', 'aria-level': 1 }, lecture.title),
      live && el('div', {}, position, el('span', { class: 'nd-hint' }, ' · Class ' + live.code)),
      leave,
      stepList),
    stage.node,
    retry && el('div', { class: 'nd-row' }, retry),
    finish,
    navigation,
    classControls));

  function go(target, { listOpen = false } = {}) {
    const focused = document.activeElement;
    index = Math.max(0, Math.min(target, room ? room.index : last));
    render();
    if (room) return;
    stepList.open = listOpen;
    // The last step hides Next and the link above, and the others hide its links.
    if (focused?.closest('[hidden]')) focusHeading();
    if (focused === previous && previous.disabled) next.focus();
  }
  function focusHeading() {
    const heading = stage.node.querySelector('h2');
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
  function renderAlone() {
    const block = lecture.blocks[index];
    const left = unanswered();
    stage.node.querySelector('h2').hidden = index === 0 && block.title === lecture.title;
    [...steps.options].forEach((option, i) => {
      option.textContent = stepName(lecture, i, saved.answers[i] !== undefined);
    });
    steps.value = index;
    retry.parentNode.hidden = block.type !== 'question' || choice(index) === undefined;
    retry.textContent = block.answer === null ? 'Change answer' : 'Try again';
    next.hidden = index === last;
    // The end of the lecture has its own way back.
    leave.hidden = index === last;
    finish.hidden = index !== last;
    missed.hidden = notes || !left.length || left[0] === index;
    outcome.textContent = notes ? 'This is the last step.'
      : left.length ? 'Questions still to answer: ' + left.length + '.'
        : 'You have finished this lecture.';
  }
  function render() {
    saved.index = index;
    // Alone, a reader can jump to the end, so being there is not enough.
    saved.done ||= index === last && (Boolean(room) || !unanswered().length);
    store();
    if (stage.show(index)) page.querySelector('header').scrollIntoView({ block: 'nearest' });
    position.textContent = 'step ' + (index + 1) + ' of ' + (last + 1);
    previous.disabled = index === 0;
    next.disabled = index >= (room ? room.index : last);
    if (!room) return renderAlone();
    back.hidden = index === room.index;
    again.setAttribute('aria-pressed', String(room.lost));
    const chosen = paceLabels[room.pace];
    paceTitle.textContent = chosen ? 'Class pace · ' + chosen : 'Class pace';
    const message = chosen ? 'Sent · ' + chosen : 'How is the pace for you?';
    if (receipt.textContent !== message) receipt.textContent = message;
    signals.forEach((item, i) => item.setAttribute('aria-pressed', String(i === room.pace)));
    const full = room.open >= 3;
    text.disabled = ask.disabled = full || !!room.muted;
    const reason = room.muted ? 'Questions muted by lecturer' : full ? 'Three questions are waiting' : '';
    askNote.hidden = !reason;
    if (askNote.textContent !== reason) askNote.textContent = reason;
  }

  // The arrow keys turn the page, except where a control or a dialog uses them.
  function arrows(event) {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step || event.defaultPrevented || event.repeat || event.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.target !== document.body && !page.contains(event.target)) return;
    if (event.target.closest('.cm-editor, .nd-table-scroll, pre, input, textarea, select')) return;
    if (document.querySelector('dialog[open]') || window.getSelection()?.isCollapsed === false) return;
    event.preventDefault();
    go(index + step);
  }
  if (!live) document.addEventListener('keydown', arrows);

  render();
  runner.warm();
  return {
    // The room moved on. A student looking back stays where they are.
    update(latest) {
      const following = index === room.index;
      room = latest;
      index = following ? room.index : Math.min(index, room.index);
      render();
    },
    end() {
      ended = true;
      navigation.remove();
      progress.setText('The class has ended.');
      classControls.replaceChildren(
        el('p', { class: 'nd-message', role: 'status' }, 'The class has ended.'),
        el('a', { class: 'nd-btn nd-btn-secondary', href: '?lecture=' + lecture.id }, 'Keep reading on your own'));
    },
  };
}

export function selfPaced(route, context) {
  const lecture = lectureById(route.id);
  if (!lecture) return gone(context, 'There is no lecture called ' + route.id + '.');
  reader(context, lecture, { notes: route.notes });
}

export function joinClass({ code }, context) {
  if (!validRoomCode(code)) return gone(context, 'A class code has eight letters and numbers.');
  context.progress.setText('Joining class ' + code + '…');
  let player;
  let unknown = false;
  const connection = connect(code, { seat: seatId() }, {
    view(room) {
      if (player) return player.update(room);
      if (unknown) return;
      const lecture = lectureById(room.lecture);
      if (!lecture) {
        unknown = true;
        return gone(context, 'Reload this page to get the lecture your class is using.');
      }
      context.progress.setText('Connected to class ' + code + '.');
      player = reader(context, lecture, { live: { code, room, send: message => connection.send(message) } });
    },
    status: message => context.progress.setText(message),
    closed: reason => (player ? player.end() : gone(context, reason)),
  });
}
