import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_VOXELS,
  analyzeCortical,
  analyzeMicroCtBone,
  checkGridAlignment,
  computeBoneSurfaceAreaMm2,
  computeConnectivity,
  computeLocalThicknessMm,
  computeOtsuThreshold,
  computeRawEuler26,
  countComponentsAndCavities,
  edt3dSquaredMm,
  extractSpacingMm,
  removeFloatingIslands26,
} from '../src/index.js';

function diagAffine(dx, dy, dz, ox = 0, oy = 0, oz = 0) {
  return [
    [dx, 0, 0, ox],
    [0, dy, 0, oy],
    [0, 0, dz, oz],
    [0, 0, 0, 1],
  ];
}

function makeSlab(nx, ny, nz, thicknessZ) {
  const arr = new Uint8Array(nx * ny * nz);
  const z0 = Math.floor((nz - thicknessZ) / 2);
  const z1 = z0 + thicknessZ;
  for (let z = z0; z < z1; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        arr[z * nx * ny + y * nx + x] = 1;
      }
    }
  }
  return arr;
}

function makeSphere(nx, ny, nz, radius) {
  const arr = new Uint8Array(nx * ny * nz);
  const cx = (nx - 1) / 2;
  const cy = (ny - 1) / 2;
  const cz = (nz - 1) / 2;
  const r2 = radius * radius;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const d2 = (x - cx) ** 2 + (y - cy) ** 2 + (z - cz) ** 2;
        if (d2 <= r2) arr[z * nx * ny + y * nx + x] = 1;
      }
    }
  }
  return arr;
}

function makeCylinderZ(nx, ny, nz, radius) {
  const arr = new Uint8Array(nx * ny * nz);
  const cx = (nx - 1) / 2;
  const cy = (ny - 1) / 2;
  const r2 = radius * radius;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const d2 = (x - cx) ** 2 + (y - cy) ** 2;
        if (d2 <= r2) arr[z * nx * ny + y * nx + x] = 1;
      }
    }
  }
  return arr;
}

function makeHollowCube(n, margin, wall) {
  const arr = new Uint8Array(n * n * n);
  for (let z = margin; z < n - margin; z++) {
    for (let y = margin; y < n - margin; y++) {
      for (let x = margin; x < n - margin; x++) {
        const onWall =
          x < margin + wall ||
          x >= n - margin - wall ||
          y < margin + wall ||
          y >= n - margin - wall ||
          z < margin + wall ||
          z >= n - margin - wall;
        if (onWall) arr[z * n * n + y * n + x] = 1;
      }
    }
  }
  return arr;
}

function makeTorus(n) {
  const arr = new Uint8Array(n * n * n);
  const z0 = Math.floor(n / 2) - 1;
  for (let z = z0; z <= z0 + 2; z++) {
    for (let y = 3; y <= n - 4; y++) {
      for (let x = 3; x <= n - 4; x++) {
        const inHole = x >= 6 && x <= n - 7 && y >= 6 && y <= n - 7;
        if (!inHole) arr[z * n * n + y * n + x] = 1;
      }
    }
  }
  return arr;
}

function makeCenteredRodLattice(k, period = 6) {
  const n = k * period;
  const arr = new Uint8Array(n * n * n);
  const offset = Math.floor(period / 2);
  for (let z = 0; z < n; z++) {
    const onZ = (z - offset) % period === 0;
    for (let y = 0; y < n; y++) {
      const onY = (y - offset) % period === 0;
      for (let x = 0; x < n; x++) {
        const onX = (x - offset) % period === 0;
        if ((onX && onY) || (onY && onZ) || (onZ && onX)) {
          arr[z * n * n + y * n + x] = 1;
        }
      }
    }
  }
  return { arr, dims: [n, n, n] };
}

test('extractSpacingMm handles orthogonal affines, unit equivalence, and rejects sheared affines', () => {
  const spIso = extractSpacingMm(diagAffine(0.01740918, 0.01740918, 0.01740927));
  assert.ok(Math.abs(spIso.dx - 0.01740918) < 1e-12);
  assert.ok(Math.abs(spIso.dz - 0.01740927) < 1e-12);

  // Rotated 90-degree orthogonal affine preserves spacing
  const rot90 = [
    [0, -0.02, 0, 1],
    [0.01, 0, 0, 2],
    [0, 0, 0.03, 3],
    [0, 0, 0, 1],
  ];
  const spRot = extractSpacingMm(rot90);
  assert.ok(Math.abs(spRot.dx - 0.01) < 1e-12);
  assert.ok(Math.abs(spRot.dy - 0.02) < 1e-12);
  assert.ok(Math.abs(spRot.dz - 0.03) < 1e-12);

  // Sheared affine rejected
  const sheared = [
    [0.02, 0.002, 0, 0],
    [0, 0.02, 0, 0],
    [0, 0, 0.02, 0],
    [0, 0, 0, 1],
  ];
  assert.throws(() => extractSpacingMm(sheared), /sheared\/non-orthogonal/i);
});

