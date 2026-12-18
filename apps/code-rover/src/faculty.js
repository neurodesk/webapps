import { box, action, group, note, node, disclose, field, codeBlock, status } from './study-tools.js';
import { allGames, rounds } from './constellation.js';
import { traceCard, topic } from './study-bank.js';
import { stageExercise } from './crew-practice.js';
import { corrections } from './recall.js';

export const approaches = [
  'No label',
  'Worked demonstration',
  'Peer discussion',
  'Individual prediction',
  'Hands-on coding',
];
export const comparisonScope =
  'Lecturer labels describe the main approach for the whole session. Each line compares the last eligible check of the same week, activity and stage per lecture. Inputs, help and participants may differ. Response totals include repeat participants. Differences do not establish a teaching effect.';
const identify = (x) => JSON.stringify([x.week, x.game, x.stage, x.label]);
export function compareLessons(records, findings) {
  const tasks = new Map();
  for (const r of Object.values(records)) {
    if (!r.method) continue;
    const latest = new Map();
    for (const x of findings(r)) if (x.n >= 3) latest.set(identify(x), x);
    for (const [id, x] of latest) {
      if (!tasks.has(id))
        tasks.set(id, {
          week: x.week,
          label: x.label,
          game: allGames.find(([name]) => name === x.game)?.[1],
          groups: new Map(),
        });
      const { groups } = tasks.get(id);
      if (!groups.has(r.method)) groups.set(r.method, { n: 0, hits: 0, count: 0 });
      const g = groups.get(r.method);
      g.n += x.n;
      g.hits += x.hits;
      g.count++;
    }
  }
  return [...tasks.values()]
    .filter((x) => x.groups.size >= 2)
    .sort((a, b) => a.week - b.week)
    .map((x) =>
      [
        ['Week ' + x.week, x.game, x.label].filter(Boolean).join(' · '),
        ...[...x.groups].map(
          ([id, g]) =>
            approaches[id] +
            ' · ' +
            g.hits +
            '/' +
            g.n +
            ' met target (' +
            Math.round((100 * g.hits) / g.n) +
            '%) across ' +
            g.count +
            ' session' +
            (g.count === 1 ? '' : 's'),
        ),
      ].join('\n'),
    );
}
export function labelPanel(records, lines, save) {
  const ids = Object.keys(records).sort().reverse();
  const panel = disclose('Compare teaching approaches', note(comparisonScope));
  if (ids.length) {
    const detail = box(),
      show = (id) => {
        detail.replaceChildren(
          field(
            'approachLabel',
            'Main teaching approach',
            approaches.map((s, i) => [i, s]),
            records[id].method || 0,
            (v) => save(id, +v),
          ),
        );
      };
    panel.append(
      field(
        'approachRoom',
        'Lecture to label',
        ids.map((id, i) => [
          id,
          'Session ' + (ids.length - i) + ' · ' + new Date(+id - 10800000).toLocaleString(),
        ]),
        ids[0],
        show,
      ),
      detail,
    );
    show(ids[0]);
  }
  if (!lines.length)
    panel.append(
      note(
        'Label two lectures with different approaches and a shared check. Each check needs three or more responses.',
      ),
    );
  for (const line of lines) panel.append(codeBlock(line));
  return panel;
}

