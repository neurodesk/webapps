// Offline analytical phantom, topology, diameter, ROI density, CLI, and
// real VesselBoost Lausanne TOF crop regression tests for @neurodesk/vesselcharter.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { writeNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti-volume';
import {
  TURBO_COLORMAP,
  buildOutputArtifacts,
  buildVesselTreeMz3,
  buildVesselTreeScalars,
  characterizeVesselMask,
  characterizeVesselNifti,
  computeDiameterDisplayRange,
  crossSectionDiameter,
  euclideanDistanceTransform3D,
  inspectAffine,
  isEulerInvariant,
  isSimplePoint,
  pointToBackgroundBoxDistance,
  readBinaryMaskNifti,
  sampleColormapRgba,
} from '../src/index.js';
import { castMaskIsoRay } from '../src/edt.js';
import { partitionForegroundVoronoi } from '../src/geometry.js';
import { characterize, checkInstallation } from '../src/node.js';
import {
  cylinderPhantom,
  helixPhantom,
  packPhantomNifti,
  sphereRoiMask,
  thinTubePhantom,
  torusLoopPhantom,
  yBifurcationPhantom,
} from '../src/phantom.js';

const CLI_PATH = fileURLToPath(new URL('../bin/vesselcharter.js', import.meta.url));
const LAUSANNE_FIXTURE = fileURLToPath(
  new URL('../../../apps/vesselboost/test/fixtures/upstream-reference/lausanne-tof-crop-192x192x64_vesselboost-manual_0429.nii.gz', import.meta.url),
);

test('anisotropic 3D EDT matches exhaustive brute-force distance to 1e-12 mm', () => {
  const dims = [11, 10, 9];
  const spacing = [0.46875, 0.46875, 0.7];
  const [nx, ny, nz] = dims;
  const mask = new Uint8Array(nx * ny * nz);
  for (let z = 2; z <= 6; z += 1) {
    for (let y = 2; y <= 7; y += 1) {
      for (let x = 3; x <= 7; x += 1) {
        if ((x - 5) ** 2 + (y - 4.5) ** 2 <= 5.5) {
          mask[z * nx * ny + y * nx + x] = 1;
        }
      }
    }
  }
  const edt = euclideanDistanceTransform3D(mask, dims, spacing);
  let maxErr = 0;
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const idx = z * nx * ny + y * nx + x;
        if (!mask[idx]) {
          assert.equal(edt[idx], 0);
          continue;
        }
        let bestSq = Infinity;
        for (let qz = 0; qz < nz; qz += 1) {
          for (let qy = 0; qy < ny; qy += 1) {
            for (let qx = 0; qx < nx; qx += 1) {
              if (mask[qz * nx * ny + qy * nx + qx]) continue;
              const dSq =
                ((x - qx) * spacing[0]) ** 2 +
                ((y - qy) * spacing[1]) ** 2 +
                ((z - qz) * spacing[2]) ** 2;
              if (dSq < bestSq) bestSq = dSq;
            }
          }
        }
        maxErr = Math.max(maxErr, Math.abs(edt[idx] - Math.sqrt(bestSq)));
      }
    }
  }
  assert.ok(maxErr < 1e-12, `Expected exact EDT, got maxErr=${maxErr}`);
});

test('point-to-background-box distance matches exhaustive box check and handles 1-vox and 2-vox tubes', () => {
  // 1-voxel tube at Lausanne anisotropic spacing: exact diameter = 0.46875 mm (not 0.9375 mm!)
  const tube1 = thinTubePhantom({ widthVox: 1, lengthVox: 24, spacing: [0.46875, 0.46875, 0.7] });
  const res1 = characterizeVesselMask({
    mask: tube1.mask,
    dims: tube1.dims,
    spatial: tube1.spatial,
    parameters: { minSpurLengthMm: 0, smoothIterations: 0, fillHoles: false },
  });
  assert.equal(res1.summary.network.segmentCount, 1);
  assert.ok(
    Math.abs(res1.segments[0].medianDiameterMm - 0.46875) < 1e-6,
    `1-voxel tube diameter expected 0.46875 mm, got ${res1.segments[0].medianDiameterMm}`,
  );
  assert.equal(res1.segments[0].resolutionLimited, true, '1-voxel tube must be flagged resolution_limited');

  // 2-voxel square tube at 0.46875 mm: box width 0.9375 mm, area-equivalent 1.058 mm.
  const tube2 = thinTubePhantom({ widthVox: 2, lengthVox: 24, spacing: [0.46875, 0.46875, 0.7] });
  const res2 = characterizeVesselMask({
    mask: tube2.mask,
    dims: tube2.dims,
    spatial: tube2.spatial,
    parameters: { minSpurLengthMm: 0, smoothIterations: 0, fillHoles: false },
  });
  assert.equal(res2.summary.network.segmentCount, 1);
  assert.ok(
    res2.segments[0].medianDiameterMm >= 0.9375 - 1e-6 && res2.segments[0].medianDiameterMm <= 1.06,
    `2-voxel tube diameter expected in [0.9375, 1.06] mm, got ${res2.segments[0].medianDiameterMm}`,
  );
  assert.ok(
    Math.abs(res2.segments[0].equivDiameterMm - 2 * Math.sqrt((4 * 0.46875 * 0.46875) / Math.PI)) < 0.02,
    `2-voxel tube D_eq expected exact square area-eq ~1.058 mm, got ${res2.segments[0].equivDiameterMm}`,
  );
  assert.equal(res2.segments[0].resolutionLimited, true, '2-voxel tube (< 2*0.7=1.4mm) is flagged resolution_limited');

  // Direct point-to-background metric consistency: axis-ray bound + 3D scan must match
  // exhaustive brute-force ellipsoid distance identically even at off-center subvoxel coordinates.
  const cyl = cylinderPhantom({ dims: [20, 20, 20], spacing: [0.5, 0.5, 0.8], radiusMm: 2.0, startMm: [5, 5, 2], endMm: [5, 5, 14] });
  const [nx, ny, nz] = cyl.dims;
  const [sx, sy, sz] = cyl.spatial.spacing;
  for (const [cx, cy, cz] of [[10, 10, 10], [10.5, 10, 10], [10.5, 10.5, 10], [9.7, 10.3, 10.2]]) {
    const fast = pointToBackgroundBoxDistance(cyl.mask, cyl.dims, cyl.spatial.spacing, cx, cy, cz);
    let brute = Infinity;
    for (let z = 0; z < nz; z += 1) {
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          if (cyl.mask[z * nx * ny + y * nx + x]) continue;
          const vx = cx - x;
          const vy = cy - y;
          const vz = cz - z;
          const vn = Math.hypot(vx, vy, vz);
          const r = vn <= 0.5 ? 0 : Math.hypot(vx * sx, vy * sy, vz * sz) * (1 - 0.5 / vn);
          if (r < brute) brute = r;
        }
      }
    }
    assert.ok(
      Math.abs(fast.radiusMm - brute) < 1e-12,
      `Metric mismatch at (${cx},${cy},${cz}): fast=${fast.radiusMm} vs brute=${brute}`,
    );
  }

  // Direct point-to-box sanity check on a single voxel at center.
  const single = new Uint8Array(27);
  single[13] = 1;
  const r = pointToBackgroundBoxDistance(single, [3, 3, 3], [0.5, 0.5, 0.8], 1, 1, 1);
  assert.ok(Math.abs(r.radiusMm - 0.25) < 1e-12);
});

test('Lee94 Euler invariance + simple point agrees with exact Bertrand-Malandain simplicity', () => {
  const N6 = [4, 10, 12, 14, 16, 22];
  const isN18 = new Uint8Array(27);
  const adj6 = Array.from({ length: 27 }, () => []);
  for (let i = 0; i < 27; i += 1) {
    if (i === 13) continue;
    const z = Math.floor(i / 9) - 1;
    const y = Math.floor((i % 9) / 3) - 1;
    const x = (i % 3) - 1;
    if (Math.abs(x) + Math.abs(y) + Math.abs(z) <= 2) isN18[i] = 1;
  }
  for (let a = 0; a < 27; a += 1) {
    if (!isN18[a]) continue;
    const az = Math.floor(a / 9) - 1;
    const ay = Math.floor((a % 9) / 3) - 1;
    const ax = (a % 3) - 1;
    for (let b = 0; b < 27; b += 1) {
      if (!isN18[b] || a === b) continue;
      const bz = Math.floor(b / 9) - 1;
      const by = Math.floor((b % 9) / 3) - 1;
      const bx = (b % 3) - 1;
      if (Math.abs(ax - bx) + Math.abs(ay - by) + Math.abs(az - bz) === 1) adj6[a].push(b);
    }
  }
  const bgSimple = (n) => {
    const seen = new Uint8Array(27);
    let comps = 0;
    for (const s of N6) {
      if (n[s] !== 0 || seen[s]) continue;
      comps += 1;
      if (comps > 1) return false;
      const q = [s];
      seen[s] = 1;
      for (let h = 0; h < q.length; h += 1) {
        for (const nb of adj6[q[h]]) {
          if (n[nb] === 0 && !seen[nb]) {
            seen[nb] = 1;
            q.push(nb);
          }
        }
      }
    }
    return comps === 1;
  };

  // Deterministic LCG for reproducible 2,000-configuration check.
  let seed = 42;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const n = new Uint8Array(27);
  for (let t = 0; t < 2000; t += 1) {
    for (let i = 0; i < 27; i += 1) n[i] = i === 13 ? 1 : nextRand() < 0.45 ? 1 : 0;
    const lee = isSimplePoint(n) && isEulerInvariant(n);
    const bm = isSimplePoint(n) && bgSimple(n);
    assert.equal(lee, bm, `Mismatch at deterministic sample ${t}`);
  }
});