test('checkGridAlignment catches sub-degree rotation that shifts far corners by > 0.5 voxel', () => {
  const dims = [100, 100, 100];
  const a1 = diagAffine(0.02, 0.02, 0.02);
  const theta = 0.01; // 0.01 rad * 2 mm = 0.02 mm > 0.01 mm (0.5 * minSpacing)
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const a2 = [
    [0.02 * c, -0.02 * s, 0, 0],
    [0.02 * s, 0.02 * c, 0, 0],
    [0, 0, 0.02, 0],
    [0, 0, 0, 1],
  ];
  const ok = checkGridAlignment({ dims, affine: a1 }, { dims, affine: a1 });
  assert.equal(ok.maxCornerMm, 0);
  assert.ok(ok.tolMm > 0);

  assert.throws(() => checkGridAlignment({ dims, affine: a1 }, { dims, affine: a2 }), /not spatially aligned/i);
});

test('edt3dSquaredMm matches brute-force exact anisotropic 3D Euclidean distance', () => {
  const dims = [9, 8, 7];
  const [nx, ny, nz] = dims;
  const fg = new Uint8Array(nx * ny * nz);
  // Deterministic non-trivial mask
  let seed = 42;
  for (let i = 0; i < fg.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    fg[i] = seed % 5 === 0 ? 0 : 1;
  }
  const spacing = { dx: 0.01, dy: 0.02, dz: 0.03 };
  const { distSq, hasBackground } = edt3dSquaredMm(fg, dims, spacing);
  assert.equal(hasBackground, true);

  const bgCoords = [];
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        if (!fg[z * nx * ny + y * nx + x]) bgCoords.push([x, y, z]);
      }
    }
  }
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const idx = z * nx * ny + y * nx + x;
        let best = Infinity;
        for (const [bx, by, bz] of bgCoords) {
          const d2 = ((x - bx) * spacing.dx) ** 2 + ((y - by) * spacing.dy) ** 2 + ((z - bz) * spacing.dz) ** 2;
          if (d2 < best) best = d2;
        }
        assert.ok(Math.abs(distSq[idx] - best) < 1e-12, `mismatch at (${x},${y},${z}): ${distSq[idx]} vs ${best}`);
      }
    }
  }
});

test('computeLocalThicknessMm matches exact discrete slab parity, sphere, and cylinder', () => {
  const sp1 = { dx: 1, dy: 1, dz: 1 };
  // Under continuous 2 * r_edt on discrete voxel grids: T=1->2, T=2->2, T=3->4, T=9->10, T=10->10
  const expectedSlabs = [
    [1, 2],
    [2, 2],
    [3, 4],
    [9, 10],
    [10, 10],
  ];
  for (const [T, expected] of expectedSlabs) {
    const slab = makeSlab(12, 12, 20, T);
    const res = computeLocalThicknessMm(slab, [12, 12, 20], sp1);
    assert.equal(res.defined, true);
    let sum = 0;
    let count = 0;
    for (let i = 0; i < slab.length; i++) {
      if (slab[i]) {
        sum += res.mapMm[i];
        count++;
      }
    }
    const mean = sum / count;
    assert.ok(Math.abs(mean - expected) < 1e-5, `slab T=${T}: got ${mean}, expected ${expected}`);
  }

  // Sphere R=12 inside 31^3 grid: exact discrete open-ball diameter ~24.08
  const sphere = makeSphere(31, 31, 31, 12);
  const spRes = computeLocalThicknessMm(sphere, [31, 31, 31], sp1);
  let sSum = 0;
  let sN = 0;
  for (let i = 0; i < sphere.length; i++) {
    if (sphere[i]) {
      sSum += spRes.mapMm[i];
      sN++;
    }
  }
  const sMean = sSum / sN;
  assert.ok(Math.abs(sMean - 24) < 0.5, `sphere R=12 mean=${sMean}`);

  // Cylinder R=8 inside 25x25x20 grid: open-boundary along Z yields ~16
  const cyl = makeCylinderZ(25, 25, 20, 8);
  const cRes = computeLocalThicknessMm(cyl, [25, 25, 20], sp1);
  let cSum = 0;
  let cN = 0;
  for (let i = 0; i < cyl.length; i++) {
    if (cyl[i]) {
      cSum += cRes.mapMm[i];
      cN++;
    }
  }
  const cMean = cSum / cN;
  assert.ok(Math.abs(cMean - 16) < 0.6, `cylinder R=8 mean=${cMean}`);
});

