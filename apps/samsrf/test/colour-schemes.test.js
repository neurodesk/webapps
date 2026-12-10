import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BUILTIN_SCHEMES,
  activeSchemeForKind,
  applyColourDefaults,
  cyclicSeamDelta,
  defaultColourState,
  isColourJsonObject,
  loadPersistedColourState,
  parseColourSchemeFile,
  reverseLut,
  savePersistedColourState,
  schemesForKind,
  serializeColourSettings,
  setScaleBounds,
  toNiiVueColormap,
} from "../src/colour-schemes.js";

test("built-in SamSrf defaults match SamSrf 41ed1e96 conventions and include CVD-safe palettes", () => {
  const state = defaultColourState();
  const pol = activeSchemeForKind(state, "polar");
  const ecc = activeSchemeForKind(state, "eccentricity");
  const size = activeSchemeForKind(state, "size");
  const r2 = activeSchemeForKind(state, "r2");
  assert.equal(pol.id, "romao");
  assert.equal(pol.reverse, true);
  assert.equal(pol.rgba.length, 256 * 4);
  assert.equal(ecc.id, "fire");
  assert.equal(ecc.reverse, false);
  assert.equal(size.id, "hawaii");
  assert.equal(r2.id, "fire");
  assert.equal(state.mirrorPolar, true);

  // Cyclic Crameri romao has a smooth wraparound seam (in [0, 255] byte scale).
  assert.ok(cyclicSeamDelta(pol.rgba) <= 10);

  // All built-in palettes produce valid 256-entry NiiVue colormap tables.
  for (const scheme of BUILTIN_SCHEMES) {
    assert.equal(scheme.rgba.length, 256 * 4, scheme.id);
    const cmap = toNiiVueColormap(scheme.rgba);
    assert.equal(cmap.R.length, 256);
    assert.equal(cmap.I[0], 0);
    assert.equal(cmap.I[255], 255);
  }
  assert.ok(schemesForKind(state, "polar").some((s) => s.id === "ybgr"), "SurfAnnotate YBGR included");
  assert.ok(schemesForKind(state, "eccentricity").some((s) => s.id === "rygbp-ecc"), "SurfAnnotate RYGBP ecc included");
});

test("reverseLut reverses RGBA quadruplets exactly", () => {
  const lut = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i += 1) {
    lut[i * 4] = i;
    lut[i * 4 + 1] = 255 - i;
    lut[i * 4 + 2] = 10;
    lut[i * 4 + 3] = 255;
  }
  const rev = reverseLut(lut);
  assert.equal(rev[0], 255);
  assert.equal(rev[1], 0);
  assert.equal(rev[255 * 4], 0);
  assert.equal(rev[255 * 4 + 1], 255);
});

test("parseColourSchemeFile reads CSV (0..1 and 0..255), NiiVue JSON, and SamSrf_defaults.json", () => {
  // 1. SamSrf CSV in [0, 1] with header and comments.
  const csv01 = [
    "# custom wheel",
    "R,G,B",
    "1.0, 0.0, 0.0",
    "0.0, 1.0, 0.0",
    "0.0, 0.0, 1.0",
    "1.0, 0.0, 0.0",
  ].join("\n");
  const parsedCsv = parseColourSchemeFile("my_wheel.csv", csv01);
  assert.equal(parsedCsv.kind, "scheme");
  assert.equal(parsedCsv.scheme.rgba.length, 256 * 4);
  assert.equal(parsedCsv.scheme.rgba[0], 255);
  assert.equal(parsedCsv.scheme.rgba[1], 0);
  assert.equal(parsedCsv.seamDelta, 0);

  // 2. Integer 0..255 space-separated table.
  const lut255 = "0 0 0\n255 128 64\n";
  const parsed255 = parseColourSchemeFile("hot_ramp.lut", lut255);
  assert.equal(parsed255.kind, "scheme");
  assert.equal(parsed255.scheme.rgba[0], 0);
  assert.equal(parsed255.scheme.rgba[255 * 4], 255);
  assert.equal(parsed255.scheme.rgba[255 * 4 + 1], 128);
  assert.equal(parsed255.scheme.rgba[255 * 4 + 2], 64);

  // 3. NiiVue control-point JSON.
  const nvJson = JSON.stringify({ R: [0, 255], G: [10, 200], B: [20, 100], A: [255, 255], I: [0, 255] });
  assert.equal(isColourJsonObject(JSON.parse(nvJson)), true);
  assert.equal(isColourJsonObject({ Name: "pRF_Gaussian", TR: 1 }), false);
  const parsedNv = parseColourSchemeFile("niivue_map.json", nvJson);
  assert.equal(parsedNv.kind, "scheme");
  assert.equal(parsedNv.scheme.rgba[0], 0);
  assert.equal(parsedNv.scheme.rgba[255 * 4], 255);

  // 4. SamSrf_defaults.json round-trip including custom scheme + mirror toggle.
  let state = defaultColourState();
  state = {
    ...state,
    mirrorPolar: false,
    custom: { [parsedCsv.scheme.id]: parsedCsv.scheme },
    byKind: {
      ...state.byKind,
      polar: { id: parsedCsv.scheme.id, reverse: true },
      eccentricity: { id: "rygbp-ecc", reverse: false },
    },
  };
  const exportedText = serializeColourSettings(state);
  const exportedObj = JSON.parse(exportedText);
  assert.equal(isColourJsonObject(exportedObj), true);
  assert.equal(exportedObj.def_cmap_angle, `-${parsedCsv.scheme.id}`);
  assert.equal(exportedObj.def_cmap_eccen, "rygbp-ecc");
  assert.equal(exportedObj.mirror_polar, false);

  const reimported = parseColourSchemeFile("SamSrf_defaults.json", exportedText);
  assert.equal(reimported.kind, "defaults");
  const restored = applyColourDefaults(defaultColourState(), reimported);
  assert.equal(restored.mirrorPolar, false);
  assert.equal(activeSchemeForKind(restored, "polar").id, parsedCsv.scheme.id);
  assert.equal(activeSchemeForKind(restored, "polar").reverse, true);
  assert.equal(activeSchemeForKind(restored, "eccentricity").id, "rygbp-ecc");
});