test('analytical straight and oblique anisotropic cylinders recover length, diameter and tortuosity', () => {
  // Anisotropic oblique cylinder (45 deg in XY, tilted in Z).
  const cyl = cylinderPhantom({
    dims: [56, 56, 44],
    spacing: [0.46875, 0.46875, 0.7],
    radiusMm: 2.0,
    startMm: [6, 6, 6],
    endMm: [20, 20, 22],
  });
  const out = characterizeVesselMask({
    mask: cyl.mask,
    dims: cyl.dims,
    spatial: cyl.spatial,
    parameters: { minSpurLengthMm: 1.0, smoothIterations: 6 },
  });
  const net = out.summary.network;
  assert.equal(net.segmentCount, 1);
  assert.equal(net.junctionCount, 0);
  assert.equal(net.endpointCount, 2);
  assert.equal(net.cycleRankBetti1, 0);

  const seg = out.segments[0];
  assert.ok(
    Math.abs(seg.medianDiameterMm - 4.0) <= 0.25,
    `Oblique anisotropic cylinder diameter expected ~4.0 mm (±0.25), got ${seg.medianDiameterMm}`,
  );
  assert.ok(
    Math.abs(seg.equivDiameterMm - 4.0) <= 0.25,
    `Oblique anisotropic cylinder guard-zone D_eq expected ~4.0 mm (±0.25), got ${seg.equivDiameterMm}`,
  );
  assert.ok(
    Math.abs(seg.lengthMm - cyl.groundTruth.lengthMm) / cyl.groundTruth.lengthMm < 0.08,
    `Length expected ~${cyl.groundTruth.lengthMm.toFixed(2)}, got ${seg.lengthMm.toFixed(2)}`,
  );
  assert.ok(seg.dmTortuosity >= 1.0 && seg.dmTortuosity < 1.05, `Straight cylinder DM expected ~1.0, got ${seg.dmTortuosity}`);
  assert.equal(seg.resolutionLimited, false);

  // Additional oblique isotropic & anisotropic cylinder calibration checks (tight ±8% / ±0.2 mm).
  for (const [sp, rad, tol] of [
    [[0.5, 0.5, 0.5], 2.0, 0.2],
    [[0.5, 0.5, 0.5], 1.0, 0.2],
    [[0.3, 0.3, 0.6], 1.0, 0.15],
    [[0.4, 0.4, 1.2], 1.5, 0.25],
  ]) {
    const dims = [Math.ceil(24 / sp[0]), Math.ceil(24 / sp[1]), Math.ceil(24 / sp[2])];
    const c = cylinderPhantom({ dims, spacing: sp, radiusMm: rad, startMm: [12, 5, 7], endMm: [12, 19, 17] });
    const r = characterizeVesselMask({ mask: c.mask, dims: c.dims, spatial: c.spatial });
    const s = r.segments[0];
    assert.ok(
      Math.abs(s.medianDiameterMm - 2 * rad) <= tol,
      `Cylinder D=${2 * rad} @ ${sp.join('x')}: medianDiameterMm=${s.medianDiameterMm.toFixed(3)} exceeded ±${tol}`,
    );
    assert.ok(
      Math.abs(s.equivDiameterMm - 2 * rad) <= tol,
      `Cylinder D=${2 * rad} @ ${sp.join('x')}: equivDiameterMm=${s.equivDiameterMm.toFixed(3)} exceeded ±${tol}`,
    );
  }
});

test('analytical Y-bifurcations recover topology, daughter angles and caliber ratios', () => {
  for (const targetAngle of [60, 90, 120]) {
    const bif = yBifurcationPhantom({
      daughterAngleDeg: targetAngle,
      parentRadiusMm: 2.0,
      daughter1RadiusMm: 1.4,
      daughter2RadiusMm: 1.4,
    });
    const out = characterizeVesselMask({
      mask: bif.mask,
      dims: bif.dims,
      spatial: bif.spatial,
      parameters: { minSpurLengthMm: 1.5, smoothIterations: 6 },
    });
    const net = out.summary.network;
    assert.equal(net.segmentCount, 3, `${targetAngle} deg: expected 3 segments`);
    assert.equal(net.junctionCount, 1, `${targetAngle} deg: expected 1 junction`);
    assert.equal(net.bifurcationCount, 1, `${targetAngle} deg: expected 1 bifurcation`);
    assert.equal(net.endpointCount, 3, `${targetAngle} deg: expected 3 endpoints`);
    assert.equal(net.cycleRankBetti1, 0);

    const junc = out.junctions[0];
    assert.equal(junc.parentInferredFromCaliber, true);
    assert.ok(
      Math.abs(junc.daughterAngleDeg - targetAngle) < 8,
      `${targetAngle} deg Y-bifurcation recovered ${junc.daughterAngleDeg.toFixed(2)} deg`,
    );
    assert.ok(
      Math.abs(net.meanBifurcationAngleDeg - targetAngle) < 8,
      `${targetAngle} deg network meanBifurcationAngleDeg expected ~${targetAngle}, got ${net.meanBifurcationAngleDeg.toFixed(2)}`,
    );
    assert.ok(junc.murrayRatioCubed > 0.4 && junc.murrayRatioCubed < 1.2);
  }
});

test('torus phantom preserves closed Circle-of-Willis loop (Betti-1 = 1)', () => {
  const torus = torusLoopPhantom({ majorRadiusMm: 8.0, minorRadiusMm: 1.5 });
  const out = characterizeVesselMask({
    mask: torus.mask,
    dims: torus.dims,
    spatial: torus.spatial,
    parameters: { minSpurLengthMm: 1.0, smoothIterations: 6 },
  });
  const net = out.summary.network;
  assert.equal(net.cycleRankBetti1, 1);
  assert.equal(net.segmentCount, 1);
  assert.equal(net.junctionCount, 0);
  assert.equal(net.endpointCount, 0);
  assert.equal(out.segments[0].isClosedLoop, true);
  assert.equal(out.segments[0].dmTortuosity, null);
  assert.ok(
    Math.abs(out.segments[0].lengthMm - torus.groundTruth.perimeterMm) / torus.groundTruth.perimeterMm < 0.06,
    `Torus perimeter expected ${torus.groundTruth.perimeterMm.toFixed(2)}, got ${out.segments[0].lengthMm.toFixed(2)}`,
  );
});

test('3D helix phantom recovers arc length, DM tortuosity and positive SOAM', () => {
  const helix = helixPhantom();
  const out = characterizeVesselMask({
    mask: helix.mask,
    dims: helix.dims,
    spatial: helix.spatial,
    parameters: { minSpurLengthMm: 1.5, smoothIterations: 6 },
  });
  assert.equal(out.summary.network.segmentCount, 1);
  const seg = out.segments[0];
  const lenErr = Math.abs(seg.lengthMm - helix.groundTruth.lengthMm) / helix.groundTruth.lengthMm;
  const dmErr = Math.abs(seg.dmTortuosity - helix.groundTruth.dmTortuosity) / helix.groundTruth.dmTortuosity;
  assert.ok(lenErr < 0.08, `Helix length err ${(lenErr * 100).toFixed(1)}%`);
  assert.ok(dmErr < 0.08, `Helix DM err ${(dmErr * 100).toFixed(1)}% (got ${seg.dmTortuosity.toFixed(3)} vs ${helix.groundTruth.dmTortuosity.toFixed(3)})`);
  assert.ok(seg.soamRadPerMm !== null && seg.soamRadPerMm > 0.1, `Helix SOAM expected > 0.1, got ${seg.soamRadPerMm}`);
});

test('interior hole filling removes hollow cavities before skeletonisation', () => {
  const cyl = cylinderPhantom({ dims: [32, 32, 32], spacing: [0.5, 0.5, 0.5], radiusMm: 2.5, startMm: [8, 8, 4], endMm: [8, 8, 12] });
  // Punch a 1-voxel hollow cavity right at the center of the cylinder.
  const centerIdx = 16 * 32 * 32 + 16 * 32 + 16;
  assert.equal(cyl.mask[centerIdx], 1);
  cyl.mask[centerIdx] = 0;

  const filled = characterizeVesselMask({
    mask: cyl.mask,
    dims: cyl.dims,
    spatial: cyl.spatial,
    parameters: { fillHoles: true, minSpurLengthMm: 1.0 },
  });
  assert.equal(filled.summary.input.holesFilledVoxels, 1);
  assert.equal(filled.summary.network.cycleRankBetti1, 0);
  assert.equal(filled.summary.network.segmentCount, 1);
});

