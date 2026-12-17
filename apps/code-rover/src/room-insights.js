import { node, note, box } from './study-tools.js';
import { palette } from './voyage-art.js';
import {lecturePaper as writing} from './deck.js';
import { traceCard, topic } from './study-bank.js';

export function priorities(rows) {
  const seen = new Set();
  return rows
    .filter((x) => x.n >= 3 && x.hits * 10 < 7 * x.n)
    .sort((a, b) => a.hits / a.n - b.hits / b.n)
    .filter((x) => !seen.has(x.week) && seen.add(x.week))
    .slice(0, 3);
}
export function prescription(rows, key = false) {
  const items = priorities(rows);
  if (!items.length) return '';
  return [
    'ENGG1001 · ' + (key ? 'Lecturer guide' : 'Revision workshop') + ' · ungraded practice',
    'Use paper first. Trace, write a solution, then check with Python. Allow six minutes per topic.',
    ...items.flatMap(({ week, label, advice }, i) => {
      const q = traceCard(week, 12 + i),
        p = writing(week, 12 + i);
      return [
        'W' + week + ' · ' + topic(week),
        ...(key ? ['Teaching focus · ' + label, advice] : []),
        'Predict the printed output.',
        q.code,
        key
          ? 'Output · ' + q.answer + '\n' + q.steps.map((x) => x[1]).join('\n')
          : 'Output ___________________',
        p.prompt,
        key ? p.code + '\n' + p.marks.join('\n') : '\n_________________________________\n'.repeat(5),
        'Change one input. Explain why your answer changes or stays the same.',
        'Practise · https://engg1001.sciget.org/?today=compare&week=' + week,
      ];
    }),
  ].join('\n\n');
}

export function instruments() {
  const canvas = node('canvas', '', 'nd-plot-canvas rover-plot'),
    caption = note('');
  canvas.id = 'participationChart';
  canvas.width = 720;
  canvas.height = 205;
  canvas.setAttribute('role', 'img');
  const c = canvas.getContext('2d');
  let previous = '',
    values = [0, 0, 0],
    job;
  function refresh(s, rows) {
    const online = s.online || 0;
    const submitted = s.campaign?.entries ?? s.voted ?? 0;
    const danger = priorities(rows)[0];
    const data = [
      ['Python ready', s.readiness?.ready || 0, online],
      ['Entries', submitted, Math.max(online, submitted)],
      [danger ? 'W' + danger.week + ' review' : 'Review', danger?.hits || 0, danger?.n || 0],
    ];
    const label = data
      .map(
        ([name, n, total], i) =>
          name + ' · ' + (i === 1 ? n + ' submissions' : total >= 3 ? n + ' / ' + total : 'waiting'),
      )
      .join(' · ');
    const signature = JSON.stringify(data);
    if (signature === previous) return;
    previous = signature;
    canvas.setAttribute('aria-label', label);
    caption.textContent =
      label +
      '. Entries can include returning students. Review shows correct responses on the lowest eligible task.';
    const start = performance.now(),
      from = values.slice();
    cancelAnimationFrame(job);
    const animate = !s.quiet && !s.hold && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    function draw(now) {
      const t = animate ? Math.min(1, Math.max(0, (now - start) / 460)) : 1;
      c.fillStyle = palette[0];
      c.fillRect(0, 0, 720, 205);
      c.font = 'bold 19px monospace';
      data.forEach(([name, n, total], i) => {
        const y = i * 60 + 27;
        const target = total >= 3 ? Math.min(1, n / total) : 0;
        values[i] = from[i] + (target - from[i]) * (1 - (1 - t) ** 3);
        c.fillStyle = palette[3];
        c.fillText(name, 16, y + 18);
        c.fillStyle = palette[1];
        c.fillRect(183, y, 402, 21);
        c.fillStyle = palette[[5, 2, 4][i]];
        c.fillRect(183, y, 402 * values[i], 21);
        c.fillText(total >= 3 ? (i === 1 ? n + '' : ' ' + Math.round(target * 100) + '%') : '—', 604, y + 18);
      });
      if (t < 1 && canvas.isConnected) job = requestAnimationFrame(draw);
    }
    draw(start);
  }
  return { panel: box(node('strong', 'Control room · participation and review'), canvas, caption), refresh };
}

export function comparison(pre, first, post, second) {
  if (
    ![pre, first, post, second].every((n) => Number.isInteger(n) && n >= 0 && n <= 1200) ||
    first > pre ||
    second > post ||
    Math.min(pre, post) < 3
  )
    return 'Enter both group counts and correct totals. At least three responses are needed for each task.';
  const a = (100 * first) / pre,
    b = (100 * second) / post;
  return (
    'Before · ' +
    first +
    ' / ' +
    pre +
    ' (' +
    a.toFixed(1) +
    '%). After · ' +
    second +
    ' / ' +
    post +
    ' (' +
    b.toFixed(1) +
    '%). Change · ' +
    (b - a).toFixed(1) +
    ' percentage points. Unpaired groups on different tasks. This does not establish a teaching effect.'
  );
}
