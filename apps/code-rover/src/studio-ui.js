import { action, box, codeBlock, field, group, node, note, status } from './study-tools.js';
import { dispatch } from './voyage-data.js';
import { phaseName, zones } from './live-rescue.js';
import { lanes, reasoning, specimen, matches } from './rescue-cases.js';
import { results } from './rescue-school.js';
import { stationArt } from './station-art.js';
import { raceEntry, circuitBoard, courseDesk } from './circuit-ui.js';
const title = (s) => node('strong', s, 'rover-title');
export function studioBoard(e) {
  if (e.kind === 'grandprix') return circuitBoard(e);
  const chapter = dispatch(e.week, e.prior);
  const story = box(
    title(phaseName(e)),
    stationArt(
      e.week,
      e.closed ? e.week : Math.max(0, e.week - 1),
      e.route,
      ['SIGNAL LOST', 'ON SITE', 'FINAL CHECK'][e.stage],
    ).canvas,
  );
  if (!e.stage)
    story.append(
      node('strong', chapter.title + ' · ' + chapter.speaker),
      note(chapter.echo),
      node('p', chapter.question),
      ...chapter.choices.map((v, i) => note((i ? 'B' : 'A') + ' · ' + v)),
      note('The vote sets the mission. A tie or no votes follows A.'),
    );
  else
    story.append(
      node('strong', 'Class decision · ' + chapter.choices[e.route - 1]),
      note('First answer · ' + e.firstAnswer),
    );
  if (e.stage === 1) {
    const task = specimen(e.week, e.caseId, 1, e.route);
    story.append(
      title(task.site),
      node('p', task.goal),
      codeBlock('Input example · ' + JSON.stringify(task.inputs[0])),
      note('Choose your level privately. Everyone returns for the same paper problem.'),
    );
  } else {
    story.append(
      node('strong', e.stage ? 'Work on paper before answering.' : 'Predict one reading before you code.'),
      node('p', e.question.prompt),
      codeBlock('x = ' + e.question.input),
    );
  }
  if (e.closed)
    story.append(
      title(e.outcome === 2 ? 'Station secured' : 'Support convoy dispatched'),
      node('strong', 'Paper answer · ' + e.lastAnswer),
      note(reasoning[e.week - 1][0]),
      note(chapter.reward),
    );
  return story;
}
export function recordRescue(e, c, expires, player, awards) {
  if (!c?.contributed) return;
  const row = (player.data['sortie-' + e.week] ??= {});
  const log = [
    expires,
    e.id,
    e.caseId || 0,
    e.route || 0,
    c.initial || 0,
    c.work || 0,
    c.final || 0,
    c.lane || 0,
    e.outcome || 0,
  ];
  if (row.log?.[0] > expires || (row.log?.[0] === expires && row.log[1] > e.id)) return;
  if (row.log?.join() === log.join()) return;
  row.log = log;
  if (c.final === 2) row.practised = true;
  if (c.work === 2 && c.lane > 0) row.stretched = true;
  if (c.work === 2 && !row.solved) {
    row.solved = true;
    awards();
  }
  player.save();
}
export function studioEntry(options) {
  const { e, me, entry, area, output, run, stop, submit, contribute, transmit, workspace, player } = options;
  if (e.kind === 'grandprix') return raceEntry(options);
  if (e.stage !== 1) {
    const n = node('input');
    n.type = 'number';
    n.id = 'fieldAnswer';
    n.setAttribute('aria-label', 'Whole number answer');
    let route = 0;
    if (!e.stage)
      entry.append(
        field(
          'rescueVote',
          'Choose our route',
          [[0, 'Choose…'], ...dispatch(e.week, e.prior).choices.map((v, i) => [i + 1, v])],
          0,
          (v) => {
            route = +v;
          },
        ),
      );
    entry.append(node('strong', 'Your answer'), n);
    submit.textContent = e.stage ? 'Submit paper prediction' : 'Vote and predict';
    submit.onclick = () => {
      if (n.value === '' || !Number.isInteger(+n.value) || Math.abs(+n.value) > 1e6 || (!e.stage && !route)) {
        output.textContent = 'Choose a route if shown and enter a whole number.';
        return;
      }
      contribute({ answer: +n.value, route, part: e.stage });
    };
    return;
  }
  let lane =
    me.cadet?.initial === 1 ? 0 : me.cadet?.initial === 2 && player.data['drill-' + e.week]?.stretched ? 2 : 1;
  const cell = area('campaignPython', 'Rescue program'),
    taskPanel = box();
  const { drafts } = options;
  let task, values;
  const reset = () => {
    values = undefined;
    submit.disabled = true;
    output.textContent = '';
  };
  const configure = (v) => {
    if (task) drafts.set(lane, cell.value);
    lane = +v;
    task = specimen(e.week, e.caseId, lane, e.route);
    taskPanel.replaceChildren(
      node('strong', task.goal),
      codeBlock('x values · ' + JSON.stringify(task.inputs)),
      ...(lane === 0
        ? [
            note(task.guide),
            note('Walkthrough · ' + JSON.stringify(task.inputs[0]) + ' gives ' + task.answer[0]),
          ]
        : []),
    );
    cell.value = drafts.get(lane) ?? task.starter;
    cell.dispatchEvent(new Event('input'));
    reset();
  };
  cell.addEventListener('input', reset);
  const select = field(
    'myLane',
    'My route · switch without losing edits in this step',
    lanes.map((s, i) => [i, s]),
    lane,
    configure,
  );
  const test = action('runRescue', 'Run on readings', async () => {
    reset();
    const before = cell.value,
      job = task;
    const r = await run(before + job.runner, output);
    if (!r || cell.value !== before || job !== task || !cell.isConnected) return;
    output.textContent = results(task, r.samples);
    if (matches(r.samples, task)) {
      values = r.samples;
      submit.disabled = false;
    }
  });
  submit.textContent = 'Contribute readings';
  submit.onclick = () => {
    if (values) contribute({ lane, values, part: 1 });
  };
  entry.append(
    select,
    taskPanel,
    cell,
    group(
      test,
      action('stopRescue', 'Stop Python', stop),
      action('classHelpCase', 'I need another example', () => {
        if (
          confirm(
            'Record this coding step as needing practice and move on to the paper question? Your draft stays in this tab.',
          )
        )
          contribute({ lane, values: [], part: 1 });
      }),
    ),
    note(
      'Shares numeric results and a practice level with the room service. Lecturers see group outcomes only.',
    ),
  );
  configure(lane);
  const info = status('myZone');
  let zone = -1;
  const choice = field(
    'roomZone',
    'Optional · where can a tutor find you?',
    [[-1, 'Choose a zone…'], ...zones.map((name, i) => [i, name])],
    -1,
    (v) => (zone = +v),
  );
  let active = false;
  const ask = action('callTutor', 'Request a visit', () => {
    if (!active && zone < 0) {
      info.textContent = 'Choose a zone first.';
      return;
    }
    transmit('raiseAid', { zone: active ? -1 : zone });
  });
  workspace.append(
    box(
      note('Only the lecturer and tutors see this zone and your rover name during this coding step.'),
      choice,
      ask,
      info,
    ),
  );
  return (latest, c) => {
    active = c?.zone != null;
    choice.hidden = active;
    ask.textContent = active ? 'Cancel visit' : 'Request a visit';
    const label = active
      ? zones[c.zone] + (c.assigned ? ' · Tutor ' + c.assigned + ' coming' : ' · Waiting for a tutor')
      : '';
    if (info.textContent !== label) info.textContent = label;
  };
}
export function privateStudio(e, priv, desk, send) {
  if (priv.tracks) desk.append(courseDesk(e, priv.tracks, send));
  if (!priv.stages) return;
  const board = box(title('Intervention guide · completed stages'));
  priv.stages.forEach((r, i) => {
    const key = ['First prediction', 'Coding', 'Paper'][i];
    if (!r) {
      board.append(note(key + ' · withheld below three responses'));
      return;
    }
    const [hits, n] = r;
    const advice =
      hits / n < 0.7
        ? [
            'Model one case · ' + reasoning[e.week - 1][3],
            'Pause and pair up · ' + reasoning[e.week - 1][2],
            'Repeat the idea on paper · ' + reasoning[e.week - 1][0],
          ][i]
        : 'Invite a student to demonstrate an alternative.';
    board.append(node('strong', key + ' · ' + hits + ' / ' + n), note(advice));
  });
  board.append(
    note(
      'Below 70% prompts a review. Coding counts students who submit or explicitly ask for another example. Groups can differ by stage. No individual pathways are shown.',
    ),
  );
  desk.append(board);
}
export function tutorMap(parent, s, send) {
  const incoming = s.support?.queue || [];
  const grid = node('div', '', 'rover-grid');
  grid.id = 'tutorZones';
  const list = zones.map(() => []);
  for (const r of incoming) if (r.zone != null) list[r.zone].push(r);
  if (!list.some((a) => a.length)) {
    parent.append(note('Tutor map · no visits pending'));
    return;
  }
  let tutor = Number(parent.dataset.tutor) || 1;
  const selector = field(
    'dispatchTutor',
    'Dispatch to',
    Array.from({ length: 8 }, (_, i) => [
      i + 1,
      'Tutor ' + (i + 1) + (s.staff?.[i] === 'online' ? ' · connected' : ''),
    ]),
    tutor,
    (v) => {
      parent.dataset.tutor = v;
      tutor = +v;
    },
  );
  for (const [zone, rows] of list.entries()) {
    const card = box(node('strong', zones[zone] + ' · ' + rows.length));
    for (const { id, name, assigned } of rows) {
      const assign = (to) => send({ type: 'routeAid', id, tutor: to, stage: 1, step: s.campaign.id });
      card.append(
        note(name + (assigned ? ' · Tutor ' + assigned : ' · Waiting')),
        group(
          action('visit' + id, assigned ? 'Reassign' : 'Assign', () => assign(tutor)),
          action('doneVisit' + id, 'Resolve', () => assign(0)),
        ),
      );
    }
    grid.append(card);
  }
  parent.append(title('Tutor map · private'), selector, grid);
}