test('optional brain/ROI mask computes accurate vessel volume fraction and length density', () => {
  const cyl = cylinderPhantom({
    dims: [48, 48, 48],
    spacing: [0.5, 0.5, 0.5],
    radiusMm: 1.5,
    startMm: [12, 12, 6],
    endMm: [12, 12, 18],
  });
  const roi = sphereRoiMask(cyl.dims, cyl.spatial.spacing, 8.0);
  const out = characterizeVesselMask({
    mask: cyl.mask,
    dims: cyl.dims,
    spatial: cyl.spatial,
    brainMask: roi.mask,
    parameters: { minSpurLengthMm: 0.5 },
  });
  const r = out.summary.roi;
  assert.ok(r !== null);
  assert.equal(r.roiVoxelCount, roi.voxelCount);
  assert.ok(r.roiVolumeMm3 > 2000 && r.roiVolumeMm3 < 2300);
  assert.ok(r.vesselVolumeFraction > 0.03 && r.vesselVolumeFraction < 0.06);
  assert.ok(r.roiTotalLengthMm > 10 && r.roiTotalLengthMm <= 13);
  assert.ok(r.vesselLengthDensityMmPerCm3 > 4.5 && r.vesselLengthDensityMmPerCm3 < 7.0);
});

test('affine validation rejects singular or materially sheared matrices', () => {
  assert.throws(
    () =>
      inspectAffine(
        [
          [1, 0.3, 0, 0],
          [0, 1, 0, 0],
          [0, 0, 1, 0],
          [0, 0, 0, 1],
        ],
        2,
      ),
    /shear/i,
  );
  assert.throws(
    () =>
      inspectAffine(
        [
          [1, 0, 0, 0],
          [0, 0, 0, 0],
          [0, 0, 1, 0],
          [0, 0, 0, 1],
        ],
        2,
      ),
    /spacing|singular/i,
  );
});

test('Lausanne TOF VesselBoost upstream fixture runs deterministically and produces valid outputs', async () => {
  const bytes = await readFile(LAUSANNE_FIXTURE);
  const { result, artifacts } = await characterizeVesselNifti({
    vesselBytes: bytes,
    baseName: 'lausanne-tof-crop-192x192x64_vesselboost-manual_0429.nii.gz',
  });
  const inp = result.summary.input;
  const net = result.summary.network;

  assert.deepEqual(inp.dimensions, [192, 192, 64]);
  assert.equal(inp.inputVesselVoxels, 33894);
  assert.equal(inp.holesFilledVoxels, 2);
  assert.equal(inp.touchesFovVoxels, 1169);
  assert.equal(inp.assumedUnitsMm, true);
  assert.equal(inp.inputComponentCount, 35);
  assert.ok(Math.abs(inp.inputVesselVolumeMm3 - 5213.19) < 0.5);

  assert.ok(net.segmentCount > 80 && net.segmentCount < 220);
  assert.ok(net.junctionCount > 25 && net.junctionCount < 100);
  assert.ok(net.totalLengthMm > 800 && net.totalLengthMm < 1200);
  assert.ok(net.medianDiameterMm > 0.45 && net.medianDiameterMm < 2.0);
  assert.ok(net.fovEndpointCount > 0, 'Crop fixture must detect FOV-truncated vessel endpoints');

  // A one-bit difference in sin(9π/8) changed the bisection interval for
  // segment 86 on ARM64. Pin one affected voxel in the original image grid.
  const [nx, ny] = inp.dimensions;
  assert.equal(result.diameterMap[38 + nx * (187 + ny * 31)], 2.3890857696533203);

  // Verify all expected serialized artifacts exist and are nonempty.
  assert.ok(artifacts.summary.bytes.byteLength > 200);
  assert.ok(artifacts.graph.bytes.byteLength > 1000);
  assert.ok(artifacts.segments.bytes.byteLength > 1000);
  assert.ok(artifacts.junctions.bytes.byteLength > 500);
  assert.ok(artifacts.diameterBins.bytes.byteLength > 100);
  assert.ok(artifacts.diameterMap.bytes.byteLength > 1000);
  assert.ok(artifacts.skeletonLabels.bytes.byteLength > 1000);
  assert.ok(artifacts.vesselMesh.bytes.byteLength > 1000);

  // Re-read generated diameter NIfTI to confirm valid header & matching dimensions.
  const diamVol = await readBinaryMaskNifti(artifacts.diameterMap.bytes, { threshold: 0 });
  assert.deepEqual(diamVol.dims, [192, 192, 64]);
  assert.equal(diamVol.foregroundCount, net.vesselVoxelCount);

  // Confirm NIfTI header description strings and calibrated display ranges were written cleanly.
  const diamRaw = gunzipSync(artifacts.diameterMap.bytes);
  const skelRaw = gunzipSync(artifacts.skeletonLabels.bytes);
  const readDescrip = (rawBytes) =>
    Buffer.from(rawBytes.subarray(148, 228)).toString('ascii').replace(/\0+$/, '');
  assert.equal(readDescrip(diamRaw), 'VesselCharter diameter map (mm)');
  assert.equal(
    readDescrip(skelRaw),
    'VesselCharter skeleton labels (1=seg,2=junc,3=end,4=iso)',
  );

  const displayRange = computeDiameterDisplayRange(result.segments, result.diameterMap);
  assert.ok(
    displayRange.minMm > 0 && displayRange.minMm <= displayRange.dataMinMm,
    `Expected strictly positive minMm <= dataMinMm so no vessels are hidden, got ${displayRange.minMm} vs ${displayRange.dataMinMm}`,
  );
  assert.ok(
    Math.abs(displayRange.maxMm - displayRange.dataMaxMm) < 0.05,
    `Normal wide ICA trunk (${displayRange.dataMaxMm.toFixed(2)} mm) should not be over-clipped, got maxMm=${displayRange.maxMm}`,
  );

  const diamView = new DataView(diamRaw.buffer, diamRaw.byteOffset, diamRaw.byteLength);
  assert.ok(Math.abs(diamView.getFloat32(124, true) - displayRange.maxMm) < 1e-4, 'cal_max should match displayRange.maxMm');
  assert.ok(Math.abs(diamView.getFloat32(128, true) - displayRange.minMm) < 1e-4, 'cal_min should match displayRange.minMm');

  // Verify scalar array matches MZ3 vertex count AND per-vertex baked Turbo RGBA values exactly.
  const scalars = buildVesselTreeScalars(result.segments);
  const meshBytes = artifacts.vesselMesh.bytes;
  const meshView = new DataView(meshBytes.buffer, meshBytes.byteOffset, meshBytes.byteLength);
  const meshFaceCount = meshView.getUint32(4, true);
  const meshVertexCount = meshView.getUint32(8, true);
  const meshSkip = meshView.getUint32(12, true);
  assert.equal(scalars.length, meshVertexCount);
  assert.ok(scalars.every((v) => Number.isFinite(v) && v >= 0));

  const colorOffset = 16 + meshSkip + meshFaceCount * 12 + meshVertexCount * 12;
  const span = Math.max(1e-6, displayRange.maxMm - displayRange.minMm);
  for (let i = 0; i < meshVertexCount; i += 1) {
    const expected = sampleColormapRgba(TURBO_COLORMAP, (scalars[i] - displayRange.minMm) / span);
    const actual = [
      meshBytes[colorOffset + i * 4],
      meshBytes[colorOffset + i * 4 + 1],
      meshBytes[colorOffset + i * 4 + 2],
      meshBytes[colorOffset + i * 4 + 3],
    ];
    assert.deepEqual(actual, expected, `Vertex ${i} baked MZ3 RGBA should match scalar Turbo lookup`);
  }
});

test('computeDiameterDisplayRange handles outlier trunks, uniform vessels and micron scales', () => {
  // Multi-scale tree with a 12 mm outlier trunk (> 1.5x p95) clips maxMm to p95.
  const multiSegs = [
    { sampleRadiiMm: Array.from({ length: 95 }, (_, i) => 0.25 + (i / 94) * 0.75) },
    { sampleRadiiMm: [4.5, 5.0, 5.5, 6.0, 6.0] },
  ];
  const multi = computeDiameterDisplayRange(multiSegs);
  assert.ok(multi.minMm > 0 && multi.minMm <= multi.dataMinMm);
  assert.ok(multi.maxMm < 3.0, `Outlier trunk should be clipped by p95, got maxMm=${multi.maxMm}`);
  assert.equal(multi.dataMaxMm, 12);

  // Uniform 4.0 mm cylinder keeps a positive lower bound well below dataMin and preserves dataMax unclipped.
  const uniform = computeDiameterDisplayRange([{ sampleRadiiMm: [1.96, 2.0, 2.02, 2.04, 2.0] }]);
  assert.ok(uniform.minMm > 0 && uniform.minMm < 3.0);
  assert.ok(Math.abs(uniform.maxMm - 4.08) < 0.05);

  // Micron-scale vessels (20-100 um = 0.02-0.10 mm) stay strictly positive and proportional.
  const micro = computeDiameterDisplayRange([{ sampleRadiiMm: [0.01, 0.02, 0.03, 0.04, 0.05] }]);
  assert.ok(micro.minMm > 0 && micro.minMm <= micro.dataMinMm);
  assert.ok(micro.maxMm > 0.08 && micro.maxMm <= 0.101);
});

