import { $, action, box, group, node, note, status } from './study-tools.js';

export const paceLabels = ['Slow down', 'Following along', 'Ready for more'];

function paceMeter() {
  const panel = node('div', '', 'nd-class-pace');
  panel.id = 'paceTotals';
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', 'Class pace');
  const choices = paceLabels.map(label => {
    const count = node('strong');
    const bar = node('progress');
    bar.setAttribute('aria-label', label);
    const choice = node('div');
    choice.append(count, node('span', label), bar);
    panel.append(choice);
    return { choice, count, bar };
  });
  function update(values) {
    const total = values?.reduce((sum, value) => sum + value, 0) || 0;
    choices.forEach(({ choice, count, bar }, i) => {
      const value = values?.[i];
      count.textContent = value == null ? '—' : String(value);
      bar.max = total || 1;
      bar.value = value || 0;
      const unit = total === 1 ? 'pace response' : 'pace responses';
      bar.setAttribute('aria-valuetext', values ? value + ' of ' + total + ' ' + unit : 'Disconnected');
      choice.classList.toggle('is-active', value > 0);
    });
  }
  return { panel, update };
}

// One lecturer-only strip travels between the live room and the bottom of
// the in-tab presenter. It never enters the audience document or its channel.
export function classFeedback(send) {
  const panel = node('section', '', 'nd-class-feedback');
  panel.setAttribute('aria-label', 'Class feedback');
  const bar = node('div', '', 'nd-class-feedback-bar');
  const requests = node('div', '', 'nd-request-count');
  const number = node('strong');
  number.id = 'requestTotal';
  const label = node('span', 'Please explain again');
  const ratio = node('meter');
  ratio.id = 'requestMeter';
  ratio.setAttribute('aria-label', 'Students asking for another explanation');
  requests.setAttribute('aria-hidden', 'true');
  requests.append(number, label, ratio);
  const replies = node('span', '', 'rover-meter');
  const pace = paceMeter();
  const live = status('roomFeedback');
  live.className = 'nd-sr-only';
  const review = action('reviewQueue', 'Questions', () => toggle(tray.hidden, true));
  const tray = node('section', '', 'nd-question-tray');
  tray.id = 'questionTray';
  tray.setAttribute('aria-label', 'Private question review');
  tray.hidden = true;
  review.setAttribute('aria-controls', tray.id);
  review.setAttribute('aria-expanded', 'false');
  const close = action('closeQuestions', 'Close', () => toggle(false, true));
  const auto = node('input');
  auto.type = 'checkbox';
  auto.id = 'autoQuestions';
  const setting = node('label', '', 'nd-check');
  setting.append(auto, 'Open new questions here automatically. Use only on a private screen.');
  const list = node('div', '', 'rover-stack');
  const receipt = status('moderationStatus');
  const heading = node('strong', 'Private questions');
  tray.append(group(heading, close), setting, receipt, list);
  tray.onkeydown = event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      toggle(false, true);
    }
  };
  bar.append(requests, pace.panel, replies, review, live);
  panel.append(bar, tray);
  let state, seen = 0, key, waiting, timeout;
  function toggle(open, focus = false) {
    tray.hidden = !open;
    review.setAttribute('aria-expanded', String(open));
    if (open) {
      render();
      tray.scrollTop = 0;
    }
    else {
      list.replaceChildren();
      key = null;
      receipt.textContent = '';
    }
    if (focus) (open ? close : review).focus({ preventScroll: true });
  }
  function finish(text) {
    clearTimeout(timeout);
    waiting = null;
    receipt.textContent = text;
  }
  function failure() {
    if (!waiting) return;
    finish('Change unconfirmed. Check the queue and try again.');
    render();
  }
  function command(message, done) {
    if (waiting || !state?.host || state.hold) return;
    if (!send(message)) {
      receipt.textContent = 'Reconnect to review questions.';
      return;
    }
    waiting = { message, done };
    timeout = setTimeout(failure, 8500);
    receipt.textContent = 'Waiting for confirmation…';
    render();
  }
  function render() {
    if (!state?.host || tray.hidden) return;
    const { pending = [], wall = [], mutedQuestions = [], hold } = state;
    const signature = JSON.stringify([pending, wall, mutedQuestions, !!hold, !!waiting]);
    if (key === signature) return;
    key = signature;
    const focused = list.contains(document.activeElement) && document.activeElement.id;
    list.replaceChildren();
    if (hold) list.append(note('Resume class to moderate questions.'));
    if (!pending.length) list.append(note('No questions waiting.'));
    if (wall.length >= 8) list.append(note('Remove a published question before publishing another.'));
    for (const { id, text, approved, votes } of [...pending, ...wall.map(q => ({ ...q, approved: true }))]) {
      const controls = group();
      const moderate = accept => command({ type: 'moderate', qid: id, accept },
        accept ? 'Published to the class.' : 'Question closed.');
      if (!approved) {
        const publish = action('approve-' + id, 'Publish', () => moderate(true));
        publish.disabled = wall.length >= 8;
        controls.append(publish);
      }
      controls.append(action('remove-' + id, approved ? 'Remove' : 'Dismiss', () => moderate(false)),
        action('mute-' + id, 'Mute sender', () =>
          command({ type: 'muteQuestions', qid: id, muted: true }, 'Sender muted for this room.')));
      const label = approved ? 'Published · #' + id + ' · ' + votes + (votes === 1 ? ' upvote' : ' upvotes') : 'For review · #' + id;
      list.append(box(node('strong', label), node('div', text), controls));
    }
    for (const id of mutedQuestions) {
      list.append(group(node('span', 'Muted · sender of #' + id),
        action('unmute-' + id, 'Unmute', () =>
          command({ type: 'muteQuestions', qid: id, muted: false }, 'Sender unmuted.'))));
    }
    if (pending.length || wall.length || mutedQuestions.length)
      list.append(note('Muting removes this sender’s questions and blocks new ones in this room. They can still vote and request help. Unmuting does not restore removed questions.'));
    for (const button of list.querySelectorAll('button')) button.disabled ||= !!hold || !!waiting;
    if (focused) {
      const button = $(focused);
      (button && !button.disabled ? button : close).focus({ preventScroll: true });
    }
  }
  function update(s) {
    if (!s.host) return;
    state = s;
    review.disabled = false;
    const { explainCount = 0, online = 0, pending = [], wall = [], mutedQuestions = [] } = s;
    const total = pending.length;
    const counts = s.pace || [0, 0, 0];
    pace.update(counts);
    const answered = s.prediction ? s.predictCount : s.replyCount;
    replies.hidden = answered == null;
    replies.textContent = answered == null ? '' : answered + (answered === 1 ? ' response' : ' responses');
    const text = [replies.textContent, explainCount + (explainCount === 1 ? ' request' : ' requests') +
      ' to explain again out of ' + online + ' online', total + ' pending questions',
      ...paceLabels.map((name, i) => name + ' ' + counts[i])].filter(Boolean).join(' · ');
    if (live.textContent !== text) live.textContent = text;
    requests.classList.toggle('is-active', explainCount > 0);
    number.textContent = explainCount + ' / ' + online;
    ratio.max = Math.max(1, online);
    ratio.value = explainCount;
    review.classList.toggle('has-questions', total > 0);
    const title = total ? total + (total === 1 ? ' question' : ' questions') + ' · Review privately'
      : 'Questions' + (mutedQuestions.length ? ' · ' + mutedQuestions.length + ' muted' : '');
    if (review.textContent !== title) review.textContent = title;
    review.title = 'Review privately. Stop sharing this tab before opening.';
    if (waiting) {
      const { type, qid, accept, muted } = waiting.message;
      const published = wall.some(q => q.id === qid);
      const confirmed = type === 'muteQuestions' ? mutedQuestions.includes(qid) === muted
        : !pending.some(q => q.id === qid) && published === accept;
      if (confirmed) finish(waiting.done);
    }
    const latest = pending.at(-1)?.id || 0;
    if (latest > seen && auto.checked && tray.hidden) toggle(true);
    seen = Math.max(seen, latest);
    render();
  }
  function privateScreen(enabled) {
    // A presenter sharing their tab must explicitly opt in. Only a connected
    // separate projector lets the lecturer open questions automatically.
    toggle(false);
    auto.checked = enabled;
  }
  function mount(layer) {
    privateScreen(false);
    if (layer) {
      layer.append(panel);
      bar.append($('leaveSlides'));
    } else {
      const leave = bar.querySelector('#leaveSlides');
      if (leave) panel.parentElement.append(leave);
      $('hostLiveBar').before(panel);
    }
  }
  function clear() {
    finish('');
    suspend();
    auto.checked = false;
    seen = 0;
    panel.remove();
  }
  function suspend() {
    // Hide private content immediately. A network interruption leaves the
    // same presentation in place, so keep the lecturer's popup preference.
    toggle(false);
    state = null;
    live.textContent = replies.textContent = '';
    review.disabled = true;
    number.textContent = '—';
    pace.update(null);
    requests.classList.remove('is-active');
    ratio.value = 0;
    replies.hidden = true;
    review.textContent = 'Reconnecting…';
    review.classList.remove('has-questions');
  }
  return { mount, privateScreen, update, clear, failure, suspend };
}
