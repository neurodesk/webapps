import { action, group, node, note, renderCellOutput } from './study-tools.js';
import { slideKeys, slideSwipes } from './slide-navigation.js';
import { welcome, welcomePlan } from './welcome.js';
import { welcomeSlide } from './welcome-view.js';

// The class follows the lecturer, but every editor and run belongs to this device.
// Hold edits only for this visit. Never put code or results in a room message.
export function welcomePractice(prefix, notebook, warmed) {
  const drafts = new Map();
  let estimate = '';
  function distance() {
    const input = node('input');
    input.id = prefix + 'Estimate';
    input.inputMode = 'decimal';
    input.maxLength = 12;
    input.value = estimate;
    input.placeholder = 'Your estimate';
    const field = node('div', '', 'nd-field nd-report-form');
    const label = node('label', 'My estimate (metres)');
    label.htmlFor = input.id;
    const saved = note('');
    saved.id = prefix + 'EstimateStatus';
    input.setAttribute('aria-describedby', saved.id);
    saved.setAttribute('role', 'status');
    input.oninput = () => {
      estimate = input.value.trim();
      const valid = /^\d+(?:[.,]\d+)?$/.test(estimate);
      input.setAttribute('aria-invalid', String(!!estimate && !valid));
      saved.textContent = !estimate ? 'Private to this tab. No need to submit.'
        : valid ? '✓ Estimate kept in this tab. Compare it with the program next.'
        : 'Enter a number in metres, without units.';
    };
    input.oninput();
    field.append(label, input, saved);
    return field;
  }
  function reminder() {
    return /^\d+(?:[.,]\d+)?$/.test(estimate) ? 'Your estimate · ' + estimate + ' m' : '';
  }
  let job;
  const stop = () => job?.abort();
  function cell(index) {
    const { code, label } = welcome[index].practice;
    const editor = node('textarea', '', 'rover-notes');
    editor.id = prefix + 'Code';
    editor.value = drafts.get(index) ?? code;
    editor.rows = code.split('\n').length + 1;
    editor.spellcheck = false;
    editor.setAttribute('autocapitalize', 'off');
    editor.setAttribute('autocorrect', 'off');
    editor.maxLength = 4000;
    const title = node('label', label);
    title.htmlFor = editor.id;
    const output = node('div', '', 'rover-code');
    output.id = prefix + 'Output';
    output.setAttribute('role', 'status');
    editor.oninput = () => {
      drafts.set(index, editor.value);
      output.replaceChildren();
    };
    const reset = action(prefix + 'Reset', 'Reset example', () => {
      editor.value = code;
      editor.oninput();
      editor.focus();
    });
    const run = action(prefix + 'Run', 'Run Python', async () => {
      if (job) {
        stop();
        return;
      }
      const current = job = new AbortController();
      editor.readOnly = reset.disabled = true;
      run.textContent = 'Stop';
      output.textContent = 'Preparing Python…';
      try {
        const result = await notebook.run({ checks: [] }, editor.value, current.signal,
          () => { output.textContent = 'Running Python…'; });
        if (current.signal.aborted || !output.isConnected) return;
        renderCellOutput(output, result);
        warmed?.();
      } catch (error) {
        output.textContent = current.signal.aborted ? 'Stopped.' : error.message;
      } finally {
        if (job === current) job = null;
        editor.readOnly = reset.disabled = false;
        run.textContent = 'Run Python';
      }
    });
    const section = node('div', '', 'rover-stack');
    section.append(title, editor, group(run, reset), output,
      note('Optional · Code runs on this device. Edits last for this session.'));
    return section;
  }
  return { cell, distance, reminder, stop, clear() { stop(); drafts.clear(); estimate = ''; } };
}

// Solo reflection has no voting callback, saved progress or lecturer controls.
export function studyWelcome(panel, { notebook, mission }) {
  const plan = welcomePlan();
  const practice = welcomePractice('studyIntro', notebook);
  const reflect = new Map();
  const content = node('div', '', 'rover-stack');
  content.setAttribute('aria-live', 'polite');
  let index = 0;
  function move(by) {
    const next = index + by;
    if (next < 0 || next >= welcome.length) return false;
    practice.stop();
    index = next;
    show();
    // A swipe or arrow key can start at the bottom of a long code example.
    // Restore the controls without moving a page that already fits.
    if (navigation.getBoundingClientRect().top < 0) navigation.scrollIntoView({ block: 'start' });
    return true;
  }
  const back = action('welcomePrevious', '← Previous', () => move(-1));
  const forward = action('welcomeNext', 'Next →', () => move(1));
  const start = action('welcomeWeekOne', 'Start Week 1 →', () => mission(1));
  function show() {
    const focus = document.activeElement;
    const restore = panel.contains(focus);
    const last = index === welcome.length - 1;
    const segment = { week: 0, part: plan.steps[index], page: plan.pages[index] };
    content.replaceChildren(welcomeSlide(segment, null, false, { practice, reflect }));
    back.disabled = !index;
    forward.hidden = last;
    start.hidden = !last;
    if (restore) {
      const target = last ? start : focus === back && index ? back : forward;
      target.focus({ preventScroll: true });
    }
  }
  const navigation = group(back, forward, start);
  panel.append(navigation, content);
  panel.addEventListener('keydown', event => slideKeys(event, move));
  slideSwipes(panel, () => content.firstChild, move);
  show();
  forward.focus({ preventScroll: true });
  return practice.clear;
}