test('buildVesselTreeMz3 preserves true sub-millimetre 140 um vessel tube radii', () => {
  const segs = [
    {
      medianDiameterMm: 0.14,
      worldPointsMm: [
        [0, 0, 0],
        [0, 0, 1],
        [0, 0, 2],
      ],
      sampleRadiiMm: [0.07, 0.07, 0.07],
    },
  ];
  const meshBytes = buildVesselTreeMz3(segs);
  const scalars = buildVesselTreeScalars(segs);
  const view = new DataView(meshBytes.buffer, meshBytes.byteOffset, meshBytes.byteLength);
  const faceCount = view.getUint32(4, true);
  const vertexCount = view.getUint32(8, true);
  const skip = view.getUint32(12, true);
  assert.equal(scalars.length, vertexCount);

  const vertOffset = 16 + skip + faceCount * 12;
  const radii = [];
  for (let i = 0; i < vertexCount; i += 1) {
    const vx = view.getFloat32(vertOffset + i * 12, true);
    const vy = view.getFloat32(vertOffset + i * 12 + 4, true);
    radii.push(Math.hypot(vx, vy));
  }
  const maxErr = Math.max(...radii.map((r) => Math.abs(r - 0.07)));
  assert.ok(maxErr < 1e-4, `Expected 0.07 mm tube radius for 140 um vessel, max error was ${maxErr}`);
});

test('NIfTI spatial units (mm, um, m) convert cleanly without double scaling', async () => {
  const cyl = cylinderPhantom({
    dims: [32, 32, 40],
    spacing: [0.5, 0.5, 0.5],
    radiusMm: 2.0,
    startMm: [8, 8, 4],
    endMm: [8, 8, 16],
  });
  const cases = [
    { code: 2, unitName: 'mm', spacing: [0.5, 0.5, 0.5] },
    { code: 3, unitName: 'um', spacing: [500, 500, 500] },
    { code: 1, unitName: 'm', spacing: [0.0005, 0.0005, 0.0005] },
  ];
  const runs = [];
  for (const c of cases) {
    const [sx, sy, sz] = c.spacing;
    const rawAffine = [
      [sx, 0, 0, 0],
      [0, sy, 0, 0],
      [0, 0, sz, 0],
      [0, 0, 0, 1],
    ];
    const nii = writeNiftiVolume({
      data: cyl.mask,
      dims: cyl.dims,
      affine: rawAffine,
      transforms: {
        qformCode: 0,
        sformCode: 1,
        pixdim0: 1,
        pixDims: [sx, sy, sz],
        quaternB: 0,
        quaternC: 0,
        quaternD: 0,
        qoffsetX: 0,
        qoffsetY: 0,
        qoffsetZ: 0,
        srowX: rawAffine[0],
        srowY: rawAffine[1],
        srowZ: rawAffine[2],
        xyztUnits: c.code,
      },
    });
    const out = await characterizeVesselNifti({ vesselBytes: nii, baseName: `cyl_${c.unitName}.nii` });
    assert.equal(out.result.summary.input.spatialUnit, c.unitName);
    assert.equal(out.result.summary.input.assumedUnitsMm, false);
    for (let a = 0; a < 3; a += 1) {
      assert.ok(Math.abs(out.result.summary.input.voxelSpacingMm[a] - 0.5) < 1e-6);
    }
    runs.push(out.result.summary.network);
  }
  const ref = runs[0];
  for (let i = 1; i < runs.length; i += 1) {
    assert.equal(runs[i].segmentCount, ref.segmentCount);
    assert.ok(Math.abs(runs[i].totalLengthMm - ref.totalLengthMm) < 1e-4);
    assert.ok(Math.abs(runs[i].medianDiameterMm - ref.medianDiameterMm) < 1e-4);
    assert.ok(Math.abs(runs[i].vesselVolumeMm3 - ref.vesselVolumeMm3) < 1e-3);
  }
});

function reorientVolumeStorage(vol, perm, signs) {
  const [nx, ny, nz] = vol.dims;
  const srcDims = [nx, ny, nz];
  const dstDims = [srcDims[perm[0]], srcDims[perm[1]], srcDims[perm[2]]];
  const srcSlice = nx * ny;
  const dstSlice = dstDims[0] * dstDims[1];
  const outMask = new Uint8Array(vol.mask.length);

  for (let dz = 0; dz < dstDims[2]; dz += 1) {
    for (let dy = 0; dy < dstDims[1]; dy += 1) {
      for (let dx = 0; dx < dstDims[0]; dx += 1) {
        const d = [dx, dy, dz];
        const s = [0, 0, 0];
        for (let w = 0; w < 3; w += 1) {
          const srcAxis = perm[w];
          s[srcAxis] = signs[w] === 1 ? d[w] : srcDims[srcAxis] - 1 - d[w];
        }
        outMask[dz * dstSlice + dy * dstDims[0] + dx] = vol.mask[s[2] * srcSlice + s[1] * nx + s[0]];
      }
    }
  }

  const A = vol.spatial.affine;
  const B = [
    [0, 0, 0, A[0][3]],
    [0, 0, 0, A[1][3]],
    [0, 0, 0, A[2][3]],
    [0, 0, 0, 1],
  ];
  for (let w = 0; w < 3; w += 1) {
    const srcAxis = perm[w];
    const sg = signs[w];
    for (let r = 0; r < 3; r += 1) {
      B[r][w] = sg * A[r][srcAxis];
      if (sg === -1) {
        B[r][3] += (srcDims[srcAxis] - 1) * A[r][srcAxis];
      }
    }
  }

  return {
    mask: outMask,
    dims: dstDims,
    spatial: inspectAffine(B, 2, { alreadyInMm: true }),
  };
}

