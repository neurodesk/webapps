// DOM-independent scientific unit tests for CBCT Panorama core engine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decode as decodePng } from "fast-png";
import { gunzipSync } from "node:zlib";
import {
  canonicalizeVolumeToRas,
  decodeNiftiVolume,
  deriveOrthoOrientationLabels,
  dot3,
  encodeNiftiGz,
  invertAffine4x4,
  sampleVolumeWorld,
  spacingFromAffine,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import {
  buildMandibleCbctPhantomData,
  generateMandibleCbctPhantom,
} from "@neurodesk/dental-core/phantoms3d";
import {
  PHANTOM_FILENAME,
  PHANTOM_SHA256,
  REFERENCE_MANDIBLE_ARCH_MM,
  SettingsError,
} from "../src/config.js";
import {
  buildDefaultArchControlPoints,
  buildPanoramaMetricsCsv,
  buildPanoramaProvenanceJson,
  computePanoramaDisplayWindow,
  deriveAxialOrientationLabels,
  derivePanoramaEndLabels,
  encodePanoramaNiftiGz,
  fitArchControlPointsFromVolume,
  getReferenceMandibleArchMm,
  isReferenceMandiblePhantom,
  reconstructCbctPanorama,
  renderCrossSectionMontagePngBytes,
  renderPanoramaPngBytes,
  volumeWorldBounds,
} from "../src/core/panorama.js";

test("reference mandible arch matches buildMandibleCbctPhantomData ground truth", () => {
  const phantom = buildMandibleCbctPhantomData();
  assert.deepEqual(
    getReferenceMandibleArchMm(),
    phantom.groundTruth.archControlPointsMm,
  );
  assert.equal(REFERENCE_MANDIBLE_ARCH_MM.length, 7);
});

test("isReferenceMandiblePhantom requires both exact filename and SHA-256", () => {
  assert.equal(isReferenceMandiblePhantom(PHANTOM_FILENAME, PHANTOM_SHA256), true);
  assert.equal(isReferenceMandiblePhantom("renamed-cbct.nii.gz", PHANTOM_SHA256), false);
  assert.equal(
    isReferenceMandiblePhantom(PHANTOM_FILENAME, "0".repeat(64)),
    false,
  );
});

test("generateMandibleCbctPhantom reconstructs curved MPR and orthogonal cross-sections", async () => {
  const generated = await generateMandibleCbctPhantom();
  const vol = await decodeNiftiVolume(generated.niiGz);

  assert.deepEqual(vol.dims, [96, 88, 64]);
  assert.equal(vol.affineSource, "sform");

  const recon = reconstructCbctPanorama(vol, generated.groundTruth.archControlPointsMm, {
    slabThicknessMm: 8,
    slabMode: "raysum",
    crossSectionSpacingMm: 4,
    crossSectionWidthMm: 24,
    crossSectionHeightMm: 28,
    archOrigin: "reference-phantom",
  });

  // Elliptical arch (a=26, b=28, theta in [0.2, 2.94]) has arc length ~74-82 mm
  assert.ok(
    recon.metrics.totalArchLengthMm > 70 && recon.metrics.totalArchLengthMm < 90,
    `Unexpected arch length: ${recon.metrics.totalArchLengthMm} mm`,
  );
  assert.ok(recon.panorama.width > 120);
  assert.ok(recon.panorama.height > 80);
  assert.ok(recon.crossSections.length >= 16 && recon.crossSections.length <= 24);

  // Verify raysum panorama has non-zero dynamic range with jaw structures
  let pMin = Infinity;
  let pMax = -Infinity;
  for (let i = 0; i < recon.panorama.data.length; i++) {
    const v = recon.panorama.data[i];
    if (v < pMin) pMin = v;
    if (v > pMax) pMax = v;
  }
  assert.ok(pMax > pMin + 2000, `Expected high panoramic contrast, got [${pMin}, ${pMax}]`);

  // Verify every cross-section has orthogonal buccal-lingual normal & tangent and jaw bone voxels
  const midSec = recon.crossSections[Math.floor(recon.crossSections.length / 2)];
  assert.equal(midSec.widthMm, 24);
  assert.equal(midSec.heightMm, 28);
  assert.ok(Math.abs(dot3(midSec.normal, midSec.tangent)) < 1e-2);
  assert.equal(midSec.normal[2], 0);
  assert.ok(midSec.stats.maxHu > 900, `Expected cortical bone HU > 900, got ${midSec.stats.maxHu}`);
  assert.ok(midSec.stats.boneFraction > 0.05);

  // Mean and MIP modes also succeed and yield HU-scale outputs
  const meanRecon = reconstructCbctPanorama(vol, generated.groundTruth.archControlPointsMm, {
    slabThicknessMm: 6,
    slabMode: "mean",
    crossSectionSpacingMm: 8,
  });
  const mipRecon = reconstructCbctPanorama(vol, generated.groundTruth.archControlPointsMm, {
    slabThicknessMm: 6,
    slabMode: "mip",
    crossSectionSpacingMm: 8,
  });
  let mipMax = -Infinity;
  let meanMax = -Infinity;
  for (let i = 0; i < mipRecon.panorama.data.length; i++) {
    if (mipRecon.panorama.data[i] > mipMax) mipMax = mipRecon.panorama.data[i];
    if (meanRecon.panorama.data[i] > meanMax) meanMax = meanRecon.panorama.data[i];
  }
  assert.ok(mipMax >= meanMax, `MIP max (${mipMax}) should be >= mean max (${meanMax})`);
});

test("default centered arch sits inside volume bounds for ordinary user CBCT", async () => {
  const generated = await generateMandibleCbctPhantom();
  const vol = await decodeNiftiVolume(generated.niiGz);
  const bounds = volumeWorldBounds(vol);
  const defaultPts = buildDefaultArchControlPoints(vol);

  assert.equal(defaultPts.length, 7);
  for (const [x, y, z] of defaultPts) {
    assert.ok(x >= bounds.minX && x <= bounds.maxX);
    assert.ok(y >= bounds.minY && y <= bounds.maxY);
    assert.ok(z >= bounds.minZ && z <= bounds.maxZ);
  }
});

test("anisotropic voxel spacing preserves physical mm arch length and cross-sections", async () => {
  const nx = 48;
  const ny = 40;
  const nz = 24;
  const sx = 0.5;
  const sy = 0.75;
  const sz = 1.5;
  const affine = [
    sx, 0, 0, -12,
    0, sy, 0, -15,
    0, 0, sz, -18,
    0, 0, 0, 1,
  ];
  const data = new Float32Array(nx * ny * nz);
  data.fill(-1000);
  // Insert a 10 mm thick bone slab across y in [-2, 6], z in [-6, 6]
  for (let k = 0; k < nz; k++) {
    const z = -18 + k * sz;
    if (z < -6 || z > 6) continue;
    for (let j = 0; j < ny; j++) {
      const y = -15 + j * sy;
      if (y < -2 || y > 6) continue;
      for (let i = 0; i < nx; i++) {
        data[i + j * nx + k * nx * ny] = 950;
      }
    }
  }
  const niiGz = await encodeNiftiGz({
    dims: [nx, ny, nz],
    affine,
    data,
    datatype: "INT16",
    descrip: "Anisotropic test CBCT",
  });
  const vol = await decodeNiftiVolume(niiGz);
  assert.deepEqual(
    vol.spacing.map((s) => Number(s.toFixed(3))),
    [0.5, 0.75, 1.5],
  );

  // Straight 16 mm arch along X from x=-8 to x=+8 at y=2, z=0
  const straightArch = [
    [-8, 2, 0],
    [0, 2, 0],
    [8, 2, 0],
  ];
  const recon = reconstructCbctPanorama(vol, straightArch, {
    slabThicknessMm: 4,
    slabMode: "mean",
    crossSectionSpacingMm: 4,
    crossSectionWidthMm: 16,
    crossSectionHeightMm: 20,
    stepMm: 0.5,
  });

  assert.ok(
    Math.abs(recon.metrics.totalArchLengthMm - 16.0) < 0.25,
    `Expected ~16 mm arch length, got ${recon.metrics.totalArchLengthMm}`,
  );
  assert.equal(recon.crossSections.length, 5); // 0, 4, 8, 12, 16 mm
  assert.deepEqual(recon.metrics.volumeSpacingMm, [0.5, 0.75, 1.5]);
  assert.ok(recon.crossSections[2].stats.maxHu > 900);
});

test("CSV, JSON, NIfTI-1 (.nii.gz), and PNG exports are valid and round-trip cleanly", async () => {
  const generated = await generateMandibleCbctPhantom();
  const vol = await decodeNiftiVolume(generated.niiGz);
  const recon = reconstructCbctPanorama(vol, generated.groundTruth.archControlPointsMm, {
    slabThicknessMm: 8,
    slabMode: "raysum",
    crossSectionSpacingMm: 5,
    crossSectionWidthMm: 24,
    crossSectionHeightMm: 28,
    archOrigin: "reference-phantom",
  });

  // 1. Curved panoramic NIfTI-1 (.nii.gz) carries non-scanner sform_code === 0
  const panoNiftiGz = await encodePanoramaNiftiGz(recon);
  assert.ok(panoNiftiGz.byteLength > 500);
  const inflatedPano = gunzipSync(panoNiftiGz);
  const panoHdrDv = new DataView(
    inflatedPano.buffer,
    inflatedPano.byteOffset,
    inflatedPano.byteLength,
  );
  assert.equal(panoHdrDv.getInt16(252, true), 0, "curved panoramic qform_code must be 0");
  assert.equal(panoHdrDv.getInt16(254, true), 0, "curved panoramic sform_code must be 0");
  const decodedPano = await decodeNiftiVolume(panoNiftiGz);
  assert.deepEqual(decodedPano.dims, [recon.panorama.width, recon.panorama.height, 1]);
  assert.equal(decodedPano.datatype, "FLOAT32");
  assert.equal(decodedPano.affineSource, "pixdim-fallback");
  assert.ok(Math.abs(decodedPano.spacing[0] - recon.panorama.stepMm) < 1e-4);
  assert.ok(Math.abs(decodedPano.spacing[2] - 8) < 1e-4);

  // 2. CSV export
  const csv = buildPanoramaMetricsCsv(recon, { inputName: PHANTOM_FILENAME });
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, recon.crossSections.length + 1);
  assert.match(lines[0], /total_arch_length_mm/);
  assert.match(lines[0], /affine_source/);
  assert.match(lines[0], /arch_origin/);
  assert.match(lines[1], /reference-phantom/);

  // 3. JSON provenance export
  const prov = buildPanoramaProvenanceJson(recon, {
    inputName: PHANTOM_FILENAME,
    inputSha256: PHANTOM_SHA256,
    isReferencePhantom: true,
  });
  assert.equal(prov.app, "cbct-panorama");
  assert.equal(
    prov.disclaimer,
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
  assert.equal(prov.results.archOrigin, "reference-phantom");
  assert.equal(prov.results.affineSource, "sform");
  assert.equal(prov.results.crossSectionCount, recon.crossSections.length);
  assert.equal(prov.results.crossSections.length, recon.crossSections.length);

  // 4. Panoramic PNG & Cross-section montage PNG
  const panoPng = renderPanoramaPngBytes(recon, { windowWidth: 2500, windowLevel: 500 });
  const decodedPanoPng = decodePng(panoPng);
  assert.equal(decodedPanoPng.width, recon.panorama.width);
  assert.equal(decodedPanoPng.height, recon.panorama.height);
  assert.equal(decodedPanoPng.channels, 4);

  const montagePng = renderCrossSectionMontagePngBytes(recon, {
    windowWidth: 2500,
    windowLevel: 500,
  });
  const decodedMontagePng = decodePng(montagePng);
  assert.ok(decodedMontagePng.width > recon.crossSections[0].widthPx);
  assert.ok(decodedMontagePng.height > recon.crossSections[0].heightPx);
  assert.equal(decodedMontagePng.channels, 4);

  // 5. Ray-sum display window scales with slab thickness
  const wlRaysum = computePanoramaDisplayWindow({
    windowWidth: 2500,
    windowLevel: 500,
    slabMode: "raysum",
    slabThicknessMm: 8,
    stepMm: 0.5,
  });
  assert.equal(wlRaysum.windowWidth, 2500 * 8);
  assert.equal(wlRaysum.windowCenter, 1500 * 8);
});

test("reconstructCbctPanorama aborts immediately when signal is aborted", async () => {
  const generated = await generateMandibleCbctPhantom();
  const vol = await decodeNiftiVolume(generated.niiGz);
  const controller = new AbortController();
  controller.abort();
  assert.throws(
    () =>
      reconstructCbctPanorama(vol, generated.groundTruth.archControlPointsMm, {
        signal: controller.signal,
      }),
    (err) => err.name === "AbortError",
  );
});

test("reversed arch control points produce outward buccal normals matching forward order", async () => {
  const generated = await generateMandibleCbctPhantom();
  const vol = await decodeNiftiVolume(generated.niiGz);
  const forwardPts = generated.groundTruth.archControlPointsMm;
  const reversedPts = [...forwardPts].reverse();

  const fwd = reconstructCbctPanorama(vol, forwardPts, {
    slabThicknessMm: 8,
    slabMode: "mean",
    crossSectionSpacingMm: 5,
    stepMm: 0.5,
  });
  const rev = reconstructCbctPanorama(vol, reversedPts, {
    slabThicknessMm: 8,
    slabMode: "mean",
    crossSectionSpacingMm: 5,
    stepMm: 0.5,
  });

  assert.ok(
    Math.abs(fwd.metrics.totalArchLengthMm - rev.metrics.totalArchLengthMm) < 0.1,
    `Forward (${fwd.metrics.totalArchLengthMm}) vs reversed (${rev.metrics.totalArchLengthMm}) arch length mismatch`,
  );

  // Every panoramic spline sample normal must point in the same outward buccal direction
  const n = fwd.panorama.samples.length;
  assert.equal(rev.panorama.samples.length, n);
  let invertedCount = 0;
  for (let i = 0; i < n; i++) {
    const fn = fwd.panorama.samples[i].normal;
    const rn = rev.panorama.samples[n - 1 - i].normal;
    if (dot3(fn, rn) < 0.98) invertedCount++;
  }
  assert.equal(invertedCount, 0, "Expected 0 inverted buccal normals when reversing arch order");

  // Every cross-section normal must point outward from the arch XY centroid
  let cx = 0;
  let cy = 0;
  for (const s of fwd.panorama.samples) {
    cx += s.point[0];
    cy += s.point[1];
  }
  cx /= n;
  cy /= n;
  for (const recon of [fwd, rev]) {
    for (const sec of recon.crossSections) {
      const radial = [sec.centerMm[0] - cx, sec.centerMm[1] - cy, 0];
      assert.ok(
        dot3(sec.normal, radial) > 0,
        `Cross-section #${sec.index + 1} normal should point outward (buccal)`,
      );
    }
  }

  // Panoramic end labels flip cleanly when arch control point order is reversed
  assert.deepEqual(derivePanoramaEndLabels(fwd.panorama.samples), { left: "R", right: "L" });
  assert.deepEqual(derivePanoramaEndLabels(rev.panorama.samples), { left: "L", right: "R" });
});

test("10,000 mm two-point arch and >500 mm arch are rejected cleanly before resampling", async () => {
  const generated = await generateMandibleCbctPhantom();
  const vol = await decodeNiftiVolume(generated.niiGz);

  assert.throws(
    () =>
      reconstructCbctPanorama(vol, [
        [0, 0, 0],
        [10000, 0, 0],
      ]),
    (err) => err instanceof SettingsError && /\[-500, 500\]/.test(err.message),
  );

  assert.throws(
    () =>
      reconstructCbctPanorama(vol, [
        [-350, 0, 0],
        [350, 0, 0],
      ]),
    (err) => err instanceof SettingsError && /500 mm safety limit/.test(err.message),
  );
});

test("oblique 45-degree rotated volume curved MPR spans full 8-corner Z range", async () => {
  const nx = 32;
  const ny = 32;
  const nz = 32;
  const c = Math.SQRT1_2;
  const s = Math.SQRT1_2;
  // 45-degree pitch rotation in Y-Z plane: z(i,j,k) = s*j + c*k
  const affine = [
    1, 0, 0, -15.5,
    0, c, -s, 0,
    0, s, c, 0,
    0, 0, 0, 1,
  ];
  const data = new Float32Array(nx * ny * nz);
  data.fill(-1000);
  // Place a high-intensity bone block near high-j, high-k corner (z ~ 35 mm, above naive 2-corner max ~22 mm)
  for (let k = 22; k < 30; k++) {
    for (let j = 22; j < 30; j++) {
      for (let i = 10; i < 22; i++) {
        data[i + j * nx + k * nx * ny] = 1100;
      }
    }
  }
  const niiGz = await encodeNiftiGz({
    dims: [nx, ny, nz],
    affine,
    data,
    datatype: "INT16",
    descrip: "Oblique 45-deg CBCT",
  });
  const vol = await decodeNiftiVolume(niiGz);
  const bounds = volumeWorldBounds(vol);
  // Expected 8-corner Z span: [0, 31*(sin45 + cos45)] = [0, 43.84 mm]
  assert.ok(bounds.maxZ - bounds.minZ > 43, `Expected oblique Z extent > 43 mm, got ${bounds.maxZ - bounds.minZ}`);

  const arch = [
    [-8, 0, 20],
    [0, 2, 20],
    [8, 0, 20],
  ];
  const recon = reconstructCbctPanorama(vol, arch, {
    slabThicknessMm: 4,
    slabMode: "mip",
    crossSectionSpacingMm: 8,
    stepMm: 0.5,
  });

  assert.ok(
    Math.abs(recon.panorama.zMinMm - bounds.minZ) < 1e-3,
    `Expected panorama zMinMm (${recon.panorama.zMinMm}) to match 8-corner minZ (${bounds.minZ})`,
  );
  assert.ok(
    Math.abs(recon.panorama.zMaxMm - bounds.maxZ) < 1e-3,
    `Expected panorama zMaxMm (${recon.panorama.zMaxMm}) to match 8-corner maxZ (${bounds.maxZ})`,
  );
});

test("deriveAxialOrientationLabels follows RAS+ affine sign for R/L and A/P", () => {
  // RAS: +i -> +X (Right), +j -> +Y (Anterior)
  assert.deepEqual(
    deriveAxialOrientationLabels([0.8, 0, 0, -30, 0, 0.8, 0, -30, 0, 0, 0.8, -20, 0, 0, 0, 1]),
    { left: "L", right: "R", top: "A", bottom: "P" },
  );
  // LAS: +i -> -X (Left), +j -> +Y (Anterior)
  assert.deepEqual(
    deriveAxialOrientationLabels([-0.8, 0, 0, 30, 0, 0.8, 0, -30, 0, 0, 0.8, -20, 0, 0, 0, 1]),
    { left: "R", right: "L", top: "A", bottom: "P" },
  );
});

test("fitArchControlPointsFromVolume tracks unilateral hemi-jaw bone and falls back on empty air volumes", async () => {
  const nx = 80;
  const ny = 80;
  const nz = 40;
  const affine = [
    1, 0, 0, -40,
    0, 1, 0, -40,
    0, 0, 1, -20,
    0, 0, 0, 1,
  ];
  // Build a unilateral left hemi-jaw arc sitting strictly in the -X half (x in [-30, -6], y in [-25, +25])
  const data = new Float32Array(nx * ny * nz).fill(-1000);
  const xy = nx * ny;
  for (let k = 12; k <= 28; k++) {
    for (let j = 0; j < ny; j++) {
      const y = -40 + j;
      if (y < -24 || y > 24) continue;
      // Smooth curved hemi-arch centerline x(y) = -18 - 0.015 * y^2
      const cx = -18 - 0.015 * y * y;
      for (let i = 0; i < nx; i++) {
        const x = -40 + i;
        if (Math.abs(x - cx) <= 4.5) {
          data[k * xy + j * nx + i] = 1200;
        }
      }
    }
  }
  const niiGz = await encodeNiftiGz({ dims: [nx, ny, nz], affine, data, datatype: "INT16" });
  const hemiVol = await decodeNiftiVolume(niiGz);
  const fitted = fitArchControlPointsFromVolume(hemiVol);
  assert.ok(fitted, "expected bone-fitted arch on unilateral hemi-jaw");
  assert.equal(fitted.points.length, 7);
  for (const [x, y, z] of fitted.points) {
    assert.ok(x < -8, `expected unilateral arch point x (${x}) inside left hemi-jaw`);
    const v = sampleVolumeWorld(hemiVol, x, y, z, -1000);
    assert.ok(v >= 600, `expected arch control point (${x}, ${y}, ${z}) inside bone, got ${v}`);
  }

  // Empty air-only volume returns null from fitter and valid centered 7-point fallback
  const emptyData = new Float32Array(nx * ny * nz).fill(-1000);
  const emptyNii = await encodeNiftiGz({ dims: [nx, ny, nz], affine, data: emptyData, datatype: "INT16" });
  const emptyVol = await decodeNiftiVolume(emptyNii);
  assert.equal(fitArchControlPointsFromVolume(emptyVol), null);
  const fallback = buildDefaultArchControlPoints(emptyVol);
  assert.equal(fallback.length, 7);
});

test("fitArchControlPointsFromVolume ignores posterior cervical spine and stays invariant across RAS, LPS, sagittal, and uint16-offset storages", async () => {
  // Synthetic 160x160x80 mm head volume (2 mm isotropic = 80x80x40 voxels):
  // - Anterior horseshoe dental arch at radius ~30 mm centered at (0, +18, 0), teeth at 2100 HU
  // - Posterior cervical spine cylinder at (0, -52, z), bone at 850 HU
  const [nx, ny, nz] = [80, 80, 40];
  const sp = 2.0;
  const rasData = new Float32Array(nx * ny * nz).fill(-1000);
  const xy = nx * ny;
  for (let k = 0; k < nz; k++) {
    const z = -40 + k * sp;
    for (let j = 0; j < ny; j++) {
      const y = -80 + j * sp;
      for (let i = 0; i < nx; i++) {
        const x = -80 + i * sp;
        // Soft tissue head ellipsoid
        if (Math.hypot(x / 68, y / 74, z / 38) <= 1.0) {
          rasData[i + j * nx + k * xy] = 40;
        }
        // Cervical spine posteriorly (y around -52 mm)
        if (Math.hypot(x / 14, (y + 52) / 14) <= 1.0 && Math.abs(z) <= 34) {
          rasData[i + j * nx + k * xy] = 850;
        }
        // Anterior horseshoe dental arch (y in [12, 52], x in [-32, +32], z in [-8, +8])
        const ang = Math.atan2(y - 18, x);
        const rArch = Math.hypot(x, y - 18);
        if (ang >= 0.1 && ang <= Math.PI - 0.1 && Math.abs(rArch - 30) <= 4.5 && Math.abs(z) <= 8) {
          rasData[i + j * nx + k * xy] = 2100;
        }
      }
    }
  }

  const rasAff = [sp, 0, 0, -80, 0, sp, 0, -80, 0, 0, sp, -40, 0, 0, 0, 1];
  const lpsAff = [-sp, 0, 0, -80 + (nx - 1) * sp, 0, -sp, 0, -80 + (ny - 1) * sp, 0, 0, sp, -40, 0, 0, 0, 1];
  const sagAff = [0, 0, sp, -80, sp, 0, 0, -80, 0, sp, 0, -40, 0, 0, 0, 1];

  const lpsData = new Float32Array(nx * ny * nz);
  const sagData = new Float32Array(ny * nz * nx);
  const u16Data = new Float32Array(nx * ny * nz);
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const v = rasData[i + j * nx + k * xy];
        lpsData[(nx - 1 - i) + (ny - 1 - j) * nx + k * xy] = v;
        sagData[j + k * ny + i * ny * nz] = v;
        u16Data[i + j * nx + k * xy] = v + 1024;
      }
    }
  }

  const rasVol = await decodeNiftiVolume(await encodeNiftiGz({ dims: [nx, ny, nz], affine: rasAff, data: rasData, datatype: "INT16" }));
  const lpsVol = await decodeNiftiVolume(await encodeNiftiGz({ dims: [nx, ny, nz], affine: lpsAff, data: lpsData, datatype: "INT16" }));
  const sagVol = await decodeNiftiVolume(await encodeNiftiGz({ dims: [ny, nz, nx], affine: sagAff, data: sagData, datatype: "INT16" }));
  const u16Vol = await decodeNiftiVolume(await encodeNiftiGz({ dims: [nx, ny, nz], affine: rasAff, data: u16Data, datatype: "INT16" }));

  const fits = [rasVol, lpsVol, sagVol, u16Vol].map((v) => fitArchControlPointsFromVolume(v));
  const lengths = [];
  for (const fit of fits) {
    assert.ok(fit, "expected valid anterior dental arch fit");
    assert.equal(fit.points.length, 7);
    // Every control point must sit in the anterior arch (y > 5 mm), never back in the spine (y ~ -52 mm)
    for (const [, y] of fit.points) {
      assert.ok(y > 5, `expected anterior arch point y > 5 mm, got ${y}`);
    }
    // Apex must be anterior to posterior ends
    assert.ok(fit.points[3][1] > fit.points[0][1] + 15);
    let len = 0;
    for (let p = 1; p < fit.points.length; p++) {
      len += Math.hypot(fit.points[p][0] - fit.points[p - 1][0], fit.points[p][1] - fit.points[p - 1][1]);
    }
    lengths.push(len);
  }
  const maxDiff = Math.max(...lengths) - Math.min(...lengths);
  assert.ok(maxDiff < 5.0, `expected consistent arch length across 4 storages, got ${lengths.map((l) => l.toFixed(1)).join(", ")}`);

  // Spine-only volume without an anterior dental arch must refuse auto-fit (return null)
  const spineOnly = new Float32Array(nx * ny * nz).fill(-1000);
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      const y = -80 + j * sp;
      for (let i = 0; i < nx; i++) {
        const x = -80 + i * sp;
        if (Math.hypot(x / 12, (y + 52) / 12) <= 1.0) spineOnly[i + j * nx + k * xy] = 900;
      }
    }
  }
  const spineVol = await decodeNiftiVolume(await encodeNiftiGz({ dims: [nx, ny, nz], affine: rasAff, data: spineOnly, datatype: "INT16" }));
  assert.equal(fitArchControlPointsFromVolume(spineVol), null);
});

