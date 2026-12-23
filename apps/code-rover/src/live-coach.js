import {sessionGuide} from './connected-session.js';
import { isWelcome, welcome, welcomeIndex, welcomePlan } from './welcome.js';
import { welcomeGuide } from './welcome-view.js';
import { boardAt, stepTitle } from './lecture-run.js';
import { slideActions } from './presenter.js';
import {findings,controlPad} from './teaching-desk.js';
import {starterPage,readyPage} from './deck.js';
import {decisionPanel} from './lesson-flow.js';
import {tutorMap} from './studio-ui.js';
import {director} from './director.js';
import {kits} from './teaching-kit.js';
import {recorder} from './lecture.js';
import {navigation} from './autopilot.js';
import {liveCampaign} from './live-campaign.js';
import {titleOf} from './campaign.js';
import { $, action, field, group, box, node, note, disclose } from './study-tools.js';
import { chapters, modes, fields, courses } from './orbit-data.js';
import { topics, errorKinds } from './inference.js';
import { diorama } from './mars-art.js';
import { semester, choices,readTerm } from './semester.js';
import { liveVoyage } from './live-voyage.js';
import { operations } from './voyage-data.js';
import { games, standings, squadSeed } from '../live/colony.js';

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
    closed: c.closed,
    top: top?.map(({ name, cost }) => ({ name, cost })),
  };
}
export function seasonLabel(summary) {
  if (!summary) return '';
  const table = summary.cups.some(Boolean)
    ? ' · Pennants · ' +
      standings(summary.cups)
        .map((c) => c.name + ' ' + c.points)
        .join(' · ')
    : '';
  return 'Class colony · ' + summary.built + ' / 14 systems online' + table;
}