test('topology, Murray ratio, D_eq and diameters are invariant to voxel-array mirroring, axis permutations and affine rotations', async () => {
  // 1) Symmetric 90° Y-bifurcation: flipping voxel storage in X, Y or Z must preserve
  //    parent/daughter D_eq and Murray ratio identically, and fine grid converges within ±5%.
  const y90 = yBifurcationPhantom({ daughterAngleDeg: 90 });
  const baseY = characterizeVesselMask({ mask: y90.mask, dims: y90.dims, spatial: y90.spatial });
  for (const [label, perm, signs] of [
    ['flip-X', [0, 1, 2], [-1, 1, 1]],
    ['flip-Y', [0, 1, 2], [1, -1, 1]],
    ['flip-Z', [0, 1, 2], [1, 1, -1]],
    ['LPS', [0, 1, 2], [-1, -1, 1]],
    ['PIR', [1, 2, 0], [-1, -1, 1]],
  ]) {
    const alt = reorientVolumeStorage(y90, perm, signs);
    const out = characterizeVesselMask({ mask: alt.mask, dims: alt.dims, spatial: alt.spatial });
    assert.equal(out.summary.network.segmentCount, baseY.summary.network.segmentCount, `Y90 ${label} segs`);
    assert.equal(out.summary.network.junctionCount, baseY.summary.network.junctionCount, `Y90 ${label} juncs`);
    assert.ok(
      Math.abs(out.junctions[0].murrayRatioCubed - baseY.junctions[0].murrayRatioCubed) < 1e-9,
      `Y90 ${label} Murray drifted: ${out.junctions[0].murrayRatioCubed} vs ${baseY.junctions[0].murrayRatioCubed}`,
    );
    assert.ok(
      Math.abs(out.segments[0].equivDiameterMm - baseY.segments[0].equivDiameterMm) < 1e-9,
      `Y90 ${label} parent D_eq drifted`,
    );
  }

  // Fine-grid Y90 and short-arm Y converge to analytical Murray ratios within ±6%.
  const y90Fine = yBifurcationPhantom({ dims: [128, 128, 128], spacing: [0.25, 0.25, 0.25], daughterAngleDeg: 90 });
  const r90Fine = characterizeVesselMask({ mask: y90Fine.mask, dims: y90Fine.dims, spatial: y90Fine.spatial });
  const expMurray90 = (2 * 1.5 ** 3) / 2 ** 3;
  assert.ok(
    Math.abs(r90Fine.junctions[0].murrayRatioCubed - expMurray90) / expMurray90 < 0.05,
    `Fine Y90 Murray expected ${expMurray90.toFixed(4)} (±5%), got ${r90Fine.junctions[0].murrayRatioCubed.toFixed(4)}`,
  );

  const shortFine = yBifurcationPhantom({
    dims: [128, 128, 128],
    spacing: [0.25, 0.25, 0.25],
    daughterAngleDeg: 80,
    parentRadiusMm: 1.6,
    daughter1RadiusMm: 1.4,
    daughter2RadiusMm: 1.4,
    armLengthMm: 6,
  });
  const rShortFine = characterizeVesselMask({ mask: shortFine.mask, dims: shortFine.dims, spatial: shortFine.spatial });
  const expMurrayShort = (2 * 1.4 ** 3) / 1.6 ** 3;
  assert.ok(
    Math.abs(rShortFine.junctions[0].murrayRatioCubed - expMurrayShort) / expMurrayShort < 0.06,
    `Fine short-arm Y Murray expected ${expMurrayShort.toFixed(4)} (±6%), got ${rShortFine.junctions[0].murrayRatioCubed.toFixed(4)}`,
  );

  // Exact 45° XY rotation: transposing X and Y storage axes must break the canonical
  // RAS+ tie purely by physical world direction and keep Murray ratio & length identical.
  const c45 = Math.SQRT1_2;
  const s45 = Math.SQRT1_2;
  const spY = y90.spatial.spacing;
  const rot45Y = {
    mask: y90.mask,
    dims: y90.dims,
    spatial: inspectAffine(
      [
        [c45 * spY[0], -s45 * spY[1], 0, 0],
        [s45 * spY[0], c45 * spY[1], 0, 0],
        [0, 0, spY[2], 0],
        [0, 0, 0, 1],
      ],
      2,
      { alreadyInMm: true },
    ),
  };
  const rot45Transposed = reorientVolumeStorage(rot45Y, [1, 0, 2], [1, 1, 1]);
  const r45a = characterizeVesselMask(rot45Y);
  const r45b = characterizeVesselMask(rot45Transposed);
  assert.ok(
    Math.abs(r45a.junctions[0].murrayRatioCubed - r45b.junctions[0].murrayRatioCubed) < 1e-9,
    `45° transposed XY Murray drifted: ${r45a.junctions[0].murrayRatioCubed} vs ${r45b.junctions[0].murrayRatioCubed}`,
  );
  assert.ok(
    Math.abs(r45a.summary.network.totalLengthMm - r45b.summary.network.totalLengthMm) < 1e-9,
    `45° transposed XY total length drifted: ${r45a.summary.network.totalLengthMm} vs ${r45b.summary.network.totalLengthMm}`,
  );

  // 2) Real Lausanne TOF mask: storing the same physical mask mirrored (X/Y/Z) or permuted (LPS/PIR)
  //    must produce identical topology, length, diameters, D_eq, and mapped-back output volumes.
  const bytes = await readFile(LAUSANNE_FIXTURE);
  const vol = await readBinaryMaskNifti(bytes);
  const [sx, sy, sz] = vol.spatial.spacing;

  const base = characterizeVesselMask({
    mask: vol.mask,
    dims: vol.dims,
    spatial: vol.spatial,
  });

  // Also check pure 3D rigid rotation (15° around Z, staying RAS-dominant without mirroring).
  const c15 = Math.cos(Math.PI / 12);
  const s15 = Math.sin(Math.PI / 12);
  const rotSpatial = inspectAffine(
    [
      [c15 * sx, -s15 * sy, 0, 12],
      [s15 * sx, c15 * sy, 0, -8],
      [0, 0, sz, 5],
      [0, 0, 0, 1],
    ],
    2,
  );
  const rot = characterizeVesselMask({
    mask: vol.mask,
    dims: vol.dims,
    spatial: rotSpatial,
  });

  const flippedX = reorientVolumeStorage(vol, [0, 1, 2], [-1, 1, 1]);
  const flippedY = reorientVolumeStorage(vol, [0, 1, 2], [1, -1, 1]);
  const pir = reorientVolumeStorage(vol, [1, 2, 0], [-1, -1, 1]);

  for (const [label, variant] of [
    ['Lausanne flip-X', characterizeVesselMask({ mask: flippedX.mask, dims: flippedX.dims, spatial: flippedX.spatial })],
    ['Lausanne flip-Y', characterizeVesselMask({ mask: flippedY.mask, dims: flippedY.dims, spatial: flippedY.spatial })],
    ['Lausanne PIR', characterizeVesselMask({ mask: pir.mask, dims: pir.dims, spatial: pir.spatial })],
    ['Lausanne rigid-rot', rot],
  ]) {
    assert.equal(variant.segments.length, base.segments.length, `${label} segment count`);
    assert.equal(variant.junctions.length, base.junctions.length, `${label} junction count`);
    assert.ok(
      Math.abs(variant.summary.network.totalLengthMm - base.summary.network.totalLengthMm) < 1e-6,
      `${label} totalLengthMm drifted`,
    );
    assert.ok(
      Math.abs(variant.summary.network.medianDiameterMm - base.summary.network.medianDiameterMm) < 1e-9,
      `${label} network median diameter drifted`,
    );
    assert.ok(
      Math.abs(variant.summary.network.meanDiameterMm - base.summary.network.meanDiameterMm) < 1e-9,
      `${label} network mean diameter drifted`,
    );
    assert.ok(
      Math.abs(variant.summary.network.medianEquivDiameterMm - base.summary.network.medianEquivDiameterMm) < 1e-9,
      `${label} network median D_eq drifted`,
    );
    for (let i = 0; i < base.segments.length; i += 1) {
      assert.ok(
        Math.abs(variant.segments[i].medianDiameterMm - base.segments[i].medianDiameterMm) < 1e-9,
        `${label} segment ${i + 1} median diameter drifted`,
      );
      assert.ok(
        Math.abs(variant.segments[i].equivDiameterMm - base.segments[i].equivDiameterMm) < 1e-9,
        `${label} segment ${i + 1} equivDiameterMm drifted`,
      );
      assert.ok(
        Math.abs(variant.segments[i].lengthMm - base.segments[i].lengthMm) < 1e-9,
        `${label} segment ${i + 1} length drifted`,
      );
    }
  }

  // Verify output diameterMap and skeletonLabels map back onto the flipped input grid accurately.
  const outFlipX = characterizeVesselMask({ mask: flippedX.mask, dims: flippedX.dims, spatial: flippedX.spatial });
  const [nx, ny, nz] = vol.dims;
  const slice = nx * ny;
  for (let z = 0; z < nz; z += 4) {
    for (let y = 0; y < ny; y += 4) {
      for (let x = 0; x < nx; x += 4) {
        const origIdx = z * slice + y * nx + x;
        const flipIdx = z * slice + y * nx + (nx - 1 - x);
        assert.equal(outFlipX.skeletonLabels[flipIdx], base.skeletonLabels[origIdx]);
        assert.ok(Math.abs(outFlipX.diameterMap[flipIdx] - base.diameterMap[origIdx]) < 1e-5);
      }
    }
  }
  // Volume conservation: segments + junctions + ties + unassigned === total vesselVolumeMm3.
  for (const [label, out] of [
    ['Y90', baseY],
    ['Lausanne', base],
  ]) {
    const net = out.summary.network;
    const segVol = out.segments.reduce((acc, s) => acc + s.volumeMm3, 0);
    const totalAccounted = segVol + net.junctionVolumeMm3 + net.tieVolumeMm3 + net.unassignedVolumeMm3;
    assert.ok(
      Math.abs(totalAccounted - net.vesselVolumeMm3) < 1e-6,
      `${label} volume conservation failed: accounted=${totalAccounted} vs total=${net.vesselVolumeMm3}`,
    );
    for (const s of out.segments) {
      assert.equal(typeof s.equivDiameterFallback, 'boolean');
    }
  }
});

test('3D DDA cross-section ray traversal detects narrow gaps between diagonally touching vessels', () => {
  // Two diagonally touching 1x1 columns along z at (1,1) and (2,2) in a 5x5x5 grid.
  const dims = [5, 5, 5];
  const mask = new Uint8Array(125);
  for (let z = 1; z <= 3; z += 1) {
    mask[z * 25 + 1 * 5 + 1] = 1;
    mask[z * 25 + 2 * 5 + 2] = 1;
  }
  // Along 45° from (1.10, 1.15, 2), the trilinear value dips below 0.5 at r ≈ 0.4950 mm
  // and re-enters foreground at r ≈ 0.5657 mm. Splitting each cell's cubic at its extrema
  // must catch the first crossing (~0.495 mm) rather than skipping into the second column (~1.651 mm).
  const invSqrt2 = Math.SQRT1_2;
  const hit = castMaskIsoRay(mask, dims, [1, 1, 1], 1.1, 1.15, 2.0, invSqrt2, invSqrt2, 0);
  assert.ok(
    Math.abs(hit.rMm - 0.494975) < 0.002,
    `Expected first surface crossing at ~0.495 mm, got ${hit.rMm.toFixed(4)} mm`,
  );
  // A ray grazing the exact 0.5 saddle along the diagonal from (1.02, 1.02, 2) must not
  // trigger a spurious roundoff crossing at ~0.679 mm; its real exit is at ~1.800 mm.
  const saddleHit = castMaskIsoRay(mask, dims, [1, 1, 1], 1.02, 1.02, 2.0, invSqrt2, invSqrt2, 0);
  assert.ok(
    saddleHit.rMm > 1.7,
    `Exact 0.5 saddle ray should exit past second column (>1.7 mm), got ${saddleHit.rMm.toFixed(4)} mm`,
  );
  // A ray hitting a fully foreground FOV boundary face (trilinear value 0.5 at x = onx - 0.5)
  // must report fovHit=true despite floating-point roundoff.
  const fovMask = new Uint8Array(27).fill(1);
  const fovHit = castMaskIsoRay(
    fovMask,
    [3, 3, 3],
    [0.7, 0.7, 0.7],
    1.02,
    1.02,
    1.0,
    Math.cos(0.3),
    Math.sin(0.3),
    0,
    [3, 3, 3],
    [0, 0, 0],
  );
  assert.equal(fovHit.fovHit, true, 'Ray terminating on a fully foreground FOV face must be flagged fovHit=true');
  const res = crossSectionDiameter(mask, dims, [1, 1, 1], 1.0, 1.1, 2.0, [0, 0, 1]);
  assert.ok(
    res.diameterMm <= 1.25,
    `DDA cross-section should stay on the first column (<= 1.25 mm), got ${res.diameterMm.toFixed(3)} mm`,
  );
});