test('computeBoneSurfaceAreaMm2 recovers exact slab area (no boundary shrinkage) and zero for all-bone VOI', () => {
  const sp = { dx: 0.02, dy: 0.03, dz: 0.04 };
  const nx = 16;
  const ny = 14;
  const nz = 12;
  const slab = makeSlab(nx, ny, nz, 4);
  const bs = computeBoneSurfaceAreaMm2(slab, [nx, ny, nz], sp, null);
  const expected = 2 * (nx * sp.dx) * (ny * sp.dy);
  assert.ok(Math.abs(bs - expected) / expected < 1e-12, `slab BS=${bs}, expected=${expected}`);

  // Sphere R=12 binary Marching Cubes has known curvature overestimation (~+6.9%)
  const sphere = makeSphere(31, 31, 31, 12);
  const bsSphere = computeBoneSurfaceAreaMm2(sphere, [31, 31, 31], { dx: 1, dy: 1, dz: 1 }, null);
  const analyticSphere = 4 * Math.PI * 12 * 12;
  const rel = (bsSphere - analyticSphere) / analyticSphere;
  assert.ok(rel > 0.04 && rel < 0.1, `binary MC sphere bias expected ~+6.9%, got ${(rel * 100).toFixed(2)}%`);

  // Unmasked all-bone image with cylindrical sampling VOI must yield exact BS = 0
  const allBone = new Uint8Array(20 * 20 * 20).fill(1);
  const cylVoi = makeCylinderZ(20, 20, 20, 6);
  const bsZero = computeBoneSurfaceAreaMm2(allBone, [20, 20, 20], { dx: 0.02, dy: 0.02, dz: 0.02 }, cylVoi);
  assert.equal(bsZero, 0);
});

