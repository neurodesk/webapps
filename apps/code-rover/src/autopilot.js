import { lectureDurations, minutes, stepTitle } from './lecture-run.js';
export { minutes };
import {teachingChoice} from './feedback-path.js';
import { action, field, group, note, node, box } from './study-tools.js';

// Each route starts with a cold prediction. Use the weekly trace as a runnable demo,
// then give the class a new (unseen) paper prompt just before the exit ticket.
export const lectures = [
  ['Calculate the distance to a beacon. Mark the units before applying precedence.', 'demo vote auction'],
  ['Read the battery display as text. Compare concatenation with integer addition.', 'example demo vote mystery'],
  ['Follow the returned area from the function into the panel order.', 'demo check explain retry vote court'],
  ['Stop the rover before it crosses a crater. Trace the final loop test.', 'example demo vote defence'],
  [
    'Predict which sample logs change when a list is shared. Draw both references.',
    'check explain retry demo vote court',
  ],
  ['Clean the radio stream one line at a time. Locate the first corrupt reading.', 'demo example vote mystery'],
  [
    'Count duplicate faults in a dictionary. Challenge a proposed fix with a counterexample.',
    'demo vote breakCode court',
  ],
  [
    'Draw the telemetry array, predict its shape and slice out one sensor channel.',
    'demo check explain retry vote auction',
  ],
  [
    'Mark a threshold on the plot. Decide which points survive a Boolean mask.',
    'check explain retry demo vote mystery',
  ],
  ['Compare measured and predicted wheel travel. Defend a choice of denominator.', 'example demo vote court'],
  ['Calculate acceleration between timestamps. Allocate power over the route.', 'demo vote hack'],
  ['Give two rovers different charge levels. Trace which instance a method changes.', 'demo example vote defence'],
  [
    'Compare repeated dust storm trials. Design for a worst-case power shortfall.',
    'demo check explain retry vote hack',
  ],
  [
    'Hand-trace the last iteration and test an empty input before the return journey.',
    'check explain retry demo vote defence',
  ],
];
export const route = (w) => ['diagnose', ...lectures[w - 1][1].split(' '), 'paper', 'exit'];
// A complete lecture on the shared planet, always finishing on paper.
export function worldRoute(w) {
 const event=w===14?'rescue':w===7||w===12?'grandprix':'grandTour';
 return ['diagnose','demo',w%2?'lecture':'vote',event,'commons','paper','exit'];
}
export function advise(s, plan, cursor, left, used, label = id => id) {
  const next = plan.steps[cursor],
    end = plan.steps.indexOf('exit', cursor),
    paper = plan.steps.indexOf('paper', cursor);
  if (plan.week === 0) {
    if (s.hold) return { text: 'Class paused. Resume when everyone is ready.' };
    if (s.segment?.part === 'opinion') return { text: 'Close the optional poll before discussing the totals.' };
    return { text: next ? 'Allow ' + lectureDurations(plan)[cursor] + ' min for ' + stepTitle(plan, cursor, label) : 'Invite questions and point students to Learn → Week 1.' };
  }
  if (!next) return { text: 'Plan complete. Review the exit responses in your dashboard.' };
  if (s.hold) return { text: 'Class paused. Resume when everyone is ready.' };
  if (!['results', 'lobby'].includes(s.phase))
    return { text: 'Finish the coding round first. Check the dashboard for sticking points.' };
  if (s.campaign && !s.campaign.closed)
    return { text: 'Close the activity to reveal the results before moving on.' };
  const durations = lectureDurations(plan);
  const nextMinutes = durations[cursor];
  const exitMinutes = durations[end] || 0;
  if (end > cursor && left <= exitMinutes + 1)
    return { jump: end, text: 'Save the remaining time for the exit ticket.' };
  if (paper > cursor && left <= durations[paper] + exitMinutes + 1)
    return { jump: paper, text: 'Keep ' + durations[paper] + ' min for handwritten work' +
      (exitMinutes ? ' and ' + exitMinutes + ' min for the exit ticket.' : '.') };
  const cue=teachingChoice(s);
  if(cue&&s.campaign.week===plan.week&&cue.extra&&!used?.has(cue.evidence)&&left>=nextMinutes+minutes(cue.extra)&&!['exit','paper',cue.extra].includes(next))return cue;
  const surveys = s.term?.surveys?.filter((r) => r[0] === plan.week) || [];
  const survey = surveys.at(-1);
  const weak = survey && Math.min(...survey.slice(2)) < 0.7 * survey[1];
  const practice = s.phase === 'results' && s.week === plan.week && s.active >= 3 && s.solved < 0.6 * s.active;
  const evidence = practice ? 'code/' + s.round : 'survey/' + plan.week + '/' + surveys.length;
  if (
    !used?.has(evidence) &&
    (weak || practice) &&
    left >= nextMinutes + 6 &&
    !['paper', 'exit', 'explain', 'example'].includes(next) &&
    !['example', 'explain'].includes(s.segment?.part)
  ) {
    return {
      extra: 'example',
      evidence,
      text: practice
        ? 'Fewer than 60% of active rovers solved the round. Trace together before continuing.'
        : 'A pre-lecture question was below 70%. Model one trace before moving on.',
    };
  }
  if (survey && !weak && next === 'example' && plan.steps[cursor + 1] === 'demo' && left < 35)
    return { jump: cursor + 1, text: 'All three predictions reached 70%. Go straight to the live demonstration.' };
  return {
    text:
      (!survey ? 'Follow the plan until there is enough evidence. ' : 'Continue as planned. ') +
      'Allow ' +
      nextMinutes +
      ' min for ' + stepTitle(plan, cursor, label) + '.',
  };
}
export function navigation(label, move) {
  const panel = box(),
    objective = note(''),
    advice = note(''),
    clock = node('strong'),
    extra = action('pilotSuggest', '', () => move(suggestion));
  panel.id = 'pilotPanel';
  let started,
    duration = 50,
    timer,
    suggestion,
    current;
  let stamp;
  function remember() {
    const now = [current.s.expires, started, duration].join('/');
    if (stamp === now) return;
    stamp = now;
    try {
      sessionStorage.setItem('engg1001:pilot:' + current.s.expires, JSON.stringify([started, duration]));
    } catch {
      /* session only */
    }
  }
  function tick() {
    if (!current) return;
    const { s, plan, cursor } = current;
    const left = Math.max(0, Math.ceil(duration - (Date.now() - started) / 60000));
    clock.textContent = 'Lecturer Autopilot · ' + left + ' min left';
    suggestion = advise(s, plan, cursor, left, current.used, label);
    advice.textContent = suggestion.text;
    extra.hidden = suggestion.jump === undefined && !suggestion.extra;
    extra.disabled = current.busy;
    if (!extra.hidden)
      extra.textContent = suggestion.extra
        ? suggestion.extra==='demo'?'Insert the suggested Python demonstration':suggestion.extra==='apply'?'Add a transfer check':'Add a guided trace'
        : 'Skip ahead to ' + stepTitle(plan, suggestion.jump, label);
  }
  function update(s, plan, cursor, busy, used) {
    panel.hidden = !plan;
    if (!plan) return;
    if (!current) {
      try {
        const [start, n] = JSON.parse(sessionStorage.getItem('engg1001:pilot:' + s.expires) || '[]');
        if (Number.isFinite(start) && [25, 50, 80, 110].includes(n)) {
          started = start;
          duration = n;
        }
      } catch {
        /* new timer */
      }
      started ??= Date.now();
      panel.replaceChildren(
        clock,
        objective,
        group(
          field(
            'pilotLength',
            'Lecture length',
            [25, 50, 80, 110].map((n) => [n, n + ' min']),
            duration,
            (v) => {
              duration = +v;
              remember();
              tick();
            },
          ),
          action('resetPilot', 'Restart timer', () => {
            started = Date.now();
            remember();
            tick();
          }),
        ),
        advice,
        extra,
      );
      timer = setInterval(tick, 15000);
    }
    if (current?.plan.week !== plan.week) objective.textContent = plan.week === 0 ? 'Lecture 0 · Test an AI draft and explore Code Rover.' : lectures[plan.week - 1][0];
    current = { s, plan, cursor, busy, used };
    remember();
    tick();
  }
  function clear() {
    clearInterval(timer);
    current = started = undefined;
    panel.hidden = true;
  }
  clear();
  return { panel, update, clear };
}
