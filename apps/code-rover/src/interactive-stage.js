import { action, box, codeBlock, disclose, group, node, note } from './study-tools.js';
import { garages } from './festival.js';
import {
  checkMarket,
  exchange,
  lectureRounds,
  legalEntry,
  pipeline,
  stations,
  stationBrief,
  stationTable,
} from './interactive.js';
import {
  matrixScene,
  marketChart,
  factoryScene,
  matches,
  launchFilm,
  footballFilm,
} from './lecture-replays.js';
import { playbook, pitchHelp, activeTactic, rivals, football } from './football.js';

function timeline(values) {
  const row = (a) => a.map((n) => String(n).padStart(4)).join('');
  return codeBlock('t  ' + row(values.map((_, i) => i)) + '\nraw' + row(values));
}
function replay(kind, r) {
  switch (kind) {
    case 'matrixLive':
      return matrixScene(r.values, r.values[4], r.stage);
    case 'stockBots':
      return marketChart(r.values, 'Price history · ' + r.values.join(' → '));
    case 'factoryLine':
      return factoryScene(
        Array.from({ length: 6 }, (_, j) => r.values.slice(5 * j, 5 * j + 5)),
        r.text,
      );
    case 'pitchLeague':
      return matches(r);
    case 'earthLift':
      return launchFilm(r);
    case 'detectiveLab':
      return timeline(r.values.slice(0, 8));
  }
}
const scoring = {
  pitchLeague:
    'Crews earn 100 for a win, 50 for a draw and 0 for a loss. The personal check needs 50 against a reference opponent.',
  stockBots:
    'Each crew starts at 50 points and gains or loses 3 per credit of profit or loss, within 0–100. The personal check needs a profit on the practice series.',
};
const places = (rows) => rows.map(({ club, points }) => garages[club] + ' ' + points).join('  ·  ');
export function lectureBoard(e) {
  const { kind, stage, prompt: q, playback: r } = e;
  const card = box(
    node(
      'strong',
      (e.closed ? 'Results' : stage + 1 + ' / 3') + ' · ' + lectureRounds[kind][stage],
      'rover-title',
    ),
  );
  if (!e.closed) {
    card.append(node('strong', q.title), codeBlock(q.code));
    if (kind === 'matrixLive' && !r) card.append(matrixScene(q.demand, q.demand[4]));
    if (kind === 'detectiveLab') card.append(timeline(q.demand));
  }
  if (r) {
    card.append(node('strong', 'Replay · ' + lectureRounds[kind][r.stage]), note(e.reveal), replay(kind, r));
    if (e.board) card.append(node('strong', 'Match points · ' + places(e.board)));
  }
  if (e.closed) card.append(node('strong', e.ending));
  if (e.totals) {
    const table = e.totals.map((points, club) => ({ points, club })).sort((a, b) => b.points - a.points);
    card.append(
      box(
        node('strong', 'Semester crew championship'),
        node('div', places(table)),
        note('Best score for each game and week. The lecturer carries these results into the next class.'),
      ),
    );
  }
  return card;
}

