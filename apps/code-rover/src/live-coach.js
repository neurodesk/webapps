import { $, action, field, group, box, node, note, disclose } from './study-tools.js';
import { chapters, modes, fields, courses } from './orbit-data.js';
import { topics, errorKinds } from './inference.js';
import { diorama } from './mars-art.js';
import { semester, choices } from './semester.js';
import { games } from '../live/colony.js';

const label = (value) => choices.find(([id]) => id === value)?.[1] || 'Finish';
export function broadcastGame(c) {
  const { counts, week, mode, goal, done, locks, escaped, top, seed, paceCar, step, variant } = c;
  return {
    counts,
    week,
    mode,
    goal,
    done,
    locks,
    escaped,
    seed,
    step,
    variant,
    paceCar,
    top: top?.map(({ name, cost }) => ({ name, cost })),
  };
}
export function planet(c, me, join) {
  const scene = diorama();
  const i = c.week - 1;
  const [, station] = chapters[i];
  const built = c.counts.map((n) => n >= c.goal);
  const header = node(
    'strong',
    'Week ' + c.week + ' · ' + label(c.mode) + (c.mode === 'project' ? ' · ' + fields[c.variant] : ''),
    'rover-title',
  );
  const total = node(
    'strong',
    c.counts[i] + ' / ' + c.goal + ' · ' + station + (built[i] ? ' online!' : ' under construction'),
    'rover-reward',
  );
  const body = box(header, total);
  const play = () => {
    if (c.paceCar) {
      const bot = courses(c.seed)
        .flat()
        .map((v) => Math.min(2, v));
      scene.show({
        speeds: c.paceCar,
        rival: bot,
        seed: c.seed,
        paint: 0,
        description: 'Top run against the training rival',
        spectator: true,
      });
    } else scene.show({ built, week: c.week, storm: c.mode === 'storm', paint: 2 });
  };
  if (me && !(c.mode === 'escape' && me.lock >= 3)) {
    body.append(action('joinColony', c.mode === 'escape' ? 'Open lock ' + (me.lock + 1) : 'Open in Mars', join));
  }
  body.append(
    scene.canvas,
    group(action('', 'Replay', play), action('', 'Pause', scene.stop)),
    node(
      'strong',
      c.done +
        (c.done === 1 ? ' contributor · ' : ' contributors · ') +
        built.filter(Boolean).length +
        ' / 14 systems online',
    ),
  );
  if (c.mode === 'escape') {
    body.append(node('span', c.locks + ' locks cleared · ' + c.escaped + ' squads escaped'));
    if (me)
      body.append(
        node(
          'strong',
          'Squad ' +
            me.squad +
            ' · ' +
            (me.lock === 3
              ? 'All clear!' + (me.flight ? ' ★ All hands badge' : '')
              : me.lock + ' / 3 locks · work together in groups of up to four.'),
        ),
      );
  }
  if (c.top) {
    body.append(node('strong', 'Weekly tournament · lowest ' + (c.mode === 'race' ? 'time' : 'energy') + ' wins'));
    for (const [rank, row] of c.top.entries())
      body.append(node('div', rank + 1 + ' · ' + row.name + ' · ' + row.cost, 'rover-choice'));
    if (me?.flight) body.append(node('strong', 'Your best · ' + (500 - me.flight)));
  }
  if (me)
    body.append(
      note(
        'Submit only numerical results. Leading speeds are shared for replays. One contribution per station in this room. Practice only.',
      ),
    );
  requestAnimationFrame(play);
  return body;
}

