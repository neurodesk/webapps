import { action, group } from './study-tools.js';

// Leave form controls, horizontal scrollers, text selection and browser gestures alone.
const editing = 'input, textarea, select, a, summary, [contenteditable], [role="slider"], [role="tab"], [role="textbox"], [role="listbox"], [role="menu"], [role="dialog"], dialog';

export function slideKeys(event, move) {
  if (event.defaultPrevented || event.repeat || event.isComposing ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      !['ArrowLeft', 'ArrowRight'].includes(event.key) ||
      event.target.closest?.(editing) || window.getSelection()?.isCollapsed === false) return;
  if (move(event.key === 'ArrowLeft' ? -1 : 1)) event.preventDefault();
}

// A touch on a label can target its text node in WebKit.
const touchElement = e => e.target instanceof Element ? e.target : e.target?.parentElement;

// Keep the identity at touch-down. A new slide may arrive from the remote
// while the finger is down. Native vertical scrolling and pinch zoom win.
export function slideSwipes(surface, current, move) {
  let start;
  const cancel = () => { start = null; };
  const passive = { passive: true };
  surface.addEventListener('touchstart', e => {
    cancel();
    const touch = e.touches[0], target = touchElement(e);
    if (e.touches.length !== 1 || !target || target.closest(editing + ',button,canvas') ||
        touch.clientX < 24 || touch.clientX > innerWidth - 24 || window.visualViewport?.scale > 1) return;
    for (let el = target; el && el !== surface; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return;
    }
    start = { x: touch.clientX, y: touch.clientY, id: touch.identifier, view: current() };
  }, passive);
  surface.addEventListener('touchmove', e => {
    if (start && (e.touches.length !== 1 || Math.abs(e.touches[0].clientY - start.y) > 45)) cancel();
  }, passive);
  surface.addEventListener('touchcancel', cancel, passive);
  surface.addEventListener('touchend', e => {
    const first = start;
    cancel();
    const t = e.changedTouches[0];
    if (!first || !t || t.identifier !== first.id || e.touches.length ||
        !first.view || first.view !== current() || window.getSelection()?.isCollapsed === false) return;
    const dx = t.clientX - first.x;
    if (Math.abs(dx) >= 54 && Math.abs(dx) >= 2 * Math.abs(t.clientY - first.y)) move(dx < 0 ? 1 : -1);
  }, passive);
}

// Some mobile browsers consume the first click after a swipe to stop scrolling.
// Recognise a stationary tap once, only on the same button and confirmed slide.
export function slideTaps(bar, current) {
  let tap;
  const cancel = () => { tap = null; };
  const near = t => t && tap && t.identifier === tap.id && Math.hypot(t.clientX - tap.x, t.clientY - tap.y) <= 10;
  bar.addEventListener('touchstart', e => {
    const t = e.touches[0], button = touchElement(e)?.closest('button');
    tap = e.touches.length === 1 && button && !button.disabled
      ? { button, x: t.clientX, y: t.clientY, id: t.identifier, view: current() } : null;
  }, { passive: true });
  bar.addEventListener('touchmove', e => {
    if (e.touches.length !== 1 || !near(e.touches[0])) cancel();
  }, { passive: true });
  bar.addEventListener('touchcancel', cancel, { passive: true });
  bar.addEventListener('touchend', e => {
    const t = e.changedTouches[0];
    const hit = !e.touches.length && near(t) && tap.button.contains(document.elementFromPoint(t.clientX, t.clientY));
    const first = tap;
    cancel();
    if (!hit || !e.cancelable || e.defaultPrevented) return;
    e.preventDefault();
    if (first.view && first.view === current()) first.button.click();
  }, { passive: false });
}

export function slideButtons(prefix, move) {
  const previous = action(prefix + 'Previous', '← Previous', () => move(-1));
  const next = action(prefix + 'Next', 'Next →', () => move(1));
  previous.setAttribute('aria-keyshortcuts', 'ArrowLeft');
  next.setAttribute('aria-keyshortcuts', 'ArrowRight');
  const bar = group(previous, next);
  bar.classList.add('nd-slide-navigation');
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', 'Slide navigation');
  return { bar, previous, next };
}
