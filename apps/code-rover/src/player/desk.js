// The lecturer's desk: what the class sees, the notes for it and how the room
// is going.
import { lectureById } from '../lectures/index.js';
import { validRoomCode } from '../route.js';
import { createStage, totalsBars } from './blocks.js';
import { button, el, inline, primary } from './dom.js';
import { gone } from './gone.js';
import { joinCard, mirror } from './join-card.js';
import { connect, dropRoom, heldRooms } from './room.js';
import { createRunner } from './runner.js';

const table = { href: '?lecturer', label: 'Back to the lecturer table' };

export function desk({ code }, context) {
  const held = validRoomCode(code) && heldRooms()[code];
  if (!held) return gone(context, 'This browser does not hold the lecturer key for that class.', table);
  context.progress.setText('Opening class ' + code + '…');
  let view;
  let classDesk;
  let ending = false;
  // Moves sent and not yet confirmed. A view that arrives meanwhile carries an
  // earlier block, so the desk stays on the last one asked for.
  const moves = [];
  const connection = connect(code, { key: held.key }, {
    view(next) {
      if (next.index === moves[0]) moves.shift();
      if (moves.length) next.index = moves.at(-1);
      view = next;
      if (classDesk) return classDesk.render();
      const lecture = lectureById(view.lecture);
      if (!lecture) return gone(context, 'Reload this page to get the lecture of this class.', table);
      context.progress.setText('Class ' + code + ' is open.');
      classDesk = build(context, code, lecture, () => view, send);
    },
    status(message) {
      moves.length = 0;
      context.progress.setText(message);
    },
    closed(reason) {
      dropRoom(code);
      classDesk?.close();
      gone(context, ending ? 'The class has ended.' : reason, table);
    },
  });
  function send(message) {
    if (!connection.send(message)) {
      context.progress.setError('Not connected to the class. Try again in a moment.');
      return false;
    }
    if (message.type === 'goto') moves.push(message.index);
    if (message.type === 'end') ending = true;
    return true;
  }
}

function build({ page, progress, technicalLog }, code, lecture, current, send) {
  const last = lecture.blocks.length - 1;
  // The lecturer's edits last as long as the desk is open.
  const programs = [];
  const channel = mirror(code);
  const post = () => {
    const { index } = current();
    channel.postMessage({ index, code: programs[index], result: runner.result(index) });
  };
  channel.onmessage = ({ data }) => data === 'hello' && post();

  const runner = createRunner({
    progress,
    log: technicalLog(),
    changed: () => {
      stage.show(current().index);
      post();
    },
  });
  document.getElementById('cancelButton').onclick = () => runner.stop();

  const stage = createStage(lecture, block => {
    const view = current();
    const revealed = view.revealed.includes(block);
    return {
      mode: 'desk',
      notes: true,
      revealed,
      totals: revealed ? view.totals[block] : null,
      code: programs[block],
      result: runner.result(block),
      busy: runner.running() === block,
      running: runner.running() !== undefined,
    };
  }, block => ({
    edit(edited) {
      programs[block] = edited;
      post();
    },
    run: (program, input) => runner.run(block, program, input),
  }));

  // Move at once, so quick presses all count.
  function go(step) {
    const view = current();
    const index = view.index + step;
    if (index < 0 || index > last || !send({ type: 'goto', index })) return;
    view.index = index;
    view.lost = 0;
    render();
  }

  const position = el('span', { class: 'nd-hint', 'data-position': '' });
  const previous = button('Previous', { onclick: () => go(-1) });
  const next = primary('Next', { onclick: () => go(1) });
  const reveal = button('Show answer', { onclick: () => send({ type: 'reveal', index: current().index }) });
  const upNext = el('p', { class: 'nd-hint', 'data-up-next': '' });

  const stat = label => {
    const value = el('span', { class: 'nd-stat-value' }, '0');
    const card = el('div', { class: 'nd-stat-card', 'data-stat': label }, el('span', { class: 'nd-stat-label' }, label), value);
    return { card, set: count => (value.textContent = String(count)) };
  };
  const online = stat('Online');
  const answered = stat('Answered');
  const ran = stat('Ran the code');
  const lost = stat('Explain again');
  const totals = el('div', { 'data-live-totals': '' });
  const questions = el('div', { class: 'nd-report-stack', 'data-questions': '' });

  const confirm = el('div', { class: 'nd-row', hidden: true },
    button('End for everyone', { class: 'nd-btn nd-btn-danger', onclick: () => send({ type: 'end' }) }),
    button('Keep open', { onclick: () => (confirm.hidden = true) }));
  const projector = button('Open projector view', {
    onclick: () => window.open('?screen=' + code, '_blank', 'popup,width=1280,height=720'),
  });

  page.replaceChildren(el('div', { class: 'nd-report-split' },
    el('div', { class: 'nd-report-stack' },
      el('header', { class: 'nd-prose' },
        el('strong', { role: 'heading', 'aria-level': 1 }, lecture.title), ' ',
        position),
      el('nav', { class: 'nd-row', 'aria-label': 'Lecture blocks' }, previous, next, reveal),
      stage.node,
      upNext),
    el('aside', { class: 'nd-report-stack nd-prose', 'aria-label': 'Class' },
      projector,
      el('div', { class: 'nd-stat-grid' }, online.card, answered.card, ran.card, lost.card),
      totals,
      el('strong', {}, 'Questions'),
      questions,
      joinCard(code, { class: 'nd-report-stack nd-qr-compact' }),
      button('End class', { onclick: () => (confirm.hidden = false) }),
      confirm)));

  function arrows(event) {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step || event.repeat || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.target.closest?.('.cm-editor, input, textarea, select, dialog')) return;
    event.preventDefault();
    go(step);
  }
  document.addEventListener('keydown', arrows);

  let listed;
  function render() {
    const view = current();
    const { index } = view;
    const block = lecture.blocks[index];
    if (stage.show(index)) post();
    const votes = view.totals[index];
    position.textContent = 'block ' + (index + 1) + ' of ' + (last + 1);
    previous.disabled = index === 0;
    next.disabled = index === last;
    reveal.hidden = block.type !== 'question';
    reveal.disabled = view.revealed.includes(index);
    upNext.replaceChildren(...(index < last ? ['Next: ', ...inline(lecture.blocks[index + 1].title)] : ['This is the last block.']));
    online.set(view.online);
    answered.card.hidden = !votes;
    ran.card.hidden = block.type !== 'code';
    answered.set(votes ? votes.reduce((sum, count) => sum + count, 0) : 0);
    ran.set(view.ran[index] || 0);
    lost.set(view.lost);
    totals.replaceChildren(...(votes ? [totalsBars(block.options, votes, block.answer)] : []));
    // Rebuild the list only when it changes, so a Done button keeps its focus.
    const open = view.asked.filter(entry => !entry.done);
    const ids = open.map(entry => entry.id).join();
    if (ids === listed) return;
    listed = ids;
    questions.replaceChildren(...(open.length
      ? open.map(entry => el('div', { class: 'nd-message', 'data-question': '' },
        el('p', {}, entry.text),
        button('Done', { class: 'nd-btn nd-btn-secondary nd-btn-sm', onclick: () => send({ type: 'settle', id: entry.id }) })))
      : [el('p', { class: 'nd-hint' }, 'No questions waiting.')]));
  }
  render();
  runner.warm();
  return {
    render,
    close() {
      document.removeEventListener('keydown', arrows);
      runner.stop();
      channel.close();
    },
  };
}
