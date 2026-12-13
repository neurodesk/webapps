import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { Course, recordFinish, trackRecord } from "../src/course.js";
import { Flight } from "../src/flight.js";
import { clearSight } from "../src/chase.js";
import { humanChallenge } from "../src/navigation-map.js";
import { TRACKS } from "../src/race.js";
import { network, volume } from "../test-fixtures/human.js";

for (const track of TRACKS) {
  test(`${track.name} rings fit the real lumen, count once and are reachable`, () => {
    const challenge = humanChallenge(network, volume, track);
    const course = new Course(challenge, volume);
    assert.ok(course.rings.length >= 4);
    for (const { normal, position, radius } of course.rings) {
      const axis = normal.clone().cross(new THREE.Vector3(0, 1, 0)).normalize();
      for (let step = 0; step < 32; step++) {
        const edge = position.clone().addScaledVector(axis, radius);
        assert.ok(clearSight(volume, position, edge), "no hidden ring segments");
        axis.applyAxisAngle(normal, Math.PI / 16);
      }
    }
    for (let i = 1; i < challenge.path.length; i++) {
      const from = challenge.path[i - 1];
      const to = challenge.path[i];
      const aim = course.locate(from);
      assert.ok(aim && clearSight(volume, from, course.ahead));
      assert.ok(aim.dot(challenge.directions[i - 1]) > 0, "guide points forward");
      assert.ok(course.progress < 1);
      course.collect(from, to);
      assert.equal(course.collect(to, from), false, "no double counting on reversal");
    }
    assert.equal(course.collected, course.rings.length);
    course.locate(challenge.target);
    assert.equal(course.progress, 1);
    course.locate(challenge.path[0]);
    assert.equal(course.progress, 0, "progress follows the player back");
  });
}

test("boost is bounded, frame-rate independent and recharged only by a hit", () => {
  const course = new Course(humanChallenge(network, volume), volume);
  assert.equal(course.boost(1, 1, false), 1);
  assert.equal(course.boost(1, 3, true), 3);
  assert.equal(course.fuel, 1);
  assert.equal(course.boost(1, 1, true), 3);
  assert.ok(Math.abs(course.boost(1, 1, true) - 2.2) < 1e-6);
  assert.equal(course.boost(0.01, 1, true), 1);
  assert.equal(course.fuel, 0);
  const { position, normal, radius } = course.rings[0];
  const cross = (point) => course.collect(
    point.clone().addScaledVector(normal, -0.12),
    point.clone().addScaledVector(normal, 0.12),
  );
  const right = normal.clone().cross(new THREE.Vector3(0, 1, 0)).normalize();
  assert.ok(!cross(position.clone().addScaledVector(right, radius * 1.1)));
  assert.equal(course.fuel, 0);
  assert.ok(cross(position));
  assert.equal(course.fuel, 1);
  for (let i = 0; i < 96; i++) course.boost(1 / 60, 1, true);
  assert.equal(course.fuel, 0);
  assert.equal(course.boost(1 / 60, 1, true), 1);
  assert.equal(cross(position), false);
  assert.equal(course.collected, 1);
});

test("a nearby track across an opaque wall cannot guide or refill the sub", () => {
  const blocked = { ...volume, surfaceClear: () => false };
  const course = new Course(humanChallenge(network, volume), blocked);
  const { position, normal } = course.rings[0];
  assert.equal(course.locate(position), null);
  assert.equal(course.collect(position.clone().addScaledVector(normal, -0.05), position), false);
});

test("the Trunk run guide takes the narrow fork and still leaves rings to aim for", () => {
  const challenge = humanChallenge(network, volume);
  const course = new Course(challenge, volume);
  const flight = new Flight();
  const position = challenge.path[0].clone();
  const heading = challenge.directions[0].clone();
  const up = new THREE.Vector3(0, 1, 0);
  up.addScaledVector(heading, -up.dot(heading)).normalize();
  for (let frame = 0; frame < 1500 && position.distanceTo(challenge.target) > 0.35; frame++) {
    const before = position.clone();
    const result = flight.step(volume, position, heading, up, {
      routeAim: course.locate(position), dt: 1 / 30, cruise: 1,
    });
    assert.ok(!result.blocked && clearSight(volume, before, position));
    course.collect(before, position);
  }
  assert.ok(position.distanceTo(challenge.target) <= 0.35);
  assert.ok(course.collected > 0 && course.collected < course.rings.length);
});

test("Grand tour retains the original wall steering at racing speeds", () => {
  const challenge = humanChallenge(network, volume, TRACKS[2]);
  const course = new Course(challenge, volume);
  const replay = (cruise, useGuide) => {
    const flight = new Flight();
    const position = challenge.path[0].clone();
    const heading = challenge.directions[0].clone();
    const up = new THREE.Vector3(0, 1, 0);
    up.addScaledVector(heading, -up.dot(heading)).normalize();
    for (let frame = 0; frame < 120; frame++) {
      flight.step(volume, position, heading, up, {
        dt: 1 / 60, cruise, routeAim: useGuide ? course.locate(position) : null,
      });
    }
    return { position, heading };
  };
  for (const speed of [2.5, 2.75, 3])
    assert.deepEqual(replay(speed, true), replay(speed, false));
  assert.notDeepEqual(replay(2, true), replay(2, false));
});

test("personal best and stars accumulate independently per course and tolerate unavailable storage", () => {
  const saved = new Map();
  const storage = {
    getItem: (key) => saved.get(key),
    setItem: (key, value) => saved.set(key, value),
  };
  const { challenge } = TRACKS[0];
  const run = { challenge, points: 1000, bumps: 0 };
  const course = { collected: 1, rings: [1, 2] };
  const first = recordFinish(storage, run, course);
  assert.deepEqual(first.earned, [true, true, false]);
  assert.equal(first.improved, true);
  const next = recordFinish(storage, { ...run, points: 800, bumps: 1 }, { ...course, collected: 2 });
  assert.deepEqual(next.earned, [true, false, true]);
  assert.equal(next.improved, false);
  assert.deepEqual(trackRecord(storage, challenge), { best: 1000, goals: [true, true, true] });
  assert.equal(trackRecord(storage, TRACKS[1].challenge).best, null);
  assert.equal(recordFinish(undefined, run, course).best, run.points);
  assert.equal(trackRecord({ getItem: () => "bad data" }, challenge).best, null);
});