export function collectLecture(kind, code) {
  const tail = {
    pitchLeague: playbook.run,
    stockBots: '\nsamples = [trade(b, r, h) for b in range(3) for r in (False, True) for h in (False, True)]',
    factoryLine: '\nsamples = [station(x) for x in range(6)]',
    detectiveLab: '\nsamples = [index, corrected]',
  };
  return code + (tail[kind] ?? '\nsamples = [answer]');
}
function trial(e, v, slot) {
  if (e.kind === 'stockBots') {
    const r = exchange([v], checkMarket);
    return marketChart(
      r.series,
      'Test market · final value ' +
        r.wealth[0] +
        ' from 30. Three or more net orders move the class price by one after each trade. The class has a different news sequence.',
    );
  }
  if (e.kind === 'pitchLeague') {
    const { frames, goals, points } = football(v, rivals[e.stage], 0, true);
    const film = frames
      .filter((_, i) => i % 4 === 0)
      .map((f) =>
        String.fromCharCode(
          ...[...f.bots.flat(), f.x, f.y].map((n) => 160 + Math.max(0, Math.min(100, Math.round(n)))),
        ),
      )
      .join('');
    return footballFilm(
      film,
      [slot, (slot + 1) % 4],
      'Training match · ' + goals.join(' – ') + ' · ' + points + ' / 100. The match-day kick-off can differ.',
    );
  }
  if (e.kind === 'factoryLine') {
    const tables = stations.map((_, j) => stationTable(j, e.stage));
    const diff = tables[slot].findIndex((n, i) => n !== v[i]);
    tables[slot] = v;
    return factoryScene(
      pipeline(tables),
      diff < 0
        ? 'Your station passed six tests. Other stations use test functions.'
        : 'Check your output for input ' + diff + '. The other stations use test functions.',
    );
  }
}
export function lectureEntry({ e, me, entry, area, output, run, stop, submit, contribute }) {
  const { kind, prompt: q } = e;
  const slot = (me.id - 1) % 4;
  entry.append(node('strong', garages[slot] + ' crew · ' + lectureRounds[kind][e.stage]));
  if (kind === 'matrixLive') {
    const w = q.demand[0],
      n = me.id - 1;
    entry.append(
      codeBlock('Your panel · a[' + Math.floor(n / w) + ', ' + (n % w) + '] = ' + (n % 10)),
      note('Count rows and columns from zero. Type the prediction into answer.'),
    );
  }
  if (kind === 'earthLift') {
    const s = me.cadet?.subsystem;
    if (s) entry.append(node('strong', 'Week ' + s.week + ' · ' + s.title), codeBlock(s.code));
  }
  if (kind === 'factoryLine')
    entry.append(
      node('strong', stations[slot] + ' · ' + stationBrief(slot, e.stage)),
      note('Implement station(x) for whole numbers 0–5.'),
    );
  if (kind === 'pitchLeague') entry.append(...pitchHelp.slice(1).map(note));
  if (kind === 'stockBots')
    entry.append(
      note(
        'Unfilled orders expire. Sell only when holding stock. Value = cash + stock × final price. The first tick has rising = False.',
      ),
    );
  const scoringNote =
    scoring[kind] || 'Crew points are the percentage of correct entries, rounded to the nearest whole point.';
  const ballots = ['factoryLine', 'stockBots', 'pitchLeague'].includes(kind);
  entry.append(
    disclose(
      'How the class plays',
      note(scoringNote),
      ...(ballots
        ? [
            note(
              'The most common value for each decision controls the crew. The smaller value wins ties. A practice replay uses example teams when turnout is low.',
            ),
          ]
        : []),
      note(
        'Only numbers leave your editor. Standings need three entries per crew in every stage. A unanimous result can reveal individual choices. This is ungraded practice.',
      ),
    ),
  );
  const cell = area('campaignPython', 'Your Python');
  cell.value = kind === 'pitchLeague' ? playbook.starter : q.starter;
  const feedback = node('div', '', 'rover-stack');
  let tested;
  submit.disabled = true;
  const test = action('runCampaign', 'Run my Python', async () => {
    const code = cell.value;
    test.disabled = submit.disabled = true;
    feedback.replaceChildren();
    const out = await run(collectLecture(kind, code), output);
    test.disabled = false;
    if (!out || code !== cell.value || !cell.isConnected) return;
    const v = out.samples;
    if (!legalEntry(kind, v) || (kind === 'pitchLeague' && !activeTactic(v))) {
      output.textContent =
        kind === 'pitchLeague'
          ? 'Use at least two different moves, from 0 to 4.'
          : kind === 'stockBots'
            ? 'Replace the starter order. Return −1, 0 or 1 in every situation.'
            : 'Replace the starter values with whole numbers in range. Check the variable names.';
      return;
    }
    const scene = trial(e, v, slot);
    if (scene) feedback.append(scene);
    output.textContent = 'Ready to send · ' + v.join(' / ');
    tested = { code, v };
    submit.disabled = false;
  });
  cell.addEventListener('input', () => {
    stop();
    tested = null;
    submit.disabled = true;
    feedback.replaceChildren();
  });
  submit.textContent = 'Send crew entry';
  submit.onclick = () => {
    if (tested?.code === cell.value) contribute({ values: tested.v });
  };
  entry.append(cell, group(test, action('haltLecture', 'Stop', stop)), feedback);
}
