import { test } from 'node:test';
import assert from 'node:assert/strict';
import { missions } from '../src/missions.js';
import { completion, score, notebook, routeLesson, explainError } from '../src/flight.js';

test('the proposed teaching weeks and revision each have a complete, independent lesson', () => {
  assert.equal(missions.length, 14);
  for (const [index, mission] of missions.entries()) {
    assert.equal(mission.id, 'week-' + (index + 1));
    assert.equal(mission.week, index + 1);
    assert.notEqual(mission.starter, mission.solution);
    assert.ok(mission.checks.length >= 2);
    assert.ok(mission.hints.length >= 2);
    assert.ok(mission.why && mission.pair && mission.pair.length <= 90);
    assert.ok(mission.paper[0] && mission.paper[1]);
    const [, options, answer, reasoning] = mission.predict;
    assert.ok(options[answer] && reasoning);
    const data = JSON.parse(notebook(mission, mission.solution));
    assert.equal(data.nbformat, 4);
    assert.equal(data.cells[1].source, mission.solution);
    assert.equal(data.cells[3].source.match(/^assert /gm).length, mission.checks.length);
  }
});

test('awards count distinct weekly achievements and exclude bonus data', () => {
  const progress = { route: { solved: true } };
  assert.equal(score(progress).xp, 0);
  for (const { id } of missions) {
    progress[id] = { predicted: true, solved: true };
  }
  assert.deepEqual(score(progress), { xp: 840, solved: 14, predicted: 14, rank: 'Commander' });
  assert.ok(completion(progress).every(([, , earned]) => earned));
  progress['week-8'].solved = false;
  assert.equal(score(progress).xp, 790);
  assert.equal(completion(progress).filter(([, , earned]) => !earned).length, 1);
});

test('an imported notebook includes only numeric coordinates, with no original row metadata', () => {
  const lesson = routeLesson('name,y,x\nsecret,0,0\nother,4,3');
  assert.equal(lesson.setup, 'points = [[0,0],[3,4]]');
  const result = JSON.parse(notebook(lesson, lesson.starter));
  assert.equal(result.cells[1].source, lesson.setup);
  assert.ok(result.cells[3].source.includes('Check your work'));
  assert.doesNotMatch(JSON.stringify(result), /secret|other/);
  assert.match(lesson.checks[0][1], /length - 5/);
  assert.equal(routeLesson('x\ty\r\n0\t1\r\n0\t4').setup, 'points = [[0,1],[0,4]]');
  for (const bad of ['', 'x,y\n4,3', 'y,z\n1,2\n1,2', 'x,y\n,2\n0,3', 'x,y\n1,2\n3,NaN', 'x,y\n1,2\n3,print(1)']) {
    assert.throws(() => routeLesson(bad));
  }
});

test('Python mistakes prompt a concrete next step', () => {
  assert.match(explainError('NameError'), /spelling/);
  assert.match(explainError('IndentationError'), /four spaces/);
  assert.match(explainError('TypeError'), /type\(value\)/);
});
