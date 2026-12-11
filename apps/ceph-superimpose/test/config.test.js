// DOM-independent unit tests for Ceph Superimpose config & settings validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  defaultLandmarksForSize,
  LANDMARK_DEFS,
  LANDMARK_IDS,
  METHOD_IDS,
  PHANTOM_GUARDS,
  readSettings,
  SettingsError,
} from "../src/config.js";

test("app id and metadata are frozen", () => {
  assert.equal(APP.id, "ceph-superimpose");
  assert.match(APP.id, /^[a-z][a-z0-9-]*$/);
  assert.ok(Object.isFrozen(APP));
  assert.equal(LANDMARK_DEFS.length, 19);
  assert.equal(LANDMARK_IDS.length, 19);
  assert.deepEqual(METHOD_IDS, [
    "cranial-base-kabsch",
    "sn-at-sella",
    "maxillary-regional",
    "mandibular-regional",
  ]);
});

test("phantom guards pin exact filenames and sha256 digests", () => {
  assert.equal(PHANTOM_GUARDS.t1.name, "synthetic-ceph-t1.png");
  assert.match(PHANTOM_GUARDS.t1.sha256, /^[a-f0-9]{64}$/);
  assert.equal(PHANTOM_GUARDS.t2.name, "synthetic-ceph-t2.png");
  assert.match(PHANTOM_GUARDS.t2.sha256, /^[a-f0-9]{64}$/);
});

test("readSettings validates methods, scales, and landmark JSON overrides", () => {
  const defaults = readSettings({});
  assert.equal(defaults.method, "cranial-base-kabsch");
  assert.equal(defaults.pxPerMmT1, 0);
  assert.equal(defaults.pxPerMmT2, 0);

  const custom = readSettings({
    method: "sn-at-sella",
    pxPerMmT1: "3.0",
    pxPerMmT2: 4.5,
    landmarksT1Json: JSON.stringify({ S: { x: 210, y: 180 }, N: [420, 174] }),
  });
  assert.equal(custom.method, "sn-at-sella");
  assert.equal(custom.pxPerMmT1, 3);
  assert.equal(custom.pxPerMmT2, 4.5);
  assert.deepEqual(custom.landmarksT1Overrides, {
    S: { x: 210, y: 180 },
    N: { x: 420, y: 174 },
  });

  assert.throws(() => readSettings({ method: "affine" }), SettingsError);
  assert.throws(() => readSettings({ pxPerMmT1: -1 }), SettingsError);
  assert.throws(() => readSettings({ pxPerMmT2: 5000 }), SettingsError);
  assert.throws(() => readSettings({ landmarksT1Json: "{bad" }), SettingsError);
  assert.throws(
    () => readSettings({ landmarksT2Json: JSON.stringify({ UNKNOWN: { x: 1, y: 2 } }) }),
    SettingsError,
  );
});

test("defaultLandmarksForSize generates all 19 finite points inside bounds", () => {
  const lm = defaultLandmarksForSize(640, 600);
  assert.equal(Object.keys(lm).length, 19);
  for (const id of LANDMARK_IDS) {
    assert.ok(lm[id].x > 0 && lm[id].x < 640);
    assert.ok(lm[id].y > 0 && lm[id].y < 600);
  }
});
