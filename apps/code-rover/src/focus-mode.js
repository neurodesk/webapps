import { $ } from './study-tools.js';
import { aim } from './mission-control.js';
import { needsStudent } from './lecture-tasks.js';

// Change only visibility. The activity keeps its original editor, listeners
// and unsent draft. Pause, help, connection status, the clock and exit stay put.
export function focusMode() {
  let enabled = false,
    state,
    target;
  const toggle = $('focusClass'),
    go = $('jumpTask');
  function render() {
    const e = state?.campaign,
      v = state?.voyage,
      planet = state?.colony;
    const slide = state?.segment?.part && state.segment.part !== 'off';
    const phase = state?.phase;
    const other = !!(e || v || planet || slide);
    $('classStats').hidden = enabled;
    $('leaderTitle').closest('section').hidden = enabled || (!state?.host && phase === 'lobby');
    $('roundPanel').hidden = enabled && other && ['results', 'lobby'].includes(phase);
    $('focusTask').hidden = !enabled;
    toggle.setAttribute('aria-pressed', String(enabled));
    toggle.textContent = enabled ? 'Exit focus mode' : 'Focus mode';
    if (!enabled) return;
    const week = e?.week || v?.week || planet?.week || state.segment?.week || state.week;
    const prompt = state.hold
      ? 'Class paused · keep your draft'
      : e?.closed || v?.closed || planet?.closed
      ? 'Review the result'
      : e
      ? 'Complete the current activity'
      : v || planet
      ? 'Continue the class mission'
      : slide
      ? needsStudent(state.segment) ? 'Complete the current task'
        : $('readSlides').checked ? 'Read along with the lecturer' : 'Follow the lecturer'
      : {
          lobby: 'Wait for the first question',
          vote: 'Make a prediction',
          revote: 'Vote again',
          pair: 'Compare your reasoning',
          code: 'Solve the coding challenge',
          results: 'Review the answer',
        }[phase];
    const label = (week ? aim(week) + ' · ' : '') + prompt;
    if ($('focusAim').textContent !== label) $('focusAim').textContent = label;
    target = $(
      e
        ? 'campaignStage'
        : v
        ? 'voyageStage'
        : planet
        ? 'classPlanet'
        : slide
        ? 'currentSlide'
        : phase === 'code'
        ? 'studentActions'
        : 'roundPanel',
    );
    go.disabled = !!state.hold;
  }
  toggle.onclick = () => {
    enabled = !enabled;
    render();
    toggle.focus({ preventScroll: true });
  };
  go.onclick = () => {
    const available = n => !n.disabled && !n.closest('[inert]') && n.getClientRects().length;
    // Shared Mars has camera buttons above the editor. Prioritise the active
    // coding task over the optional projection and camera controls.
    const entry = [...target.querySelectorAll('#liveSensor,#campaignPython')].find(available);
    const next = entry || [...target.querySelectorAll('textarea,input,select,button')].find(available);
    if (!next) target.tabIndex = -1;
    (next || target).focus({ preventScroll: true });
    (next || target).scrollIntoView({ block: 'center' });
  };
  $('arena').addEventListener('keydown', (e) => {
    if (enabled && e.key === 'Escape' && !e.defaultPrevented && !e.target.closest('input,textarea,select'))
      toggle.click();
  });
  return (s) => {
    state = s;
    if (!s || s.host) enabled = false;
    render();
  };
}
