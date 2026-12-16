import { paceAdvice } from './academy-teaching.js';
import { topic } from './study-bank.js';
import { action, box, node, note, group, disclose } from './study-tools.js';
import { requires } from './mission-control.js';
import { resultsFor, table, trialLines, tutorials } from './odyssey-live.js';
import { evidenceReport } from './teaching-kit.js';

// Ordering only. No new per-seat telemetry. Each pointer is to a released
// aggregate in the current lecturer's semester record.
function sources(r) {
  return {
    S: (r.surveys || []).map(([w, n, ...parts]) => [w, n, Math.min(...parts), 'Weakest diagnostic question']),
    I: (r.insights || []).map((i) => [
      i.week,
      i.votes,
      i.correct,
      ['Initial', 'Follow-up', 'Delayed'][i.level],
    ]),
    V: (r.lessons || []).map((i) => [i.week, i.votes, i.correct, 'Coding vote']),
    B: (r.branches || []).map(([w, , n, correct]) => [w, n, correct, 'Guided check']),
  };
}
export function chronology(record, previous = '') {
  const byType = sources(record),
    used = { S: 0, I: 0, V: 0, B: 0 };
  let result = '';
  for (const k of previous)
    if (byType[k]?.[used[k]]) {
      result += k;
      used[k]++;
    }
  for (const [k, list] of Object.entries(byType)) result += k.repeat(list.length - used[k]);
  return result;
}
export function timeline(record) {
  const lists = sources(record);
  return Array.from(chronology(record, record.sequence), (k) => lists[k].shift()).filter((r) => r[1] >= 3);
}
export function recommend([w, n, hits]) {
  const rate = hits / n;
  if (rate < 0.6)
    return (
      'Review W' +
      requires[w - 1] +
      ' · ' +
      topic(requires[w - 1]) +
      '. Trace one small example in pairs, then check independently.'
    );
  if (rate < 0.85)
    return 'Ask students to justify W' + w + ' with a second input. Run a fresh check before moving on.';
  return 'Try a boundary case from W' + w + ' on paper. Ask what changes and why.';
}
const line = ([w, n, hits, kind]) =>
  'W' + w + ' · ' + kind + ' · ' + hits + ' / ' + n + ' correct (' + Math.round((100 * hits) / n) + '%)';
