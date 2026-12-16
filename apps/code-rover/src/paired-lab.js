import { action, box, codeBlock, disclose, field, group, node, note, status } from './study-tools.js';
import { calibrate, profile, twin, difference } from './lab-pairs.js';
import { editor } from './rescue-base.js';
import { confidence } from './recall.js';
import { topic } from './study-bank.js';
import { topics, classify } from './inference.js';

export function tutorHints(w, failed, issue = '', alternate = '') {
  const q = twin(w);
  const error = classify(issue.replace(' · ', ': '));
  const suggestions = issue && error < 8 ? topics[error].slice(2) : [];
  const clues = [
    ...suggestions,
    alternate || q.prompt,
    'Walk through one small example. Write down the values before and after the line you changed.',
  ];
  const view = box(node('strong', suggestions.length ? topics[error][0] : 'Try a smaller case'));
  let i = 0;
  const more = action('', 'Give me a clue', () => {
    more.before(note(clues[i++]));
    more.textContent = i === clues.length ? 'All clues open' : 'One more clue';
    more.disabled = i === clues.length;
  });
  view.append(more);
  if (failed > 1) more.click();
  return view;
}

export function calibration(panel, { player, open }) {
  const rows = profile(player.data);
  panel.append(
    node('strong', 'How well do I know when I’m right?', 'rover-title'),
    note(
      'First predictions on the paired examples only. Skipped questions and later practice are excluded. This is a private practice record.',
    ),
  );
  for (let i = 1; i <= 3; i++) {
    const items = rows.filter((row) => row.confidence === i);
    panel.append(
      box(
        node('strong', confidence[i - 1]),
        note(
          items.length
            ? items.filter((x) => x.correct).length + ' / ' + items.length + ' pairs predicted exactly'
            : 'No attempts yet',
        ),
      ),
    );
  }
  const ordered = rows.filter((x) => !x.correct).sort((a, b) => b.confidence - a.confidence);
  panel.append(
    note(
      rows.length < 5
        ? 'Try five different weeks before interpreting the pattern. You have tried ' + rows.length + '.'
        : ordered.some((x) => x.confidence === 3)
        ? 'Start with the predictions you were sure about and missed. Check your reasoning on a fresh problem.'
        : 'Test your least certain topic again, then try it without running Python.',
    ),
  );
  for (const x of ordered)
    panel.append(
      action(
        '',
        'Week ' + x.week + ' · ' + topic(x.week) + ' · ' + confidence[x.confidence - 1] + ' · revisit',
        () => open('compare', x.week),
      ),
    );
  const next = Array.from({ length: 14 }, (_, i) => i + 1).find((w) => !player.data['book-' + w]?.review);
  if (next) panel.append(action('nextContrast', 'Next prediction · Week ' + next, () => open('compare', next)));
  panel.append(action('testAgain', 'Five-minute check-in', () => open('daily', ordered[0]?.week)));
}

function describe(frame, source) {
  if (!frame) return note('No recorded events.');
  const lines = source.split('\n');
  const line = lines[frame.line - 1] || '';
  const rows = frame.names.concat(frame.local.map(([k, v]) => ['local ' + k, v]));
  return box(
    node(
      'strong',
      frame.event === 'line' ? 'Before line ' + frame.line : frame.event + ' · line ' + frame.line,
    ),
    codeBlock(line),
    note(frame.stack.join(' → ') + ' ' + frame.detail),
    codeBlock(rows.map(([k, v]) => k + ' = ' + v).join('\n') || 'No variables yet'),
    note('Printed so far'),
    codeBlock(frame.output || '—'),
  );
}