test('computeConnectivity matches exact 3D Euler LUT, Betti numbers, octant additivity, and Odgaard-Gundersen lattices', () => {
  // 1. Solid interior cube: chi_raw = 1, chi_edge = 1, beta0 = 1, beta1 = 0, beta2 = 0
  const solid = new Uint8Array(9 * 9 * 9);
  for (let z = 2; z <= 6; z++) {
    for (let y = 2; y <= 6; y++) {
      for (let x = 2; x <= 6; x++) solid[z * 81 + y * 9 + x] = 1;
    }
  }
  const cSolid = computeConnectivity(solid, [9, 9, 9], 1);
  assert.equal(cSolid.chiRaw, 1);
  assert.equal(cSolid.chiEdgeCorrected, 1);
  assert.equal(cSolid.beta0, 1);
  assert.equal(cSolid.beta1Raw, 0);
  assert.equal(cSolid.beta2, 0);

  // 2. Box-filling all-1 cube: chi_raw = 1, chi_edge = 0
  const fullBox = new Uint8Array(7 * 7 * 7).fill(1);
  const cFull = computeConnectivity(fullBox, [7, 7, 7], 1);
  assert.equal(cFull.chiRaw, 1);
  assert.equal(cFull.chiEdgeCorrected, 0);

  // 3. Hollow cube: chi_raw = 2, beta0 = 1, beta1 = 0, beta2 = 1
  const hollow = makeHollowCube(11, 2, 1);
  const cHollow = computeConnectivity(hollow, [11, 11, 11], 1);
  assert.equal(cHollow.chiRaw, 2);
  assert.equal(cHollow.chiEdgeCorrected, 2);
  assert.equal(cHollow.beta0, 1);
  assert.equal(cHollow.beta2, 1);
  assert.equal(cHollow.beta1Raw, 0);

  // 4. Torus: chi_raw = 0, beta0 = 1, beta1 = 1, beta2 = 0
  const torus = makeTorus(15);
  const cTorus = computeConnectivity(torus, [15, 15, 15], 1);
  assert.equal(cTorus.chiRaw, 0);
  assert.equal(cTorus.chiEdgeCorrected, 0);
  assert.equal(cTorus.beta0, 1);
  assert.equal(cTorus.beta1Raw, 1);
  assert.equal(cTorus.beta2, 0);

  // 5. Two corner-touching voxels (26-connected -> single component, chi = 1)
  const diag2 = new Uint8Array(5 * 5 * 5);
  diag2[1 * 25 + 1 * 5 + 1] = 1;
  diag2[2 * 25 + 2 * 5 + 2] = 1;
  assert.equal(computeRawEuler26(diag2, [5, 5, 5]), 1);
  assert.equal(countComponentsAndCavities(diag2, [5, 5, 5]).beta0, 1);

  // 6. Odgaard-Gundersen exact octant additivity across 40 random trials (9x9x9 split into eight 5x5x5 octants sharing planes 4)
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let t = 0; t < 40; t++) {
    const N = 9;
    const vol = new Uint8Array(N * N * N);
    const p = 0.25 + 0.5 * rand();
    for (let i = 0; i < vol.length; i++) vol[i] = rand() < p ? 1 : 0;
    // Force shared center corner voxel (4,4,4) and its neighborhood to be occupied on half the trials
    if (t % 2 === 0) {
      for (let dz = 3; dz <= 5; dz++) {
        for (let dy = 3; dy <= 5; dy++) {
          for (let dx = 3; dx <= 5; dx++) vol[dz * N * N + dy * N + dx] = 1;
        }
      }
    }
    const whole = computeConnectivity(vol, [N, N, N], 1).chiEdgeCorrected;
    let sumOct = 0;
    for (let oz = 0; oz < 2; oz++) {
      for (let oy = 0; oy < 2; oy++) {
        for (let ox = 0; ox < 2; ox++) {
          const oct = new Uint8Array(5 * 5 * 5);
          for (let z = 0; z < 5; z++) {
            for (let y = 0; y < 5; y++) {
              for (let x = 0; x < 5; x++) {
                oct[z * 25 + y * 5 + x] = vol[(oz * 4 + z) * N * N + (oy * 4 + y) * N + (ox * 4 + x)];
              }
            }
          }
          sumOct += computeConnectivity(oct, [5, 5, 5], 1).chiEdgeCorrected;
        }
      }
    }
    assert.ok(Math.abs(whole - sumOct) < 1e-9, `trial ${t}: whole=${whole}, sumOct=${sumOct}`);
  }

  // 7. Centered-node cubic rod lattices k = 1, 2, 3 -> exact chi_edge = -2 * k^3 (-2, -16, -54)
  for (const k of [1, 2, 3]) {
    const { arr, dims } = makeCenteredRodLattice(k, 6);
    const tvMm3 = k * k * k;
    const cLat = computeConnectivity(arr, dims, tvMm3);
    const expectedChi = -2 * k * k * k;
    assert.ok(
      Math.abs(cLat.chiEdgeCorrected - expectedChi) < 1e-9,
      `k=${k}: chi_edge=${cLat.chiEdgeCorrected}, expected ${expectedChi}`,
    );
    assert.ok(Math.abs(cLat.connDBoneJ - (1 - expectedChi) / tvMm3) < 1e-9);
    assert.ok(Math.abs(cLat.connDOdgaard - -expectedChi / tvMm3) < 1e-9);
  }
});

test('segmentation: Otsu bimodal recovery, constant-image handling, and boundary-preserving island removal', () => {
  // Bimodal grayscale volume with slight noise
  const dims = [16, 16, 16];
  const data = new Float32Array(16 * 16 * 16);
  for (let z = 0; z < 16; z++) {
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const idx = z * 256 + y * 16 + x;
        const isBone = z >= 5 && z <= 10;
        const jitter = ((x * 7 + y * 13 + z * 17) % 11) - 5;
        data[idx] = (isBone ? 2200 : 120) + jitter;
      }
    }
  }
  const otsu = computeOtsuThreshold(data, null);
  assert.ok(otsu.threshold > 300 && otsu.threshold < 2000, `otsu=${otsu.threshold}`);
  assert.ok(otsu.eta > 0.9);

  // Constant all-zero volume throws cleanly
  const zeros = new Float32Array(8 * 8 * 8);
  assert.throws(
    () =>
      analyzeMicroCtBone({
        data: zeros,
        dims: [8, 8, 8],
        affine: diagAffine(0.02, 0.02, 0.02),
      }),
    /no bone foreground/i,
  );
  // Constant grayscale volume under explicit Otsu throws cleanly
  assert.throws(
    () =>
      analyzeMicroCtBone({
        data: new Float32Array(8 * 8 * 8).fill(500),
        dims: [8, 8, 8],
        affine: diagAffine(0.02, 0.02, 0.02),
        thresholdMode: 'otsu',
      }),
    /constant/i,
  );

  // Constant all-positive volume yields BV/TV = 100% and undefined Tb.Sp
  const ones = new Float32Array(8 * 8 * 8).fill(500);
  const resAll = analyzeMicroCtBone({
    data: ones,
    dims: [8, 8, 8],
    affine: diagAffine(0.02, 0.02, 0.02),
  });
  assert.equal(resAll.summary.bvTvPct, 100);
  assert.equal(resAll.summary.tbSpMm.mean, null);

  // Boundary-preserving floating island removal keeps boundary-touching strut AND largest component, removes interior speck
  const seg = new Uint8Array(12 * 12 * 12);
  // Largest component in center-left touching x=0
  for (let z = 4; z <= 7; z++) {
    for (let y = 4; y <= 7; y++) {
      for (let x = 0; x <= 4; x++) seg[z * 144 + y * 12 + x] = 1;
    }
  }
  // Small component touching x=11 (valid cut trabecular strut -> MUST be preserved)
  seg[6 * 144 + 6 * 12 + 11] = 1;
  seg[6 * 144 + 6 * 12 + 10] = 1;
  // Interior floating speck not touching any face (MUST be removed)
  seg[2 * 144 + 9 * 12 + 7] = 1;
  seg[2 * 144 + 9 * 12 + 8] = 1;

  const pur = removeFloatingIslands26(seg, [12, 12, 12], null);
  assert.equal(pur.removedComponents, 1);
  assert.equal(pur.removedVoxels, 2);
  assert.equal(pur.seg[6 * 144 + 6 * 12 + 11], 1);
  assert.equal(pur.seg[2 * 144 + 9 * 12 + 7], 0);
});

