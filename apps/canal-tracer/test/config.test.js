// DOM-independent unit tests for Mandibular Canal Tracer config & validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APP,
  SettingsError,
  VERIFIED_PHANTOM,
  isVerifiedMandiblePhantom,
  parsePoint3Mm,
  readSettings,
  referenceSeedsForSide,
} from "../src/config.js";

test("app config is frozen with kebab-case id and disclaimer", () => {
  assert.match(APP.id, /^[a-z][a-z0-9-]*$/);
  assert.ok(Object.isFrozen(APP));
  assert.equal(
    APP.disclaimer,
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
});

test("verified phantom check requires BOTH exact filename and exact SHA-256", () => {
  assert.equal(
    isVerifiedMandiblePhantom(VERIFIED_PHANTOM.filename, VERIFIED_PHANTOM.sha256),
    true,
  );
  assert.equal(
    isVerifiedMandiblePhantom(VERIFIED_PHANTOM.filename, VERIFIED_PHANTOM.sha256.toUpperCase()),
    true,
  );
  assert.equal(
    isVerifiedMandiblePhantom("patient-cbct.nii.gz", VERIFIED_PHANTOM.sha256),
    false,
  );
  assert.equal(
    isVerifiedMandiblePhantom(VERIFIED_PHANTOM.filename, "0".repeat(64)),
    false,
  );
  assert.equal(isVerifiedMandiblePhantom("", ""), false);
});

test("referenceSeedsForSide returns fresh coordinate copies for right and left", () => {
  const r = referenceSeedsForSide("right");
  const l = referenceSeedsForSide("left");
  assert.ok(r.startMm[0] > 0 && r.endMm[0] > 0);
  assert.ok(l.startMm[0] < 0 && l.endMm[0] < 0);
  r.startMm[0] = 999;
  assert.notEqual(referenceSeedsForSide("right").startMm[0], 999);
});

test("readSettings validates side, targetIntensity, and JSON 3D coordinates", () => {
  const s = readSettings({
    side: "left",
    targetIntensity: -180,
    startMmJson: "[-25, -2, 5.5]",
    endMmJson: "{\"x\": -12.5, \"y\": 21.6, \"z\": 0.7}",
    rootApexMmJson: "[-20.5, 11.0, 2.5]",
  });
  assert.equal(s.side, "left");
  assert.equal(s.targetIntensity, -180);
  assert.deepEqual(s.startMm, [-25, -2, 5.5]);
  assert.deepEqual(s.endMm, [-12.5, 21.6, 0.7]);
  assert.deepEqual(s.rootApexMm, [-20.5, 11.0, 2.5]);

  assert.throws(() => readSettings({ side: "bilateral" }), SettingsError);
  assert.throws(() => readSettings({ targetIntensity: 900 }), SettingsError);
  assert.throws(() => parsePoint3Mm("[1, 2]", "seedMode"), SettingsError);
  assert.throws(() => parsePoint3Mm("not-json", "seedMode"), SettingsError);
});
