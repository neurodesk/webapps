import { node, action, group, box, note, codeBlock, status } from './study-tools.js';
import { usableDemo } from './campaign.js';

// These are selected frames of one local Python execution. No source, variable
// or output goes to the room until the lecturer publishes its preview.
export function reel(result) {
  const events = result.events || [];
  const lines = events.filter((e) => e.event === 'line');
  const end = events.at(-1);
  if (!end || !lines.length) return [];
  const compact = (s) =>
    String(s)
      .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ')
      .slice(0, 100);
  return [...lines, end].map((e, i) => {
    const last = i === lines.length;
    const vars = [...e.local, ...e.names]
      .slice(0, 6)
      .map(([k, v]) => compact(k) + ' = ' + compact(v).slice(0, 38));
    return [
      last
        ? result.error
          ? 'Stopped · ' + compact(result.error)
          : result.clipped
          ? 'Stopped · step limit'
          : 'Trace complete'
        : 'Predict line ' + e.line + ' · ' + (i + 1) + ' / ' + lines.length,
      vars.join('   ') || 'No variables yet',
      'Output so far · ' + (compact(e.output) || '—'),
    ]
      .join('\n')
      .slice(0, 600);
  });
}
export function stageDirections(event) {
  const text = codeBlock(event.spot || '');
  text.dataset.spot = '';
  text.hidden = !event.spot;
  return text;
}
export function predictDesk(e) {
  const guess = node('input'),
    past = note('');
  guess.id = 'myLineGuess';
  guess.maxLength = 140;
  guess.autocomplete = 'off';
  guess.setAttribute('aria-label', 'My private line prediction');
  guess.placeholder = 'Which value changes?';
  const target = box(node('strong', 'Predict before the next reveal'), guess, past);
  let version = e.version;
  function update(latest) {
    if (latest.version !== version) {
      if (guess.value.trim()) past.textContent = 'Your previous prediction · ' + guess.value;
      guess.value = '';
      version = latest.version;
    }
    target.hidden = !latest.spot?.startsWith('Predict') && !past.textContent;
    guess.hidden = !latest.spot?.startsWith('Predict');
  }
  update(e);
  return { target, update };
}

export function theatre({ editor, sync, run, stop, send, current }) {
  const text = status('stageStatus'),
    preview = codeBlock('');
  let frames = [],
    index = 0,
    source,
    expected,
    pending;
  function reset() {
    pending = null;
    frames = [];
    preview.textContent = '';
    reveal.disabled = true;
    text.textContent = '';
  }
  function display() {
    preview.textContent = frames[index] || '';
    reveal.disabled = !frames[index] || pending != null;
    text.textContent = frames[index]
      ? 'Only you see the preview below. Check it before publishing.'
      : 'End of replay. A completed trace adds a practice checkpoint to an active lecture recording.';
  }
  const prepare = action('buildTheatre', 'Trace privately', async () => {
    sync.checked = false;
    sync.dispatchEvent(new Event('change'));
    reset();
    const original = editor.value,
      version = current();
    if (!usableDemo(original) || JSON.stringify(original).length > 4900) {
      text.textContent = 'Use a short example of up to 3,200 characters.';
      return;
    }
    const trace = await run(original, text, true);
    if (!trace || editor.value !== original || !prepare.isConnected || current() !== version) return;
    frames = reel(trace);
    if (!frames.length) {
      text.textContent = trace.error || 'No executable lines.';
      return;
    }
    source = original;
    expected = version;
    index = 0;
    display();
  });
  const reveal = action('revealLine', 'Publish code and next step', () => {
    if (source !== editor.value || current() !== expected || sync.checked || pending != null || !frames[index])
      return;
    const spot = frames[index];
    if (JSON.stringify(spot).length > 2400) {
      text.textContent = 'Shorten the values before tracing.';
      return;
    }
    if (send('publishDemo', { code: source, version: expected, spot })) {
      pending = expected;
      reveal.disabled = true;
      text.textContent = 'Publishing one step…';
      setTimeout(() => {
        if (pending != null && pending === current()) {
          pending = null;
          display();
        }
      }, 7000);
    }
  });
  editor.addEventListener('input', reset);
  sync.addEventListener('change', reset);
  reset();
  return {
    panel: box(
      node('strong', 'Line prediction theatre'),
      note(
        'Run once in private. Publish the source with one recorded step at a time. Students predict the effect of the indicated line before you reveal its result. Their predictions stay on their device.',
      ),
      group(prepare, action('haltTheatre', 'Stop', stop), reveal),
      text,
      preview,
    ),
    update(e) {
      if (pending != null && e.version === pending + 1 && source === e.code && frames[index] === e.spot) {
        expected = e.version;
        pending = null;
        index++;
        display();
      } else reset();
    },
  };
}
