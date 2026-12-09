import { test } from "node:test";
import assert from "node:assert/strict";
import {
  POLAR_COLORMAP_POINTS,
  cameraFor,
  countShown,
  encodeOverlay,
  encodePolarOverlay,
  hemisphereOf,
  mapKind,
  mapOrder,
  mapStyle,
  polarWheelFraction,
  thresholdRowLabel,
  thresholdRowName,
} from "../src/display.js";

test("SamSrf map names are recognised", () => {
  assert.deepEqual(["Polar", "Eccentricity", "R^2", "Sigma", "Fwhm", "x0", "Noise Ceiling"].map(mapKind), ["polar", "eccentricity", "r2", "size", "size", "other", "other"]);
  assert.deepEqual(mapOrder(["R^2", "x0", "Sigma", "Eccentricity", "Polar"]), ["Polar", "Eccentricity", "Sigma", "R^2", "x0"]);
});

test("the polar angle colormap is cyclic", () => {
  for (const channel of ["R", "G", "B", "A"]) assert.equal(POLAR_COLORMAP_POINTS[channel][0], POLAR_COLORMAP_POINTS[channel].at(-1), channel);
});

test("vertices at or below the R² threshold are transparent; shown ones map into [1, 2]", () => {
  const values = Float32Array.from([-180, 0, 180, 90, Number.NaN]);
  const r2 = Float32Array.from([0.5, 0.5, 0.5, 0.05, 0.9]);
  const encoded = encodeOverlay(values, r2, 0.1, [-180, 180]);
  assert.deepEqual([...encoded], [1, 1.5, 2, 0, 0]);
  assert.equal(countShown(r2, 0.1), 4, "the count is of vertices passing the threshold");
  assert.equal(countShown(r2, 0), 5);
});

test("vertices outside the ROI (R² exactly 0) stay hidden at threshold 0", () => {
  assert.deepEqual([...encodeOverlay(Float32Array.from([3]), Float32Array.from([0]), 0, [0, 10])], [0]);
});

test("eccentricity runs to the stimulus radius; sizes to the shown 98th percentile", () => {
  const values = Float32Array.from({ length: 101 }, (_, index) => index);
  const r2 = new Float32Array(101).fill(1);
  assert.deepEqual(mapStyle("Eccentricity", values, { r2, threshold: 0, scalingFactor: 9.5 }).window, [0, 9.5]);
  assert.deepEqual(mapStyle("Sigma", values, { r2, threshold: 0 }).window, [0, 98]);
  assert.deepEqual(mapStyle("Polar", values, { r2, threshold: 0 }).window, [-180, 180]);
});

test("the camera sees each hemisphere's lateral surface from its own side", () => {
  assert.notEqual(cameraFor("lateral", "lh").azimuth, cameraFor("lateral", "rh").azimuth);
  assert.equal(cameraFor("lateral", "lh").azimuth, cameraFor("medial", "rh").azimuth);
  assert.equal(cameraFor("posterior", "bi").azimuth, 0);
  assert.equal(cameraFor("dorsal", "bi").elevation, 90);
  assert.equal(cameraFor("left", "bi").azimuth, cameraFor("lateral", "lh").azimuth);
  assert.equal(cameraFor("right", "bi").azimuth, cameraFor("lateral", "rh").azimuth);
  assert.equal(hemisphereOf(["aps_Bars.mat", "lh_uBars1.gii"]), "lh");
  assert.equal(hemisphereOf(["rh.inflated"]), "rh");
  assert.equal(hemisphereOf(["bi.inflated"]), "bi");
  assert.equal(hemisphereOf(["lh.inflated", "rh.inflated"]), "bi");
  assert.equal(hemisphereOf(["bars.gii"]), null);
});