export function director() {
  const panel = box(),
    chart = node('canvas', '', 'nd-plot-canvas rover-plot'),
    message = note(''),
    advice = node('strong'),
    list = node('div', '', 'rover-stack');
  chart.width = 700;
  chart.height = 192;
  chart.setAttribute('role', 'img');
  chart.setAttribute('aria-label', 'Recorded response rates in observed order. Counts are listed below.');
  const forecast = node('input'),
    simulation = note('');
  forecast.type = 'range';
  forecast.min = 0;
  forecast.max = 100;
  forecast.step = 5;
  forecast.value = 25;
  forecast.setAttribute('aria-label', 'Assumed percentage of misses corrected on retry');
  const simulate = disclose(
    'Simulate a retry',
    note(
      'Choose the share of misses corrected on a second attempt. Assumes no new mistakes and the same respondents. Use this illustration to plan a discussion.',
    ),
    forecast,
    simulation,
  );
  panel.id = 'classTwin';
  panel.append(
    node('strong', 'Lecture director · classroom digital twin'),
    advice,
    message,
    chart,
    note(
      'Each point is a different question or vote, in the order the lecturer received it. Different students may answer. Three replies minimum. Guided checks include help.',
    ),
    disclose('Show the counts', list),
    simulate,
  );
  let last = '';
  function update(s, series, week) {
    panel.hidden = !s.rows || s.hold || !document.getElementById('desk').open;
    if (panel.hidden) {
      last = '';
      chart.getContext('2d').clearRect(0, 0, 700, 192);
      list.replaceChildren();
      message.textContent = advice.textContent = simulation.textContent = '';
      return;
    }
    const rows = series.slice(-14),
      r = rows.at(-1);
    const [heading, text] = paceAdvice(
      s.campaignDesk?.radar ? week : r?.[0] || week,
      s.pace,
      s.campaignDesk?.radar,
      s.support?.signals,
      r ? { n: r[1], correct: r[2] } : null,
    );
    const key = JSON.stringify([rows, heading, text]);
    if (key === last) return;
    last = key;
    chart.hidden = simulate.hidden = !r;
    advice.textContent = heading;
    message.textContent = heading === 'Keep the current pace' && r ? recommend(r) : text;
    if (!r) return;
    list.replaceChildren(...rows.map((a) => note(line(a))));
    forecast.oninput = () => {
      const n = r[2] + Math.round(((r[1] - r[2]) * Number(forecast.value)) / 100);
      simulation.textContent =
        'If ' + forecast.value + '% of misses change, about ' + n + ' of ' + r[1] + ' would be correct.';
    };
    forecast.oninput();
    const c = chart.getContext('2d');
    c.fillStyle = '#132341';
    c.fillRect(0, 0, 700, 192);
    c.font = 'bold 14px monospace';
    for (const p of [0, 50, 100]) {
      c.fillStyle = '#d8e6ef';
      c.fillText(p + '%', 5, 153 - 1.16 * p);
      c.fillStyle = '#39506b';
      c.fillRect(52, 148 - 1.16 * p, 636, 1);
    }
    rows.forEach(([w, n, h], i) => {
      const a = h / n,
        b = 635 / rows.length,
        x = 54 + i * b + b / 2;
      c.fillStyle = a >= 0.85 ? '#5eebc4' : a < 0.6 ? '#ffb55b' : '#a0c9df';
      c.fillRect(x - 14, 148 - 116 * a, 28, Math.max(2, 116 * a));
      c.fillText(Math.round(a * 100) + '%', x - 14, 141 - 116 * a);
      c.fillText('W' + w, x - 14, 175);
    });
  }
  return { panel, update };
}
export function lecturerReport(data) {
  const sections = [
    'ENGG1001 · Semester review',
    'Ungraded practice. Groups may differ. The order is when the lecturer received the checks. Older records may be grouped by type.',
  ];
  for (const [id, r] of Object.entries(data.records).sort(([a], [b]) => a.localeCompare(b))) {
    const points = timeline(r),
      weeks = [...new Set([...(r.covered || []), ...points.map((p) => p[0])])];
    sections.push(
      '',
      'Room ending by ' + new Date(+id).toISOString() + ' · weeks ' + (weeks.join(', ') || 'unspecified'),
      ...points.map(line),
    );
    const byWeek = new Map();
    for (const p of points) if (p[3] !== 'Guided check') byWeek.set(p[0], p);
    if (!byWeek.size)
      sections.push(
        'Collect a short independent check next time. There are too few independent responses for advice.',
      );
    for (const p of byWeek.values()) sections.push('Next lecture · ' + recommend(p));
    for (const r2 of r.trials || [])
      sections.push('W' + r2[0] + ' explanation comparison · no causal conclusion', ...trialLines(r2));
  }
  for (const g of evidenceReport(data.records))
    sections.push(
      'W' +
        g.week +
        ' matched review · ' +
        g.n +
        ' pairs · ' +
        g.first +
        ' → ' +
        g.second +
        (g.later == null ? '' : ' → ' + g.later + ' delayed'),
    );
  for (const a of table(resultsFor(data)))
    sections.push(tutorials[a.id][1] + ' · ' + a.points + ' cup points across ' + a.weeks + ' weeks');
  return sections.join('\n');
}
export function cupPanel(results, download, open) {
  const rows = table(results),
    panel = disclose(
      'Travelling trophy · tutorial cup',
      note(
        'Friendly results. Use a consistent tutorial number. Each week adds the mean score across that group’s entries. Tied leaders share the trophy. Only closed rounds with three or more entries count. Imported results are editable and unverified.',
      ),
    );
  for (const r of rows)
    panel.append(
      node(
        'strong',
        (r.points === rows[0].points ? '🏆 ' : '') +
          tutorials[r.id][1] +
          ' · ' +
          r.points +
          ' points · ' +
          r.weeks +
          ' weeks',
      ),
    );
  if (!rows.length) panel.append(note('Launch Robot football in Classroom campaign to start the cup.'));
  panel.append(group(action('exportCup', 'Export cup results', download)), open);
  return panel;
}
