import { action, box, codeBlock, disclose, group, node, note, status } from './study-tools.js';
import { readinessRows } from './recall.js';
import { today, topic, traceCard } from './study-bank.js';
import { drill, notebookQueue } from './learning-data.js';

const spacing = [1, 2, 4, 7, 14, 28];
export function flashDeck(data, week, now = today()) {
  const items = notebookQueue(data);
  if (!items.some((x) => x.week === week)) items.push({ week, index: 9, count: 0, label: topic(week) });
  return items
    .map((item) => {
      const saved = data['log-' + item.week]?.['card' + item.index];
      const changed = !saved || saved[0] !== item.count;
      const [count, day, level, serial] = changed ? [item.count, 0, 0, saved?.[3] || 0] : saved;
      const due = day ? day + spacing[level] : 0;
      return { ...item, count, level, serial, due, ready: due <= now };
    })
    .sort(
      (a, b) =>
        Number(b.ready) - Number(a.ready) ||
        a.due - b.due ||
        Number(b.week === week) - Number(a.week === week) ||
        b.count - a.count
    );
}
export function markCard(data, item, ok, now = today()) {
  const row = (data['log-' + item.week] ??= {});
  if ((row['issue' + item.index] || 0) !== item.count) return;
  const k = 'card' + item.index;
  if (row[k]?.[0] === item.count && row[k][1] >= now) return;
  row[k] = [item.count, now, ok ? Math.min(5, item.level + 1) : 0, Math.min(1000000, item.serial + 1)];
}
export function cardFor(item) {
  const version = (item.serial + item.count + item.week * 3) % 20;
  const t = traceCard(item.week, version + 1);
  return item.index === 9 ? { ...t, why: t.steps.at(-2)[1] } : drill(item.index, item.week, version);
}
export function flashcards(ctx) {
  const { player, week } = ctx;
  const body = box();
  const list = disclose(
    'Mistake flashcards · spaced practice',
    note(
      'Only error categories and practice dates are kept for these cards. The first attempt today schedules the next card.'
    ),
    body
  );
  list.id = 'reviewCards';
  let cursor = 0;
  function show() {
    const deck = flashDeck(player.data, week),
      due = deck.filter((x) => x.ready).length;
    cursor %= deck.length;
    const item = deck[cursor],
      q = cardFor(item);
    const input = node('input');
    input.id = 'flashPrediction';
    input.setAttribute('aria-label', 'Predict the printed output');
    input.placeholder = 'What prints?';
    const result = status('flashFeedback');
    const turn = action('flipCard', 'Check and flip', () => {
      if (!input.value.trim()) return;
      const ok = input.value.trim() === String(q.answer);
      input.readOnly = true;
      turn.disabled = true;
      if (item.ready) {
        markCard(player.data, item, ok);
        player.save();
      }
      const next = flashDeck(player.data, week).find((x) => x.week === item.week && x.index === item.index);
      const gap = next?.due - today();
      result.replaceChildren(
        node('strong', (ok ? 'Correct. ' : 'Python prints ') + (!ok ? q.answer + '. ' : '') + q.why),
        note(
          gap > 0
            ? 'Next review in ' + gap + ' day' + (gap === 1 ? '' : 's') + '.'
            : 'A new error is already due.'
        ),
        action('nextCard', due > 1 ? 'Next due card' : 'Practise another', () => {
          cursor = due > 1 ? 0 : (cursor + 1) % deck.length;
          show();
          document.getElementById('flashPrediction').focus();
        })
      );
    });
    input.onkeydown = (ev) => {
      if (ev.key === 'Enter') turn.click();
    };
    body.replaceChildren(
      node('strong', due + ' due · Week ' + item.week + ' · ' + item.label),
      note(item.count ? 'Based on ' + item.count + ' matching mistakes.' : 'Warm-up for your selected week.'),
      codeBlock(q.code),
      input,
      group(
        turn,
        action('skipCard', 'Skip for now', () => {
          cursor++;
          show();
        })
      ),
      result
    );
  }
  list.ontoggle = () => {
    if (list.open) show();
  };
  return list;
}
export function forecast(data, now = today()) {
  return readinessRows(data, now).map((r) => {
    const transfer = data['flight-' + r.w]?.application?.[3];
    const paper = r.syntax !== undefined && r.logic !== undefined;
    const poorPaper = paper && (r.syntax < 1 || r.logic < 2);
    const date = [data['flight-5']?.date, data['flight-14']?.date].find(
      (d, i) => d >= now && (i || r.w <= 5)
    );
    const before = date !== undefined && r.due <= date;
    const [label, next] = !r.last
      ? ['Not enough evidence', 'daily']
      : !r.hit || r.mismatch
      ? ['Revisit the last prediction', 'daily']
      : poorPaper
      ? ['Practise a written solution', 'written']
      : r.due <= now || r.days < 2
      ? ['Check recall on another day', 'daily']
      : !transfer
      ? ['Delayed example pending', 'mix']
      : transfer !== 2
      ? ['Apply the idea in a new setting', 'mix']
      : !paper
      ? ['Try a paper question', 'mock']
      : before
      ? ['Refresh before your exam', 'daily']
      : ['On track for another mixed paper', 'mock'];
    return { ...r, transfer, paper, date, label, next };
  });
}
export function forecastView({ player, open }) {
  const rows = forecast(player.data);
  return disclose(
    'Exam readiness forecast · 14 topics',
    note(
      'These suggestions combine independent traces, a delayed application and separate mock self-marks. They do not predict a grade. Set personal exam dates in the revision calendar.'
    ),
    ...rows.map((r) =>
      box(
        node('strong', 'W' + r.w + ' · ' + topic(r.w) + ' · ' + r.label),
        note(
          r.days +
            ' days correct · delayed ' +
            (!r.transfer ? 'pending' : r.transfer === 2 ? 'correct' : 'review') +
            ' · ' +
            (r.paper
              ? 'paper self-mark ' + r.syntax + '/1 syntax and ' + r.logic + '/2 logic'
              : 'no paper self-mark') +
            (r.date ? ' · exam in ' + (r.date - today()) + ' days' : '')
        ),
        action('reviewWeek' + r.w, 'Practise Week ' + r.w, () => open(r.next, r.w))
      )
    )
  );
}
