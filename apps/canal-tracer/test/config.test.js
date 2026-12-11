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
  resolveSeedsForSide,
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

test("readSettings validates side, widened CBCT grey value range [-1500, 4000], and JSON 3D coordinates", () => {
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

  // Unsigned/offset CBCT grey values up to 4000 and down to -1500 must be accepted.
  assert.equal(readSettings({ targetIntensity: 900 }).targetIntensity, 900);
  assert.equal(readSettings({ targetIntensity: 4000 }).targetIntensity, 4000);
  assert.equal(readSettings({ targetIntensity: -1500 }).targetIntensity, -1500);

  assert.throws(() => readSettings({ side: "bilateral" }), SettingsError);
  assert.throws(() => readSettings({ targetIntensity: -1501 }), SettingsError);
  assert.throws(() => readSettings({ targetIntensity: 4001 }), SettingsError);
  assert.throws(() => parsePoint3Mm("[1, 2]", "seedMode"), SettingsError);
  assert.throws(() => parsePoint3Mm("not-json", "seedMode"), SettingsError);
});

test("resolveSeedsForSide clears opposite-side seeds before applying partial overrides", () => {
  const rightSeeds = referenceSeedsForSide("right");

  // Arbitrary CBCT upload: switching right -> left clears right endpoints first.
  const customSwitched = resolveSeedsForSide({
    currentSeeds: { ...rightSeeds, rootApexMm: [20, 10, 3] },
    previousSide: "right",
    nextSide: "left",
    isVerifiedPhantom: false,
    startMm: [-25, -2, 5.5],
    endMm: null,
  });
  assert.deepEqual(customSwitched.startMm, [-25, -2, 5.5]);
  assert.equal(customSwitched.endMm, null);
  assert.equal(customSwitched.rootApexMm, null);

  // Verified phantom: switching right -> left loads left reference seeds before partial override.
  const phantomSwitched = resolveSeedsForSide({
    currentSeeds: { ...rightSeeds, rootApexMm: [20, 10, 3] },
    previousSide: "right",
    nextSide: "left",
    isVerifiedPhantom: true,
    startMm: [-25, -2, 5.5],
    endMm: null,
  });
  assert.deepEqual(phantomSwitched.startMm, [-25, -2, 5.5]);
  assert.ok(phantomSwitched.endMm[0] < 0, "Expected left-side reference endMm, not right-side");
  assert.equal(phantomSwitched.rootApexMm, null);
});
