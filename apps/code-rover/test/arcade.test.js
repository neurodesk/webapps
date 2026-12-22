import { test } from 'node:test';
import assert from 'node:assert/strict';
import { change, newRoom, newSeat, summary, expireTurn } from '../live/engine.js';
import { sample, validateLesson, brief, customMission, formula } from '../src/lesson.js';
import { badges } from '../src/garage.js';
import { puzzles, shuffle, papers, questions } from '../src/challenges.js';
import { score, notebook } from '../src/flight.js';
import { bossInfo } from '../src/boss.js';

test('Scramble always preserves pieces, starts unsolved and awards XP independently', () => {
  const data = {};
  assert.equal(puzzles.length, 14);
  for (const { week, lines } of puzzles) {
    const sorted = lines.map((_, i) => i);
    for (const random of [() => 0, () => 0.999999, Math.random]) {
      const mix = shuffle(lines, random);
      assert.notDeepEqual(mix, sorted);
      assert.deepEqual(mix.sort((a, b) => a - b), sorted);
    }
    data['week-' + week] = { scrambled: true };
  }
  assert.deepEqual(score(data), { xp: 280, rank: 'Cadet', solved: 0, predicted: 0 });
  assert.ok(badges(data).some(([name, , earned]) => name === 'Order restored' && earned));
  assert.equal(questions.length, 14);
  assert.deepEqual(papers.slice(0, -1).flatMap(p => p[1]), papers.at(-1)[1]);
  assert.equal(new Set(puzzles.map(p => bossInfo(p.week).name)).size, 4);
});

test('a numeric function is reconstructed from data and a published brief has no answer key', () => {
  const saved = validateLesson({ ...sample, solution: 'not published', setup: 'not executed' });
  assert.deepEqual(saved, sample);
  assert.equal(formula('(x - 1.2) * 5 // 2 % 3'), '(x - 1.2) * 5 // 2 % 3');
  for (const wrong of ['x**2', 'print(x)', 'x\npass', 'x +', 'x(2)', '(x', '00', 'x; 0', 'x.__class__', '1e9']) {
    assert.throws(() => formula(wrong));
  }
  for (const incorrect of [{ cases: [[0, 1], [0, 2], [2, 3]] }, { cases: [[0, '4'], [1, 2], [2, 3]] },
    { answer: 10000 }, { title: '' }, { starter: '1/2\nx' }, { correct: 3 }, { choices: ['0', '1', '0'] }]) {
    assert.throws(() => validateLesson({ ...sample, ...incorrect }));
  }
  const assignment = brief(saved);
  for (const key of ['solution', 'correct', 'answer', 'finish', 'reason', 'setup']) assert.ok(!(key in assignment));
  const task = customMission({ ...assignment, title: '*sample*' });
  assert.equal(task.checks.length, 3);
  assert.equal(JSON.parse(notebook(task, task.starter)).cells[0].cell_type, 'raw');
});

function exercise() {
  const room = newRoom('private', 0);
  const seats = [newSeat(1), newSeat(2), newSeat(3)];
  const ids = new Set(seats.map(s => s.id));
  const send = (seat, type, fields = {}) => change(room, seat, {
    type, phase: room.phase, round: room.weeks.length, ...fields,
  }, 100, ids);
  const report = () => summary(room, seats, ids, 100);
  return { room, seats, send, report };
}

