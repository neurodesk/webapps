import {stageExercise} from './crew-practice.js';
import {simKind} from './simulator.js';
import {simEntry} from './simulation-ui.js';
import {connectedGame} from './connected-games.js';
import {connectedEntry} from './connected-stage.js';
import {isWorld} from './world.js';
import {worldEntry} from './world-panel.js';
import {gameBoard,gameEntry} from './crew-stage.js';
import {isCrewGame} from './constellation.js';
import {cue} from './crew-audio.js';
import {gate,gateProgram,verified} from './telemetry.js';
import {editor} from './rescue-base.js';
import { action, box, disclose, group, node, note, codeBlock, status } from './study-tools.js';
import {
  practiceCase,
  allocation,
  driveLap,
  garages,
  stages,
  stageMinutes,lapCode,
  validVector,
  vehicle,
} from './festival.js';
import { raceFilm, celebrate } from './race-studio.js';
import { traceCard } from './study-bank.js';
import { tutorHints } from './paired-lab.js';
import { stationArt } from './station-art.js';

export function festivalBoard(e) {
  if(isCrewGame(e.kind))return gameBoard(e);
  const { kind, stage: i, prompt: q } = e;
  const card = box(
    node(
      'strong',
      i +
        1 +
        ' / ' +
        stages[kind].length +
        ' · ' +
        stages[kind][i] +
        ' · ' +
        (e.closed ? 'Results' : stageMinutes[kind][i] + ' min'),
    ),
  );
  const banner = node('div');
  banner.dataset.celebrate = '';
  card.append(banner);
  if(e.telemetry&&!e.closed){const task=gate(e.week,q.limits);card.append(node('strong','W'+e.week+' · '+task.title),note(task.goal));}
  if (e.reveal) card.append(node('strong', e.reveal));
  if (e.debuts) card.append(note(e.debuts + ' rovers succeeded for the first time in this activity.'));
  if (kind === 'mayday') {
    const drawing = stationArt(e.week, Math.min(14, e.charge * 4 + 2), e.route || 0, 'MAYDAY');
    card.append(
      drawing.canvas,
      note(
        'Reserve cells recovered · ' +
          e.charge +
          '/3' +
          (e.route ? ' · ' + (e.route === 1 ? 'Ridge' : 'Caves') : '') +
          (e.cargo ? ' · ' + (e.cargo === 1 ? 'Seeds' : 'Radio') : ''),
      ),
    );
  }
  if (e.closed) card.append(node('strong', e.ending, 'rover-title'));
  else {
    card.append(node('p', q.title));
    if (q.choices)
      card.append(
        ...q.choices.map((option, j) => node('strong', String.fromCharCode(65 + j) + ' · ' + option)),
        note('Most votes wins. A tie takes the first route.'),
      );
    if (q.limits)
      card.append(
        codeBlock('limits = ' + JSON.stringify(q.limits)),
        note(
          'Each crew’s highest score counts. Equal points share first place. New tactics are welcome each heat.',
        ),
      );
    if (q.demand) card.append(codeBlock('demand = ' + JSON.stringify(q.demand)));
    if (q.code)
      card.append(
        codeBlock(q.code),
        note(
          'Find ' +
            e.goal +
            ' distinct failing inputs as a class. Inputs are integers from 0 to 60. Each student can seal one test.',
        ),
      );
    if (q.input) card.append(codeBlock(q.input));
    if (q.lock) card.append(codeBlock('Key = ' + q.lock));
    if (kind === 'survival')
      card.append(
        note(
          'Each crew begins with two shields. The best design in a shift earns one shield at 85 points or loses one below that. A crew at zero can return by meeting the target. Highest total among surviving crews wins.',
        ),
      );
    if (kind === 'mayday' && !q.choices)
      card.append(
        note('Recover a cell if half the submitted answers succeed.' + (q.demand ? ' Aim for 85 points.' : '')),
      );
  }
  if (e.standings)
    card.append(
      box(
        node('strong', 'Completed heats'),
        ...e.standings.map((row) =>
          note(
            garages[row.club] +
              ' · ' +
              row.points +
              ' points' +
              (row.lives != null ? ' · ' + row.lives + ' shields' : ''),
          ),
        ),
      ),
    );
  if (e.replay?.length)
    card.append(node('strong', e.closed ? 'Final lap replay' : 'Previous heat replay'), raceFilm(e.replay));
  return card;
}
export function milestone(board, e, quiet, hold) {
  const banner = board.querySelector('[data-celebrate]');
  if (!banner) return;
  if (quiet || hold) {
    banner.replaceChildren();
    return;
  }
  const before = banner.dataset.count;
  banner.dataset.count = String(e.entries);
  // Only celebrate crossing the target while observing this stage.
  if (
    before != null &&
    Number(before) < e.goal &&
    e.entries >= e.goal &&
    e.goal >= 3 &&
    !e.closed &&
    e.kind !== 'faculty'
  )
    celebrate(banner, e.entries);
}
function number(id, label) {
  const input = node('input');
  input.id = id;
  input.type = 'number';
  input.placeholder = label;
  input.setAttribute('aria-label', label);
  return input;
}
export function catchUp(w, title = 'Need another example?', kind, stage) {
  const q = isCrewGame(kind) ? stageExercise(kind,stage,w) : practiceCase(kind, stage) ?? traceCard(w, 8),
    answer = number('catchUpPrediction', 'Output of the practice cell'),
    result = status('catchUpResult');
  if(isCrewGame(kind)) answer.type='text';
  const v = disclose(
    title,
    note('Private practice. Your answer stays here and has no effect on live points.'),
    codeBlock(q.code),
    answer,
    action('catchUpCheck', 'Check privately', () => {
      const input=answer.value.trim();
      const sameValue=isCrewGame(kind) && /^-?\d+\.0$/.test(q.answer) && /^-?\d+(\.0+)?$/.test(input) && Number(input)===Number(q.answer);
      result.textContent =
        input === q.answer || sameValue
          ? sameValue && input!==q.answer ? 'Correct value. Python prints '+q.answer+' because / returns a float.' : 'Correct. Return to the live task.'
          : q.why ?? q.steps.map((x) => x[1]).join(' ');
    }),
    result,
  );
  v.open = true;
  return v;
}
export function enterFestival({ e, me, entry, area, output, run, stop, submit, contribute, player }) {
  if(simKind(e.kind))return simEntry({e,entry,area,output,run,stop,submit,contribute});
  if(connectedGame(e.kind))return connectedEntry({e,me,entry,area,output,run,stop,submit,contribute,player});
  if(isWorld(e.kind))return worldEntry({e,me,entry,area,output,run,stop,submit,contribute,player});
  if(isCrewGame(e.kind))return gameEntry({e,me,entry,area,output,run,stop,submit,contribute});
  const { kind, prompt: q } = e;
  if (q.choices) {
    let choice = -1;
    const buttons = q.choices.map((label, i) =>
      action('selectRoute' + i, label, () => {
        choice = i;
        submit.disabled = false;
        buttons.forEach((el, j) => el.setAttribute('aria-pressed', String(j === choice)));
        output.textContent = 'Selected · ' + label;
      }),
    );
    entry.append(group(...buttons));
    submit.textContent = 'Cast vote';
    submit.disabled = true;
    submit.onclick = () => {
      if (choice >= 0) contribute({ pick: choice });
    };
    return;
  }
  if (q.starter) {
    const cell = area('campaignPython', 'My strategy');
    const race = kind === 'grandTour';
    const team = garages[(me.id - 1) % 4];
    const key = 'circuit-' + e.week;
    const exercise=race&&e.telemetry?gate(e.week,q.limits):null;
    const row=exercise?(player.data['lap-'+e.week]??={}):null;
    const saved = race ? row?.code ?? player.data[key]?.labCode : null;
    let reading;
    const sensor=exercise?editor('liveSensor','Telemetry repair', row.notes??exercise.starter,v=>{
      invalidate();
      row.notes=v;player.save();output.textContent='';
    }):null;
    if(exercise)entry.append(node('strong','Pit stop · '+exercise.title),note('Python checks the repair on two additional inputs before running this lap.'),codeBlock(exercise.setup),sensor,
     disclose('Stuck on the reading?',note(exercise.hint)),node('strong','Racing strategy'));
    cell.value = saved ?? q.starter;
    const preview = box(),
      coach = box();
    const prefix = q.limits
      ? 'limits = ' + JSON.stringify(q.limits) + '\n'
      : q.demand
      ? 'demand = ' + JSON.stringify(q.demand) + '\n'
      : '';
    let ready,
      attempts = 0;
    function invalidate() {
      ready = null;
      submit.disabled = true;
      preview.replaceChildren();
      coach.replaceChildren();
    }
    invalidate();
    cell.oninput = () => {
      invalidate();
      output.textContent = '';
      if (race) {
        if(row)row.code=cell.value;
        else (player.data[key] ??= {}).labCode = cell.value;
        player.save();
      }
    };
    const test = action('runHeat', 'Test Python', async () => {
      invalidate();
      test.disabled = true;
      const code = cell.value;
      const fix=sensor?.value;
      const result = await run(exercise?gateProgram(exercise,fix,lapCode(e.week,code)):prefix + (race?lapCode(e.week,code):code) + (q.runner || ''), output);
      test.disabled = false;
      if (sensor?.value!==fix|| cell.value !== code || !cell.isConnected) return;
      if (!result) {
        if (/Error|time limit/i.test(output.textContent))
          coach.append(tutorHints(e.week, ++attempts, output.textContent));
        return;
      }
      const values=exercise?result.samples.slice(1):result.samples;
      if(exercise){
       reading=result.samples[0];
       if(!verified(exercise,reading)){output.textContent='Check your sensor before entering. '+exercise.hint;return}
       row.solved=true;player.save();cue();
      }
      if (race) {
        const lap = driveLap(q.limits, values);
        if (!lap) {
          output.textContent = 'Expected a gear followed by ten speeds of 1–6.';
          return;
        }
        preview.append(raceFilm([{ club: (me.id - 1) % 4, ...lap }]));
        output.textContent =
          vehicle[lap.gear] +
          ' · ' +
          lap.sectors +
          '/10 · ' +
          lap.score +
          ' points · ' +
          lap.power +
          ' charge left. ' +
          (lap.sectors < 10 ? 'Try a lower speed on one of the bends.' : 'Ready to race.');
      } else if (q.demand) {
        const design = allocation(q.demand, values);
        if (!design) {
          output.textContent = 'Return three whole numbers with a total of 24 or less.';
          return;
        }
        output.textContent =
          'Score ' +
          design.score +
          ' · used ' +
          design.delivered.join(', ') +
          '. ' +
          (design.score < 85 ? 'Which system has the smallest fraction?' : 'Ready to deploy.');
      } else if (!validVector(values, q.count, 1000000, -1000000)) {
        output.textContent = 'Return a whole number for every case.';
        return;
      } else output.textContent = 'Results · ' + values.join(', ');
      ready = values;
      submit.disabled = false;
    });
    if (e.standings) entry.append(node('strong', 'You drive for ' + team));
    entry.append(
      note(
        'Edit and test locally. Only numbers are submitted.' +
          (race
            ? ' Your crew’s best lap may be replayed. In a small crew, others may recognise your entry.'
            : ''),
      ),
      cell,
      group(test, action('stopHeat', 'Stop', stop)),
      preview,
      coach,
    );
    submit.textContent = 'Seal my entry';
    submit.onclick = () => {
      if (ready) contribute({ values: ready,...(exercise?{reading}:{}) });
    };
    return;
  }
  const faculty = kind === 'faculty';
  const input = number(
    'festivalInput',
    faculty ? 'Input x (0–60)' : kind === 'cipher' ? 'Team key' : 'Predicted reading',
  );
  const expected = number('festivalOutput', 'Correct return value');
  let update;
  if (kind === 'cipher') {
    const clues = node('strong'),
      backup = action('backupClue', 'Recover missing clues', () => contribute({ move: 'backup' }));
    entry.append(clues, backup);
    update = (_, cadet) => {
      const p = cadet?.pieces;
      if (!p) return;
      const text =
        'Team ' +
        p.team +
        ' · ' +
        p.mine.map((v, i) => 'ABC'[i] + ' = ' + (v ?? '?')).join(' · ') +
        ' · previous key ' +
        p.previous;
      if (clues.textContent !== text) {
        clues.textContent = text;
        output.textContent = '';
      }
      backup.hidden = !p.mine.includes(null);
    };
  }
  entry.append(input);
  if (faculty) {
    const check = action('tryFaculty', 'Run lecturer code locally', async () => {
      if (
        !input.value ||
        !Number.isInteger(input.valueAsNumber) ||
        input.valueAsNumber < 0 ||
        input.valueAsNumber > 60
      ) {
        output.textContent = 'Choose a whole number from 0 to 60.';
        return;
      }
      await run(q.code + '\nprint(lecturer(' + input.valueAsNumber + '))', output);
    });
    entry.append(check, expected);
  }
  submit.textContent = faculty ? 'Seal my counterexample' : 'Submit my answer';
  submit.onclick = () => {
    const x = input.valueAsNumber,
      y = expected.valueAsNumber;
    if (
      !Number.isSafeInteger(x) ||
      Math.abs(x) > 1e6 ||
      (kind === 'cipher' && (x < 0 || x > 99999)) ||
      (faculty && (x < 0 || x > 60 || !Number.isInteger(y) || y < 0 || y > 100))
    ) {
      output.textContent = 'Check the whole numbers in each field.';
      return;
    }
    contribute(faculty ? { x, y } : { x });
  };
  return update;
}
