// The lecturer's desk: what the class sees, the notes for it and how the room
// is going.
import { paceLabels, paceMeter } from '../class-pace.js';
import { lectureById } from '../lectures/index.js';
import { validRoomCode } from '../route.js';
import { createStage, resultFor, totalsBars } from './blocks.js';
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
    status(message, connected) {
      if (!connected) {
        moves.length = 0;
        classDesk?.disconnected();
      }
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
  // A stopped program settles after the desk has closed, with nothing left to update.
  let closed = false;
  const post = () => {
    if (closed) return;
    const { index } = current();
    const program = programs[index] ?? lecture.blocks[index].code;
    const result = resultFor(runner.result(index), program, stage.input(index));
    channel.postMessage({ index, code: programs[index], result });
  };
  channel.onmessage = ({ data }) => data === 'hello' && post();

  const runner = createRunner({
    progress,
    log: technicalLog(),
    changed: () => {
      if (closed) return;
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
  const requests = el('strong', { class: 'nd-stat-value' }, '0');
  const meter = el('meter', { 'aria-label': 'Students asking for another explanation', min: 0, max: 1, value: 0 });
  const lost = el('div', { class: 'nd-request-count', 'data-stat': 'Explain again' },
    requests, el('span', {}, 'Explain again'), meter);
  const pace = paceMeter();
  const updates = el('span', { role: 'status', class: 'nd-sr-only' });
  const totals = el('div', { 'data-live-totals': '' });
  const questions = el('div', { class: 'nd-report-stack', 'data-questions': '' });

  const confirm = el('div', { class: 'nd-row', hidden: true },
    button('End for everyone', { class: 'nd-btn nd-btn-danger', onclick: () => send({ type: 'end' }) }),
    button('Keep open', { onclick: () => (confirm.hidden = true) }));
  const projector = button('Open projector view', {
    onclick: () => window.open('?screen=' + code, '_blank', 'popup,width=1280,height=720'),
  });

  const feedback = el('div', { role: 'region', class: 'nd-class-feedback-bar', 'aria-label': 'Class feedback' },
    online.card, lost, pace.panel, updates);
  const heading = el('strong');
  const messages = el('section', { class: 'nd-report-stack nd-prose', hidden: true }, heading, questions);
  const mutedList = el('div', { class: 'nd-report-stack' });
  const mutedLabel = el('summary');
  const muted = el('details', { hidden: true }, mutedLabel, mutedList);
  page.replaceChildren(
    el('header', { class: 'nd-prose' },
      el('strong', { role: 'heading', 'aria-level': 1 }, lecture.title), ' ', position),
    feedback,
    el('div', { class: 'nd-report-split' },
      el('div', { class: 'nd-report-stack' },
        el('nav', { class: 'nd-row', 'aria-label': 'Lecture steps' }, previous, next, reveal),
        messages, stage.node, upNext),
      el('aside', { class: 'nd-report-stack nd-prose', 'aria-label': 'Class' },
        projector,
        answered.card, ran.card, totals,
        joinCard(code, { compact: true }),
        muted,
        button('End class', { onclick: () => (confirm.hidden = false) }), confirm)));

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
    position.textContent = 'step ' + (index + 1) + ' of ' + (last + 1);
    previous.disabled = index === 0;
    next.disabled = index === last;
    reveal.hidden = block.type !== 'question';
    reveal.disabled = view.revealed.includes(index);
    reveal.textContent = block.answer === null ? 'Show results' : 'Show answer';
    upNext.replaceChildren(...(index < last ? ['Next: ', ...inline(lecture.blocks[index + 1].title)] : ['This is the last step.']));
    online.set(view.online);
    answered.card.hidden = !votes;
    ran.card.hidden = block.type !== 'code';
    answered.set(votes ? votes.reduce((sum, count) => sum + count, 0) : 0);
    ran.set(view.ran[index] || 0);
    requests.textContent = String(view.lost);
    meter.max = Math.max(1, view.online, view.lost);
    meter.value = view.lost;
    lost.classList.toggle('is-active', view.lost > 0);
    pace.update(view.pace);
    // Once revealed the totals are already alongside the question.
    totals.hidden = !votes || reveal.disabled;
    totals.replaceChildren(...(totals.hidden ? [] : [totalsBars(block.options, votes, block.answer)]));
    // Rebuild the list only when it changes, so a Done button keeps its focus.
    const open = view.asked.filter(entry => !entry.done);
    const summary = [view.lost + ' asking for another explanation', open.length + ' questions',
      ...paceLabels.map((label, i) => label + ' ' + (view.pace?.[i] ?? '—'))].join(' · ');
    if (updates.textContent !== summary) updates.textContent = summary;
    const silenced = view.muted || [];
    if (open.length) {
      heading.textContent = 'Question ' + open[0].id + (open.length > 1 ? ' · ' + (open.length - 1) + ' more waiting' : '');
    }
    const ids = (open[0]?.id ?? '') + '/' + silenced.join();
    if (ids === listed) return;
    listed = ids;
    muted.hidden = !silenced.length;
    mutedLabel.textContent = 'Muted senders · ' + silenced.length;
    mutedList.replaceChildren(...silenced.map(id => button('Unmute sender of question ' + id, {
      onclick: () => send({ type: 'mute', id, on: false }),
    })));
    messages.hidden = !open.length;
    if (!open.length) return questions.replaceChildren();
    // One question at a time so a burst of questions cannot push the lesson off screen.
    const { id, text } = open[0];
    questions.replaceChildren(el('div', { class: 'nd-message', 'data-question': '' },
      el('p', {}, text),
      el('div', { class: 'nd-row' },
        button('Done', { onclick: () => send({ type: 'settle', id }) }),
        button('Mute sender', { onclick: () => send({ type: 'mute', id, on: true }) }))));
  }
  render();
  runner.warm();
  return {
    render,
    disconnected() {
      pace.update(null);
      updates.textContent = 'Waiting for class feedback to reconnect.';
    },
    close() {
      closed = true;
      document.removeEventListener('keydown', arrows);
      runner.stop();
      channel.close();
    },
  };
}