test('two-pass Voronoi ownership and guard weight are invariant to seed insertion order on chained near-ties', () => {
  // Target voxel at (1,1,1) with 3 neighbor seeds at 1.0, 1.00000075, and 1.0000015 mm.
  // The two closest seeds (along X and Y) are within tol=1e-6 of min=1.0, while the third
  // (along Z at 1.0000015 mm) lies strictly outside min + tol and must never contaminate ties.
  const dims = [3, 3, 3];
  const spacing = [1.0, 1.00000075, 1.0000015];
  const mask = new Uint8Array(27);
  const idxOf = (x, y, z) => z * 9 + y * 3 + x;
  const targetIdx = idxOf(1, 1, 1);
  const seedX = idxOf(0, 1, 1);
  const seedY = idxOf(1, 0, 1);
  const seedZ = idxOf(1, 1, 0);
  mask[targetIdx] = 1;
  mask[seedX] = 1;
  mask[seedY] = 1;
  mask[seedZ] = 1;

  const perms = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];

  // Case A: Closest two seeds belong to segment 1, third seed belongs to segment 2.
  const crossEntries = [
    { id: 1, vox: seedX, d: 2.0, g: 1 },
    { id: 1, vox: seedY, d: 2.0, g: 1 },
    { id: 2, vox: seedZ, d: 4.0, g: 0 },
  ];
  for (const perm of perms) {
    const segs = perm.map((k) => ({ id: crossEntries[k].id, voxelIndices: [crossEntries[k].vox], medianDiameterMm: crossEntries[k].d }));
    const diams = perm.map((k) => new Float64Array([crossEntries[k].d]));
    const guards = perm.map((k) => new Uint8Array([crossEntries[k].g]));
    const v = partitionForegroundVoronoi(mask, dims, spacing, segs, diams, guards);
    const fTarget = v.fgVoxelIdx.indexOf(targetIdx);
    assert.equal(v.ownerSeg[fTarget], 1, `Perm ${perm.join(',')} should assign target to seg 1`);
    assert.equal(v.ownerGuard[fTarget], 1, `Perm ${perm.join(',')} should keep guard=1`);
    assert.ok(Math.abs(v.localDiam[fTarget] - 2.0) < 1e-6);
  }

  // Case B: All three seeds belong to segment 1; closest two are guard=1, third is guard=0.
  const guardEntries = [
    { id: 1, vox: seedX, d: 2.0, g: 1 },
    { id: 1, vox: seedY, d: 2.0, g: 1 },
    { id: 1, vox: seedZ, d: 5.0, g: 0 },
  ];
  for (const perm of perms) {
    const segs = [
      {
        id: 1,
        voxelIndices: perm.map((k) => guardEntries[k].vox),
        medianDiameterMm: 2.0,
      },
    ];
    const diams = [Float64Array.from(perm, (k) => guardEntries[k].d)];
    const guards = [Uint8Array.from(perm, (k) => guardEntries[k].g)];
    const v = partitionForegroundVoronoi(mask, dims, spacing, segs, diams, guards);
    const fTarget = v.fgVoxelIdx.indexOf(targetIdx);
    assert.equal(v.ownerSeg[fTarget], 1);
    assert.equal(v.ownerGuard[fTarget], 1, `Perm ${perm.join(',')} should keep guard=1 (not 0.5 tie)`);
    assert.ok(Math.abs(v.localDiam[fTarget] - 2.0) < 1e-6);
  }

  // Case C: Downstream propagation with grid-constant tolerance never drops a valid tie at an upstream fork.
  // Two seeds reach fork (1,1,1) at ~1.41421356 mm and ~1.41421427 mm (diff = 7.1e-7 <= tol),
  // then propagate through the fork to downstream (2,1,1) at ~2.41421356 mm. Both fork and downstream
  // must consistently report the tie (-2, diam=4.0) and same-segment guard=2.
  const dDims = [3, 3, 3];
  const dSpacing = [1.0, 1.0, 1.0 + 1e-6];
  const dMask = new Uint8Array(27);
  const s1 = idxOf(0, 0, 1); // diagonal to fork (1,1,1): hypot(1, 1) = 1.41421356
  const s2 = idxOf(0, 1, 0); // diagonal to fork (1,1,1): hypot(1, 1+1e-6) = 1.41421427 (diff = 7.07e-7 <= 1e-6)
  const fork = idxOf(1, 1, 1);
  const downstream = idxOf(2, 1, 1);
  dMask[s1] = 1;
  dMask[s2] = 1;
  dMask[fork] = 1;
  dMask[downstream] = 1;

  const vCross = partitionForegroundVoronoi(
    dMask,
    dDims,
    dSpacing,
    [
      { id: 1, voxelIndices: [s1], medianDiameterMm: 2.0 },
      { id: 2, voxelIndices: [s2], medianDiameterMm: 4.0 },
    ],
    [new Float64Array([2.0]), new Float64Array([4.0])],
    [new Uint8Array([1]), new Uint8Array([0])],
  );
  const fFork = vCross.fgVoxelIdx.indexOf(fork);
  const fDown = vCross.fgVoxelIdx.indexOf(downstream);
  assert.equal(vCross.ownerSeg[fFork], -2);
  assert.equal(vCross.ownerSeg[fDown], -2);
  assert.ok(Math.abs(vCross.localDiam[fDown] - 4.0) < 1e-6);

  const vSame = partitionForegroundVoronoi(
    dMask,
    dDims,
    dSpacing,
    [{ id: 1, voxelIndices: [s1, s2], medianDiameterMm: 2.0 }],
    [new Float64Array([2.0, 4.0])],
    [new Uint8Array([1, 0])],
  );
  const fDownSame = vSame.fgVoxelIdx.indexOf(downstream);
  assert.equal(vSame.ownerSeg[fDownSame], 1);
  assert.equal(vSame.ownerGuard[fDownSame], 2);
  assert.ok(Math.abs(vSame.localDiam[fDownSame] - 4.0) < 1e-6);

  // Case D: Multi-hop slack chaining must not admit a seed whose true accumulated path
  // distance exceeds bestDist[target] + tol (even when each single hop is within tol).
  // 6-voxel fixture with spacing [1, 1.0000008, 1.0000016] (tol = 1.0000016e-6):
  //   s1(4,4,2) -> V(3,3,2) -> T(2,2,2): 2*dXY (excess 0)
  //   s2(0,1,1) -> U(1,2,1) -> T(2,2,2): dXY + dXZ (excess 0.5657e-6 <= tol)
  //   s3(0,2,0) -> U(1,2,1) -> T(2,2,2): 2*dXZ (excess 1.1314e-6 > tol -> excluded at T)
  const cDims = [5, 5, 5];
  const cSpacing = [1.0, 1.0000008, 1.0000016];
  const cIdx = (x, y, z) => z * 25 + y * 5 + x;
  const cMask = new Uint8Array(125);
  const cs1 = cIdx(4, 4, 2);
  const cV = cIdx(3, 3, 2);
  const cT = cIdx(2, 2, 2);
  const cU = cIdx(1, 2, 1);
  const cs2 = cIdx(0, 1, 1);
  const cs3 = cIdx(0, 2, 0);
  for (const idx of [cs1, cV, cT, cU, cs2, cs3]) {
    cMask[idx] = 1;
  }

  const chainCross = partitionForegroundVoronoi(
    cMask,
    cDims,
    cSpacing,
    [
      { id: 1, voxelIndices: [cs1, cs2], medianDiameterMm: 2.0 },
      { id: 2, voxelIndices: [cs3], medianDiameterMm: 4.0 },
    ],
    [new Float64Array([2.0, 2.0]), new Float64Array([4.0])],
    [new Uint8Array([1, 1]), new Uint8Array([0])],
  );
  const fTU = chainCross.fgVoxelIdx.indexOf(cU);
  const fTT = chainCross.fgVoxelIdx.indexOf(cT);
  assert.equal(chainCross.ownerSeg[fTU], -2, 's3 is within tol at fork U');
  assert.equal(chainCross.ownerSeg[fTT], 1, 's3 exceeds tol at target T and must not create a tie');
  assert.equal(chainCross.ownerGuard[fTT], 1);
  assert.ok(Math.abs(chainCross.localDiam[fTT] - 2.0) < 1e-6);

  const chainSame = partitionForegroundVoronoi(
    cMask,
    cDims,
    cSpacing,
    [{ id: 1, voxelIndices: [cs1, cs2, cs3], medianDiameterMm: 2.0 }],
    [new Float64Array([2.0, 2.0, 4.0])],
    [new Uint8Array([1, 1, 0])],
  );
  const fTTSame = chainSame.fgVoxelIdx.indexOf(cT);
  assert.equal(chainSame.ownerSeg[fTTSame], 1);
  assert.equal(chainSame.ownerGuard[fTTSame], 1, 's3 exceeds tol at T and must not change guard to 2');
  assert.ok(Math.abs(chainSame.localDiam[fTTSame] - 2.0) < 1e-6);

  // Case E: Float64 ULP cutoff boundary at an intermediate fork must not prune a candidate
  // whose rounded downstream distance falls <= bestDist[target] + tol.
  const eDims = [3, 3, 1];
  const eSpacing = [1.2, 1.2000012000012001, 1.2];
  const eMask = new Uint8Array(9);
  for (const idx of [1, 3, 4, 8]) {
    eMask[idx] = 1;
  }
  for (const [sA, sB] of [
    [3, 1],
    [1, 3],
  ]) {
    const eCross = partitionForegroundVoronoi(
      eMask,
      eDims,
      eSpacing,
      [
        { id: 1, voxelIndices: [sA], medianDiameterMm: sA === 3 ? 2.0 : 4.0 },
        { id: 2, voxelIndices: [sB], medianDiameterMm: sB === 3 ? 2.0 : 4.0 },
      ],
      [new Float64Array([sA === 3 ? 2.0 : 4.0]), new Float64Array([sB === 3 ? 2.0 : 4.0])],
      [new Uint8Array([sA === 3 ? 1 : 0]), new Uint8Array([sB === 3 ? 1 : 0])],
    );
    const f4 = eCross.fgVoxelIdx.indexOf(4);
    const f8 = eCross.fgVoxelIdx.indexOf(8);
    assert.equal(eCross.ownerSeg[f4], sA === 3 ? 1 : 2, 'fork 4 retains exact cutoff classification');
    assert.equal(eCross.ownerSeg[f8], -2, 'target 8 must capture downstream tie across 1-ULP fork rounding');
    assert.equal(eCross.ownerGuard[f8], 0);
    assert.ok(Math.abs(eCross.localDiam[f8] - 4.0) < 1e-6);

    const eSame = partitionForegroundVoronoi(
      eMask,
      eDims,
      eSpacing,
      [{ id: 1, voxelIndices: [sA, sB], medianDiameterMm: 2.0 }],
      [new Float64Array([sA === 3 ? 2.0 : 4.0, sB === 3 ? 2.0 : 4.0])],
      [new Uint8Array([sA === 3 ? 1 : 0, sB === 3 ? 1 : 0])],
    );
    const f8Same = eSame.fgVoxelIdx.indexOf(8);
    assert.equal(eSame.ownerSeg[f8Same], 1);
    assert.equal(eSame.ownerGuard[f8Same], 2);
    assert.ok(Math.abs(eSame.localDiam[f8Same] - 4.0) < 1e-6);
  }

  // Case F: Extreme anisotropy where downstream step rounding exceeds local dMin ULP scale.
  // [3, 2, 1] grid with foreground [0, 1, 5], seeds at 1 and 0, spacing [0.01000000000101, 10000, 1].
  const fDims = [3, 2, 1];
  const fSpacing = [0.01000000000101, 10000, 1];
  const fMask = new Uint8Array(6);
  for (const idx of [0, 1, 5]) {
    fMask[idx] = 1;
  }
  const fCross = partitionForegroundVoronoi(
    fMask,
    fDims,
    fSpacing,
    [
      { id: 1, voxelIndices: [1], medianDiameterMm: 2.0 },
      { id: 2, voxelIndices: [0], medianDiameterMm: 4.0 },
    ],
    [new Float64Array([2.0]), new Float64Array([4.0])],
    [new Uint8Array([1]), new Uint8Array([0])],
  );
  const f5Cross = fCross.fgVoxelIdx.indexOf(5);
  assert.equal(fCross.ownerSeg[f5Cross], -2);
  assert.equal(fCross.ownerGuard[f5Cross], 0);
  assert.ok(Math.abs(fCross.localDiam[f5Cross] - 4.0) < 1e-6);

  const fSame = partitionForegroundVoronoi(
    fMask,
    fDims,
    fSpacing,
    [{ id: 1, voxelIndices: [1, 0], medianDiameterMm: 2.0 }],
    [new Float64Array([2.0, 4.0])],
    [new Uint8Array([1, 0])],
  );
  const f5Same = fSame.fgVoxelIdx.indexOf(5);
  assert.equal(fSame.ownerSeg[f5Same], 1);
  assert.equal(fSame.ownerGuard[f5Same], 2);
  assert.ok(Math.abs(fSame.localDiam[f5Same] - 4.0) < 1e-6);
});

