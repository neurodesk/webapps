import {requires as prerequisite} from './mission-control.js';
import { node, box, group, field, disclose, action, note, codeBlock, status } from './study-tools.js';
import { brief, directions } from './field-briefs.js';
import { notebookCell, pick } from './practice-studio.js';
import { topic, traceCard } from './study-bank.js';
import { minutes } from './autopilot.js';
import { retention } from './recap.js';
import { combineModules, systems, flightPlan } from './academy-data.js';

const sum = (a) => a.reduce((a, b) => a + b, 0);

export function paceAdvice(w, pace, radar, signals, runs) {
  const n = pace ? sum(pace) : 0,
    m = radar ? sum(radar.counts) : 0;
  const sample = m >= 3 ? m : runs?.n || 0;
  const correct = m >= 3 ? radar.counts[radar.key] : runs?.correct;
  const earlier = prerequisite[w - 1] || 1;
  if (signals >= 3 || (n >= 3 && pace[0] * 3 >= n))
    return [
      'Slow down',
      'At least three requests for explanation or a third of pace replies asking for time. Give pairs 90 seconds to trace one line together.',
    ];
  if (sample >= 3 && correct < sample * 0.6)
    return [
      'Revisit W' + earlier + ' · ' + topic(earlier),
      'Fewer than 60% of ' + sample + ' responses succeeded. ' + directions[earlier - 1],
    ];
  if (sample >= 3 && correct >= sample * 0.85 && n >= 3 && pace[2] * 2 >= n)
    return [
      'Stretch the class',
      'At least 85% succeeded and half of pace replies ask for more. Change a boundary input and ask for a counterexample.',
    ];
  if (n > 0 && n < 3)
    return [
      n === 1 ? '1 pace response' : '2 pace responses',
      pace[0] ? 'Someone needs more time. Pause for a moment before moving on.' : 'Check in with the room before changing pace.',
    ];
  return [
    'Keep the current pace',
    sample >= 3
      ? 'Ask one pair to justify their approach before continuing.'
      : n ? 'Check for questions before moving on.' : 'No pace responses yet.',
  ];
}

export function tutorPractice(w) {
  const t = brief(w),
    result = status('trainingResult'),
    lesson = box(),
    score = node('strong');
  const options = (values, index) => values.map((_, i) => values[(i - index + 3) % 3]);
  const i = w % 3,
    j = (w + 1) % 3;
  const first = pick(
    'tutorProbe',
    'How would you investigate?',
    options([directions[w - 1], directions[w % 14], directions[(w + 5) % 14]], i),
    () => {},
  );
  const second = pick(
    'tutorHint',
    'How would you respond?',
    options([t.why, brief((w % 14) + 1).why, brief(((w + 5) % 14) + 1).why], j),
    () => {},
  );
  const explain = notebookCell('tutorExplain', 'Your own short explanation', '', undefined, 3);
  explain.placeholder = 'Ask an open question. Choose a counterexample and invite the student to predict it.';
  first.querySelector('select').addEventListener('change', () => {
    lesson.hidden = model.hidden = true;
    result.textContent = '';
  });
  const ask = action('coachStudent', 'Ask the student', () => {
    const v = first.querySelector('select').value;
    if (v === '') {
      result.textContent = 'Choose a diagnostic question.';
      return;
    }
    result.textContent =
      +v === i
        ? 'That targets this mistake.'
        : 'That could help with another topic. Try asking “' + directions[w - 1] + '”';
    lesson.hidden = false;
    score.textContent = '';
  });
  lesson.append(
    node('strong', 'Student · “I tried it on one example. I thought that was enough.”'),
    codeBlock(t.tests),
    second,
    explain,
    action('tutorCompare', 'Compare my coaching', () => {
      const answer = second.querySelector('select').value;
      if (answer === '' || !explain.value.trim()) {
        score.textContent = 'Pick a hint and write a short explanation to compare.';
        return;
      }
      const mark = Number(first.querySelector('select').value === String(i)) + Number(+answer === j);
      score.textContent =
        mark +
        '/2 decisions · ' +
        t.why +
        ' Ask “' +
        directions[w - 1] +
        '” Then ask them to predict the result for a new input. Self-check your explanation for a question, a boundary case and time for the student to answer.';
      model.hidden = false;
    }),
    score,
  );
  const model = disclose('Compare two working approaches', ...t.solutions.map(codeBlock));
  model.hidden = lesson.hidden = true;
  lesson.append(model);
  return disclose(
    'Tutor training simulator · W' + w,
    note('Fictional consultation · ' + t.goal),
    codeBlock(t.prefix + t.fault),
    first,
    ask,
    result,
    lesson,
  );
}