export function pairedLab(panel, ctx) {
  const { week: w, player, open, execute, stop } = ctx;
  const q = twin(w),
    record = (player.data['book-' + w] ??= {});
  const area = box(),
    msg = status('compareFeedback');
  const grid = (...cells) => {
    const g = node('div', '', 'rover-grid');
    g.append(...cells);
    return g;
  };
  let timer;
  const halt = () => clearInterval(timer);
  panel.append(node('strong', 'Week ' + w + ' · ' + q.question, 'rover-title'), area, msg);
  const maybeReview = profile(player.data).find((x) => x.week === w);
  function predict() {
    const inputs = q.programs.map((_, i) => {
      const el = node('input');
      el.id = 'predictSide' + i;
      el.setAttribute('aria-label', 'Output ' + (i ? 'B' : 'A'));
      el.placeholder = 'Printed output';
      return el;
    });
    let level = 0;
    area.replaceChildren(
      note(
        'Read both programs before you run them. Your first prediction and confidence stay on this device if saving is on.',
      ),
      grid(
        ...q.programs.map((source, i) =>
          box(node('strong', 'Program ' + (i ? 'B' : 'A')), codeBlock(source), inputs[i]),
        ),
      ),
      field(
        'pairCertainty',
        'How sure are you?',
        [[0, 'Choose confidence'], ...confidence.map((label, i) => [i + 1, label])],
        0,
        (n) => (level = +n),
      ),
      group(
        action('pairCommit', 'Check both predictions', () => {
          if (!level || inputs.some((el) => !el.value.trim())) {
            msg.textContent = 'Enter both predictions and your confidence.';
            return;
          }
          const correct = inputs.map((el, i) => el.value.trim() === q.answers[i]);
          calibrate(record, level, correct.every(Boolean));
          player.save();
          msg.textContent = '';
          workshop(
            correct.every(Boolean)
              ? 'Both correct. Change one line and predict again.'
              : 'Check ' + ['A', 'B'].filter((_, i) => !correct[i]).join(' and ') + '. ' + q.prompt,
          );
        }),
        action('pairSkip', 'Skip prediction and explore', () => {
          record.review ||= 7;
          player.save();
          workshop('Practice only · prediction skipped.');
        }),
      ),
    );
  }
  function workshop(blurb) {
    const trace = box(),
      info = status('comparisonStatus'),
      help = box();
    const cells = q.programs.map((source, i) => {
      const key = i ? 'labCode' : 'notes';
      return editor('compare' + i, 'Program ' + (i ? 'B' : 'A'), record[key] ?? source, (v) => {
        halt();
        trace.replaceChildren();
        help.replaceChildren();
        info.textContent = 'Edited · record again.';
        record[key] = v;
        player.save();
      });
    });
    let runs = 0;
    const run = action('runPair', 'Record both programs', async () => {
      halt();
      trace.replaceChildren();
      help.replaceChildren();
      run.disabled = true;
      const sources = cells.map((x) => x.value),
        results = [];
      const valid = () => run.isConnected && cells.every((cell, i) => cell.value === sources[i]);
      try {
        for (const source of sources) {
          const r = await execute(source, info, [], { memory: true });
          if (!valid() || !r) return;
          results.push(r);
        }
        const count = Math.max(...results.map((r) => r.events.length));
        info.textContent = results
          .map(
            (r, i) =>
              (i ? 'B' : 'A') +
              ' · ' +
              (r.error || (r.clipped ? 'stopped at 200 events' : r.events.length + ' events')),
          )
          .join(' · ');
        const err = results.find((x) => x.error);
        if (err) help.replaceChildren(tutorHints(w, ++runs, err.error));
        if (!count) return;
        let index = 0;
        const frames = node('div'),
          position = status('pairPosition'),
          slide = node('input');
        slide.type = 'range';
        slide.min = '0';
        slide.max = String(count - 1);
        slide.setAttribute('aria-label', 'Comparison event');
        function paint() {
          const pair = results.map((r) => r.events[index]);
          slide.value = String(index);
          position.textContent = 'Event ' + (index + 1) + ' / ' + count + ' · ' + difference(...pair);
          frames.replaceChildren(
            grid(
              ...pair.map((f, i) => box(node('strong', 'Program ' + (i ? 'B' : 'A')), describe(f, sources[i]))),
            ),
          );
          back.disabled = index === 0;
          next.disabled = index === count - 1;
        }
        const pause = () => {
          halt();
          play.textContent = 'Play';
        };
        function seek(n) {
          pause();
          index = Math.max(0, Math.min(count - 1, n));
          paint();
        }
        const back = action('pairBack', 'Previous event', () => seek(index - 1)),
          next = action('pairForward', 'Next event', () => seek(index + 1));
        const first = Array.from({ length: count }, (_, i) => i).findIndex(
          (i) => difference(results[0].events[i], results[1].events[i]) !== 'Same visible state',
        );
        const play = action('pairPlay', 'Play', () => {
          if (play.textContent === 'Pause') return pause();
          if (index >= count - 1) seek(0);
          play.textContent = 'Pause';
          timer = setInterval(() => {
            if (index === count - 1) return pause();
            index++;
            paint();
          }, 850);
        });
        slide.oninput = () => seek(Number(slide.value));
        trace.replaceChildren(
          note(
            'Matched by event number. Object labels apply within one program. These are recorded snapshots, up to 200 per program.',
          ),
          group(
            back,
            play,
            next,
            action('pairDiff', 'First visible difference', () => seek(first < 0 ? count - 1 : first)),
          ),
          slide,
          position,
          frames,
        );
        paint();
        back.disabled ? play.focus() : back.focus();
      } finally {
        run.disabled = false;
      }
    });
    area.replaceChildren(
      note(blurb),
      grid(...cells.map((el, i) => box(node('strong', 'Program ' + (i ? 'B' : 'A')), el))),
      group(
        run,
        action('pairStop', 'Stop', stop),
        action('restorePair', 'Restore both examples', () => {
          if (!confirm('Replace both drafts with this week’s examples?')) return;
          stop();
          cells.forEach((c, i) => {
            c.value = q.programs[i];
            c.oninput();
          });
        }),
      ),
      info,
      help,
      trace,
      disclose(
        'Reasoning for the original examples',
        note(q.why),
        ...q.programs.map((p, i) => codeBlock(p + '\n→ ' + q.answers[i])),
      ),
      group(
        action('reviewCertainty', 'Confidence record', () => open('confidence')),
        action('pairToPaper', 'Write this week’s function on paper', () => open('written', w)),
      ),
    );
  }
  if (record.review)
    workshop(
      maybeReview
        ? 'First prediction · ' +
            confidence[maybeReview.confidence - 1] +
            ' · ' +
            (maybeReview.correct ? 'both correct' : q.prompt)
        : 'Practice only · prediction skipped.',
    );
  else predict();
  return halt;
}