test('ROI length and density are invariant when both vessel and brain masks are mirrored together', () => {
  // 4-voxel horizontal line along X with ROI covering only its first physical voxel.
  const dims = [8, 5, 5];
  const mask = new Uint8Array(8 * 5 * 5);
  const roi = new Uint8Array(8 * 5 * 5);
  for (let x = 2; x <= 5; x += 1) {
    mask[2 * 40 + 2 * 8 + x] = 1;
  }
  roi[2 * 40 + 2 * 8 + 2] = 1;
  const spatial = inspectAffine(
    [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ],
    2,
    { alreadyInMm: true },
  );
  const baseOut = characterizeVesselMask({
    mask,
    dims,
    spatial,
    brainMask: roi,
    parameters: { minComponentVoxels: 1, minSpurLengthMm: 0, smoothIterations: 0, fillHoles: false },
  });
  const flipV = reorientVolumeStorage({ mask, dims, spatial }, [0, 1, 2], [-1, 1, 1]);
  const flipR = reorientVolumeStorage({ mask: roi, dims, spatial }, [0, 1, 2], [-1, 1, 1]);
  const flipOut = characterizeVesselMask({
    mask: flipV.mask,
    dims: flipV.dims,
    spatial: flipV.spatial,
    brainMask: flipR.mask,
    parameters: { minComponentVoxels: 1, minSpurLengthMm: 0, smoothIterations: 0, fillHoles: false },
  });
  assert.equal(flipOut.summary.roi.roiVesselVoxelCount, baseOut.summary.roi.roiVesselVoxelCount);
  assert.ok(
    Math.abs(flipOut.summary.roi.roiTotalLengthMm - baseOut.summary.roi.roiTotalLengthMm) < 1e-9,
    `ROI length drifted under mirror: ${flipOut.summary.roi.roiTotalLengthMm} vs ${baseOut.summary.roi.roiTotalLengthMm}`,
  );
});

test('thick FOV-truncated cylinder excludes hemispherical cap guard and reports FOV truncation consistently', () => {
  // 3.0 mm radius cylinder sliced flat at z=0 so thinning can recede inward from the FOV face,
  // with an interior hemispherical end cap at z=13 mm (within the 17.5 mm volume).
  const cyl = cylinderPhantom({
    dims: [36, 36, 36],
    spacing: [0.5, 0.5, 0.5],
    radiusMm: 3.0,
    startMm: [9, 9, -2],
    endMm: [9, 9, 13],
  });
  const out = characterizeVesselMask({ mask: cyl.mask, dims: cyl.dims, spatial: cyl.spatial });
  assert.equal(out.segments.length, 1);
  assert.equal(out.segments[0].equivDiameterFallback, false);
  assert.equal(out.segments[0].touchesFovBoundary, true);
  assert.equal(out.summary.network.fovEndpointCount, 1);
  assert.equal(out.summary.network.interiorEndpointCount, 1);
  assert.ok(
    Math.abs(out.segments[0].equivDiameterMm - 6.0) <= 0.3,
    `Thick FOV-cut cylinder D_eq expected ~6.0 mm, got ${out.segments[0].equivDiameterMm.toFixed(3)}`,
  );
});

test('mild affine shear within tolerance emits an explicit warning in summary', () => {
  const cyl = cylinderPhantom({ dims: [32, 32, 32], spacing: [0.5, 0.5, 0.5], radiusMm: 1.5, startMm: [8, 8, 4], endMm: [8, 8, 12] });
  const shearedSpatial = inspectAffine(
    [
      [0.5, 0.01, 0, 0],
      [0, 0.5, 0, 0],
      [0, 0, 0.5, 0],
      [0, 0, 0, 1],
    ],
    2,
  );
  const out = characterizeVesselMask({ mask: cyl.mask, dims: cyl.dims, spatial: shearedSpatial });
  assert.ok(out.summary.input.affineShearCos > 0.015);
  assert.ok(out.summary.warnings.some((w) => /mild shear/i.test(w)));
});

test('sparse foreground Voronoi Dijkstra assigns all foreground voxels consistently and conserves volume', () => {
  // Anisotropic oblique cylinder where Float32 rounding without tie tolerance previously dropped heap pops.
  const cyl = cylinderPhantom({
    dims: [40, 40, 48],
    spacing: [0.46875, 0.46875, 0.7],
    radiusMm: 2.2,
    startMm: [6, 6, 6],
    endMm: [13, 12, 26],
  });
  const out = characterizeVesselMask({
    mask: cyl.mask,
    dims: cyl.dims,
    spatial: cyl.spatial,
    parameters: { minSpurLengthMm: 1.0 },
  });
  assert.equal(out.segments.length, 1);
  // Every retained foreground voxel belongs to the single segment (no dropped pops).
  assert.equal(out.segments[0].voxelCount, out.summary.network.vesselVoxelCount);
  // Diameter map has zero unpopulated vessel voxels and matches segment median diameter closely.
  let populated = 0;
  for (let i = 0; i < cyl.mask.length; i += 1) {
    if (cyl.mask[i]) {
      assert.ok(out.diameterMap[i] > 0, `Foreground voxel ${i} left unpopulated`);
      populated += 1;
    }
  }
  assert.equal(populated, out.summary.network.vesselVoxelCount);
});