// Local teaching rehearsal. Stable cohorts allow a lecturer to compare two
// timelines with identical starting assumptions. No real seats or messages.
export function practicePlan(steps, n, readiness, outage, repair = -1, week = 1) {
  const roster = Array.from({ length: n }, (_, id) => ({
    id,
    skill: (id * 37 + 11) % 100,
    connected: true,
    tried: 0,
  }));
  let elapsed = 0;
  return steps.map((id, i) => {
    const duration = minutes(id),
      start = elapsed;
    elapsed += duration;
    let active = 0,
      answered = 0,
      correct = 0;
    const observe = ['example', 'intro', 'explain', 'demo'].includes(id);
    const loss = outage && i === Math.floor(steps.length / 2);
    for (const student of roster) {
      student.connected = !loss || student.id % 4 !== 0;
      if (!student.connected) continue;
      active++;
      if (observe) continue;
      if ((student.id * 17 + i * 3) % 100 >= 95) continue;
      answered++;
      const hits =
        student.skill < readiness + Math.min(12, student.tried * 3) + (repair >= 0 && i > repair ? 12 : 0);
      if (hits) correct++;
      student.tried++;
    }
    const pace = answered ? [answered - correct, Math.ceil(correct / 2), Math.floor(correct / 2)] : null;
    const advice = paceAdvice(week, pace, null, 0, { n: answered, correct });
    return {
      id,
      start,
      elapsed,
      active,
      answered,
      correct,
      loss,
      observe,
      advice: observe ? 'Model a worked example' : advice[0],
    };
  });
}
export function dressRehearsal(week, plan, choices) {
  let size = 1000,
    readiness = 55,
    outage = true,
    rows,
    index = 0,
    repair = -1;
  const stage = box(),
    summary = box();
  function show() {
    const r = rows[index],
      q = traceCard(week, 4);
    const current = choices.find(([id]) => id === r.id)?.[1] || r.id;
    const move = action('simAdvance', index === rows.length - 1 ? 'Review whole plan' : 'Next activity', () => {
      if (index === rows.length - 1) {
        summary.hidden = false;
        summary.scrollIntoView({ block: 'nearest' });
        return;
      }
      index++;
      show();
    });
    const bar = node('progress');
    bar.max = size;
    bar.value = r.active;
    bar.setAttribute('aria-label', 'Connected seats');
    stage.replaceChildren(
      node(
        'strong',
        'Step ' +
          (index + 1) +
          ' of ' +
          rows.length +
          ' · ' +
          current +
          ' · ' +
          r.start +
          '–' +
          r.elapsed +
          ' min',
      ),
      bar,
      note(r.active + ' of ' + size + ' connected' + (r.loss ? ' · outage · reconnecting next step' : '')),
      note(
        r.observe
          ? 'Demonstration · no submission'
          : r.answered + ' replies · ' + r.correct + ' simulated successes',
      ),
      note(r.advice),
      ...(r.observe || repair === index ? [codeBlock(q.code), note(q.steps.map((s) => s[1]).join(' '))] : []),
      group(
        action('simBack', 'Previous', () => {
          index = Math.max(0, index - 1);
          show();
        }),
        action('simRepair', 'Model a guided retry', () => {
          repair = index;
          run(false);
        }),
        move,
      ),
    );
    summary.replaceChildren(
      node('strong', 'Full rehearsal · ' + rows.at(-1).elapsed + ' minutes'),
      ...rows.map((r) =>
        note(
          r.start +
            ' min · ' +
            (choices.find(([k]) => k === r.id)?.[1] || r.id) +
            ' · ' +
            r.active +
            ' online · ' +
            (r.observe ? 'observe' : r.correct + '/' + r.answered + ' successful'),
        ),
      ),
    );
  }
  function run(reset = true) {
    if (reset) {
      index = 0;
      repair = -1;
    }
    rows = practicePlan([...plan.steps], size, readiness, outage, repair, week);
    index = Math.min(index, rows.length - 1);
    summary.hidden = true;
    show();
  }
  return disclose(
    'Full lecture rehearsal · up to 1,000 virtual students',
    note(
      'Uses this plan locally. Assumes 95% participation, small gains with repetition and a 12-point boost after a guided retry. Illustrative only. No network or real class data.',
    ),
    group(
      field(
        'practiceSize',
        'Virtual students',
        [24, 100, 360, 800, 1000].map((n) => [n, String(n)]),
        size,
        (v) => (size = +v),
      ),
      field(
        'practiceSkill',
        'Starting success',
        [
          [35, '35%'],
          [55, '55%'],
          [85, '85%'],
        ],
        readiness,
        (v) => (readiness = +v),
      ),
      field(
        'practiceLoss',
        'Midpoint Wi-Fi',
        [
          [1, 'Drop a quarter for one step'],
          [0, 'Stay connected'],
        ],
        1,
        (v) => (outage = !!+v),
      ),
    ),
    group(
      action('simBegin', 'Start rehearsal', () => run()),
      action('simAll', 'Simulate full lecture', () => {
        run();
        summary.hidden = false;
      }),
    ),
    stage,
    summary,
  );
}
export function conceptTrends(data) {
  const groups = retention(data),
    records = Object.values(data.records);
  return groups
    .map(({ week, stages }) => {
      const measured = stages.map((s) => (s.votes >= 3 ? Math.round((100 * s.correct) / s.votes) : null));
      const [first, second, later] = measured;
      // Consider the latest streak of weak days only. Pool all classes
      // for a day to avoid depending on insertion order after an import.
      const byDay = new Map();
      for (const r of records)
        for (const n of r.insights || []) {
          if (n.level !== 1 || n.week !== week || n.votes < 3) continue;
          const day = byDay.get(n.day) || { n: 0, correct: 0 };
          day.n += n.votes;
          day.correct += n.correct;
          byDay.set(n.day, day);
        }
      const days = [...byDay].sort(([a], [b]) => a - b);
      const last = days.at(-1);
      const weak = days.slice(1 + days.findLastIndex(([, d]) => d.correct >= 0.7 * d.n));
      const repeated = weak.length >= 2 && last[0] - weak[0][0] >= 7;
      const recovered =
        last && last[1].correct >= 0.7 * last[1].n && days.some(([, d]) => d.correct < 0.7 * d.n);
      const action = repeated
        ? 'Recurring difficulty · revisit prerequisite W' + prerequisite[week - 1]
        : later != null && later < 70
        ? 'Revisit after the gap'
        : recovered
        ? 'Latest follow-up reached 70% · check again after a gap'
        : second != null && second < 70
        ? 'Rehearse one more example'
        : first != null && second != null && second > first
        ? 'Higher follow-up · test transfer'
        : 'Collect another example';
      return { week, measured, stages, action };
    })
    .filter((row) => row.measured.some((n) => n !== null));
}
export function conceptPanel(data) {
  const rows = conceptTrends(data),
    modules = combineModules(data.records),
    plan = flightPlan(modules);
  return disclose(
    'Concept trends and flight readiness',
    note(
      'Aggregate accuracy. Groups may differ across stages. This cannot establish a teaching effect. A recurring flag needs a run of daily follow-ups below 70% spanning at least a week. A day at 70% or above resets it.',
    ),
    ...rows.map(({ week, measured, stages, action }) =>
      box(
        node('strong', 'W' + week + ' · ' + topic(week)),
        ...measured.flatMap((value, i) => {
          if (value === null) return [];
          const bar = node('progress'),
            label = ['Initial', 'Follow-up', '7+ days'][i];
          bar.max = 100;
          bar.value = value;
          bar.setAttribute('aria-label', label + ' W' + week);
          return [group(note(label), bar, note(value + '% · n = ' + stages[i].votes))];
        }),
        note(action),
      ),
    ),
    ...(!rows.length ? [note('Run a concept check with three or more responses.')] : []),
    node('strong', 'Flight manifest · ' + modules.filter(Boolean).length + '/14'),
    note(
      plan.missing.length
        ? 'To build · ' + plan.missing.map((w) => 'W' + w + ' ' + systems[w - 1]).join(' / ')
        : 'Range · ' + plan.range + ' km',
    ),
  );
}