test("fitArchControlPointsFromVolume excludes -3024 exterior padding, resists metal brackets, and rejects unsupported gaps", async () => {
  const [nx, ny, nz] = [60, 50, 24];
  const sp = 1.5;
  const affine = [sp, 0, 0, -45, 0, sp, 0, -25, 0, 0, sp, -18, 0, 0, 0, 1];
  const xy = nx * ny;

  const paintArch = ({ padFill = -1000, metalMolars = false, dropAnterior = false } = {}) => {
    const data = new Float32Array(nx * ny * nz).fill(-1000);
    for (let k = 0; k < nz; k++) {
      const z = -18 + k * sp;
      for (let j = 0; j < ny; j++) {
        const y = -25 + j * sp;
        for (let i = 0; i < nx; i++) {
          const x = -45 + i * sp;
          if (Math.hypot(i - nx / 2, j - ny / 2) > Math.min(nx, ny) * 0.48) {
            data[i + j * nx + k * xy] = padFill;
            continue;
          }
          // Soft tissue tongue/palate at +40 HU
          if (Math.hypot(x / 32, (y - 6) / 22) <= 1.0 && Math.abs(z) <= 10) {
            data[i + j * nx + k * xy] = 40;
          }
          const ang = Math.atan2(y - 2, x);
          const rArch = Math.hypot(x, y - 2);
          if (ang >= 0.15 && ang <= Math.PI - 0.15 && Math.abs(rArch - 26) <= 3.5 && Math.abs(z) <= 6) {
            if (dropAnterior && ang > 0.55 && ang < Math.PI - 0.55) continue;
            const isMolar = ang < 0.5 || ang > Math.PI - 0.5;
            data[i + j * nx + k * xy] = metalMolars && isMolar ? 14000 : 1500;
          }
        }
      }
    }
    return data;
  };

  const makeVol = async (opts) =>
    decodeNiftiVolume(await encodeNiftiGz({ dims: [nx, ny, nz], affine, data: paintArch(opts), datatype: "INT16" }));

  const baseFit = fitArchControlPointsFromVolume(await makeVol({}));
  const padFit = fitArchControlPointsFromVolume(await makeVol({ padFill: -3024 }));
  const metalFit = fitArchControlPointsFromVolume(await makeVol({ metalMolars: true }));
  const gapFit = fitArchControlPointsFromVolume(await makeVol({ dropAnterior: true }));

  assert.ok(baseFit, "control unpadded arch must auto-fit");
  assert.ok(padFit, "arch with -3024 cylindrical padding must still auto-fit");
  assert.ok(metalFit, "arch with bright metal molars must still follow anterior teeth");
  // Apex must sit anteriorly on the teeth (y > 22 mm), not straight across the tongue/palate (y ~ 6 mm)
  assert.ok(padFit.points[3][1] > 22, `expected padded apex y > 22 mm, got ${padFit.points[3][1]}`);
  assert.ok(metalFit.points[3][1] > 22, `expected metal-bracket apex y > 22 mm, got ${metalFit.points[3][1]}`);
  assert.ok(Math.abs(padFit.points[3][1] - baseFit.points[3][1]) < 4);

  // Two disconnected posterior molar blobs with a >35 mm empty anterior gap must be rejected (null fallback)
  assert.equal(gapFit, null);
});

