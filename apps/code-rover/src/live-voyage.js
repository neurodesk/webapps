import {library} from './lecture.js';
import {
  $,
  node,
  action,
  group,
  note,
  codeBlock,
  field,
  status,
  box,
  disclose,
  printSheet,
  paperBody,
} from './study-tools.js';
import { traceCard, topic } from './study-bank.js';
import {
  operations,
  titleFor,
  diagnostic,
  dispatch,
  storyRoute,
  stationCard,
  checkLevel,
  component,
  systems,
  showdown,
  evaluatePolicy,
  same,
} from './voyage-data.js';
import { raceReplay, panorama } from './voyage-art.js';
import { pilot } from './recap.js';

const check = (e) => e && Object.hasOwn(checkLevel, e.kind);
const objective = (e) => (check(e) ? diagnostic(e.week, checkLevel[e.kind]) : null);
const lights = (e) => e.lights.reduce((n, x, i) => n | (x ? 1 << i : 0), 0);
const marked = (mask, i) => !!(mask & (1 << i));
export function screenEvent(e) {
  const { kind, id, week, route, n, closed } = e;
  const publicEvent = { kind, id, week, route, n, closed };
  if (kind === 'assembly') Object.assign(publicEvent, { complete: e.complete, fitted: e.fitted });
  if (kind === 'return') publicEvent.lights = e.lights;
  if (kind === 'puzzle') Object.assign(publicEvent, { title: e.title, options: e.options });
  if (!closed) return publicEvent;
  if (n >= 3 && e.counts) publicEvent.counts = e.counts;
  if (kind === 'duel')
    Object.assign(publicEvent, {
      waves: e.waves,
      leaders: e.leaders.map(({ name, score, trail }) => ({ name, score, trail })),
    });
  if (kind === 'council') publicEvent.winner = e.winner;
  if (kind === 'puzzle') Object.assign(publicEvent, { key: e.key, explain: e.explain, rating: e.rating });
  return publicEvent;
}
export function pausedActivity(hold) {
  const body = box(node('strong', 'Class paused · your draft stays here', 'rover-title'));
  if(hold.mode==='drill'){
    const [title,code,task]=[
     ['Dust on the panels','charge = 6\nfor sun in [3, 0, 1]:\n    charge += sun - 3\nprint(charge)','How much charge remains? Replace the middle reading to finish with 4.'],
     ['Leaking tank','water = 12\nfor minute in range(3):\n    water //= 2\nprint(water)','Predict the final reading. What changes with true division?'],
     ['Silent relay','signals = [7, 0, 4, 0]\nprint(signals[1::2])','Which channels are down? Change one digit to read both working channels.'],
     ['Sensor swap','a = [5, 7]\nb = a\nb[1] = 0\nprint(a)','Predict the output. How would you keep the two readings independent?'],
    ][hold.event];
    body.append(node('strong','Flash event · '+title,'rover-title'),codeBlock(code),note(task+' Compare with a neighbour before resuming.'));
  }else if (hold.mode === 'paper') {
    const question = traceCard(hold.week, 1);
    body.append(
      node('strong', 'Week ' + hold.week + ' · ' + topic(hold.week)),
      note('Use paper. Trace each line and compare the output with a neighbour.'),
      codeBlock(question.code),
    );
  } else body.append(note('Wait for the lecturer to resume. The room still expires at the usual time.'));
  return body;
}
function options(e) {
  if (e.kind === 'council') return dispatch(e.week, e.route).choices;
  return objective(e)?.options || e.options || [];
}
// Keep the animation and focus stable when only participation changes.
export function publicRound(e) {
  const count = node('span'),
    visual = node('div', '', 'rover-stack'),
    message = note(''),
    details = node('div', '', 'rover-stack');
  const body = box(
    node('strong', 'Week ' + e.week + ' · ' + titleFor(e.kind), 'rover-title'),
    details,
    count,
    visual,
    message,
  );
  const q = objective(e),
    entry = dispatch(e.week, e.route);
  let last;
  if (e.kind === 'council') {
    details.append(note(entry.echo), node('strong', entry.speaker + ' · ' + entry.question));
    if (e.closed)
      details.append(
        node('p', 'Course set · ' + entry.choices[e.winner - 1] + '. The next chapter uses this decision.'),
      );
    else details.append(note('A tie selects the first route.'));
  }
  if (e.kind === 'assembly')
    details.append(
      note(entry.echo),
      node(
        'p',
        'In crews of up to four, fit Energy, Drive, Navigation and Radio. Each student starts with a different part. Help with unfilled parts when ready.',
      ),
    );
  if (e.kind === 'duel') {
    details.append(note(showdown.goal));
    if (e.closed && e.leaders?.length)
      visual.append(
        raceReplay(e).panel,
        disclose('Reveal the three test streams', codeBlock(e.waves.map((a) => a.join(' ')).join('\n'))),
      );
  }
  if (e.kind === 'puzzle') details.append(node('p', e.title));
  if (q) details.append(note('What will Python print?'), codeBlock(q.code));
  if (q || e.kind === 'puzzle' || e.kind === 'council') {
    for (const [i, value] of options(e).entries())
      details.append(
        node('span', 'ABC'[i] + ' · ' + value + (e.counts ? ' · ' + e.counts[i] + ' votes' : ''), 'rover-choice'),
      );
    if (e.closed) {
      if (!e.counts) details.append(note('Vote breakdowns start at three responses.'));
      if (q || e.kind === 'puzzle')
        details.append(node('strong', 'Answer ' + 'ABC'[q?.key ?? e.key] + ' · ' + (q?.why || e.explain)));
    }
  }
  if (e.kind === 'return')
    details.append(
      note(
        'One class, thirteen systems. Split the topics among the room. Each one needs a correct output to get us home.',
      ),
    );
  function update(next) {
    count.textContent = next.n + ' contributors' + (next.closed ? ' · closed' : '');
    if (next.kind === 'puzzle' && next.closed)
      message.textContent = next.rating
        ? 'Class rating · ' + next.rating + ' / 5'
        : 'Ratings appear from three responses.';
    if (next.kind === 'assembly')
      message.textContent = next.fitted + ' systems installed · ' + next.complete + ' complete rovers';
    if (next.kind === 'return') {
      const mask = lights(next);
      if (last === mask) return;
      last = mask;
      visual.replaceChildren(
        panorama(14, mask === 8191 ? 'win' : 'think', next.lights.filter(Boolean).length, mask).panel,
      );
      message.textContent =
        mask === 8191
          ? 'Touchdown! All thirteen systems are online.'
          : 'Still needed · ' +
            next.lights
              .map((x, i) => (x ? '' : 'W' + (i + 1) + ' ' + topic(i + 1)))
              .filter(Boolean)
              .join(' · ');
    }
  }
  update(e);
  return { body, update, id: e.id, closed: e.closed };
}
function puzzleForm(send) {
  const feedback = status('puzzleNote'),
    inputs = [];
  const cells = ['Question', 'Option A', 'Option B', 'Option C', 'Explanation after reveal'].map((title, i) => {
    const input = node('input');
    input.type = 'text';
    input.id = 'puzzleText' + i;
    input.maxLength = [105, 28, 28, 28, 96][i];
    const label = node('label', title);
    label.htmlFor = input.id;
    inputs.push(input);
    return box(label, input);
  });
  let key = 0,
    previous;
  const reuse=node('input'),label=node('label');
  reuse.type='checkbox';reuse.id='allowReuse';
  label.append(reuse,node('span',' Allow the lecturer to keep and reuse this challenge in future classes and share it in a library file.'));
  const button = action('submitPuzzle', 'Submit for review', () => {
    const [title, a, b, c, explain] = inputs.map((el) => el.value.trim());
    if (![title, a, b, c, explain].every(Boolean) || new Set([a, b, c]).size !== 3) {
      feedback.textContent = 'Fill in all fields and choose three distinct options.';
      return;
    }
    const proposal = { type: 'propose', title, options: [a, b, c], key, explain, ...(reuse.checked?{reuse:true}:{}) };
    if (JSON.stringify(proposal).length > 450) {
      feedback.textContent = 'Shorten your question or remove repeated quotes.';
      return;
    }
    if (send(proposal)) feedback.textContent = 'Waiting for the lecturer queue…';
  });
  const panel = disclose(
    'Write a student challenge',
    note(
      'Two per room. Keep it about Python. No names, personal details or links. The lecturer can show your question and explanation to everyone.',
    ),
    ...cells,
    label,
    field(
      'puzzleKey',
      'Correct answer',
      [
        [0, 'A'],
        [1, 'B'],
        [2, 'C'],
      ],
      key,
      (v) => (key = +v),
    ),
    button,
    feedback,
  );
  return {
    panel,
    update(n) {
      if (previous !== undefined && n > previous) {
        feedback.textContent = 'Sent for review · ' + n + ' / 2.';
        inputs.forEach((el) => (el.value = ''));reuse.checked=false;
      }
      previous = n;
      button.disabled = n >= 2;
    },
  };
}
function buildStudent(e, initial, run, send, read) {
  const body = box(),
    msg = status('voyagerNote');
  const me = () => read()?.me?.voyager;
  const submit = (payload) => read()?.voyage?.id === e.id && send({ type: 'solve', step: e.id, ...payload });
  const available = () => !read()?.hold && me();
  let part,
    update = () => {};
  if (e.kind === 'duel' || e.kind === 'assembly') {
    const duel = e.kind === 'duel',
      drafts = [],
      cell = node('textarea', '', 'rover-notes'),
      goal = node('p');
    cell.rows = 8;
    cell.setAttribute('aria-label', 'My live Python');
    cell.spellcheck = false;
    const state = node('strong'),
      info = note('Only the numeric results go to the room. Drafts are private to this activity.');
    let values;
    const clear = () => {
      values = null;
      button.disabled = true;
      msg.textContent = '';
    };
    const button = action('sendSystem', duel ? 'Seal my policy' : 'Fit system', () => {
      if (available() && values && submit({ part, values })) {
        msg.textContent = 'Sent · awaiting confirmation.';
        button.disabled = true;
      }
    });
    const change = (i) => {
      part = i;
      const task = duel ? showdown : component(e.week, e.route, i);
      cell.value = drafts[i] ?? task.starter;
      goal.textContent = task.goal;
      clear();
    };
    cell.oninput = () => {
      drafts[part] = cell.value;
      clear();
    };
    if (!duel)
      body.append(
        field(
          'crewPart',
          'Rover system',
          systems.map((name, i) => [i, name]),
          initial.role,
          (v) => {
            change(+v);
            update(me());
          },
        ),
      );
    const test = action('runSystem', 'Test Python', async () => {
      clear();
      const source = cell.value,
        i = part;
      const out = await run(source, msg);
      if (!out || !body.isConnected || part !== i || cell.value !== source || !available()) return;
      const valid = duel
        ? !!evaluatePolicy(out.samples, 1)
        : same(out.samples, component(e.week, e.route, i).expected);
      msg.textContent =
        'Output · ' +
        (out.samples?.join(', ') || 'No values') +
        ' · ' +
        (valid
          ? 'Ready to submit.'
          : duel
          ? 'Supply exactly four integer thresholds in 0–10.'
          : 'Check the rule for this part and test again.');
      if (valid) {
        values = out.samples;
        update(me());
      }
    });
    update = (person) => {
      const done = duel ? person.sent : marked(person.parts, part);
      state.textContent = duel
        ? person.sent
          ? 'Policy recorded. Results at reveal.'
          : 'One entry. Test locally first.'
        : 'Crew ' +
          person.team +
          ' · ' +
          systems.map((v, i) => (marked(person.parts, i) ? '✓ ' : '○ ') + v).join(' · ');
      if (done) msg.textContent = duel ? 'Policy recorded.' : 'System fitted by your crew.';
      button.disabled = done || !values;
    };
    body.append(state, goal, info, cell, group(test, button));
    change(initial.role || 0);
  } else if (e.kind === 'return') {
    const area = box(),
      input = node('input'),
      code = codeBlock(''),
      button = action('sendStation', 'Restore system', () => {
        const value = Number(input.value),
          answer = stationCard(part + 1, storyRoute(e.paths, part + 1)).answer;
        if (!input.value.trim() || value !== Number(answer)) {
          msg.textContent = 'Trace the values once more. Use a single number.';
          return;
        }
        if (available() && submit({ part, value })) msg.textContent = 'Sending repair…';
      });
    input.id = 'stationValue';
    input.setAttribute('aria-label', 'Output at the station');
    const choose = (i) => {
      part = i;
      code.textContent = stationCard(i + 1, storyRoute(e.paths, i + 1)).code;
      input.value = msg.textContent = '';
      update(me());
    };
    update = (person) => {
      button.disabled = marked(person.mask, part);
      if (button.disabled) msg.textContent = 'Your repair counted. Choose another system.';
    };
    const assigned = (read().me.id - 1) % 13;
    const remaining = Array.from({ length: 13 }, (_, i) => (assigned + i) % 13);
    const start = remaining.find((i) => !e.lights[i]) ?? assigned;
    area.append(
      field(
        'earthStation',
        'Restore a system',
        Array.from({ length: 13 }, (_, i) => [i, 'Week ' + (i + 1) + ' · ' + topic(i + 1)]),
        start,
        (v) => choose(+v),
      ),
      code,
      input,
      button,
    );
    body.append(area);
    choose(start);
  } else {
    const buttons = options(e).map((v, pick) =>
      action('cast' + pick, 'ABC'[pick] + ' · ' + v, () => {
        if (available() && submit({ pick })) msg.textContent = 'Waiting for confirmation…';
      }),
    );
    body.append(group(...buttons));
    update = (person) => {
      for (const [i, b] of buttons.entries()) {
        b.disabled = person.sent;
        b.setAttribute('aria-pressed', String(person.pick === i));
      }
      if (person.sent) msg.textContent = 'Recorded · ' + 'ABC'[person.pick];
    };
  }
  body.append(msg);
  update(initial);
  return { body, update };
}

