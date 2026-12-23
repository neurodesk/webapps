import { $, action, node } from './study-tools.js';
import { welcomeIndex } from './welcome.js';
import { firstFrame, hasBoard, lastFrame } from './deck.js';
import { slideButtons, slideKeys, slideSwipes, slideTaps } from './slide-navigation.js';

// Shared by the allowlisted display and the lecturer. Exclude changing tallies.
function viewKey(s) {
  if (!s || s.hold) return null;
  if (s.campaign?.kind === 'demo') {
    const e = s.campaign;
    return ['demo', e.id, e.version, !!e.closed].join('/');
  }
  if (s.segment && s.segment.part !== 'off')
    return [s.segment.id, s.segment.part, s.segment.frame, !!s.segment.results].join('/');
  return null;
}

const slides = ['brief', 'intro', 'example', 'check', 'explain', 'retry', 'paper', 'exit', 'demo'];

// Only follow the lecturer's selected sequence. No arbitrary step, publishing,
// vote, game, branch choice, room close or privileged payload from a display.
export function slideActions(s, plan, cursor, busy) {
  if (!s?.host || s.hold || !['lobby', 'results'].includes(s.phase) || s.voyage || s.colony ||
      (s.campaign && s.campaign.kind !== 'demo')) return null;
  const view = viewKey(s);
  if (!view) return null;
  const activity = s.campaign || s.segment;
  const part = s.campaign ? 'demo' : activity.part;
  // Only the fixed introduction may close a survey from the paired display.
  // Never reopen a vote or leave this sequence for a custom activity.
  if (activity.week === 0) {
    const index = welcomeIndex(activity);
    if (plan?.week !== 0 || index < 0 || index !== cursor - 1) return null;
    const next = part === 'opinion' ? 'poll' : cursor === plan.steps.length ? 'last' : 'welcome';
    const back = !busy && part === 'brief' && plan.steps[index - 1] === 'brief';
    return { view, back, next: busy ? 'wait' : next, intro: true };
  }
  if (!slides.includes(part)) return null;
  const board = hasBoard(activity);
  const back = board && activity.frame > firstFrame(part);
  const inPlan = plan && cursor > 0 && activity.week === plan.week && plan.steps[cursor - 1] === part;
  let next;
  if (board && activity.frame < lastFrame) next = 'frame';
  else if (!inPlan) next = 'desk';
  else if (['check', 'retry', 'exit'].includes(part) && !activity.results) next = 'check';
  else if (part === 'demo' && !activity.closed) next = 'demo';
  else if (cursor === plan.steps.length) next = 'last';
  else if (!slides.includes(plan.steps[cursor])) next = 'desk';
  else next = 'step';
  return { view, back: !busy && back, next: busy ? 'wait' : next };
}

const targets = { welcome: 'advancePlan', poll: 'revealPoll', frame: 'classFigureNext', step: 'advancePlan', check: 'revealCheck', demo: 'sealCampaign' };

export function moveSlide(actions, direction) {
  if (!actions) return false;
  const previous = actions.intro ? 'welcomeBack' : 'classFigureBack';
  const id = direction === -1 && actions.back ? previous : direction === 1 && targets[actions.next];
  let button = id && $(id);
  // A planned lesson routes the same close action through its single Next button.
  if (button?.hidden && (id === 'revealCheck' || id === 'revealPoll')) button = $('advancePlan');
  if (!button || button.disabled || button.hidden || button.closest('[inert]')) return false;
  button.click();
  return true;
}

// An independent, per-window clicker channel. The public projection token
// cannot drive it. Each permit applies to one confirmed frame only.
export function presenterLink(read, openChannel = name => new BroadcastChannel(name)) {
  const key = crypto.randomUUID();
  const link = openChannel('rover-presenter-' + key);
  let permit, last, retryAt = 0;
  function refresh() {
    const actions = read();
    const tag = JSON.stringify(actions);
    if (tag !== last || (retryAt && performance.now() >= retryAt)) {
      last = tag;
      retryAt = 0;
      permit = actions && { ...actions, ticket: crypto.randomUUID() };
    }
    link.postMessage(permit);
  }
  link.onmessage = ({ data }) => {
    if (!permit || retryAt || data?.ticket !== permit.ticket || ![1, -1].includes(data.direction)) return;
    if (!Number.isFinite(data.time) || Math.abs(Date.now() - data.time) > 3500) {
      last = null;
      refresh();
      return;
    }
    const current = read();
    if (JSON.stringify(current) !== last) return;
    retryAt = performance.now() + 3500;
    moveSlide(current, data.direction);
  };
  return {
    key, refresh,
    close() {
      link.onmessage = null;
      link.postMessage(null);
      link.close();
    },
  };
}

const labels = {
  welcome: 'Next slide →', poll: 'Close poll →', frame: 'Next →', step: 'Next activity →', demo: 'End demo →', check: 'Close check →',
  last: 'Last activity', wait: 'Waiting…', desk: 'Use private desk',
};

export function presenterBar(key, screen) {
  const link = new BroadcastChannel('rover-presenter-' + key);
  const { bar, previous, next } = slideButtons('slide', move);
  const header = node('div', '', 'rover-header nd-slide-heading');
  const identity = node('div', '', 'rover-header');
  header.append(identity, bar);
  next.className = 'nd-btn nd-btn-primary';
  const announcement = node('span', '', 'nd-sr-only');
  announcement.setAttribute('role', 'status');
  bar.append(announcement);
  let permit, view, sending, refocus;
  function enabled() {
    return view && view === permit?.view && sending !== permit.ticket;
  }
  function refresh() {
    bar.hidden = !view || view !== permit?.view;
    previous.disabled = !enabled() || !permit.back;
    next.disabled = !enabled() || !targets[permit.next];
    if (bar.hidden) return;
    next.textContent = labels[permit.next];
    if (refocus && enabled() && permit.next !== 'wait') {
      if (document.activeElement === document.body) {
        const fallback = refocus === next ? previous : next;
        (refocus.disabled ? fallback : refocus).focus({ preventScroll: true });
      }
      refocus = null;
    }
  }
  function move(direction) {
    if (!enabled() || (direction < 0 ? previous : next).disabled) return false;
    refocus = bar.contains(document.activeElement) ? document.activeElement : null;
    sending = permit.ticket;
    link.postMessage({ ticket: sending, direction, time: Date.now() });
    refresh();
    return true;
  }
  link.onmessage = ({ data }) => {
    permit = data;
    refresh();
  };
  document.addEventListener('keydown', e => slideKeys(e, move));
  const ticket = () => enabled() && permit.ticket;
  slideSwipes(screen, ticket, move);
  slideTaps(bar, ticket);
  header.hidden = true;
  refresh();
  screen.prepend(header);
  return {
    header,
    update(s, ...items) {
      header.hidden = !s;
      identity.replaceChildren(...items);
      if (!s) refocus = null;
      const current = viewKey(s);
      if (current !== view) {
        view = current;
        announcement.textContent = screen.querySelector('.nd-illustrated-example .rover-reward')?.textContent || '';
        refresh();
      }
    },
    close: () => link.close(),
  };
}

// Keep the host and socket in the foreground on mobile. The embedded document
// runs the same filtered projector route, never the lecturer's private markup.
export function presentHere(url, leave) {
  const layer = node('section', '', 'nd-presentation-layer');
  const frame = node('iframe');
  frame.title = 'Lecture slides';
  frame.src = url;
  frame.allow = 'fullscreen';
  const exit = action('leaveSlides', 'Back to private desk', leave);
  layer.append(frame, exit);
  document.body.append(layer);
  frame.focus();
  return layer;
}
