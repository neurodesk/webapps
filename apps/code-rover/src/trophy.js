import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { combineFixtures, tutorials, validCup } from './odyssey-live.js';
import { node, box, action, group, note, disclose } from './study-tools.js';

export function trophyBook(data) {
  return combineFixtures(
    data.champs || {},
    Object.fromEntries(
      Object.entries(data.records).flatMap(([id, r]) =>
        r.championship?.length ? [[id, r.championship]] : []
      )
    )
  );
}
export function championship(rows) {
  const ledger = new Map();
  for (const [week, id, n, points] of Object.values(rows).flat()) {
    const team = ledger.get(id) || { id, stars: Array(14).fill(null) };
    team.stars[week - 1] = Math.max(team.stars[week - 1] ?? 0, Math.round((points * 10) / n) / 10);
    ledger.set(id, team);
  }
  const entries = [...ledger.values()];
  for (const team of entries) {
    team.points = Math.round(team.stars.reduce((a, b) => a + (b || 0), 0) * 10) / 10;
    team.wins = team.stars.flatMap((v, i) =>
      v !== null && entries.every((t) => t.stars[i] === null || t.stars[i] <= v) ? [i + 1] : []
    );
  }
  return entries.sort((a, b) => b.points - a.points || a.id - b.id);
}
export function tournamentPanel(data, active, importRows, feedback) {
  const book = trophyBook(data),
    rows = championship(book);
  const panel = disclose(
    'Semester Championship · 14 weeks',
    note(
      'Select Semester Championship in the classroom and use the same tutorial number each week. Each heat counts equally. Keep the best result per week. Week 14 is the grand final. Equal scores share trophies. Football has its own cup.'
    ),
    note('Friendly practice only. Files can be edited. Each heat needs at least three replies.')
  );
  const final = rows.some((r) => r.stars[13] !== null);
  for (const row of rows) {
    const lead = row.points === rows[0].points;
    panel.append(
      box(
        node(
          'strong',
          (lead ? (final ? '🏆 Leader after grand final · ' : 'Leader · ') : '') +
            tutorials[row.id][1] +
            ' · ' +
            row.points +
            ' points'
        ),
        note('Weekly trophies · ' + (row.wins.join(', ') || 'none yet')),
        note(row.stars.map((v, i) => 'W' + (i + 1) + ' ' + (v ?? '–')).join(' · '))
      )
    );
  }
  const file = node('input');
  file.type = 'file';
  file.accept = '.json';
  file.dataset.neurodeskInput = 'metadata';
  file.id = 'importChampionship';
  file.setAttribute('aria-label', 'Merge semester championship results');
  const format = 'ENGG1001-championship-1';
  file.onchange = async () => {
    const f = file.files[0];
    file.value = '';
    if (!f) return;
    try {
      if (f.size > 1000000) throw Error();
      const input = JSON.parse(await f.text());
      if (active() || input?.format !== format || !validCup(input.rooms)) throw Error();
      const merged = combineFixtures(book, input.rooms);
      if (
        new Blob([JSON.stringify({ ...data, champs: combineFixtures(data.champs || {}, input.rooms) })])
          .size > 999900
      )
        throw Error();
      if (
        window.confirm(
          'Merge results from ' +
            Object.keys(input.rooms).length +
            ' rooms? ' +
            championship(merged).length +
            ' tutorials will appear. Repeated imports count once.'
        )
      )
        importRows(input.rooms);
    } catch {
      feedback.textContent =
        'End the class and use a compatible championship file under 1 MB. Check for conflicting results.';
    }
  };
  panel.append(
    group(
      action('exportChampionship', 'Save tournament results', () =>
        downloadFile(
          new File([JSON.stringify({ format, rooms: book })], 'ENGG1001-championship.json', {
            type: 'application/json',
          })
        )
      ),
      file
    )
  );
  return panel;
}
