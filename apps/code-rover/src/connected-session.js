import { isWelcome } from './welcome.js';
import {simKind} from './simulator.js';
import {problem,mistake} from './prediction.js';
import { isPresentation, lectureStrip, lectureDurations, stepTitle } from './lecture-run.js';
import { adaptiveDesk } from './adaptive-desk.js';
import { node, note, group, box, disclose, action } from './study-tools.js';
import { minutes } from './autopilot.js';
import { stages } from './festival.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';

export function connectedPlan(week) {
  const game = week < 4 ? 'human' : week === 8 ? 'floodWatch' : week % 2 ? 'relayRescue' : 'roverConvoy';
  return ['intro', 'check', 'demo', game, 'explain', 'retry', 'paper', 'exit'];
}
const pilotSteps = [
  'Before entry · 20–30 volunteers, a tutor and a back-row observer. Prepare printed student sheets, separate keys and a low-end phone without a warm Python session.',
  '0–5 min · Open More → Teach → Lecturer tools → Create or manage a class, then open the projector. Scan the QR from the back row. In Venue checklist, enter expected and actual attendance. Run Check classroom.',
  '5–10 min · Ask for the second column of a sensor matrix. Record attempts and correct predictions. Record seat confirmation, Python startup and a first NumPy run separately on the phone. Try loading on demand. Try the keyboard and a screen reader.',
  '10–25 min · Flood response. Submit for all four desks. Rejoin during a trade and check that it counts once. Pause and resume. Read both replays and the comparison table from the back row.',
  '25–35 min · Design a storm. Approve privately. Check the display before and after the vote. Try a delayed join and a tablet handoff.',
  '35–45 min · Switch to paper without Wi-Fi. Recover the student sheet and restore the projector. Ask for the same column on a different matrix. Record attempts separately from correct answers.',
  '45–50 min · Collect issues, failures and accessibility barriers. Save the pilot report before ending the room. Leave every unobserved item unchecked. In a separate rehearsal, pause City systems, collect predictions, run the correction and resume. Compare two Rover GP strategies and read the photo finish from the back row.',
];
export function pilotBrief() {
  return disclose(
    'Week 8 · venue rehearsal pending',
    ...pilotSteps.map((s) => note(s)),
    action('pilotScript', 'Download 50-minute rehearsal script', () =>
      downloadFile(
        new File(
          [
            ['ENGG1001 · Week 8 · ungraded venue rehearsal', 'Observations pending', ...pilotSteps].join(
              '\n\n',
            ),
          ],
          'ENGG1001-week8-rehearsal.txt',
          { type: 'text/plain' },
        ),
      ),
    ),
  );
}

export function nextMove(s, rows, week) {
  if (s.hold) return 'Class paused. Check the room before resuming.';
  if (s.readiness?.failed >= 3 || s.slowLinks >= 3)
    return 'Several devices need help. Pause for support or switch to paper.';
  const eligible = rows.filter((r) => r.week === week && r.n >= 3);
  const row =
    (s.campaign ? eligible.filter((r) => r.game === s.campaign.kind) : eligible.filter((r) => !r.game)).at(
      -1,
    ) ?? eligible.at(-1);
  if (!row) return 'Wait for a completed check with at least three responses.';
  const step =
    row.hits * 2 < row.n
      ? 'Work through the example together'
      : row.hits * 10 < row.n * 7
        ? 'Compare predictions in pairs'
        : 'Ask students to change one input';
  return row.label + ' · ' + row.hits + '/' + row.n + ' · ' + step + '. ' + row.advice;
}

// Keep the clock separate from delivery. No alarm can close work or approve a ballot.
export function cueClock() {
  let key, due, frozen;
  return {
    update(next, seconds, paused, now) {
      if (next !== key) {
        key = next;
        due = now + seconds * 1000;
        frozen = undefined;
      }
      if (paused) frozen ??= now;
      else if (frozen != null) {
        due += now - frozen;
        frozen = undefined;
      }
      return Math.max(0, Math.ceil((due - (frozen ?? now)) / 1000));
    },
    extend(now = Date.now()) {
      if (key) due = Math.max(due, frozen ?? now) + 60000;
    },
  };
}

