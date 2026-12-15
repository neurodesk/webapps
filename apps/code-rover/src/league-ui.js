import {challenge} from './class-challenges.js';
import {challengeBoard,enterChallenge} from './challenge-ui.js';
import { box, node, note, group, field, action, codeBlock, disclose } from './study-tools.js';
import { competition, clubNames, rankings, operate, conditions, jobFor, infected } from './league.js';
import { lensPanel } from './lenses.js';
import { animation } from './voyage-art.js';
import { dueForLater, saveCheck, scoreText } from './follow-up.js';

export function seasonBoard(table) {
  const leaders = rankings(table);
  const root = box(
    node('strong', 'Semester championship', 'rover-title'),
    note('Best score per week plus the final. Joint winners share a trophy.'),
  );
  const top = leaders[0].points;
  for (const { name, points, wins } of leaders) {
    const level = node('meter');
    level.max = Math.max(top, 1);
    level.value = points;
    level.setAttribute('aria-label', name + ' total');
    root.append(
      group(
        node('strong', (points && points === top ? '🏆 ' : '') + name),
        level,
        note(points + ' pts · ' + wins + ' trophies'),
      ),
    );
  }
  const rounds = table.flatMap((row, i) =>
    row.some(Boolean)
      ? [
          note(
            (i === 14 ? 'Final' : 'W' + (i + 1)) +
              ' · ' +
              clubNames.map((name, k) => name + ' ' + row[k]).join(' / '),
          ),
        ]
      : [],
  );
  if (rounds.length) root.append(disclose('Weekly results', ...rounds));
  return root;
}
export function trendBoard([week, n, first, second, last]) {
  const root = box(
    node('strong', 'Week ' + week + ' · ' + n + (last === -1 ? ' matched attempts' : ' matched follow-ups')),
  );
  [first, second, last].forEach((value, i) => {
    if (value < 0) return;
    const label = ['First prediction', 'After explanation', 'After 7+ days'][i],
      bar = node('meter');
    bar.max = n;
    bar.value = value;
    bar.setAttribute('aria-label', label);
    root.append(group(note(label), bar, node('strong', Math.round((100 * value) / n) + '% · ' + value + '/' + n)));
  });
  root.append(
    note(
      'First responses on equivalent tasks. Follow-ups use voluntary results from this browser. Changes do not establish a teaching effect.',
    ),
  );
  return root;
}
function conditionsText(e) {
  const { sun, load, price, budget } = conditions(e);
  return (
    'Allocate ' +
    budget +
    ' units between panels, ore and water. Each panel produces ' +
    sun +
    ' kWh. Demand is ' +
    load +
    ' kWh and ' +
    load +
    ' water. Each surplus kWh processes one ore for ' +
    price +
    ' credits. Earn 2 per water supplied and lose 2 per missing kWh. Spare power and water carry over.'
  );
}
function map(e) {
  const danger = infected(e.mask);
  return animation(
    danger.length
      ? 'Repair sectors ' +
          danger.map((i) => i + 1).join(', ') +
          '. Each sector needs ' +
          e.repairsPerSector +
          (e.repairsPerSector === 1 ? ' fix.' : ' fixes.') +
          ' Each remaining bug spreads one sector clockwise after a shift.'
      : 'All sectors secure! Keep testing the patches for your club.',
    ({ rect, line, text, circle }, t) => {
      text('SETTLEMENT', 25, 40, 2, 21);
      text('B U G   W A T C H', 25, 70, 3);
      text(danger.length + ' / 12', 25, 134, danger.length ? 4 : 5, 42);
      text('sectors at risk', 25, 165, 2);
      for (let i = 0; i < 12; i++) {
        const a = (i * Math.PI) / 6 - Math.PI / 2,
          x = 444 + 170 * Math.cos(a),
          y = 117 + 88 * Math.sin(a);
        const hot = danger.includes(i);
        line(444, 117, x, y, 1, 3);
        if (hot) circle(x, y, 21 + Math.sin(t * 18) * 3, 1);
        rect(x - 16, y - 15, 32, 30, hot ? 6 : 5);
        text(String(i + 1).padStart(2, '0'), x - 10, y + 6, 0, 17);
      }
      circle(444, 117, 28, 3);
      text('HUB', 429, 122, 0, 16);
    },
    3,
  ).panel;
}
export function leagueBoard(e) {
  if(challenge(e.kind))return challengeBoard(e);
  if (e.kind === 'clinic') return box(node('strong', e.example), lensPanel(e.lens).root);
  if (!competition(e.kind)) {
    const q = e.question;
    const r = box(
      node(
        'strong',
        e.kind === 'later'
          ? 'Recall after a week'
          : e.closed
          ? 'Check your work'
          : e.stage === 1
          ? 'Walk through the reasoning'
          : e.stage
          ? 'Apply it to a fresh problem'
          : 'Predict without Run',
      ),
      codeBlock(q.code),
      note('What is printed? Trace the variables, then write this on paper or in your private draft.'),
      node('p', q.prompt),
    );
    if (q.answer !== undefined)
      r.append(
        node('strong', 'Output · ' + q.answer),
        note(q.why),
        codeBlock(q.guide),
        ...q.marks.map((t) => note('□ ' + t)),
        note('Practice only. Use the guide to check your logic and syntax separately.'),
      );
    return r;
  }
  const root = box(node('strong', e.closed ? 'Event results' : 'Shift ' + (e.stage + 1) + ' of 3'));
  if (e.kind === 'industry') {
    root.append(
      note(conditionsText(e)),
      note(
        'Each club takes the average outcome, rounded down. Earn 3 points per new credit, up to 100 each shift.',
      ),
    );
    e.bases.forEach(([p, t, v], i) =>
      root.append(node('strong', clubNames[i] + ' · ' + p + ' kWh · ' + t + ' water · ' + v + ' credits')),
    );
  } else {
    if (e.kind === 'outbreak') root.append(map(e));
    const q = jobFor(e);
    root.append(
      note(
        'Aim for ' +
          e.clubTarget +
          ' different solvers per club this shift. Points scale up to ' +
          (e.kind === 'outbreak'
            ? '80. Every contributing club earns 20 more if the class contains all bugs.'
            : '100.') +
          ' The target is one quarter of the class at launch, rounded up.',
      ),
      node('strong', q.goal),
      codeBlock(q.prefix),
    );
  }
  e.shifts.forEach((row, k) =>
    root.append(note('Shift ' + (k + 1) + ' · ' + row.map((v, i) => clubNames[i] + ' +' + v).join(' / '))),
  );
  if (e.closed)
    root.append(node('strong', 'Event · ' + e.points.map((v, i) => clubNames[i] + ' ' + v).join(' / ')));
  if (e.closed || e.season.some((row) => row.some(Boolean))) root.append(seasonBoard(e.season));
  return root;
}
export function recordLeague(player, e, c) {
  if (!player || !c) return;
  if (c.club != null) {
    const data = (player.data['trail-1'] ??= {});
    if (data.club !== c.club) {
      data.club = c.club;
      player.save();
    }
  }
  if (c.first) saveCheck(player, e.week, 0, c.first === 2);
  if (c.second) saveCheck(player, e.week, 1, c.second === 2);
  if (e.kind === 'later') {
    const record = (player.data['trail-' + e.week] ??= {});
    // Someone who saw a follow-up early or watched a reveal without an
    // attempt can still practise, but cannot volunteer a matched comparison.
    if (!record.previewed && !record.recall?.[4] && (!dueForLater(record.recall) || (e.closed && !c.later))) {
      record.previewed = true;
      player.save();
    }
    if (c.later) saveCheck(player, e.week, 2, c.later === 2);
  }
}
export function playLeague({ e, me, entry, area, output, run, stop, submit, contribute, player }) {
  if(challenge(e.kind))return enterChallenge({e,me,entry,area,output,run,stop,submit,contribute});
  if (e.kind === 'clinic' || (e.stage === 1 && e.kind === 'blackout')) {
    submit.hidden = true;
    return;
  }
  const record = player.data['trail-' + e.week];
  if (!competition(e.kind)) {
    const guess = node('input'),
      draft = area('campaignPython', 'My private written solution');
    guess.id = 'blindAnswer';
    guess.maxLength = 100;
    guess.setAttribute('aria-label', 'Predicted output');
    guess.autocomplete = 'off';
    const consent = node('input');
    consent.type = 'checkbox';
    consent.id = 'matchLater';
    entry.append(
      note(
        'Python is paused in this classroom tab. Only your predicted output is submitted. Your written solution stays here.',
      ),
      draft,
      guess,
    );
    const r = record?.recall;
    if (e.kind === 'later') {
      if (dueForLater(r) && !record.previewed) {
        const label = node('label');
        label.append(
          consent,
          node(
            'span',
            ' Include my two earlier correct or missed results for this topic in a matched comparison. Results from at least three volunteers are shown to the lecturer.',
          ),
        );
        entry.append(label);
      } else entry.append(note('No eligible pair on this device. You can still practise.'));
    }
    submit.textContent = 'Lock prediction';
    submit.onclick = () =>
      guess.value.trim()
        ? contribute({
            answer: guess.value.trim(),
            ...(consent.checked ? { consent: true, pair: r.slice(1, 3) } : {}),
          })
        : (output.textContent = 'Enter the expected output first.');
    return;
  }
  let club = me.cadet?.club ?? player.data['trail-1']?.club ?? (me.id - 1) % 4,
    saved;
  const invalidate = () => {
    saved = null;
    submit.disabled = true;
  };
  const clubs = field(
    'myClub',
    'My club',
    clubNames.map((v, i) => [i, v]),
    club,
    (v) => {
      club = +v;
      invalidate();
    },
  );
  clubs.querySelector('select').disabled = me.cadet?.club != null;
  const draft = area('campaignPython', 'My Python solution');
  const industry = e.kind === 'industry',
    q = jobFor(e),
    b = conditions(e);
  draft.value = industry
    ? 'budget = ' +
      b.budget +
      '\nsun = ' +
      b.sun +
      '\nload = ' +
      b.load +
      '\nprice = ' +
      b.price +
      '\n# Plan your allocation\npanels = 3\nore = 2\nwater = budget - panels - ore\nsamples = [panels, ore, water]'
    : q.prefix + q.starter;
  draft.oninput = invalidate;
  const check = action('testLeague', industry ? 'Simulate shift' : 'Test my fix', async () => {
    invalidate();
    const code = draft.value,
      choice = club;
    const result = await run(code, output);
    if (!result || draft.value !== code || choice !== club) return;
    const values = result.samples;
    const ok = industry ? operate(e, e.bases[club], values) : q.accepts(values);
    if (!ok) {
      output.textContent = industry
        ? 'Set samples to three nonnegative integers adding up to your budget.'
        : 'Check samples against all six readings, including the zero. ' + q.goal;
      return;
    }
    output.textContent = industry
      ? 'Your outcome · ' + ok[0] + ' kWh · ' + ok[1] + ' water · ' + ok[2] + ' credits.'
      : 'Ready · ' + values.join(', ');
    saved = values;
    submit.disabled = false;
  });
  entry.append(
    clubs,
    note('Your first submission fixes your club for this room. Submit only the numbers in samples.'),
    draft,
    group(check, action('stopLeague', 'Stop', stop)),
  );
  invalidate();
  submit.textContent = 'Contribute to club';
  submit.onclick = () => saved && contribute({ club, values: saved });
}
export function receipt(c) {
  return [
    ['First', c?.first],
    ['Second', c?.second],
    ['Follow-up', c?.later],
  ]
    .filter(([, v]) => v)
    .map(([name, v]) => name + ' · ' + scoreText(v))
    .join(' / ');
}
export const reactions = ['Go over it', 'Ready to practise', 'Ready for more'];
