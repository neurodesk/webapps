// DOM-independent scientific unit tests for CBCT Panorama core engine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decode as decodePng } from "fast-png";
import {
  decodeNiftiVolume,
  dot3,
  encodeNiftiGz,
} from "@neurodesk/dental-core/volume3d";
import {
  buildMandibleCbctPhantomData,
  generateMandibleCbctPhantom,
} from "@neurodesk/dental-core/phantoms3d";
import {
  PHANTOM_FILENAME,
  PHANTOM_SHA256,
  REFERENCE_MANDIBLE_ARCH_MM,
} from "../src/config.js";
import {
  buildDefaultArchControlPoints,
  buildPanoramaMetricsCsv,
  buildPanoramaProvenanceJson,
  computePanoramaDisplayWindow,
  encodePanoramaNiftiGz,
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

  // 1. Curved panoramic NIfTI-1 (.nii.gz)
  const panoNiftiGz = await encodePanoramaNiftiGz(recon);
  assert.ok(panoNiftiGz.byteLength > 500);
  const decodedPano = await decodeNiftiVolume(panoNiftiGz);
  assert.deepEqual(decodedPano.dims, [recon.panorama.width, recon.panorama.height, 1]);
  assert.equal(decodedPano.datatype, "FLOAT32");
  assert.equal(decodedPano.affineSource, "sform");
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