import {predictControls,predictionPanel} from './prediction-panel.js';
import { trafficAdvice } from './venue.js';
export function liveVoyage({ send, book, notebook, warmed, findings }) {
  let state, paper, view, student, form, desk, privateKey, job, notice, pilotTest, bank, poll;
  const read = () => state;
  function launch(kind, week, number, saved) {
    return send({ type: 'expedition', week, kind, number,library:saved, step: state.segment?.id || 0, routes: book.routes() });
  }
  function actionState(type, args) {
    return send({ type, step: state.segment?.id || 0, pauseId: state.pauseId, ...args });
  }
  function setup() {
    notice = node('div', '', 'rover-stack');
    const controls = $('voyageControl');
    controls.replaceChildren(status('classPauseStatus'), notice);
    if (!state.host) {
      form = puzzleForm(send);
      $('studentTools').append(form.panel);
      return;
    }
    const change = (mode) => actionState('hold', { mode, week: state.campaign?.week || state.voyage?.week || state.segment?.week || state.week || +$('liveWeek').value });
    const pause = action('pauseLive', 'Pause class', () => change(state.hold ? 'resume' : 'pause'));
    const fallback = action('paperLive', 'Switch to paper', () => change('paper'));
    const quiet = action('slowLive', 'Low bandwidth', () => actionState('quiet', { value: !state.quiet }));
    const ready = note('');
    ready.id = 'readySummary';
    let mode = 'council';
    const start = action('launchVoyage', 'Launch activity', () => launch(mode, +$('liveWeek').value));
    const chooser = disclose(
      'Voyage activities',
      field('liveActivity', 'Launch for the selected week', operations, mode, (v) => (mode = v)),
      start,
      note(
        'Open in the lobby or after a round. Close voting to save crew decisions or concept checks. Use the private dashboard for student submissions.',
      ),
    );
    poll=predictControls(read,actionState);
    controls.append(poll.panel,ready, status('techWarning'), group(pause, fallback, quiet, action('flashEvent','Surprise drill',()=>change('drill'))), chooser);
    desk = node('div', '', 'rover-stack');
    pilotTest = pilot(read,findings);
    bank=library(item=>!state.hold&&['lobby','results'].includes(state.phase)&&launch('puzzle',+$('liveWeek').value,undefined,item));
    $('privateVoyage').replaceChildren(desk,bank.panel,pilotTest.panel);
  }
  function moderator(s) {
    const items = s.puzzles || [],
      insight = s.insight;
    const key = JSON.stringify([items, insight, s.voyage?.id, s.phase, s.voyage?.closed, !!s.puzzles, !!s.hold]);
    if (key === privateKey) return;
    privateKey = key;
    const focusId = desk.contains(document.activeElement) ? document.activeElement.id : '';
    desk.replaceChildren();
    if (!s.puzzles) return;
    if (insight && check(s.voyage)) {
      const e = s.voyage,
        q = objective(e),
        n = insight.reduce((x, y) => x + y, 0),
        trap = insight[q.trap];
      const line =
        trap >= Math.ceil(n * 0.3)
          ? 'Possible misconception · ' +
            q.idea +
            '. ' +
            trap +
            ' / ' +
            n +
            ' chose the targeted distractor. ' +
            q.activity
          : insight[q.key] < 0.7 * n
          ? 'Mixed responses. Model one trace. ' + q.why
          : 'At least 70% correct. Ask a student to explain the invariant or rule in their own words.';
      desk.append(
        box(
          node('strong', 'Private · ' + q.idea),
          note(line),
          note('Counts · ' + insight.join(' / ')),
          note('Try Follow-up after discussion and Delayed check for this week seven or more days later.'),
        ),
      );
      if (e.closed && e.kind === 'probe' && !s.hold)
        desk.append(action('targetedRetry', 'Recheck with a fresh example', () => launch('again', e.week)));
    }
    desk.append(node('strong', 'Student challenges for review · ' + items.length));
    for (const item of items) {
      const approve = action('publishPuzzle' + item.number, 'Approve and launch', () =>
        launch('puzzle', +$('liveWeek').value, item.number),
      );
      approve.disabled = !['lobby', 'results'].includes(s.phase);
      desk.append(
        box(
          node('p', item.title),
          ...item.options.map((o, i) => note('ABC'[i] + ' · ' + o + (i === item.key ? ' · correct' : ''))),
          note(item.explain),
          group(
            approve,
            ...(item.reuse?[action('savePuzzle'+item.number,'Approve and save for future classes',()=>bank.save(item))]:[]),
            action('dismissPuzzle' + item.number, 'Dismiss', () =>
              send({ type: 'dismissPuzzle', number: item.number }),
            ),
          ),
        ),
      );
    }
    if (focusId) {
      const next = $(focusId) || desk.querySelector('button:enabled') || $('deskLabel');
      next.focus({ preventScroll: true });
    }
  }
  async function run(code, output,correction=false) {
    if (job || (state.hold&&!correction)) return;
    const abort = (job = new AbortController());
    output.textContent = 'Preparing Python…';
    try {
      const out = await notebook.run(
        { checks: [], telemetry: true },
        code,
        abort.signal,
        () => (output.textContent = 'Running Python…'),
      );
      if (!abort.signal.aborted && output.isConnected) {
        warmed();
        if (!out.error) return out;
        output.textContent = out.error;
      }
    } catch (e) {
      output.textContent = abort.signal.aborted ? 'Stopped.' : e.message;
    } finally {
      if (job === abort) job = null;
    }
  }
  function reset() {
    job?.abort();
    job = null;
    view = student = null;
    $('voyageStage').replaceChildren();
  }
  function update(s) {
    state = s;
    if (!notice) setup();
    const e = s.voyage,
      me = s.me?.voyager;
    if (s.host) {
      const r = s.readiness;
      if (r)
        $('readySummary').textContent =
          'Python · ' +
          r.ready +
          ' ready · ' +
          r.waiting +
          ' loading · ' +
          r.paper +
          ' on demand · ' +
          r.failed +
          ' need help';
      const connections=s.slowLinks||0;
      const alert = r?.failed||connections ? 'Technical alert · '+(r?.failed||0)+' Python startup failures · '+connections+' slow or recently reconnected. '+trafficAdvice(s) : '';
      if($('techWarning').textContent!==alert)$('techWarning').textContent=alert;
      poll.refresh();
      $('flashEvent').disabled = !!s.hold;
      $('pauseLive').textContent = s.hold ? 'Resume class' : 'Pause class';
      $('slowLive').setAttribute('aria-pressed', String(!!s.quiet));
      $('launchVoyage').disabled = !!s.hold || !['lobby', 'results'].includes(s.phase);
      moderator(s);
      pilotTest.refresh();
    } else {
      form.update(me?.proposed || 0);
      form.panel.inert = !!s.hold;
      $('voyageControl').hidden = !s.hold && !paper;
    }
    if (paper !== s.pauseId) {
      $('classPauseStatus').textContent = s.hold
        ? s.hold.mode === 'paper'
          ? 'Class paused. Switch to paper.'
          : 'Class paused. Keep your draft.'
        : paper != null
        ? 'Class resumed.'
        : '';
      paper = s.pauseId;
      notice.replaceChildren();
      if (s.hold) {
        notice.append(s.prediction?predictionPanel(s.prediction,s,actionState,run):pausedActivity(s.hold));
        if (s.hold.mode === 'paper' && s.host)
          notice.append(
            action('printEmergency', 'Print fallback sheet', () => {
              if (!printSheet(paperBody([s.hold.week], 1, false, 'Paper fallback')))
                notice.append(note('Allow pop-ups for printing.'));
            }),
          );
      }
    }
    notice.firstElementChild?.refreshPrediction?.(s);
    const stage = $('voyageStage');
    stage.hidden = !!s.hold || !e;
    if (!e) {
      if (view) reset();
      return;
    }
    if (!view || view.id !== e.id || view.closed !== e.closed) {
      reset();
      view = publicRound(e);
      stage.append(view.body);
      if (!e.closed) {
        if (s.host && !['assembly', 'return'].includes(e.kind))
          stage.append(action('sealVoyage', 'Close and reveal', () => send({ type: 'seal', step: e.id })));
        if (!s.host && me) {
          student = buildStudent(e, me, run, send, read);
          stage.append(student.body);
        }
      } else if (!s.host && e.kind === 'puzzle' && me?.sent) {
        stage.append(
          group(
            ...[1, 2, 3, 4, 5].map((stars) =>
              action('ratePuzzle' + stars, 'Rate ' + stars + ' / 5', () =>
                send({ type: 'rate', step: e.id, stars }),
              ),
            ),
          ),
        );
      } else if (!s.host && e.kind === 'duel' && me?.sent)
        stage.append(node('strong', 'Your policy · ' + me.score + ' science'));
    }
    view.update(e);
    if (me) student?.update(me);
    if ($('sealVoyage')) $('sealVoyage').disabled = !e.n;
    if (me?.rated && $('ratePuzzle1'))
      $('ratePuzzle1').parentNode.replaceChildren(note('Thank you for rating this puzzle.'));
  }
  function clear() {
    reset();
    form?.panel.remove();
    $('voyageControl').hidden = false;
    state = paper = notice = form = poll = privateKey = desk = pilotTest = null;
    $('voyageControl').replaceChildren();
    $('privateVoyage').replaceChildren();
  }
  return {
    update,
    launch,
    clear,
    stop: () => job?.abort(),
    hideDesk() {
      privateKey = null;
      desk?.replaceChildren();
    },
  };
}