test('VOI modes: unmasked sampling VOI vs pre-masked VOI prevents exterior Tb.Sp dilation', () => {
  const dims = [24, 24, 24];
  const affine = diagAffine(0.02, 0.02, 0.02);
  // Two trabecular plates across the whole volume
  const fullData = new Uint8Array(24 * 24 * 24);
  for (let z = 0; z < 24; z++) {
    if ((z >= 4 && z <= 7) || (z >= 15 && z <= 18)) {
      for (let y = 0; y < 24; y++) {
        for (let x = 0; x < 24; x++) fullData[z * 576 + y * 24 + x] = 1;
      }
    }
  }
  // Box VOI inside [4..19] in x, y and [2..21] in z
  const voi = new Uint8Array(24 * 24 * 24);
  const preMaskedData = new Uint8Array(24 * 24 * 24);
  for (let z = 2; z <= 21; z++) {
    for (let y = 4; y <= 19; y++) {
      for (let x = 4; x <= 19; x++) {
        const idx = z * 576 + y * 24 + x;
        voi[idx] = 1;
        preMaskedData[idx] = fullData[idx];
      }
    }
  }

  const unmasked = analyzeMicroCtBone({ data: fullData, dims, affine, voiMask: voi });
  assert.equal(unmasked.segmentation.isPreMaskedVoi, false);
  const preMasked = analyzeMicroCtBone({ data: preMaskedData, dims, affine, voiMask: voi });
  assert.equal(preMasked.segmentation.isPreMaskedVoi, true);
  assert.ok(preMasked.diagnostics.warnings.some((w) => /pre-masked/i.test(w)));
  // Pre-masked Tb.Sp must NOT blow up to full bounding-box diagonal (> 0.25 mm)
  assert.ok(preMasked.summary.tbSpMm.max < 0.2, `pre-masked Tb.Sp max=${preMasked.summary.tbSpMm.max}`);
});

