import { action, box, group, node, note, codeBlock, printSheet, disclose } from './study-tools.js';
import { traceCard, writing, topic } from './study-bank.js';

export function freshVariant(data, w, seed) {
  const prior = (data['lens-' + w]?.follow || []).map((r) => r[1]);
  const codes = new Set(prior.map((v) => traceCard(w, v).code));
  for (let i = 0; i < 20; i++) {
    const v = 1 + ((seed + i) % 20);
    if (!prior.includes(v) && !codes.has(traceCard(w, v).code)) return v;
  }
  return 1 + (seed % 20);
}
export function repeatedMisses(data) {
  return Array.from({ length: 14 }, (_, i) => {
    const log = data['lens-' + (i + 1)]?.follow || [];
    return {
      week: i + 1,
      both: log.filter((r) => r[2] < 0 && r[3] < 0).length,
      late: log.filter((r) => r[2] > 0 && r[3] < 0).length,
      recovered: log.filter((r) => r[2] < 0 && r[3] > 0).length,
    };
  })
    .filter((r) => r.both || r.late || r.recovered)
    .sort((a, b) => b.both - a.both || b.late - a.late);
}
export function recallClinic(player, open) {
  const panel = disclose('Patterns across both practice windows');
  function update() {
    const rows = repeatedMisses(player.data);
    panel.replaceChildren(
      panel.firstChild,
      note(
        'First answers on the same topic, with a different trace at each check. Missing checks are excluded. A repeated miss is a reason to practise, not a diagnosis.',
      ),
    );
    if (!rows.length) panel.append(note('No paired checks with a missed answer yet.'));
    for (const row of rows)
      panel.append(
        box(
          node('strong', topic(row.week)),
          note(
            'Missed twice · ' +
              row.both +
              ' / missed only at 28 days · ' +
              row.late +
              ' / correct after a miss · ' +
              row.recovered,
          ),
          action('refocus' + row.week, 'Practise Week ' + row.week, () => open('practice', row.week)),
        ),
      );
  }
  update();
  return { panel, update };
}
export function markBreakdown(items, question) {
  return items
    .map((item) => {
      const { task } = question(item);
      const attempted = !!item.written && ['correct', 'incorrect'].includes(item.paper);
      const missed = [];
      if (item.paper !== 'correct') missed.push('Predict the output before running the cell.');
      task.marks.forEach((mark, j) => {
        if (!(item.mark & (4 >> j))) missed.push(mark);
      });
      return { week: item.w, v: item.v, attempted, missed, points: 4 - missed.length };
    })
    .sort((a, b) => Number(b.attempted) - Number(a.attempted) || a.points - b.points || a.week - b.week);
}
export function revisionSet(items, question, open) {
  const rows = markBreakdown(items, question).filter((r) => r.attempted);
  const panel = box(node('strong', 'Partial credit · marked topics'));
  const retry = rows.filter((r) => r.points < 4);
  for (const r of rows)
    panel.append(
      node(
        'p',
        'Week ' + r.week + ' · ' + r.points + '/4 · ' + (r.missed.join(' ') || 'All four criteria met.'),
      ),
    );
  if (!retry.length) return panel;
  const pick = retry.slice(0, 3);
  const print = (guide) => {
    const sheet = node('article');
    sheet.append(node('strong', 'ENGG1001 · ' + (guide ? 'Marking guide' : 'Fresh revision paper')));
    for (const r of pick) {
      let v = 1 + (r.v % 20);
      for (let n = 0; n < 19 && traceCard(r.week, v).code === traceCard(r.week, r.v).code; n++)
        v = 1 + (v % 20);
      const a = traceCard(r.week, v),
        b = writing(r.week, v);
      sheet.append(
        node('h3', 'Week ' + r.week + ' · ' + topic(r.week) + ' · 4 marks'),
        codeBlock(a.code),
        node('p', guide ? 'One mark · ' + a.answer : 'Predict the output.'),
        node('p', b.prompt),
      );
      if (guide) sheet.append(codeBlock(b.code), ...b.marks.map((m) => node('p', 'One mark · ' + m)));
      else sheet.append(node('pre', '\n\n\n\n\n'));
    }
    if (!printSheet(sheet)) notice.textContent = 'Allow a new tab to print the sheet.';
  };
  const notice = note('');
  panel.append(
    note('Start with the lowest scores. The fresh paper covers up to three topics.'),
    group(
      action('targetPaper', 'Print fresh questions', () => print(false)),
      action('targetGuide', 'Print marking guide', () => print(true)),
      action('firstWeakness', 'Work on Week ' + pick[0].week, () => open('practice', pick[0].week)),
    ),
    notice,
  );
  return panel;
}
