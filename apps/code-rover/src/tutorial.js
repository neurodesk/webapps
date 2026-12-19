import { tutorKit } from './weekly.js';
import { missions } from './missions.js';
import { $, node, action, note, box, group, disclose, field } from './study-tools.js';
import { insights, slide, slides } from './seminar.js';
import { responseStats, teaching, prompts } from '../live/seminar.js';

export function teachingExample(mission) {
  $('debrief').open = false;
  $('tutorWeek').textContent = 'ENGG1001 · Week ' + mission.week + ' · ' + mission.site;
  $('tutorTitle').textContent = mission.title;
  $('tutorGoal').textContent = mission.goal;
  $('project').textContent = (mission.stdin ? '# Use ' + mission.stdin + ' for the input\n' : '') + mission.starter;
  $('poll').textContent = mission.predict[0];
  $('pollOptions').replaceChildren(...mission.predict[1].map((value, i) =>
    node('span', 'ABC'[i] + ' · ' + value, 'rover-choice')));
  $('tutorAnswer').textContent = mission.predict[3];
  $('partner').textContent = 'Discuss in pairs. ' + mission.pair;
  tutorial(mission.week);
}

function tutorial(w) {
  const m = missions[w - 1];
  const plan = disclose('Tutor plan · 50 minutes · ' + m.topic);
  const agenda = [
    ['0–5', 'Orient', m.goal],
    ['5–12', 'Model one step', m.idea],
    ['12–20', 'Think, pair, share', m.predict[0] + ' Take a private vote and let each partner explain. Then vote again.'],
    ['20–33', 'Code in pairs', m.hints[0] + ' Change driver at minute 26.'],
    ['33–40', 'Check understanding', m.pair],
    ['40–47', 'Transfer to paper', m.paper[0]],
    ['47–50', 'Exit ticket', 'Show the three predictions to the class. Revisit the least successful step at the next class.'],
  ];
  const list = node('div', '', 'rover-stack');
  for (const [time, title, task] of agenda) list.append(box(node('strong', time + ' min · ' + title), node('span', task)));
  list.append(disclose('Private tutor notes · reveal away from the projector',
    node('p', m.predict[3]), node('p', m.hints[1]), node('p', m.paper[1])));
  plan.append(list);
  const rehearsal = disclose('Rehearse a lecture with simulated students');
  const stage = node('div', '', 'rover-stack');
  const analytics = node('div', '', 'rover-stack');
  const tools = node('div', '', 'rover-stack nd-report-form');
  let room, seats;
  function reset(size) {
    room = { weeks: [], phase: 'lobby' };
    seats = Array.from({ length: size }, () => ({ turns: [] }));
    show('intro');
  }
  function show(part) {
    const context = { phase: 'lobby', round: 0 };
    teaching(room, null, { ...context, type: 'slide', step: room.segment?.id || 0, part, week: w });
    const cards = prompts(room.segment);
    if (cards.length) {
      seats.forEach((seat, i) => {
        const values = cards.map((card, k) => (i + 3 * k) % 10 < (part === 'check' ? 5 : 8) ? card.answer : '-999');
        teaching(room, seat, { ...context, type: 'respond', step: room.segment.id, values });
      });
    }
    stage.replaceChildren(slide(room.segment));
    analytics.replaceChildren(...(cards.length ? [insights(responseStats(room, seats), w, () => show('explain'))] : []));
  }
  tools.append(note('Local simulation · No room is created. Try first check, explain again and second check.'),
    field('demoSize', 'Synthetic class size', [12, 60, 800, 1000].map(n => [n, n + ' students']), 12, v => reset(Number(v))),
    group(...slides.slice(0, -1).map(([part, name]) => action('demo-' + part, name, () => show(part)))), stage, analytics);
  rehearsal.append(tools);
  reset(12);
  $('teachingPlan').replaceChildren(tutorKit(w), plan, rehearsal);
}