// Keep controls and the animation clock alive when the roster or tally changes.
export function planet(initial, join, finish) {
  const scene = diorama();
  let c = initial,
    releaseTurn,
    visual;
  const i = c.week - 1;
  const station = chapters[i][1];
  const header = node(
    'strong',
    'Week ' + c.week + ' · ' + label(c.mode) + (c.mode === 'project' ? ' · ' + fields[c.variant] : ''),
    'rover-title',
  );
  const total = node('strong', '', 'rover-reward');
  const count = node('strong');
  const result = node('div', '', 'rover-stack');
  const body = box(header, total);
  const open = join && action('joinColony', 'Open in Mars', join);
  const seal = finish && c.top && action('sealRace', 'Close entries and replay leader', finish);
  if (open) body.append(open);
  if (seal) body.append(seal);
  const built = () => c.counts.map((n) => n >= c.goal);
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
    } else scene.show({ built: built(), week: c.week, storm: c.mode === 'storm', paint: 2 });
  };
  body.append(scene.canvas, group(action('', 'Replay', play), action('', 'Pause', scene.stop)), count, result);
  if (join)
    body.append(note('Only numbers are shared. One contribution per station in this room. Practice only.'));
  function update(next, me) {
    c = next;
    const systems = built();
    total.textContent =
      c.counts[i] + ' / ' + c.goal + ' · ' + station + (systems[i] ? ' online!' : ' under construction');
    count.textContent =
      c.done +
      (c.done === 1 ? ' contributor · ' : ' contributors · ') +
      systems.filter(Boolean).length +
      ' / 14 systems online';
    if (open) {
      clearTimeout(releaseTurn);
      open.hidden = !!c.closed || me.lock === 3;
      open.disabled = !!me.relay;
      open.textContent =
        c.mode === 'escape' ? (me.relay ? 'Pass to a squadmate' : 'Open lock ' + (me.lock + 1)) : 'Open in Mars';
      if (me.relay && !open.hidden)
        releaseTurn = setTimeout(() => {
          open.disabled = false;
          open.textContent = 'Open lock ' + (me.lock + 1);
        }, me.relayMs);
    }
    if (seal) {
      seal.hidden = !!c.closed;
      seal.disabled = !c.done;
    }
    result.replaceChildren();
    if (c.mode === 'escape') {
      if (me?.relay && me.lock < 3)
        result.append(note('Squadmates have up to 75 seconds to take the next turn. Then anyone can play.'));
      result.append(node('span', c.locks + ' locks cleared · ' + c.escaped + ' squads escaped'));
      if (me)
        result.append(
          node(
            'strong',
            'Squad ' +
              me.squad +
              ' · ' +
              (me.lock === 3
                ? 'All clear!' + (me.flight ? ' ★ All hands badge' : '')
                : me.lock + ' / 3 locks · take turns in groups of up to four.'),
          ),
        );
    }
    if (c.top) {
      result.append(
        node('strong', 'Weekly tournament · lowest ' + (c.mode === 'race' ? 'time' : 'energy') + ' wins'),
      );
      result.append(
        note(
          c.closed
            ? 'Entries closed · leading run versus training rival'
            : 'Leading speeds stay private until entries close. With three or more finishers the winning clubs earn a weekly pennant. Ties share the win.',
        ),
      );
      if (me)
        result.append(
          node('strong', 'Your club · ' + me.club + (me.flight ? ' · Your best · ' + (500 - me.flight) : '')),
        );
      for (const [rank, row] of c.top.entries())
        result.append(node('div', rank + 1 + ' · ' + row.name + ' · ' + row.cost, 'rover-choice'));
    }
    const frame = JSON.stringify(c.paceCar || systems);
    if (frame !== visual) {
      visual = frame;
      requestAnimationFrame(() => {
        if (body.isConnected) play();
      });
    }
  }
  return { body, update, step: c.step };
}
export function classroomTools({ hosted, warmed, project,openPractice,player,awards, send, view, joinFlight, endFlight, current, startRoom, active, notebook }) {
  let state,
    room,
    pending,
    plan,
    cursor = 0,
    guided=new Set(),waiting,
    target,
    helpKey,
    gameKey,
    screen,
    first = true,
    assigned = 1;
  let unlock,
    selected = 'colony',
    discipline = 0;
  const guide=sessionGuide(label,findings,id=>book.completed(id),(mode,w,code)=>{
    if(!state?.host||state.hold||waiting||campaign.sealing()||!$('desk').open)return false;
    if(!play(mode,w,discipline,code))return false;
    waiting={next:cursor,step:state.segment?.id||0,round:state.round};
    clearTimeout(unlock);
    unlock=setTimeout(()=>{waiting=null;if(state?.host)refreshPlan()},7500);
    refreshPlan();
    return true;
  });
  const pilot=navigation(label, suggestion=>advance(suggestion));
  const book = semester(begin, current, active);
  const campaign = liveCampaign(send, book, notebook, refreshPlan,player,openPractice,awards,warmed);
  const tape=recorder();
  const voyage = liveVoyage({send,book,notebook,warmed,findings});
  const twin=director(),resources=node('div','','rover-stack');
  let launchWeek,touch;
  $('liveWeek').addEventListener('change', () => touch?.refresh());
  function begin(lesson,projected=false,practice=false) {
    if (active() || pending) return;
    if (!hosted) {
      view('live');
      const link = $('externalLive');
      link.href = 'https://engg1001.sciget.org/?teach=' + (practice ? 'rehearse' : 'present') + '&week=' + lesson.week;
      link.textContent = lesson.week === 0 ? 'Open Lecture 0 on the course site.' : 'Open Week ' + lesson.week + ' on the course site. Transfer custom plans with a semester backup.';
      link.focus();
      return;
    }
    if (projected === true || projected === 'here' || projected === 'window') {
      project(projected);
      launchWeek = lesson.week;
    }
    pending = structuredClone(lesson);
    view('live');
    startRoom(practice);
  }
  $('startScheduled').onclick = () => book.startScheduled(() => view('tutor'));
  function play(mode, week, project = discipline,page,board) {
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
    if(mode==='demo'&&page)return campaign.launch(mode,week,undefined,{page});
    if(mode==='opinion'||mode==='brief'){
      page??=starterPage(mode);
      if(!readyPage(mode,page)){alert('This saved activity is incomplete. Return to Teach and start the weekly lecture.');return false;}
      return send({type:'slide',week,step,part:mode,page,board});
    }
    if (titleOf(mode)) return campaign.launch(mode,week);
    if (operations.some(([kind])=>kind===mode)) return voyage.launch(mode,week);
    if (!games.includes(mode)) return send({ type: 'slide', week, step, part: mode, board });
    return send({
      type: 'launch',
      week,
      mode,
      step,
      variant: mode === 'project' ? project : 0,
      goal: book.goal(),
      prior: book.prior(state.expires),
      cups: book.cups(state.expires),
    });
  }
  function advance({extra,jump,evidence,chosen,code}={}) {
    if (!plan || !state.host || waiting || campaign.sealing() || !['results', 'lobby'].includes(state.phase)) return;
    if(state.campaign&&!state.campaign.closed && !confirm('Leave this activity without revealing the results? Cancel to close it first.'))return;
    if(state.segment?.part==='opinion'){
      $('revealPoll')?.click();
      return;
    }
    const index=jump??cursor;
    const mode = extra||chosen||plan.steps[index];
    if(mode==='fork'){
      $('desk').open=true;
      $('branchDecision')?.remove();
      const step=state.segment?.id||0;
      const before=plan,position=cursor;
      const options=plan.forks[index];
      const decision=decisionPanel(options,state,id=>{
        if(before===plan&&cursor===position&&step===(state.segment?.id||0)&&options.includes(id)&&!state.hold)advance({jump:index,chosen:id});
      });
      $('deskViews').firstElementChild.click();
      $('branchSlot').replaceChildren(decision);
      decision.querySelector('button').focus();
      return;
    }
    if (!mode) return;
    if (plan.week !== 0) $('liveWeek').value = plan.week;
    if (play(mode, plan.week, plan.discipline,extra?code:chosen?undefined:plan.pages?.[index],
      extra || chosen ? undefined : boardAt(plan, index))) {
      waiting = { evidence,next:extra?cursor:index+1, step: state.segment?.id || 0, round: state.round };
      refreshPlan();
      clearTimeout(unlock);
      unlock = setTimeout(() => {
        waiting = null;
        refreshPlan();
      }, 7500);
    }
  }
  function persistPlan(){
    if(!plan||!state?.host)return;
    try{sessionStorage.setItem('engg1001:plan:'+state.expires,JSON.stringify([plan.week,cursor,[...guided],plan.week === 0 ? null : plan]))}catch{/* Continue in memory. */}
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
        'Uses Round mission and the colony goal in Teach. Students send numeric outputs only. Opening a new event closes the current activity.',
      ),
      action('launchGame', 'Launch event', () => play(selected, Number($('liveWeek').value))),
    );
    gamesBox.id = 'gameSettings';
    const previous = action('welcomeBack', '← Previous slide', () => {
      const actions = slideActions(state, plan, cursor, !!waiting);
      if (actions?.intro && actions.back) advance({ jump: cursor - 2 });
    });
    const next = action('advancePlan', 'Next activity', () => {
      if (checkOpen()) $('revealCheck')?.click();
      else advance();
    });
    const restart = action('followPlan', 'Load weekly plan', () => {
      plan = book.plan(Number($('liveWeek').value));
      cursor = 0;
      persistPlan();
      advance();
    });
    resources.replaceChildren();
    if (launchWeek === 0) {
      resources.append(welcomeGuide('liveIntro'));
      $('desk').open = true;
    } else if(launchWeek){
      const pack=kits(launchWeek,'live-');
      resources.append(pack);
      $('desk').open=true;
    }
    $('stepActions').replaceChildren(guide.clockPanel, previous, next);
    $('sessionTools').replaceChildren(restart, gamesBox);
    $('deskAttendance').replaceChildren(guide.metrics);
    $('lessonReports').replaceChildren(...guide.reports, twin.panel);
    $('teachingAids').replaceChildren(guide.coaching, resources, pilot.panel);
  }
  function planUpdate(s) {
    // On room end the last slide is marked off but retains its week. A pause
    // has a fallback practice week that must not mark a weekly lesson covered.
    const endingIntro = s.segment?.week === 0 && s.segment.part === 'off' &&
      !s.round && !s.campaign && !s.colony && !s.voyage;
    if (!s.practiceRoom && !isWelcome(s.segment) && !endingIntro) book.receive(s);
    if (waiting && (s.round !== waiting.round || (s.segment?.id || 0) !== waiting.step)) {
      cursor=waiting.next;
      if(waiting.evidence)guided.add(waiting.evidence);
      clearTimeout(unlock);
      waiting = null;
      $('branchDecision')?.remove();
      persistPlan();
    }
    refreshPlan();
  }
  function checkOpen() {
    return slideActions(state, plan, cursor, false)?.next === 'check';
  }
  function refreshPlan() {
    const busy = !!waiting || campaign.sealing();
    pilot.update(state, plan, cursor, busy, guided);
    guide.update(state,plan,cursor,busy);
    const playable = ['results', 'lobby'].includes(state.phase);
    $('gameSettings').hidden = !playable;
    $('followPlan').disabled = busy;
    const closeCheck = checkOpen();
    $('followPlan').hidden = !playable || closeCheck || (plan && cursor < plan.steps.length);
    const previous = $('welcomeBack');
    const intro = plan?.week === 0 && slideActions(state, plan, cursor, busy);
    previous.hidden = !intro;
    previous.disabled = !intro?.back;
    const next = $('advancePlan');
    next.hidden = !plan || (cursor >= plan.steps.length && !closeCheck) || !playable;
    next.disabled = busy || !!state.hold;
    $('frameCommands').inert = !!state.hold || busy;
    const frame = $('classFigureNext');
    const moreFrames = frame && !frame.disabled;
    frame?.classList.toggle('is-next', moreFrames);
    next.classList.toggle('is-next', !moreFrames);
    // A check opened manually can interrupt an unrelated plan. Keep its own
    // reveal control unless the plan button actually closes this check.
    if ($('revealCheck')) $('revealCheck').hidden = !next.hidden && closeCheck;
    if ($('revealPoll')) $('revealPoll').hidden = !next.hidden;
    if (!next.hidden)
      next.textContent = closeCheck ? 'Close check and show results' : state.segment?.part==='opinion'?'Close poll and reveal':
        'Step ' + (cursor + 1) + ' / ' + plan.steps.length + ' · ' + stepTitle(plan, cursor, label) + ' →';
    touch?.refreshCommands();
  }
  function dashboard(s) {
    twin.update(s,book.timeline(s.expires),s.campaign?.week||s.voyage?.week||s.segment?.week||s.week||plan?.week||1);
    const parent = $('supportDesk'),
      data = s.support;
    const signature = JSON.stringify([data, s.phase, s.misses, $('desk').open, s.responses,s.campaign?.id,s.campaign?.stage,s.staff,s.voyage?.id,s.colony?.step]);
    if (helpKey === signature) return;
    helpKey = signature;
    parent.replaceChildren();
    if (!data || !$('desk').open) return;
    if(s.campaign?.kind==='lifeline'){
      if(s.campaign.stage===1&&!s.campaign.closed)tutorMap(parent,s,send);
      return;
    }
    const { signals, bins, queue } = data;
    const max = Math.max(...bins);
    const heat = box(
      node('strong', 'Misconception heatmap · opt-in reports'),
      note('Current coding round. Cells need three matching reports. Signals can change as people reconnect.'),
    );
    const count = signals
      ? signals + (signals === 1 ? ' student requested' : ' students requested') + ' another explanation'
      : 'No requests for another explanation.';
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
    if(s.phase==='results'&&s.week&&!s.custom&&!s.campaign&&!s.voyage&&!s.colony){
      const focus=max>=3&&bins.indexOf(max)<8?bins.indexOf(max):undefined;
      heat.append(action('launchClinic',focus==null?'Show a visual explanation':'Explain '+errorKinds[focus],()=>campaign.launch('clinic',s.week,focus)),action('launchDetective',focus==null?'Turn this topic into a prediction':'Try a prediction · '+errorKinds[focus],()=>campaign.launch('detective',s.week,focus)),note('A fresh example. No student source or answers are projected.'));
    }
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
    const ask = action('confused', 'Please explain again', () =>
      send({ type: 'confused', step: state.segment?.id || 0, value: !state.me.confused }),
    );
    const share = node('input');
    share.type = 'checkbox';
    share.id = 'shareIssue';
    const label = node('label');
    label.className = 'nd-check';
    label.append(share, node('span', ' Share my error type with the lecturer'));
    const setting = disclose('Coding settings', label,
      note('Sends the error type, such as indentation, without your code or error message.'),
      note('The lecturer sees a total when three students have the same error.'));
    setting.id = 'codingPrivacy';
    $('askSupport').replaceChildren(
      group(ask, node('span', '', 'rover-meta')),
      note('The lecturer sees the number of requests, without names. Tap again to withdraw.'),
      setting,
    );
    target = ask.nextElementSibling;
  }
  function update(s, id) {
    state = s;
    room = id;
    tape.update(s);
    voyage.update(s);
    campaign.update(s);
    if (first) {
      first = false;
      if (s.host) {
        setup();
        touch=controlPad(()=>state,(s,code)=>{
          const e=state.campaign;
          if(!e?.closed||e.id!==s.campaign.id||!state.host||state.hold||waiting)return;
          campaign.launch('demo',e.week,undefined,{page:code});
        });
        $('touchSurface').replaceChildren(guide.desk, touch.commands);
        $('teachingAids').append(touch.shortcuts, touch.pad);
        const prior = book.prior(s.expires);
        if (!s.season && prior.some(Boolean))
          send({ type: 'carry', goal: book.goal(), prior, cups: book.cups(s.expires) });
        const launchPending = !!pending;
        if (pending) {
          plan = pending;
          pending = null;
          cursor = 0;
          persistPlan();
        } else
          try {
            const [week, step,used,snapshot] = JSON.parse(sessionStorage.getItem('engg1001:plan:' + s.expires) || '[]');
            if (week === 0 && Number.isInteger(step) && step >= 0 && step <= welcome.length) {
              plan = welcomePlan();
              // A refresh can land between a confirmed transition and the cursor save.
              const active = welcomeIndex(s.segment || {});
              cursor = active < 0 ? step : active + 1;
              resources.append(welcomeGuide('liveIntro'));
              $('desk').open = true;
            } else if (Number.isInteger(week) && week >= 1 && week <= 14 && Number.isInteger(step) && step >= 0) {
              plan = snapshot ? { week,...readTerm(JSON.stringify({schema:1,goal:5,records:{},plans:{[week]:snapshot}})).plans[week] } : book.plan(week);
              cursor = step;
              if(Array.isArray(used))guided=new Set(used.filter(k=>typeof k==='string'));
              $('desk').open = true;
              resources.replaceChildren(kits(week, 'live-'));
            }
          } catch {
            /* offer a fresh plan */
          }
        $('otherActivities').open = !plan;
        if (launchPending) advance();
      } else student();
    }
    if (s.host) {
      planUpdate(s);
      dashboard(s);
      touch?.refresh();
    } else {
      $('confused').setAttribute('aria-pressed', String(!!s.me.confused));
      $('confused').textContent = s.me.confused ? '✓ Request sent · Withdraw' : 'Please explain again';
      $('confused').disabled = !!s.hold;
      $('codingPrivacy').hidden = s.phase !== 'code';
      target.textContent = s.me.assigned
        ? 'Tutor ' + s.me.assigned + ' assigned'
        : s.me.help
        ? 'In the tutor queue'
        : '';
    }
    const banner = $('semesterBoard');
    const title = seasonLabel(s.season);
    banner.hidden = !title;
    if (banner.textContent !== title) banner.textContent = title;
    const key = JSON.stringify([s.colony, s.me?.flight, s.me?.lock, s.me?.relay]);
    if (key === gameKey) return;
    gameKey = key;
    const event = s.colony;
    if (!s.host) endFlight(event?.step, event?.mode === 'escape' ? s.me.lock : event?.variant, event?.closed);
    if (!event) {
      screen = null;
      $('classPlanet').replaceChildren();
      return;
    }
    const join = () => {
      const variant = event.mode === 'escape' ? state.me.lock : event.variant;
      joinFlight(event.mode, event.week, {
        step: event.step,
        seed: event.mode === 'escape' ? squadSeed(event.seed, state.me.squad) : event.seed,
        variant,
        submit(values) {
          const current = state?.colony;
          if (
            !current ||
            current.closed ||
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
    };
    if (screen?.step !== event.step) {
      screen = planet(
        event,
        s.host ? null : join,
        s.host ? () => send({ type: 'closeRace', step: event.step }) : null,
      );
      $('classPlanet').replaceChildren(screen.body);
    }
    screen.update(event, s.me);
  }
  function clear() {
    guide.clear();
    pilot.clear();
    guided.clear();
    tape.clear();
    voyage.clear();
    campaign.clear();
    $('touchSurface').replaceChildren();
    for (const id of ['stepActions', 'branchSlot', 'teachingAids', 'lessonReports', 'deskAttendance'])
      $(id).replaceChildren();
    touch=null;
    clearTimeout(unlock);
    endFlight();
    screen = null;
    $('semesterBoard').hidden = true;
    if (state?.host)
      try {
        sessionStorage.removeItem('engg1001:plan:' + state.expires);
        sessionStorage.removeItem('engg1001:cue:' + state.expires);
        sessionStorage.removeItem('engg1001:pilot:'+state.expires);
        sessionStorage.removeItem('engg1001:observations:'+state.expires);
      } catch {
        /* optional */
      }
    resources.replaceChildren();resources.remove();twin.panel.remove();launchWeek=null;
    state = room = pending = plan = waiting = target = gameKey = helpKey = null;
    first = true;
    cursor = 0;
    for (const id of ['classPlanet', 'sessionTools', 'supportDesk', 'askSupport']) $(id).replaceChildren();
  }
  return {
    update,
    clear,
    suspend:guide.suspend,
    refreshCommands:()=>touch?.refreshCommands(),
    slideActions: () => slideActions(state, plan, cursor, !!waiting || campaign.sealing()),
    refreshOffer:campaign.refreshOffer,
    init: book.init,
    teach: book.teach,
    stop: () => {voyage.stop();campaign.stop();},
    hideDesk: () => {
      voyage.hideDesk();
      campaign.hideDesk();
      $('supportDesk').replaceChildren();
      helpKey = null;
    },
    optIn: () => state?.phase === 'code' && $('shareIssue')?.checked,
  };
}