test("parseColourSchemeFile rejects binary, malformed, and single-row inputs", () => {
  assert.throws(() => parseColourSchemeFile("bad.csv", "\x00\x01\x02\x03"), /binary/);
  assert.throws(() => parseColourSchemeFile("short.csv", "1, 0, 0\n"), /at least 2/);
  assert.throws(() => parseColourSchemeFile("badcols.csv", "1, 0\n0, 1\n"), /3 or 4 numeric columns/);
  assert.throws(() => parseColourSchemeFile("bad.json", "{not json"), /invalid JSON/);
});

test("localStorage persistence saves and restores schemes and custom LUTs safely", () => {
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
  };
  const custom = parseColourSchemeFile("custom_test.csv", "1,0,0\n0,1,0\n").scheme;
  const state = {
    ...defaultColourState(),
    mirrorPolar: false,
    custom: { [custom.id]: custom },
    byKind: { ...defaultColourState().byKind, polar: { id: custom.id, reverse: false } },
  };
  savePersistedColourState(state, storage);
  const loaded = loadPersistedColourState(storage);
  assert.equal(loaded.mirrorPolar, false);
  assert.equal(activeSchemeForKind(loaded, "polar").id, custom.id);
  assert.deepEqual([...activeSchemeForKind(loaded, "polar").rgba.slice(0, 4)], [255, 0, 0, 255]);

  // Corrupt storage falls back gracefully to defaults.
  store.set("neurodesk.samsrf.colours.v1", "{corrupt");
  assert.equal(activeSchemeForKind(loadPersistedColourState(storage), "polar").id, "romao");
});