test("fitArchControlPointsFromVolume rejects +40 HU and uncalibrated 1000 soft-tissue gaps and handles 256-wide cylindrical padding without stride aliasing", async () => {
  // 1. 26 mm anterior gap filled with +40 HU soft tissue vs noisy air (-1000 HU): BOTH must be rejected
  const [nx, ny, nz] = [60, 50, 20];
  const sp = 1.5;
  const affine = [sp, 0, 0, -45, 0, sp, 0, -25, 0, 0, sp, -15, 0, 0, 0, 1];
  const xy = nx * ny;
  const buildArchVol = (bgVal, softVal, toothVal, { gapDeg = 0, metal = false } = {}) => {
    const data = new Float32Array(nx * ny * nz);
    let seed = 42;
    const nextNoise = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return ((seed / 4294967296) - 0.5) * 30;
    };
    for (let k = 0; k < nz; k++) {
      const z = -15 + k * sp;
      for (let j = 0; j < ny; j++) {
        const y = -25 + j * sp;
        for (let i = 0; i < nx; i++) {
          const x = -45 + i * sp;
          let v = bgVal + nextNoise();
          if (Math.hypot(x / 34, (y - 6) / 26) <= 1.0 && Math.abs(z) <= 10) {
            v = softVal;
          }
          const ang = Math.atan2(y - 2, x);
          const rArch = Math.hypot(x, y - 2);
          const halfGapRad = ((gapDeg * Math.PI) / 180) * 0.5;
          const inGap = gapDeg > 0 && Math.abs(ang - Math.PI * 0.5) < halfGapRad;
          if (ang >= 0.15 && ang <= Math.PI - 0.15 && Math.abs(rArch - 26) <= 3.5 && Math.abs(z) <= 6 && !inGap) {
            const isMolar = ang < 0.45 || ang > Math.PI - 0.45;
            v = metal && isMolar ? 14000 : toothVal;
          }
          data[i + j * nx + k * xy] = v;
        }
      }
    }
    return {
      dims: [nx, ny, nz],
      affine,
      invAffine: invertAffine4x4(affine),
      spacing: spacingFromAffine(affine),
      data,
    };
  };

  // HU scale (-1000 air, +40 soft tissue, +1500 teeth): continuous arch fits, 26 mm soft-tissue gap rejected
  const huFull = fitArchControlPointsFromVolume(buildArchVol(-1000, 40, 1500));
  assert.ok(huFull, "continuous HU dental arch must fit");
  const huSoftGap = fitArchControlPointsFromVolume(buildArchVol(-1000, 40, 1500, { gapDeg: 60 }));
  assert.equal(huSoftGap, null, "26 mm anterior gap filled with +40 HU soft tissue must be rejected");
  const huMetal = fitArchControlPointsFromVolume(buildArchVol(-1000, 40, 1500, { metal: true }));
  assert.ok(huMetal, "HU arch with metal crowns must still fit");

  // Uncalibrated 0-4095 CBCT (air ~0, soft tissue ~1000, teeth ~2500): continuous fits, soft-tissue gap rejected
  const uncalFull = fitArchControlPointsFromVolume(buildArchVol(20, 1000, 2500));
  assert.ok(uncalFull, "uncalibrated 0-4095 CBCT arch must fit");
  const uncalSoftGap = fitArchControlPointsFromVolume(buildArchVol(20, 1000, 2500, { gapDeg: 60 }));
  assert.equal(uncalSoftGap, null, "uncalibrated 0-4095 CBCT with 1000-level soft-tissue gap must be rejected");

  // 2. Power-of-two 256x256x4 volume (262144 voxels: old stride=8 hit x=0..248, and 256x256x16 stride=32)
  // Build 256x256x16 with cylindrical -3024 exterior padding covering column x=0 so 1D stride aliasing fails
  const [px, py, pz] = [256, 256, 16];
  const pSp = 0.5;
  const pAff = [pSp, 0, 0, -64, 0, pSp, 0, -64, 0, 0, 1.5, -12, 0, 0, 0, 1];
  const pData = new Float32Array(px * py * pz).fill(-1000);
  const pXy = px * py;
  for (let k = 0; k < pz; k++) {
    const z = -12 + k * 1.5;
    for (let j = 0; j < py; j++) {
      const y = -64 + j * pSp;
      for (let i = 0; i < px; i++) {
        const x = -64 + i * pSp;
        if (Math.hypot(i - px / 2, j - py / 2) > px * 0.46) {
          pData[i + j * px + k * pXy] = -3024;
          continue;
        }
        const ang = Math.atan2(y - 4, x);
        const rArch = Math.hypot(x, y - 4);
        if (ang >= 0.15 && ang <= Math.PI - 0.15 && Math.abs(rArch - 28) <= 4 && Math.abs(z) <= 6) {
          pData[i + j * px + k * pXy] = 1600;
        }
      }
    }
  }
  const pVol = {
    dims: [px, py, pz],
    affine: pAff,
    invAffine: invertAffine4x4(pAff),
    spacing: spacingFromAffine(pAff),
    data: pData,
  };
  const pFit = fitArchControlPointsFromVolume(pVol);
  assert.ok(pFit, "256x256x16 volume with cylindrical -3024 padding must auto-fit without column-0 aliasing");
  assert.ok(pFit.points[3][1] > 24, `expected anterior apex y > 24 mm, got ${pFit.points[3][1]}`);
});