test('standalone CLI self-check and end-to-end file outputs match programmatic API byte-for-byte', async (t) => {
  const check = checkInstallation();
  assert.equal(check.phantom.segmentCount, 3);
  assert.equal(check.phantom.bifurcationCount, 1);

  const cliSelfCheck = JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'self-check'], { encoding: 'utf8' }));
  assert.equal(cliSelfCheck.phantom.segmentCount, 3);

  const work = await mkdtemp(join(tmpdir(), 'vesselcharter-cli-test-'));
  t.after(() => rm(work, { recursive: true, force: true }));

  const bif = yBifurcationPhantom({ daughterAngleDeg: 90 });
  const roi = sphereRoiMask(bif.dims, bif.spatial.spacing, 12.0);
  const maskPath = join(work, 'bif.nii');
  const brainPath = join(work, 'brain.nii');
  await writeFile(maskPath, packPhantomNifti(bif.mask, bif.dims, bif.spatial.spacing));
  await writeFile(brainPath, packPhantomNifti(roi.mask, bif.dims, bif.spatial.spacing));

  const cliOut = join(work, 'cli-out');
  const apiOut = join(work, 'api-out');

  execFileSync(process.execPath, [CLI_PATH, maskPath, cliOut, '--brain-mask', brainPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const apiRes = await characterize({ input: maskPath, brainMask: brainPath, output: apiOut });
  assert.ok(apiRes.summary.roi !== null);

  const cliFiles = (await readdir(cliOut)).sort();
  const apiFiles = (await readdir(apiOut)).sort();
  assert.deepEqual(cliFiles, apiFiles);

  for (const name of cliFiles) {
    const a = await readFile(join(cliOut, name));
    const b = await readFile(join(apiOut, name));
    assert.equal(Buffer.compare(a, b), 0, `CLI and API output ${name} must be byte-identical`);
  }
});

test('sharp thin vessel bends fall back from grazed smoothed points outside the 0.5-isosurface', () => {
  // 1-voxel-wide 3D diagonal kink at 0.14 mm isotropic spacing (matching 7T pial arteries):
  // Taubin smoothing pulls the apex (7, 7, 7) toward (7, 6, 6) so nearest-voxel rounding
  // still hits foreground while trilinear interpolation drops below 0.5, producing ~0.064 mm
  // without the isosurface fallback (fails on origin/main, recovers >= 0.13 mm with the fix).
  const dims = [16, 16, 16];
  const spacing = [0.14, 0.14, 0.14];
  const mask = new Uint8Array(dims[0] * dims[1] * dims[2]);
  const set = (x, y, z) => {
    mask[z * dims[0] * dims[1] + y * dims[0] + x] = 1;
  };
  for (const [x, y, z] of [
    [4, 6, 6],
    [5, 6, 6],
    [6, 6, 6],
    [7, 7, 7],
    [8, 6, 6],
    [9, 6, 6],
    [10, 6, 6],
  ]) {
    set(x, y, z);
  }

  const spatial = inspectAffine(
    [
      [spacing[0], 0, 0, 0],
      [0, spacing[1], 0, 0],
      [0, 0, spacing[2], 0],
      [0, 0, 0, 1],
    ],
    2,
  );
  const out = characterizeVesselMask({
    mask,
    dims,
    spatial,
    parameters: { minComponentVoxels: 5, fillHoles: false },
  });
  assert.equal(out.segments.length, 1, 'Expected one segment on 3D diagonal kink');
  for (const seg of out.segments) {
    assert.ok(seg.minDiameterMm >= 0.1, `Expected minDiameterMm >= 0.10 mm, got ${seg.minDiameterMm}`);
    for (const r of seg.sampleRadiiMm) {
      assert.ok(r * 2 >= 0.1, `Expected every sample diameter >= 0.10 mm, got ${r * 2}`);
    }
  }
  const range = computeDiameterDisplayRange(out.segments, out.diameterMap);
  assert.ok(range.minMm >= 0.06, `Display range minMm should not collapse near zero, got ${range.minMm}`);
});

test('CLI --report emits structured scanner artifact paths matching written NIfTI outputs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vc-report-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outDir = join(dir, 'results');
  const reportPath = join(dir, 'scanner-report.json');
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL('../bin/vesselcharter.js', import.meta.url)), LAUSANNE_FIXTURE, outDir, '--report', reportPath],
    { encoding: 'utf8' },
  );
  const report = JSON.parse(await readFile(reportPath, 'utf8'));
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.app, 'vesselcharter');
  assert.equal(report.operation, 'characterize');
  const byRole = Object.fromEntries(report.artifacts.map((a) => [a.role, a.path]));
  assert.match(byRole['diameter-map'], /_vesselcharter_diameter\.nii\.gz$/);
  assert.match(byRole['skeleton-labels'], /_vesselcharter_skeleton\.nii\.gz$/);
  const diamBytes = await readFile(byRole['diameter-map']);
  const skelBytes = await readFile(byRole['skeleton-labels']);
  assert.ok(diamBytes.length > 100 && skelBytes.length > 100);
});

test('CLI rejects greyscale anatomical images unless --mask-threshold is given explicitly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vc-greyscale-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dims = [16, 16, 16];
  const data = new Float32Array(dims[0] * dims[1] * dims[2]);
  for (let z = 3; z < 13; z += 1) {
    for (let y = 6; y < 10; y += 1) {
      for (let x = 6; x < 10; x += 1) {
        data[z * dims[0] * dims[1] + y * dims[0] + x] = 100 + z * 10 + x;
      }
    }
  }
  const niftiPath = join(dir, 'anat.nii');
  await writeFile(
    niftiPath,
    new Uint8Array(
      writeNiftiVolume(
        {
          data,
          dims,
          affine: [
            [1, 0, 0, 0],
            [0, 1, 0, 0],
            [0, 0, 1, 0],
            [0, 0, 0, 1],
          ],
        },
        'synthetic greyscale',
      ),
    ),
  );
  const cli = fileURLToPath(new URL('../bin/vesselcharter.js', import.meta.url));
  assert.throws(
    () => execFileSync(process.execPath, [cli, niftiPath, join(dir, 'out-fail')], { encoding: 'utf8', stdio: 'pipe' }),
    /greyscale image rather than a binary vessel mask/,
  );
  const outOk = join(dir, 'out-ok');
  execFileSync(
    process.execPath,
    [cli, niftiPath, outOk, '--mask-threshold', '150'],
    { encoding: 'utf8', stdio: 'pipe' },
  );
  const files = await readdir(outOk);
  assert.ok(files.some((f) => f.endsWith('_vesselcharter_diameter.nii.gz')));
});

test('multi-label integer vessel maps (2-class and 13-class) are accepted with a notice while binary masks emit no label warning', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vc-multilabel-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dims = [16, 16, 16];
  const affine = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const binary = new Uint8Array(dims[0] * dims[1] * dims[2]);
  const twoLabel = new Uint8Array(dims[0] * dims[1] * dims[2]);
  const thirteenLabel = new Uint8Array(dims[0] * dims[1] * dims[2]);
  for (let z = 3; z < 13; z += 1) {
    for (let y = 6; y < 10; y += 1) {
      for (let x = 6; x < 10; x += 1) {
        const idx = z * dims[0] * dims[1] + y * dims[0] + x;
        binary[idx] = 1;
        twoLabel[idx] = z < 8 ? 1 : 2;
        thirteenLabel[idx] = ((z - 3) * 4 + (x - 6)) % 13 + 1;
      }
    }
  }
  const binaryBytes = new Uint8Array(writeNiftiVolume({ data: binary, dims, affine }, 'binary'));
  const twoLabelBytes = new Uint8Array(writeNiftiVolume({ data: twoLabel, dims, affine }, 'artery-vein'));
  const thirteenLabelBytes = new Uint8Array(writeNiftiVolume({ data: thirteenLabel, dims, affine }, 'topcow13'));

  const params = { maskThreshold: 0, minComponentVoxels: 5, minSpurLengthMm: 0 };
  const binOut = await characterizeVesselNifti({ vesselBytes: binaryBytes, parameters: params, requireBinary: true });
  const twoOut = await characterizeVesselNifti({ vesselBytes: twoLabelBytes, parameters: params, requireBinary: true });
  const thirteenOut = await characterizeVesselNifti({ vesselBytes: thirteenLabelBytes, parameters: params, requireBinary: true });

  assert.equal(binOut.result.summary.input.distinctLabelCount, undefined);
  assert.equal(twoOut.result.summary.network.segmentCount, binOut.result.summary.network.segmentCount);
  assert.equal(thirteenOut.result.summary.network.segmentCount, binOut.result.summary.network.segmentCount);
  assert.equal(twoOut.result.summary.input.distinctLabelCount, 2);
  assert.equal(thirteenOut.result.summary.input.distinctLabelCount, 13);
  assert.ok(twoOut.result.summary.warnings.some((w) => /2 integer labels/.test(w)));
  assert.ok(thirteenOut.result.summary.warnings.some((w) => /13 integer labels/.test(w)));

  // CLI also accepts multi-label maps without requiring --mask-threshold and reports the notice.
  const labelPath = join(dir, 'topcow13.nii');
  await writeFile(labelPath, thirteenLabelBytes);
  const notices = [];
  const cliOut = await characterize({
    input: labelPath,
    output: join(dir, 'out-topcow'),
    parameters: { minComponentVoxels: 5, minSpurLengthMm: 0 },
    onProgress: (msg) => notices.push(msg),
  });
  assert.equal(cliOut.summary.network.segmentCount, binOut.result.summary.network.segmentCount);
  assert.ok(notices.some((m) => /13 integer labels/.test(m)));
});