test("SamSrf defaults and polar wheel mirroring follow samsrf_surf.m conventions", () => {
  const vals = Float32Array.from([0, 1, 2]);
  const r2 = Float32Array.from([0.5, 0.5, 0.5]);
  const polStyle = mapStyle("Polar", vals, { r2, threshold: 0 });
  assert.equal(polStyle.scheme.id, "romao");
  assert.equal(polStyle.scheme.reverse, true);
  assert.equal(mapStyle("Eccentricity", vals, { r2, threshold: 0, scalingFactor: 9.5 }).scheme.id, "fire");
  assert.equal(mapStyle("Sigma", vals, { r2, threshold: 0 }).scheme.id, "hawaii");
  assert.equal(mapStyle("R^2", vals, { r2, threshold: 0 }).scheme.id, "fire");

  // Cardinal meridians: +90° (upper vertical) -> 0, contralateral horizontal -> 0.75, -90° -> 0.5, ipsilateral -> 0.25.
  assert.equal(polarWheelFraction(90, "lh"), 0);
  assert.equal(polarWheelFraction(0, "lh"), 0.75);
  assert.equal(polarWheelFraction(-90, "lh"), 0.5);
  assert.equal(polarWheelFraction(180, "lh"), 0.25);

  // Mirror identity: u_RH(theta) === u_LH(180 - theta) for all angles.
  for (let deg = -180; deg <= 180; deg += 15) {
    assert.ok(
      Math.abs(polarWheelFraction(deg, "rh") - polarWheelFraction(180 - deg, "lh")) < 1e-12,
      `mirror mismatch at ${deg}°`,
    );
  }

  // Bilateral encoding mirrors [nvertLh, n) while keeping [0, nvertLh) LH.
  const biAngles = Float32Array.from([0, 90, 180, 90]);
  const biR2 = Float32Array.from([0.5, 0.5, 0.5, 0.5]);
  const mirrored = encodePolarOverlay(biAngles, biR2, 0.1, { hemisphere: "bi", nvertLh: 2, mirror: true });
  // LH 0° (contralateral) and RH 180° (contralateral) encode to the exact same value 1.75!
  assert.equal(mirrored[0], 1.75);
  assert.equal(mirrored[2], 1.75);
  assert.equal(mirrored[1], 1);
  assert.equal(mirrored[3], 1);

  const unmirrored = encodePolarOverlay(biAngles, biR2, 0.1, { hemisphere: "bi", nvertLh: 2, mirror: false });
  assert.equal(unmirrored[0], 1.75);
  assert.equal(unmirrored[2], 1.25);
});

test("thresholdRowName prefers nR^2 over R^2 regardless of insertion order without widening mapKind", () => {
  assert.equal(mapKind("nR^2"), "other");
  assert.equal(mapKind("R^2"), "r2");
  assert.equal(thresholdRowName(["R^2", "nR^2", "x0"]), "nR^2");
  assert.equal(thresholdRowName(["nR^2", "R^2", "x0"]), "nR^2");
  assert.equal(thresholdRowName(["nr2", "nR^2", "R^2"]), "nR^2");
  assert.equal(thresholdRowName(["nR²", "R^2"]), "nR²");
  assert.equal(thresholdRowName(["x0", "R^2", "y0"]), "R^2");
  assert.equal(thresholdRowName(["x0", "y0", "Sigma"]), null);
  assert.equal(thresholdRowLabel("nR^2"), "nR²");
  assert.equal(thresholdRowLabel("nR²"), "nR²");
  assert.equal(thresholdRowLabel("R^2"), "R²");
  assert.equal(thresholdRowLabel(null), null);

  // Normalized values above 1 stay visible under strict > threshold, while +Infinity and NaN are excluded identically to Inspect.
  const values = Float32Array.from([2, 8, 5, 99, 77]);
  const rawR2 = Float32Array.from([0.06, 0.5, 0.3, Infinity, Number.NaN]);
  const normR2 = Float32Array.from([0.2, 0.05, 1.4, Infinity, Number.NaN]);
  assert.equal(countShown(rawR2, 0.1), 2);
  assert.equal(countShown(normR2, 0.1), 2);
  const encNorm = encodeOverlay(values, normR2, 0.1, [0, 10]);
  assert.ok(encNorm[0] >= 1 && encNorm[1] === 0 && encNorm[2] >= 1, "nR^2 masks v1 out and keeps v0 and >1 v2");
  assert.equal(encNorm[3], 0, "+Infinity quality value is excluded from scalar overlays");
  assert.equal(encNorm[4], 0, "NaN quality value is excluded from scalar overlays");
  const encPolar = encodePolarOverlay(Float32Array.from([0, 90, 180, 45, -45]), normR2, 0.1);
  assert.ok(encPolar[0] >= 1 && encPolar[1] === 0 && encPolar[2] >= 1);
  assert.equal(encPolar[3], 0, "+Infinity quality value is excluded from polar overlays");
  assert.equal(encPolar[4], 0, "NaN quality value is excluded from polar overlays");
  const style = mapStyle("Sigma", Float32Array.from([2, 8, 5, 4, 6, 99, 77]), {
    r2: Float32Array.from([0.2, 0.05, 1.4, 0.5, 0.6, Infinity, Number.NaN]),
    threshold: 0.1,
  });
  assert.ok(style.window[1] <= 6, "non-finite quality vertices do not inflate the display window");
});