export function sessionGuide(label, findings, prior, recover) {
  const assist=adaptiveDesk(findings,prior,recover);
  const header = node('strong'),
    bar = node('progress'),
    timing = note(''),
    recommend = node('div'),
    metrics = note('');
  header.id = 'cueTime';
  recommend.id = 'lessonRecommendation';
  metrics.id = 'lessonParticipation';
  bar.setAttribute('aria-label', 'Time used in this step');
  const more = action('extendStep', '+1 min', () => {
    clock.extend();
    duration += 60;
    tick();
  });
  more.setAttribute('aria-label', 'Add one minute');
  const clockPanel = node('div', '', 'nd-step-clock');
  clockPanel.append(header, bar, more, timing);
  const strip = node('div');
  let showing;
  const coaching = disclose('Pacing and extra examples', assist.pace, recommend, assist.quick);
  strip.id = 'lessonPulse';
  let clock = cueClock(),
    started,
    key,
    duration,
    current,
    timer,
    disconnected = false;
  function tick() {
    if (!current) return;
    const { s, title } = current,
      paused = disconnected || !!s.hold;
    const seconds = clock.update(key, duration, paused, Date.now());
    if (current.left === seconds && current.paused === paused && bar.max === duration) return;
    current.left = seconds;
    current.paused = paused;
    try {
      sessionStorage.setItem(
        'engg1001:cue:' + s.expires,
        JSON.stringify([key, duration, seconds, paused, Date.now()]),
      );
    } catch {
      /* Optional per-tab restoration */
    }
    bar.max = duration;
    bar.value = duration - seconds;
    header.textContent =
      title +
      ' · ' +
      (paused ? 'Paused · ' : '') +
      Math.floor(seconds / 60) +
      ':' +
      String(seconds % 60).padStart(2, '0');
    timing.hidden = seconds > 0;
    timing.textContent = seconds ? '' : 'Time reached. Check responses before continuing.';
  }
  function update(s, plan, cursor,busy) {
    if (!s?.host) return;
    const e = s.campaign;
    const w = e?.week || s.voyage?.week || s.colony?.week || s.segment?.week || s.week || plan?.week || 1;
    const timed=plan?.week === 0 || isPresentation(plan);
    const page=timed?[plan.week,plan.steps.length,cursor].join('/'):null;
    if(page!==showing){
      showing=page;
      strip.replaceChildren(...(timed?[lectureStrip(plan,cursor,label)]:[]));
    }
    const orientation = plan?.week === 0;
    coaching.hidden = assist.pack.hidden = assist.panel.hidden = orientation;
    if (!orientation) assist.update(s,w,busy);
    const ready = s.readiness || {};
    const n = e?.kind === 'compare' ? null : (e?.entries ?? s.responses?.n ?? s.voted);
    metrics.textContent =
      (s.practiceRoom ? 'Rehearsal · excluded from semester records · ' : '') +
      (isWelcome(s.segment) ? 'Lecture 0' : 'Week ' + w) +
      ' · ' +
      s.online +
      ' online · ' +
      (ready.ready || 0) +
      ' Python ready · ' +
      (ready.waiting || 0) +
      ' loading · ' +
      (ready.paper || 0) +
      ' on demand · ' +
      (ready.failed || 0) +
      ' need help' +
      (n >= 3 ? ' · ' + n + ' responses' : '')+
      (ready.admission?' · Seat confirmation p90 '+ready.admission.p90+' s':'')+
      (ready.startup?' · Python preparation p90 '+ready.startup.p90+' s':'');
    const tag = JSON.stringify([s.term, w, e?.id,e?.stage,s.pauseId, !!s.hold, ready.failed >= 3, s.slowLinks >= 3]);
    if (tag !== started) {
      started = tag;
      const p=s.prediction;
      const q=p?.closed&&p.topic<3?problem(p.topic,p.x,p.y):null;
      const error=q?mistake(p):-1;
      recommend.textContent=q?(error>=0?'Demonstrate this correction. '+q.why[error]:'Ask for the reasoning. '+q.why[q.correct]):nextMove(s, findings(s.term || {}), w);
    }
    clockPanel.hidden = (!plan || cursor < 1)&&!simKind(e?.kind);
    if (clockPanel.hidden) {
      stop();
      return;
    }
    disconnected = false;
    const mode =
      e?.kind ||
      s.voyage?.kind ||
      s.colony?.kind ||
      (s.segment?.part !== 'off' && s.segment?.part) ||
      plan.steps[cursor - 1];
    const phase = e && !e.closed && stages[mode]?.[e.stage];
    const totals = s.segment?.week === 0 && mode === 'showTotals';
    const planned = timed && (mode === plan.steps[cursor - 1] || totals);
    const title = e?.closed ? 'Discuss the result' : phase ||
      (totals || (planned && orientation) ? 'Slide ' + cursor : planned ? stepTitle(plan, cursor - 1, label) : label(mode));
    const token = [s.expires, s.round, totals ? s.segment.id - 1 : s.segment?.id, cursor, e?.stage, e?.closed, totals ? 'opinion' : mode].join('/');
    if (key !== token) {
      key = token;
      const minutesHere = planned ? lectureDurations(plan)[cursor - 1] : 0;
      duration = minutesHere ? (e?.closed ? (mode==='demo'?0:60) : phase?Math.floor((minutesHere-1)*60/stages[mode].length):minutesHere*60) : e?.closed ? 60 : Math.ceil((minutes(mode) * 60) / (phase ? stages[mode].length : 1));
      try {
        const [saved, total, left, paused, at] = JSON.parse(
          sessionStorage.getItem('engg1001:cue:' + s.expires) || '[]',
        );
        if (
          saved === key &&
          total >= 0 &&
          total <= 10800 &&
          left >= 0 &&
          left <= total &&
          Number.isFinite(at)
        ) {
          duration = total;
          const now = Date.now(),
            elapsed = paused || s.hold ? 0 : Math.max(0, (now - at) / 1000);
          clock.update(key, Math.max(0, left - elapsed), !!s.hold, now);
        }
      } catch {
        /* A new tab starts its own advisory clock. */
      }
    }
    current = { s, title };
    tick();
    timer ??= setInterval(tick, 1000);
  }
  function stop() {
    clearInterval(timer);
    current = timer = key = undefined;
    clock = cueClock();
  }
  return {
    clockPanel,
    desk: strip,
    metrics,
    coaching,
    reports: [assist.pack, assist.panel],
    update,
    suspend() {
      disconnected = true;
      tick();
    },
    clear() {
      stop();
      assist.clear();
      strip.remove();
      showing = started = undefined;
    },
  };
}