// The middle 40 minutes are distributed over the highest-priority tasks.
export function schedule(items, guide) {
  if (!items.length) return '';
  const minutes = Array.from(
    { length: items.length },
    (_, i) => Math.floor((40 * (i + 1)) / items.length) - Math.floor((40 * i) / items.length),
  );
  let start = 5;
  return [
    '50-minute tutorial · ' + (guide ? 'tutor copy' : 'practice sheet'),
    '0–5 min · Write an unaided prediction for the first task. Keep it for comparison.',
    ...items.map(({ week }, i) => {
      const end = start + minutes[i];
      const line =
        start +
        '–' +
        end +
        ' min · Task ' +
        (i + 1) +
        ' · ' +
        topic(week) +
        ' · trace independently, compare methods in pairs, then solve the second case alone.';
      start = end;
      return line;
    }),
    '45–50 min · Change one input. Write down the first line affected and predict the result before running it.',
    ...(guide
      ? [
          'Collect an exit prediction before the explanation. Use the next check to decide whether to revisit the topic.',
        ]
      : []),
  ].join('\n');
}
export function liveSuggestion(reports, w) {
  const list = new Map();
  for (const x of reports) if (x.week === w && x.n >= 3) list.set(identify(x), x);
  const x = [...list.values()].sort((a, b) => a.hits / a.n - b.hits / b.n)[0];
  if (!x) return note('Week ' + w + ' · waiting for a completed check with three replies.');
  const next =
    x.hits * 2 < x.n
      ? 'Pause for a worked example. ' + x.advice
      : x.hits * 10 < x.n * 7
        ? 'Give partners one minute to compare traces. ' + x.advice
        : 'Ask for a new input that changes the outcome. Have students justify their prediction.';
  const card = box(
    node('strong', 'Suggested next step · Week ' + w),
    note(
      'Lowest current result · ' +
        x.label +
        ' · ' +
        x.hits +
        '/' +
        x.n +
        ' met the target. Check the reasoning before adapting.',
    ),
    node('p', next),
  );
  card.id = 'controlAdvice';
  const q = x.game ? stageExercise(x.game, x.stage, w) : traceCard(w, 12);
  card.append(
    disclose(
      'Private example for discussion',
      codeBlock(q.code),
      note('Expected output · ' + q.answer),
      note(q.why || corrections[w - 1]),
    ),
  );
  return card;
}

export function libraryItems(w) {
  const demo = traceCard(w, 7);
  const items = [
    {
      title: topic(w) + ' · demonstration',
      code: demo.code,
      answer: demo.answer,
      why: corrections[w - 1],
      follow: demo.steps.map((s) => s[1]).join(' '),
    },
  ];
  for (const [kind, name] of allGames)
    rounds[kind].forEach((stage, i) =>
      items.push({ ...stageExercise(kind, i, w), title: name + ' · ' + stage }),
    );
  return items;
}
export function teachingLibrary() {
  const search = node('input'),
    hits = box(),
    summary = status('libraryStatus');
  search.type = 'search';
  search.id = 'librarySearch';
  search.placeholder = 'Try boundary, alias or relay';
  search.setAttribute('aria-label', 'Search examples and misconceptions');
  let week = 0,
    limit = 8;
  const cache = new Map();
  function draw() {
    const terms = search.value.toLowerCase().trim().split(/\s+/);
    const matches = [];
    for (let w = 1; w <= 14; w++)
      if (!week || w === week) {
        if (!cache.has(w)) cache.set(w, libraryItems(w));
        for (const q of cache.get(w)) {
          const text = [topic(w), q.title, q.code, q.why, q.follow].join(' ').toLowerCase();
          if (terms.every((t) => text.includes(t))) matches.push({ w, q });
        }
      }
    summary.textContent = matches.length + ' results · showing ' + Math.min(matches.length, limit);
    hits.replaceChildren(
      ...matches
        .slice(0, limit)
        .map(({ w, q }) =>
          disclose(
            'W' + w + ' · ' + q.title,
            codeBlock(q.code),
            note('Expected output · ' + q.answer),
            node('p', q.why),
            note(q.follow || 'Ask for the first line that changes.'),
          ),
        ),
    );
    if (matches.length > limit)
      hits.append(
        action('libraryMore', 'Show more examples', () => {
          limit += 12;
          draw();
        }),
      );
  }
  search.oninput = () => {
    limit = 8;
    draw();
  };
  const panel = disclose(
    'Search demos, misconceptions and interventions',
    note(
      'Private examples for discussion. Open a card to see the expected output. No code runs or publishes here.',
    ),
    group(
      search,
      field(
        'libraryWeek',
        'Filter by teaching week',
        [
          [0, 'All weeks'],
          ...Array.from({ length: 14 }, (_, i) => [i + 1, 'W' + (i + 1) + ' · ' + topic(i + 1)]),
        ],
        week,
        (v) => {
          week = +v;
          limit = 8;
          draw();
        },
      ),
    ),
    summary,
    hits,
  );
  panel.ontoggle = () => {
    if (panel.open) draw();
  };
  return panel;
}