test("custom colour alpha round-trips and prototype/built-in scheme isolation holds", () => {
  const alphaJson = JSON.stringify({ R: [10, 200], G: [20, 150], B: [30, 100], A: [0, 128], I: [0, 255] });
  const parsedAlpha = parseColourSchemeFile("alpha_lut.json", alphaJson);
  assert.equal(parsedAlpha.scheme.rgba[3], 0);
  assert.equal(parsedAlpha.scheme.rgba[255 * 4 + 3], 128);

  const state = {
    ...defaultColourState(),
    custom: Object.assign(Object.create(null), { [parsedAlpha.scheme.id]: parsedAlpha.scheme }),
    byKind: { ...defaultColourState().byKind, polar: { id: parsedAlpha.scheme.id, reverse: false } },
  };
  const roundTrip = applyColourDefaults(defaultColourState(), parseColourSchemeFile("SamSrf_defaults.json", serializeColourSettings(state)));
  const active = activeSchemeForKind(roundTrip, "polar");
  assert.equal(active.rgba[3], 0);
  assert.equal(active.rgba[255 * 4 + 3], 128);

  // Non-array A/I rejected.
  assert.throws(() => parseColourSchemeFile("bad_a.json", JSON.stringify({ R: [0, 255], G: [0, 255], B: [0, 255], A: "nope" })), /must be an array/);
  assert.throws(() => parseColourSchemeFile("bad_i.json", JSON.stringify({ R: [0, 255], G: [0, 255], B: [0, 255], I: 123 })), /must be an array/);

  // Prototype keys rejected and custom_schemes cannot overwrite built-in romao.
  assert.throws(
    () => applyColourDefaults(defaultColourState(), parseColourSchemeFile("proto.json", JSON.stringify({ def_cmap_angle: "constructor" }))),
    /Unknown colour scheme/,
  );
  const fakeRomaoB64 = Buffer.from(new Uint8Array(256 * 3).fill(7)).toString("base64");
  const hijack = parseColourSchemeFile("hijack.json", JSON.stringify({
    def_cmap_angle: "romao",
    custom_schemes: { romao: { label: "Fake", rgbBase64: fakeRomaoB64 } },
  }));
  const afterHijack = applyColourDefaults(defaultColourState(), hijack);
  assert.notEqual(activeSchemeForKind(afterHijack, "polar").rgba[0], 7, "built-in romao must never be overwritten");
  assert.ok(Object.hasOwn(afterHijack.custom, "custom-romao"), "imported custom id is safely prefixed");
});

test("colour_scale bounds persist in localStorage and SamSrf_defaults.json with atomic validation", () => {
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
  };

  let state = defaultColourState();
  state = setScaleBounds(state, "eccentricity", { min: 1, max: 8 });
  state = setScaleBounds(state, "map:x0", { min: null, max: 4 });
  savePersistedColourState(state, storage);

  const loaded = loadPersistedColourState(storage);
  assert.deepEqual(loaded.scaleBounds.eccentricity, { min: 1, max: 8 });
  assert.deepEqual(loaded.scaleBounds["map:x0"], { min: null, max: 4 });

  // Legacy defaults file without colour_scale preserves existing custom bounds.
  const legacyParsed = parseColourSchemeFile("legacy.json", JSON.stringify({ def_cmap_eccen: "batlow" }));
  const afterLegacy = applyColourDefaults(loaded, legacyParsed);
  assert.equal(activeSchemeForKind(afterLegacy, "eccentricity").id, "batlow");
  assert.deepEqual(afterLegacy.scaleBounds.eccentricity, { min: 1, max: 8 });

  // Explicitly empty colour_scale in defaults clears bounds back to all-auto.
  const emptySerialized = serializeColourSettings(defaultColourState());
  assert.deepEqual(JSON.parse(emptySerialized).colour_scale, {});
  const afterClear = applyColourDefaults(afterLegacy, parseColourSchemeFile("SamSrf_defaults.json", emptySerialized));
  assert.deepEqual(Object.keys(afterClear.scaleBounds), []);

  // Removing one map's bounds deletes only its key.
  const clearedOne = setScaleBounds(loaded, "eccentricity", null);
  assert.equal(Object.hasOwn(clearedOne.scaleBounds, "eccentricity"), false);
  assert.deepEqual(clearedOne.scaleBounds["map:x0"], { min: null, max: 4 });

  // Invalid bounds and prototype keys are rejected atomically.
  assert.throws(() => setScaleBounds(state, "eccentricity", { min: 8, max: 4 }), /less than upper bound/);
  assert.throws(() => setScaleBounds(state, "eccentricity", { min: 5, max: 5 }), /less than upper bound/);
  assert.throws(() => setScaleBounds(state, "__proto__", { min: 0, max: 1 }), /Invalid colour scale key/);
  assert.throws(
    () => parseColourSchemeFile("bad_scale.json", JSON.stringify({ def_cmap_eccen: "fire", colour_scale: { eccentricity: [10, 2] } })),
    /less than upper bound/,
  );
  assert.throws(
    () => parseColourSchemeFile("bad_proto.json", '{"def_cmap_eccen":"fire","colour_scale":{"constructor":[0,1]}}'),
    /invalid colour_scale key/,
  );
  assert.throws(
    () => parseColourSchemeFile("bad_keys.json", JSON.stringify({ def_cmap_eccen: "fire", colour_scale: { eccentricity: { lower: 1, upper: 5 } } })),
    /unknown property "lower"/,
  );
  assert.throws(
    () => setScaleBounds(state, "eccentricity", { lower: 1, upper: 5 }),
    /unknown property "lower"/,
  );
});
