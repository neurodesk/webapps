import {
  isWorld,
  networkForecast,
  bonus,
  stormProfile,
  faults,
  targets,
  simulate,
  exchange,
  settlement,
} from './world.js';
import {validTrials,trialLines} from './odyssey-live.js';
import { minutes } from './autopilot.js';
import { isPresentation, lectureDurations } from './lecture-run.js';
import { stages } from './festival.js';
import { topic, traceCard } from './study-bank.js';
import { stageExercise } from './crew-practice.js';
import { networkQuestion } from './revision-plan.js';
import { evidenceReport } from './teaching-kit.js';

export function simulationPlan(week) {
  const mode =
    week === 8 ? 'floodWatch' : week % 4 === 0 ? 'designStorm' : week % 2 === 0 ? 'smartCity' : 'marsWorks';
  return ['intro', 'check', 'demo', mode, 'explain', 'retry', 'paper', 'exit'];
}
export function rehearse(plan, n, accuracy, disruption, incident = 1, works) {
  const timings = plan.week === 0 || isPresentation(plan) ? lectureDurations(plan) : null;
  let random = (plan.week * 713 + n) >>> 0;
  const draw = () => (random = (Math.imul(random, 1664525) + 1013904223) >>> 0) / 4294967296;
  const seats = Array.from({ length: n }, (_, i) => ({ desk: i % 4, absent: draw() * 100 < disruption }));
  let elapsed = 0,
    last = 100;
  const result = [];
  for (const [i, step] of plan.steps.entries()) {
    const fork = step === 'fork';
    const id = fork ? plan.forks[i][last < 70 ? 0 : 1] : step;
    const start = elapsed;
    elapsed += timings ? timings[i] : minutes(id);
    const interrupted = disruption > 0 && i === Math.floor(plan.steps.length / 2);
    const present = seats.filter((s) => !(interrupted && s.absent));
    const count = present.length;
    const evaluated = !['intro', 'demo', 'brief', 'paper', 'example', 'explain', 'exit', 'opinion'].includes(
      id,
    );
    const phases = stages[id]?.length || 1;
    const rows = [];
    const mars = id === 'marsWorks' ? works : undefined;
    let initial = [0, 6 + Math.floor(bonus(mars) / 3), 0],
      money = [8, 8, 8, 8];
    for (let j = 0; j < phases; j++) {
      const checks =
        evaluated &&
        !(id === 'designStorm' && j < 2) &&
        !(id === 'mayday' && (j === 0 || j === 3)) &&
        !(j === 0 && ['universe', 'sabotage'].includes(id));
      const perDesk = [0, 0, 0, 0],
        votes = [0, 0, 0, 0];
      for (const s of present) {
        perDesk[s.desk]++;
        if (draw() * 100 < accuracy) votes[s.desk]++;
      }
      const hits = votes.reduce((a, b) => a + b, 0);
      if (checks && count >= 3) last = (100 * hits) / count;
      let note = '';
      if (isWorld(id) && !(id === 'designStorm' && j < 2)) {
        // Rehearse an early, standard-traffic storm. With no override the first stock scenario wins.
        const choice = id === 'designStorm' ? Math.max(0, incident - 1) * 2 : undefined;
        const rows = networkForecast(plan.week, j, id, choice);
        const plans = perDesk.map((members, k) =>
          targets(rows, k).map((x) => (members < 3 ? x : Math.round((x * votes[k]) / members))),
        );
        const orders = perDesk.map((members, k) =>
          members < 3 ? [0, 1] : [k === 0 ? 1 : k === 3 ? -1 : 0, 2],
        );
        const trade = exchange(orders, money, j);
        money = trade.money;
        const forecastState = {
          rows,
          plans,
          initial,
          delta: trade.delta,
          works: mars,
          ...(id === 'designStorm' ? stormProfile(choice) : { fault: j === 0 ? 0 : incident, peak: 2 + j }),
        };
        const initialCharge = initial[1];
        const r = simulate(forecastState);
        initial = r.end;
        note =
          faults[forecastState.fault] +
          ' · ' +
          (mars ? 'Start ' + initialCharge + ' kWh · ' : '') +
          r.reliable +
          '/8 reliable hours · ' +
          perDesk.filter((x) => x < 3).length +
          ' backup desks · ' +
          trade.trades.length +
          ' trades';
      }
      rows.push({ label: stages[id]?.[j], hits: checks ? hits : null, n: count, note });
    }
    result.push({ id, fork, start, end: elapsed, interrupted, rows, detail: plan.pages?.[i] });
  }
  return result;
}
export function latestEvidence(items) {
  const rows = new Map();
  for (const r of items) if (r.n >= 3) rows.set([r.week, r.game, r.stage, r.label].join('/'), r);
  return [...rows.values()].sort((a, b) => a.hits / a.n - b.hits / b.n);
}
export function revisionPack(items, requestedWeek, key = false) {
  const title = 'ENGG1001 · ' + (key ? 'Lecturer key' : 'After-class practice');
  const targets = latestEvidence(items).slice(0, 5);
  if (!targets.length) targets.push({ week: requestedWeek });
  return [
    title,
    'Ungraded practice. Predict first, then check in Python.',
    '',
    ...targets.flatMap((r, i) => {
      const w = r.week,
        ex = r.game ? stageExercise(r.game, r.stage, w) : traceCard(w, 6 + i);
      const q = networkQuestion(w, 17 + w + i * 21);
      return [
        i + 1 + '. Week ' + w + ' · ' + topic(w),
        ex.code,
        key
          ? 'Output · ' + ex.answer + '\n' + (ex.why || ex.steps.map((s) => s[1]).join(' '))
          : 'Write the output. Identify the step that determines it.',
        q.question,
        key ? q.working + ' → ' + q.answer + ' · ' + q.why : 'Show your working and check the units.',
        '',
      ];
    }),
  ].join('\n');
}
export function learningReport(data) {
  const lines = [
    'ENGG1001 · Semester teaching report',
    'Matched volunteers only. Separate groups may differ. Each cell shows correct / replies. These observations cannot establish teaching effects.',
  ];
  for (const r of evidenceReport(data.records)) {
    const count = (n) => n + '/' + r.n;
    lines.push(
      'W' +
        r.week +
        ' · ' +
        (r.later === null ? 'immediate pairs' : 'seven-day group') +
        ' · initial ' +
        count(r.first) +
        ' · after ' +
        count(r.second) +
        (r.later === null ? '' : ' · 7+ days ' + count(r.later)),
    );
  }
  if (lines.length === 2) lines.push('No matched group of at least three responses.');
  lines.push(
    '',
    'Separate class checks · initial | follow-up | days 7–27 | day 28 or later. Clock starts at the first eligible initial check. Groups and participants may differ. A repeated difficulty is a reason to investigate, not an individual diagnosis.',
  );
  for (let w = 1; w <= 14; w++) {
    const counts = [
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
    ];
    const checks = Object.values(data.records)
      .flatMap((r) => r.insights || [])
      .filter((x) => x.week === w && x.votes >= 3);
    const first = Math.min(...checks.filter((x) => x.level === 0).map((x) => x.day));
    for (const x of checks) {
      if (x.level === 2 && x.day < first + 7) continue;
      const band=x.level===2&&x.day>=first+28?3:x.level;
      counts[band][0] += x.correct;
      counts[band][1] += x.votes;
    }
    const revisit=counts[1][1] && counts[1][0]*10>=7*counts[1][1] && counts.slice(2).some(([ok,n])=>n>=3&&ok*10<n*7);
    if(revisit)lines.push('W'+w+' · check for a returning difficulty. Compare the later prompt with the follow-up.');
    lines.push(
      'W' + w + ' · ' + topic(w) + ' · ' + counts.map(([ok, n]) => (n ? ok + '/' + n : '—')).join(' | '),
    );
  }
  lines.push('', 'Two explanations · voluntary participation. Both approaches need five completed pairs. No winner is inferred.');
  for(const record of Object.values(data.records)){
    for(const r of record.trials||[])if(validTrials([r]))lines.push('Week '+r[0],...trialLines(r));
  }
  lines.push('', 'Mars best shifts per week · ' + [...settlement(data.records)].join(' '));
  return lines.join('\n');
}