test("canonicalizeVolumeToRas gives identical fitted arch, panorama values, and axial drag behavior across all 48 axis orders", () => {
  const [nx, ny, nz] = [42, 36, 18];
  const [sx, sy, sz] = [1.8, 1.8, 2.0];
  const rasAff = [sx, 0, 0, -37, 0, sy, 0, -24, 0, 0, sz, -17, 0, 0, 0, 1];
  const rasData = new Float32Array(nx * ny * nz).fill(-1000);
  const xy = nx * ny;
  for (let k = 0; k < nz; k++) {
    const z = -17 + k * sz;
    for (let j = 0; j < ny; j++) {
      const y = -24 + j * sy;
      for (let i = 0; i < nx; i++) {
        const x = -37 + i * sx;
        const ang = Math.atan2(y - 2, x);
        const rArch = Math.hypot(x, y - 2);
        if (ang >= 0.2 && ang <= Math.PI - 0.2 && Math.abs(rArch - 24) <= 3.8 && Math.abs(z) <= 6) {
          // Asymmetric left-right and superior-inferior gradient to catch any hidden flip/swap
          rasData[i + j * nx + k * xy] = 1500 + Math.round(x * 8 + z * 12);
        }
      }
    }
  }
  const baseVol = {
    dims: [nx, ny, nz],
    affine: rasAff,
    invAffine: invertAffine4x4(rasAff),
    spacing: spacingFromAffine(rasAff),
    data: rasData,
  };
  const baseFit = fitArchControlPointsFromVolume(baseVol);
  assert.ok(baseFit, "reference RAS arch must auto-fit");
  const baseRecon = reconstructCbctPanorama(baseVol, baseFit.points, {
    slabThicknessMm: 4,
    slabMode: "mean",
    crossSectionSpacingMm: 10,
    stepMm: 1.5,
  });

  const perms = [
    [0, 1, 2], [0, 2, 1], [1, 0, 2],
    [1, 2, 0], [2, 0, 1], [2, 1, 0],
  ];
  const baseDims = [nx, ny, nz];
  const baseStrides = [1, nx, xy];
  let checked = 0;

  for (const perm of perms) {
    for (let mask = 0; mask < 8; mask++) {
      const flips = [(mask & 1) !== 0, (mask & 2) !== 0, (mask & 4) !== 0];
      // Build storage volume whose axis c traverses RAS axis perm[c] with optional flip
      const pDims = [baseDims[perm[0]], baseDims[perm[1]], baseDims[perm[2]]];
      const pAff = [0, 0, 0, rasAff[3], 0, 0, 0, rasAff[7], 0, 0, 0, rasAff[11], 0, 0, 0, 1];
      for (let c = 0; c < 3; c++) {
        const src = perm[c];
        const sign = flips[c] ? -1 : 1;
        for (let r = 0; r < 3; r++) {
          pAff[r * 4 + c] = sign * rasAff[r * 4 + src];
          if (flips[c]) pAff[r * 4 + 3] += (baseDims[src] - 1) * rasAff[r * 4 + src];
        }
      }
      const pData = new Float32Array(rasData.length);
      const [px, py, pz] = pDims;
      for (let k = 0; k < pz; k++) {
        const srcK = flips[2] ? pz - 1 - k : k;
        for (let j = 0; j < py; j++) {
          const srcJ = flips[1] ? py - 1 - j : j;
          for (let i = 0; i < px; i++) {
            const srcI = flips[0] ? px - 1 - i : i;
            const origIdx =
              srcI * baseStrides[perm[0]]
              + srcJ * baseStrides[perm[1]]
              + srcK * baseStrides[perm[2]];
            pData[i + j * px + k * px * py] = rasData[origIdx];
          }
        }
      }
      const rawVol = {
        dims: pDims,
        affine: pAff,
        invAffine: invertAffine4x4(pAff),
        spacing: spacingFromAffine(pAff),
        data: pData,
      };
      const canon = canonicalizeVolumeToRas(rawVol);
      assert.deepEqual(deriveOrthoOrientationLabels(canon.affine, "axial"), {
        left: "L",
        right: "R",
        top: "A",
        bottom: "P",
      });

      const fit = fitArchControlPointsFromVolume(canon);
      assert.ok(fit, `expected fit on perm=${perm} mask=${mask}`);
      assert.equal(fit.sliceIndex, baseFit.sliceIndex);
      for (let p = 0; p < 7; p++) {
        for (let a = 0; a < 3; a++) {
          assert.ok(
            Math.abs(fit.points[p][a] - baseFit.points[p][a]) < 1e-2,
            `point mismatch perm=${perm} mask=${mask} p=${p} a=${a}`,
          );
        }
      }

      const recon = reconstructCbctPanorama(canon, fit.points, {
        slabThicknessMm: 4,
        slabMode: "mean",
        crossSectionSpacingMm: 10,
        stepMm: 1.5,
      });
      assert.equal(recon.panorama.data.length, baseRecon.panorama.data.length);
      let maxDiff = 0;
      for (let idx = 0; idx < recon.panorama.data.length; idx++) {
        const diff = Math.abs(recon.panorama.data[idx] - baseRecon.panorama.data[idx]);
        if (diff > maxDiff) maxDiff = diff;
      }
      assert.ok(maxDiff < 1e-3, `panorama pixel diff ${maxDiff} on perm=${perm} mask=${mask}`);

      // Verify dragging an arch control point in the axial viewer along +i (or +j) keeps the other two RAS coordinates fixed
      const pt = fit.points[3];
      const [fi, fj, fk] = worldToVoxel(canon.invAffine, pt[0], pt[1], pt[2]);
      const draggedX = voxelToWorld(canon.affine, fi + 2, fj, Math.round(fk));
      const baseOnSlice = voxelToWorld(canon.affine, fi, fj, Math.round(fk));
      assert.ok(Math.abs(draggedX[0] - (baseOnSlice[0] + 2 * sx)) < 1e-4);
      assert.ok(Math.abs(draggedX[1] - baseOnSlice[1]) < 1e-4);
      assert.ok(Math.abs(draggedX[2] - baseOnSlice[2]) < 1e-4);
      checked++;
    }
  }
  assert.equal(checked, 48);
});