export function classroomTools({ send, view, joinFlight, current, startRoom, active }) {
  let state,
    room,
    pending,
    plan,
    cursor = 0,
    waiting,
    target,
    helpKey,
    gameKey,
    first = true,
    assigned = 1;
  let unlock,
    selected = 'colony',
    discipline = 0;
  const book = semester(begin, current, active);
  function begin(lesson) {
    if (active() || pending) return;
    pending = lesson;
    view('live');
    startRoom();
  }
  $('startScheduled').onclick = () => begin(book.nearest());
  function play(mode, week, project = discipline) {
    if (!state?.host) return false;
    const step = state.segment?.id || 0;
    if (mode === 'vote') {
      return send({
        type: 'start',
        week,
        hunt: false,
        pair: false,
        boss: false,
        minutes: Number($('liveMinutes').value),
        teams: state.phase === 'lobby' ? Number($('teamCount').value) : state.teams?.length || 0,
      });
    }
    if (!games.includes(mode)) return send({ type: 'slide', week, step, part: mode });
    return send({
      type: 'launch',
      week,
      mode,
      step,
      variant: mode === 'project' ? project : 0,
      goal: book.goal(),
      prior: book.prior(state.expires),
    });
  }
  function advance() {
    if (!plan || !state.host || waiting || !['results', 'lobby'].includes(state.phase)) return;
    const mode = plan.steps[cursor];
    if (!mode) return;
    $('liveWeek').value = plan.week;
    if (play(mode, plan.week, plan.discipline)) {
      waiting = { step: state.segment?.id || 0, round: state.round };
      $('advancePlan').disabled = true;
      clearTimeout(unlock);
      unlock = setTimeout(() => {
        waiting = null;
        if ($('advancePlan')) $('advancePlan').disabled = false;
      }, 7500);
    }
  }
  function setup() {
    const gamesBox = disclose(
      'Run a Mars event',
      field(
        'liveGame',
        'Challenge',
        modes.filter(([id]) => games.includes(id)),
        selected,
        (v) => {
          selected = v;
        },
      ),
      field(
        'liveProject',
        'Discipline for projects',
        fields.map((v, i) => [i, v]),
        discipline,
        (v) => {
          discipline = Number(v);
        },
      ),
      note(
        'Uses Round mission and the colony goal in Tutor. Students send numeric outputs only. Opening a new event closes the current activity.',
      ),
      action('launchGame', 'Launch event', () => play(selected, Number($('liveWeek').value))),
    );
    gamesBox.id = 'gameSettings';
    const next = action('advancePlan', 'Next activity', advance);
    const restart = action('followPlan', 'Load weekly plan', () => {
      plan = book.plan(Number($('liveWeek').value));
      cursor = 0;
      advance();
    });
    $('sessionTools').replaceChildren(group(next, restart), gamesBox);
  }
  function planUpdate(s) {
    book.receive(s);
    if (waiting && (s.round !== waiting.round || (s.segment?.id || 0) !== waiting.step)) {
      cursor++;
      clearTimeout(unlock);
      waiting = null;
      try {
        sessionStorage.setItem('engg1001:plan:' + s.expires, JSON.stringify([plan.week, cursor]));
      } catch {
        /* in memory */
      }
    }
    const playable = ['results', 'lobby'].includes(s.phase);
    $('gameSettings').hidden = !playable;
    $('followPlan').hidden = !playable || (plan && cursor < plan.steps.length);
    const next = $('advancePlan');
    next.hidden = !plan || cursor >= plan.steps.length || !playable;
    next.disabled = !!waiting;
    if (!next.hidden)
      next.textContent =
        'Step ' + (cursor + 1) + ' / ' + plan.steps.length + ' · ' + label(plan.steps[cursor]) + ' →';
  }
  function dashboard(s) {
    const parent = $('supportDesk'),
      data = s.support;
    const signature = JSON.stringify([data, s.phase, s.misses, $('desk').open, s.responses]);
    if (helpKey === signature) return;
    helpKey = signature;
    parent.replaceChildren();
    if (!data || !$('desk').open) return;
    const { signals, bins, queue } = data;
    const max = Math.max(...bins);
    const heat = box(
      node('strong', 'Misconception heatmap · opt-in reports'),
      note('Current coding round. Cells need three matching reports. Signals can change as people reconnect.'),
    );
    const count = signals
      ? signals + ' students requested another explanation'
      : 'Waiting for three confusion signals';
    heat.append(node('span', count));
    for (const [i, value] of bins.entries()) {
      if (!value) continue;
      const bar = node('progress');
      bar.max = max;
      bar.value = value;
      bar.setAttribute('aria-label', errorKinds[i]);
      heat.append(group(node('span', errorKinds[i]), bar, node('strong', String(value))));
    }
    const message = max
      ? topics[bins.indexOf(max)][2]
      : signals
      ? 'Pause. Ask pairs to trace one concrete example before continuing.'
      : s.responses?.correct && s.responses.correct.some((v) => v / s.responses.n < 0.7)
      ? 'Less than 70% correct. Walk through one example, then ask again.'
      : Math.max(0, ...(s.misses || [])) >= 3
      ? 'Model the most frequently missed check using one small input.'
      : 'Ask someone to explain the next step in their own words.';
    heat.append(node('strong', 'Suggested next step'), node('span', message));
    parent.append(heat);
    if (s.phase !== 'code') return;
    parent.append(
      node('strong', 'Tutor queue · longest waiting first'),
      field(
        'assignTutor',
        'Assign to',
        Array.from({ length: 8 }, (_, i) => [i + 1, 'Tutor ' + (i + 1)]),
        assigned,
        (v) => {
          assigned = Number(v);
        },
      ),
    );
    for (const p of queue.slice(0, 25)) {
      const give = (tutor) => send({ type: 'assist', id: p.id, tutor });
      parent.append(
        group(
          node('span', p.name + ' · ' + (p.assigned ? 'Tutor ' + p.assigned : 'waiting')),
          action('assign' + p.id, 'Assign', () => give(assigned)),
          action('resolve' + p.id, 'Resolved', () => give(0)),
        ),
      );
    }
    if (queue.length > 25) parent.append(note('Showing the first 25 of ' + queue.length + ' requests.'));
  }
  function student() {
    const ask = action('confused', 'I’m lost', () =>
      send({ type: 'confused', step: state.segment?.id || 0, value: !state.me.confused }),
    );
    const share = node('input');
    share.type = 'checkbox';
    share.id = 'shareIssue';
    const label = node('label');
    label.append(share, node('span', ' Share the category of my next Python errors with the class heatmap.'));
    $('askSupport').replaceChildren(
      group(ask, node('span', '', 'rover-meta')),
      note(
        'The lecturer sees only group confusion totals from three signals. A change in a small class may identify a choice.',
      ),
      label,
    );
    target = ask.nextElementSibling;
  }
  function update(s, id) {
    state = s;
    room = id;
    if (first) {
      first = false;
      if (s.host) {
        setup();
        if (pending) {
          plan = pending;
          pending = null;
          cursor = 0;
          advance();
        } else
          try {
            const [week, step] = JSON.parse(sessionStorage.getItem('engg1001:plan:' + s.expires) || '[]');
            if (Number.isInteger(week) && week >= 1 && week <= 14 && Number.isInteger(step) && step >= 0) {
              plan = book.plan(week);
              cursor = step;
            }
          } catch {
            /* offer a fresh plan */
          }
      } else student();
    }
    if (s.host) {
      planUpdate(s);
      dashboard(s);
    } else {
      $('confused').setAttribute('aria-pressed', String(!!s.me.confused));
      $('confused').textContent = s.me.confused ? 'Withdraw confusion signal' : 'I’m lost · please explain';
      target.textContent = s.me.assigned
        ? 'Tutor ' + s.me.assigned + ' assigned'
        : s.me.help
        ? 'In the tutor queue'
        : '';
    }
    const key = JSON.stringify([s.colony, s.me?.flight, s.me?.lock]);
    if (key === gameKey) return;
    gameKey = key;
    const event = s.colony;
    $('classPlanet').replaceChildren();
    if (!event) return;
    const variant = event.mode === 'escape' ? s.me?.lock : event.variant;
    const join = () =>
      joinFlight(event.mode, event.week, {
        seed: event.seed,
        rival: event.paceCar,
        variant,
        submit(values) {
          const current = state?.colony;
          if (
            !current ||
            room !== id ||
            event.step !== current.step ||
            event.seed !== current.seed ||
            (event.mode === 'escape' && state.me?.lock !== variant)
          )
            return false;
          if (!send({ type: 'flight', step: event.step, variant, values })) return false;
          view('live');
          return true;
        },
      });
    $('classPlanet').append(planet(event, s.me, join));
  }
  function clear() {
    clearTimeout(unlock);
    if (state?.host)
      try {
        sessionStorage.removeItem('engg1001:plan:' + state.expires);
      } catch {
        /* optional */
      }
    state = room = pending = plan = waiting = target = gameKey = helpKey = null;
    first = true;
    cursor = 0;
    for (const id of ['classPlanet', 'sessionTools', 'supportDesk', 'askSupport']) $(id).replaceChildren();
  }
  return {
    update,
    clear,
    init: book.init,
    hideDesk: () => {
      $('supportDesk').replaceChildren();
      helpKey = null;
    },
    optIn: () => $('shareIssue')?.checked,
  };
}