test('paired polls keep answers and correctness private, compare matched voters and score the final choice once', () => {
  const { room, seats: [a, b, c], send, report } = exercise();
  const start = { week: 1, lesson: sample, pair: true, teams: 2, boss: true, minutes: 2 };
  assert.ok(!send(null, 'start', { ...start, lesson: { ...sample, answer: -1 } }));
  assert.ok(!send(null, 'start', { ...start, hunt: true }));
  assert.ok(!send(null, 'start', { ...start, boss: 'yes' }));
  assert.ok(send(null, 'start', start));
  const concealed = () => {
    for (const snapshot of [report().stage, report().student(a)]) {
      for (const name of ['answer', 'comparison', 'counts', 'reason', 'assignment', 'lesson']) assert.ok(!(name in snapshot));
      assert.ok(snapshot.teams.every(t => t.score === 0));
    }
    assert.ok(report().host.rows.every(r => r.score === 0));
    assert.equal(report().host.history[0].comparison, null);
  };
  assert.ok(send(a, 'vote', { choice: 1 }));
  assert.ok(send(b, 'vote', { choice: 0 }));
  assert.ok(send(b, 'vote', { choice: 2 }));
  assert.equal(report().student(b).me.choice, 2);
  assert.equal(report().stage.voted, 2);
  assert.ok(!send(null, 'reveal'));
  concealed();
  assert.ok(send(null, 'discuss'));
  assert.ok(!send(c, 'vote', { choice: 2 }));
  assert.ok(!send(c, 'revote'));
  assert.ok(!send(null, 'reveal'));
  concealed();
  assert.ok(send(null, 'revote'));
  assert.equal(report().student(a).me.voted, false);
  assert.ok(!send(a, 'vote', { choice: 0, phase: 'vote' }));
  assert.ok(send(a, 'vote', { choice: 0 }));
  assert.ok(send(a, 'vote', { choice: 2 }));
  assert.ok(send(a, 'vote', { choice: 0 }));
  assert.ok(send(c, 'vote', { choice: 0 }));
  concealed();
  assert.ok(send(null, 'reveal'));
  assert.deepEqual(report().stage.comparison, { limited: true });
  assert.deepEqual(report().student(b).comparison, { limited: true });
  assert.deepEqual(report().host.history[0].comparison, { n: 1, before: 0, after: 1 });
  assert.equal(report().student(b).me.score, 0);
  assert.equal(report().student(a).me.score, 10);
  assert.equal(report().student(c).me.score, 10);
  assert.equal(report().stage.hp, 2);
  assert.equal(report().stage.answer, 0);
  assert.deepEqual(report().stage.assignment, brief(sample));
  assert.equal(report().stage.assignment.answer, undefined);
  assert.equal(report().stage.assignment.solution, undefined);
  const run = { week: 1, mask: 7, attempt: 1 };
  assert.ok(!send(a, 'run', run));
  assert.ok(!send(a, 'run', { ...run, custom: true, mask: 8 }));
  assert.ok(send(a, 'run', { ...run, custom: true }));
  assert.ok(send(a, 'run', { ...run, custom: true, attempt: 2 }));
  assert.equal(report().stage.solved, 1);
  assert.equal(report().student(a).me.problem, sample.finish);
  assert.equal(report().student(a).me.answer, undefined);
  assert.ok(send(a, 'answer', { attempt: 1, answer: sample.answer }));
  assert.equal(report().student(a).me.score, 60);
  assert.ok(send(c, 'run', { ...run, custom: true }));
  assert.equal(report().stage.solved, 2);
  assert.ok(expireTurn(room, room.deadline));
  assert.ok(send(null, 'start', { week: 2, minutes: 0 }));
  assert.equal(report().stage.hp, undefined);
  assert.equal(report().stage.assignment, undefined);
  assert.equal(report().stage.solved, 0);
  assert.equal(report().student(a).me.score, 60);
  assert.ok(!send(null, 'discuss'));
  assert.ok(send(null, 'reveal'));
});

test('a boss round without crews has a fixed class target and is compatible with existing rooms', () => {
  const { room, seats, send, report } = exercise();
  delete room.modes;
  delete room.hunts;
  assert.ok(send(null, 'start', { week: 8, minutes: 0, boss: true, hunt: true }));
  assert.ok(send(null, 'reveal'));
  seats.push(newSeat(4), newSeat(5));
  assert.equal(report().stage.hp, 2);
  const restored = summary(JSON.parse(JSON.stringify(room)), seats, new Set([1]), 100);
  assert.equal(restored.stage.hp, 2);
  assert.ok(restored.stage.boss);
  assert.equal(restored.stage.teams.length, 0);
});
