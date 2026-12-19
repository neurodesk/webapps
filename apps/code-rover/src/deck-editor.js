import { action, node, note, box, group, disclose, codeBlock } from './study-tools.js';
import { starterPage, validPage, readyPage } from './deck.js';
import { traceCard } from './study-bank.js';
import { lectureDurations } from './lecture-run.js';
import { boardPage, lessons } from './illustrated-lessons.js';

export function pageEditor(id, i, pages, save, week) {
  const initial = pages[i] ?? starterPage(id);
  const poll = id === 'opinion';
  const defaults = poll ? initial : [initial];
  const demo = id === 'demo';
  const message = note('');
  const fields = defaults.map((value, j) => {
    const input = node(poll ? 'input' : 'textarea', '', 'rover-notes');
    input.id = 'deckText' + i + '-' + j;
    input.value = value;
    input.maxLength = poll ? (j ? 80 : 220) : 600;
    if (!poll) input.rows = demo ? 7 : 3;
    input.setAttribute(
      'aria-label',
      poll ? (j ? 'Choice ' + j : 'Poll question') : demo ? 'Starting Python' : 'Slide text'
    );
    if (demo) input.placeholder = traceCard(week, 4).code;
    return input;
  });
  const update = () => {
    const text = poll ? fields.map((f) => f.value) : fields[0].value;
    if (!validPage(id, text)) {
      message.textContent = 'Remove hidden or unsupported characters. The last valid edit is kept.';
      return;
    }
    pages[i] = demo && !text.trim() ? null : text;
    save();
    message.textContent =
      (demo && !text.trim()) || readyPage(id, text)
        ? ''
        : 'Complete the text and use distinct poll options before presenting.';
  };
  fields.forEach((f) => (f.oninput = update));
  const d = disclose(
    demo ? 'Edit starting Python' : poll ? 'Edit poll' : 'Edit slide',
    note(
      demo
        ? 'Leave blank for the weekly example. Students see the code when the step opens. Anyone running it must click Run.'
        : 'The class sees this text when you launch this step.'
    ),
    ...fields,
    message
  );
  d.open = !!pages[i] || !demo;
  if (id === 'brief') {
    const illustrate = (n) => {
      const input = fields[0];
      const next = boardPage(week, n);
      if (input.value === next) return;
      if (input.value.trim() && input.value !== starterPage(id) &&
          !window.confirm('Replace the text on this slide with the illustrated example?')) return;
      input.value = next;
      update();
    };
    d.append(disclose('Use an illustrated example',
      note('Editing the supplied text turns it back into a plain slide.'),
      group(...lessons[week - 1].map((item, n) => action('illustrate' + i + '-' + n, item.title, () => illustrate(n))))));
  }
  return d;
}
export function incomplete(plan) {
  return plan.steps.findIndex(
    (id, i) => ['brief', 'opinion'].includes(id) && !readyPage(id, plan.pages?.[i] ?? starterPage(id))
  );
}
export function storyboard(plan, choices, show, add) {
  const preview = box();
  const render = () => {
    const lengths = lectureDurations(plan);
    const rows = plan.steps.map((id, i) => {
      const page = plan.pages?.[i] ?? starterPage(id);
      const title = choices.find((c) => c[0] === id)[1];
      return box(
        node('strong', i + 1 + '. ' + title + ' · ' + lengths[i] + ' min'),
        ...(id === 'demo'
          ? [codeBlock(page || traceCard(plan.week, 4).code)]
          : id === 'brief'
          ? [note(page)]
          : id === 'opinion'
          ? page.map(note)
          : [])
      );
    });
    preview.replaceChildren(...rows);
  };
  const panel = disclose(
    'Interactive presentation builder',
    note(
      'Add a step, then edit or move it below. Use the projector for the class. Only the current step is shared.'
    ),
    group(
      ...[
        ['brief', 'Add slide'],
        ['demo', 'Add runnable code'],
        ['opinion', 'Add poll'],
        ['cascade', 'Add game'],
      ].map(([id, label]) =>
        action('deck' + id, label, () => {
          add(id);
          render();
        })
      )
    ),
    group(
      action('previewDeck', 'Preview sequence', render),
      action('playDeck', 'Present this sequence', show)
    ),
    preview
  );
  panel.ontoggle = () => {
    if (panel.open) render();
  };
  panel.refresh = () => {
    if (panel.open) render();
  };
  return panel;
}