test('cortical mode: intact ring with pore, exact Imax/Imin/J, multi-bone slice, breached ring, and sliceAxis', () => {
  const nx = 61;
  const ny = 61;
  const nz = 12;
  const dx = 0.02;
  const dy = 0.02;
  const dz = 0.02;
  const cx = 30;
  const cy = 30;
  const rOut = 20;
  const rIn = 12;
  const seg = new Uint8Array(nx * ny * nz);

  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const r = Math.hypot(x - cx, y - cy);
        if (r <= rOut && r >= rIn) {
          // Small intracortical pore on slices 2..9 at (cx + 16, cy) radius 1.5
          const inPore = z >= 2 && z <= 9 && Math.hypot(x - (cx + 16), y - cy) <= 1.5;
          if (!inPore) seg[z * nx * ny + y * nx + x] = 1;
        }
      }
    }
    // Add a secondary bone ("fibula", 8x8 = 64 px ~ 8% of primary ring) on slice 0
    if (z === 0) {
      for (let y = 1; y <= 8; y++) {
        for (let x = 1; x <= 8; x++) seg[y * nx + x] = 1;
      }
    }
    // Breach the cortical ring on slice nz - 1 (with a tiny 2x2 closed pore to prove pore != marrow!)
    if (z === nz - 1) {
      for (let y = cy - 2; y <= cy + 2; y++) {
        for (let x = cx - rOut - 1; x <= cx - rIn + 1; x++) {
          seg[z * nx * ny + y * nx + x] = 0;
        }
      }
      // Small closed pore inside the breached wall (area ~4 px << 5% of Ct.Ar)
      for (let y = cy - 1; y <= cy; y++) {
        for (let x = cx + 15; x <= cx + 16; x++) seg[z * nx * ny + y * nx + x] = 0;
      }
    }
  }

  const res = analyzeCortical({
    seg,
    dims: [nx, ny, nz],
    spacingMm: { dx, dy, dz },
    sliceAxis: 'z',
  });
  assert.equal(res.totalBoneSlices, nz);
  assert.equal(res.intactRingSlices, nz - 1);
  assert.equal(res.openRingSlices, 1);
  assert.equal(res.multiBoneSlices, 1);
  assert.equal(res.sliceRecords[nz - 1].ringStatus, 'open_ring');
  assert.equal(res.sliceRecords[nz - 1].maArMm2, null);

  // Analytic circular ring moments on intact slices (z=1 has no pore)
  const rOutMm = rOut * dx;
  const rInMm = rIn * dx;
  const analyticCtAr = Math.PI * (rOutMm ** 2 - rInMm ** 2);
  const analyticJ = (Math.PI / 2) * (rOutMm ** 4 - rInMm ** 4);
  const s1 = res.sliceRecords[1];
  assert.ok(Math.abs(s1.ctArMm2 - analyticCtAr) / analyticCtAr < 0.03, `Ct.Ar=${s1.ctArMm2} vs ${analyticCtAr}`);
  assert.ok(Math.abs(s1.jMm4 - analyticJ) / analyticJ < 0.05, `J=${s1.jMm4} vs ${analyticJ}`);
  assert.ok(Math.abs(s1.imaxMm4 - s1.iminMm4) / s1.imaxMm4 < 0.02);

  // Intracortical pore captured in closed 2D Ct.Po on slice 5
  const s5 = res.sliceRecords[5];
  assert.ok(s5.closedCtPoPct > 0.3 && s5.closedCtPoPct < 2.0, `Ct.Po=${s5.closedCtPoPct}%`);

  // Pore-filled Ct.Th near ring wall thickness (rOut - rIn) * dx = 8 * 0.02 = 0.16 mm
  let thSum = 0;
  let thN = 0;
  for (let i = 0; i < res.poreFilledMask.length; i++) {
    if (res.poreFilledMask[i] && res.ctThMapMm[i] > 0) {
      thSum += res.ctThMapMm[i];
      thN++;
    }
  }
  const ctThMean = thSum / thN;
  assert.ok(Math.abs(ctThMean - 0.16) < 0.03, `Ct.Th=${ctThMean} mm`);

  // Configurable sliceAxis='x' works identically when ring axis is along X
  const segX = new Uint8Array(nz * ny * nx);
  for (let z = 0; z < nx; z++) {
    for (let y = 0; y < ny; y++) {
      const r = Math.hypot(z - cx, y - cy);
      if (r <= rOut && r >= rIn) {
        for (let x = 0; x < nz; x++) segX[z * (nz * ny) + y * nz + x] = 1;
      }
    }
  }
  const resX = analyzeCortical({
    seg: segX,
    dims: [nz, ny, nx],
    spacingMm: { dx: dz, dy, dz: dx },
    sliceAxis: 'x',
  });
  assert.equal(resX.intactRingSlices, nz);
  assert.ok(Math.abs(resX.summary.ctArMeanMm2 - analyticCtAr) / analyticCtAr < 0.03);
});

test('post-EDT work budget rejects Astra 200^3 two-plate huge-marrow fixture before painting, and MAX_VOXELS guards memory', () => {
  // Astra's adversarial fixture: 200^3 volume with thin bone plates at z=0..4 and z=195..199 (~5% bone, 95% open marrow)
  // Millions of medial marrow centers have r ~ 95 voxels -> ~34B sphere visits (> 8B budget).
  const n = 200;
  const data = new Uint8Array(n * n * n);
  for (let z = 0; z < 5; z++) data.fill(1, z * n * n, (z + 1) * n * n);
  for (let z = n - 5; z < n; z++) data.fill(1, z * n * n, (z + 1) * n * n);

  const t0 = Date.now();
  assert.throws(
    () =>
      analyzeMicroCtBone({
        data,
        dims: [n, n, n],
        affine: diagAffine(0.02, 0.02, 0.02),
      }),
    /work budget/i,
  );
  const elapsedMs = Date.now() - t0;
  // Must fail fast after EDT + pruning, never hang!
  assert.ok(elapsedMs < 10_000, `work budget rejection took ${elapsedMs} ms`);

  // Exceeding MAX_VOXELS throws immediately
  assert.throws(
    () =>
      analyzeMicroCtBone({
        data: new Uint8Array(1),
        dims: [201, 201, 201],
        affine: diagAffine(0.02, 0.02, 0.02),
      }),
    new RegExp(MAX_VOXELS.toLocaleString()),
  );
});

