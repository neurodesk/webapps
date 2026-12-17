import { node, box, disclose, note, action, group } from './study-tools.js';
import { topic } from './study-bank.js';
import { allGames, rounds } from './constellation.js';
import { tutorialTools } from './flight-director.js';
import { findings } from './teaching-desk.js';
import { priorities } from './room-insights.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';

// Keep unlike activities separate. A replay replaces that check as a practice
// priority. Historical observations stay available for the teaching team.
export function series(records) {
  const groups = new Map();
  for (const [room, r] of Object.entries(records).sort(([a], [b]) => a.localeCompare(b))) {
    const include = (week, name, hits, n) => {
      if (n < 3) return;
      const k = week + '/' + name;
      if (!groups.has(k)) groups.set(k, { week, name, points: [] });
      groups.get(k).points.push({ room, n, hits });
    };
    for (const [w, g, i, n, hits] of r.signals || []) include(w, rounds[allGames[g][0]][i], hits, n);
    for (const { week, level, votes, correct } of r.insights || [])
      include(week, ['Initial', 'Follow-up', 'Delayed'][level], correct, votes);
    for (const [w, n, before, after] of r.applications || []) {
      include(w, 'Paired first attempt', before, n);
      include(w, 'Paired transfer', after, n);
    }
  }
  return [...groups.values()].sort((a, b) => a.week - b.week);
}
export function trendPanel(records, plan) {
  const all = series(records);
  const entries = Object.entries(records).sort(([a], [b]) => a.localeCompare(b));
  const latest = new Map();
  for (const [, r] of entries) for (const x of findings(r)) latest.set(x.week + '/' + x.label, x);
  const rows = [...latest.values()];
  const targets = priorities(rows);
  const panel = disclose(
    'Semester trends and next tutorial',
    note(
      'Each strip follows the same week and task over sessions. Read left to right. Counts are responses with mixed support. Different groups can respond. These are observations, not measured gains.'
    )
  );
  if (!all.length) panel.append(note('Close activities with at least three responses to begin.'));
  for (const r of all) {
    const title = 'W' + r.week + ' · ' + r.name;
    const plot = group();
    for (const p of r.points.slice(-6)) {
      const metric = node('progress');
      metric.max = p.n;
      metric.value = p.hits;
      const stamp = new Date(+p.room).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' });
      const label = stamp + ' · ' + p.hits + ' / ' + p.n;
      metric.setAttribute('aria-label', title + ' · ' + label);
      plot.append(box(note(label), metric));
    }
    panel.append(disclose(title + ' · ' + r.points.length + ' checks', plot));
  }
  if (all.length)
    panel.append(
      action('trendExport', 'Save response history', () => {
        const body = [
          'ENGG1001 · Aggregate practice responses · groups may differ',
          ...all.flatMap((r) =>
            r.points.map((p) =>
              [
                'W' + r.week,
                topic(r.week),
                r.name,
                new Date(+p.room).toISOString(),
                p.hits + ' of ' + p.n,
              ].join(' · ')
            )
          ),
        ];
        downloadFile(new File([body.join('\n')], 'ENGG1001-trends.txt', { type: 'text/plain' }));
      })
    );
  if (targets.length) {
    panel.prepend(
      box(
        node('strong', 'Next tutorial · latest observation for each task'),
        note(targets.map((t) => 'W' + t.week + ' · ' + t.label).join(' / ')),
        tutorialTools(rows, 'termNext'),
        action('setFollowUp', 'Build a follow-up presentation for Week ' + targets[0].week, () =>
          plan(targets[0])
        )
      )
    );
  }
  return panel;
}