test('review regressions: alignment edge/NaN, 0/255 masks, discrete anisotropic budget, strict open-ball, pre-masked BS, reflection islands, sparse Otsu, cortical VOI hole', () => {
  // 1. checkGridAlignment rejects exact 0.5*minSpacing and NaN translations
  const a1 = diagAffine(0.02, 0.02, 0.02);
  const aHalf = diagAffine(0.02, 0.02, 0.02, 0.01, 0, 0);
  const aNan = diagAffine(0.02, 0.02, 0.02, NaN, 0, 0);
  assert.throws(() => checkGridAlignment({ dims: [10, 10, 10], affine: a1 }, { dims: [10, 10, 10], affine: aHalf }), /not spatially aligned/i);
  assert.throws(() => checkGridAlignment({ dims: [10, 10, 10], affine: a1 }, { dims: [10, 10, 10], affine: aNan }), /non-finite/i);

  // 2. Public topology and surface helpers accept non-0/1 binary masks (e.g. 0/255) identically to 0/1
  const slab01 = makeSlab(10, 10, 12, 4);
  const slab255 = Uint8Array.from(slab01, (v) => (v ? 255 : 0));
  const sp = { dx: 0.02, dy: 0.02, dz: 0.02 };
  assert.equal(computeRawEuler26(slab255, [10, 10, 12]), computeRawEuler26(slab01, [10, 10, 12]));
  assert.equal(computeConnectivity(slab255, [10, 10, 12], 1).chiEdgeCorrected, computeConnectivity(slab01, [10, 10, 12], 1).chiEdgeCorrected);
  assert.equal(computeBoneSurfaceAreaMm2(slab255, [10, 10, 12], sp), computeBoneSurfaceAreaMm2(slab01, [10, 10, 12], sp));

  // 3. Discrete anisotropic work budget catches 33x33x2 spacing [1, 1, 1e6] exceeding budget=100
  const flat = new Uint8Array(33 * 33 * 2).fill(1);
  flat[0] = 0;
  assert.throws(
    () =>
      computeLocalThicknessMm(flat, [33, 33, 2], { dx: 1, dy: 1, dz: 1e6 }, { maxPaintVisits: 100 }),
    /work budget/i,
  );

  // 4. Strict open-ball inclusion paints strictly interior neighbor at distance 1 - 1e-13 mm
  const near = new Uint8Array([1, 1, 0]);
  const dxNear = 1 - 1e-13;
  const nearRes = computeLocalThicknessMm(near, [3, 1, 1], { dx: dxNear, dy: 10, dz: 10 });
  // Center x=0 has r = 2*dxNear; center x=1 has r = dxNear. Test single eligible center at x=0 with centerMask=[1,0,0]:
  const oneCenter = computeLocalThicknessMm(
    new Uint8Array([1, 1, 0]),
    [3, 1, 1],
    { dx: 1 - 1e-13, dy: 10, dz: 10 },
    { centerMask: new Uint8Array([1, 0, 0]) },
  );
  assert.ok(nearRes.mapMm[1] > 0 && oneCenter.mapMm[1] > 0, 'strictly interior neighbor must receive nonzero thickness');
  // Tighter test: center at x=1 (r=1 mm to bg at x=0 along dx=1) painting neighbor at y=1 with dy=1-1e-13
  const tightFg = new Uint8Array([0, 1, 0, 1]); // 2x2x1: (0,0)=0, (1,0)=1, (0,1)=0, (1,1)=1
  const tightCenter = new Uint8Array([0, 1, 0, 0]);
  const tightRes = computeLocalThicknessMm(tightFg, [2, 2, 1], { dx: 1, dy: 1 - 1e-13, dz: 10 }, { centerMask: tightCenter });
  assert.ok(Math.abs(tightRes.mapMm[3] - 2) < 1e-6, `neighbor at 1-1e-13 mm got ${tightRes.mapMm[3]}`);

  // 5. Pre-masked all-bone 5x5x5 VOI inside 9^3 zero-padded grid yields BS === 0 (no artificial crop surface)
  const n9 = 9;
  const pmData = new Uint8Array(n9 * n9 * n9);
  const pmVoi = new Uint8Array(n9 * n9 * n9);
  for (let z = 2; z <= 6; z++) {
    for (let y = 2; y <= 6; y++) {
      for (let x = 2; x <= 6; x++) {
        const idx = z * 81 + y * 9 + x;
        pmData[idx] = 1;
        pmVoi[idx] = 1;
      }
    }
  }
  const pmRes = analyzeMicroCtBone({ data: pmData, dims: [9, 9, 9], affine: diagAffine(1, 1, 1), voiMask: pmVoi });
  assert.equal(pmRes.summary.bsMm2, 0);

  // 6. Reflection-symmetric island removal with VOI mask and no inflated exterior totalComponents
  const nx = 14;
  const ny = 14;
  const nz = 14;
  const rSeg = new Uint8Array(nx * ny * nz);
  const rVoi = new Uint8Array(nx * ny * nz);
  const idxR = (x, y, z) => z * nx * ny + y * nx + x;
  for (let z = 2; z <= 11; z++) {
    for (let y = 2; y <= 11; y++) {
      for (let x = 2; x <= 11; x++) rVoi[idxR(x, y, z)] = 1;
    }
  }
  // Exterior bone block (must not inflate component count)
  for (let x = 0; x <= 1; x++) rSeg[idxR(x, 3, 3)] = 1;
  // Component 1: Strut crossing x=1..3 into VOI at (y=3,z=3) (touches VOI wall -> preserved)
  rSeg[idxR(2, 3, 3)] = 1;
  rSeg[idxR(3, 3, 3)] = 1;
  // Component 2: Large interior component (5 voxels at x=9, y=4..8, z=9)
  for (let y = 4; y <= 8; y++) rSeg[idxR(9, y, 9)] = 1;
  // Component 3: Small floating interior island (2 voxels at x=5..6, y=7, z=6, not touching VOI wall -> removed in BOTH orientations)
  rSeg[idxR(5, 7, 6)] = 1;
  rSeg[idxR(6, 7, 6)] = 1;

  const flipX = (arr) => {
    const out = new Uint8Array(arr.length);
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) out[idxR(nx - 1 - x, y, z)] = arr[idxR(x, y, z)];
      }
    }
    return out;
  };
  const purA = removeFloatingIslands26(rSeg, [nx, ny, nz], rVoi);
  const purB = removeFloatingIslands26(flipX(rSeg), [nx, ny, nz], flipX(rVoi));
  assert.equal(purA.totalComponents, 3);
  assert.equal(purA.removedComponents, 1);
  assert.equal(purA.removedVoxels, 2);
  assert.equal(purB.totalComponents, purA.totalComponents);
  assert.equal(purB.removedComponents, purA.removedComponents);
  assert.equal(purB.removedVoxels, purA.removedVoxels);

  // 7. Otsu on sparse 3-voxel VOI inside 150,000-voxel volume succeeds
  const big = new Float32Array(150_000);
  const sparseVoi = new Uint8Array(150_000);
  big[1] = 10;
  big[3] = 20;
  big[5] = 500;
  sparseVoi[1] = 1;
  sparseVoi[3] = 1;
  sparseVoi[5] = 1;
  const sparseOtsu = computeOtsuThreshold(big, sparseVoi);
  assert.ok(sparseOtsu.threshold > 20 && sparseOtsu.threshold < 500);

  // 8. Cortical VOI excluding a single voxel inside an intact wall does NOT fabricate closed Ct.Po or Ct.Th outside VOI,
  //    and cortical mode does NOT emit trabecular pre-masked/marrow warnings.
  const cNx = 41;
  const cNy = 41;
  const cNz = 6;
  const cSeg = new Uint8Array(cNx * cNy * cNz);
  const cVoi = new Uint8Array(cNx * cNy * cNz).fill(1);
  for (let z = 0; z < cNz; z++) {
    for (let y = 0; y < cNy; y++) {
      for (let x = 0; x < cNx; x++) {
        const r = Math.hypot(x - 20, y - 20);
        if (r <= 14 && r >= 8) cSeg[z * cNx * cNy + y * cNx + x] = 1;
      }
    }
  }
  const excludedIdx = 3 * cNx * cNy + 20 * cNx + 31; // strictly inside cortical wall on slice 3
  cVoi[excludedIdx] = 0;
  const cRes = analyzeMicroCtBone({
    data: cSeg,
    dims: [cNx, cNy, cNz],
    affine: diagAffine(0.02, 0.02, 0.02),
    voiMask: cVoi,
    analysisMode: 'cortical',
  });
  assert.equal(cRes.sliceRecords[3].closedCtPoPct, 0);
  assert.equal(cRes.maps.ctThMm[excludedIdx], 0);
  assert.ok(!cRes.diagnostics.warnings.some((w) => /Tb\.Sp|pre-masked/i.test(w)));
});

