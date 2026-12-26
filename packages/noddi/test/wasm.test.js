import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DTI_MAPS, NODDI_MAPS, loadNoddi } from '../src/wasm.js';

const noddi = await loadNoddi(readFileSync(new URL('../src/noddi.wasm', import.meta.url)));

/** Two b0 volumes and 30 directions on a spiral, at the given b-values in turn. */
function scheme(shells) {
  const bvals = [0, 0];
  const bvecs = [[0, 0], [0, 0], [0, 0]];
  for (let i = 0; i < 30; i++) {
    const z = 1 - (2 * (i + 0.5)) / 30;
    const r = Math.sqrt(1 - z * z);
    const phi = i * 2.399963229728653;
    bvals.push(shells[i % shells.length]);
    bvecs[0].push(r * Math.cos(phi));
    bvecs[1].push(r * Math.sin(phi));
    bvecs[2].push(z);
  }
  return { bvals, bvecs };
}

/** Signal of a tensor with eigenvalues l along x, y and z. */
function signal({ bvals, bvecs }, s0, [l1, l2, l3]) {
  return bvals.map((b, i) => s0 * Math.exp(-b * (l1 * bvecs[0][i] ** 2 + l2 * bvecs[1][i] ** 2 + l3 * bvecs[2][i] ** 2)));
}

test('describe applies the shell and NODDI rules', () => {
  const single = scheme([995, 1000, 1005]);
  const one = noddi.describe(single.bvals, single.bvecs);
  assert.deepEqual(one.shells, [1000]);
  assert.deepEqual(one.b0, [0, 1]);
  assert.equal(one.dtiError, null);
  assert.match(one.noddiError, /two or more non-zero b-value shells/);

  const multi = scheme([700, 1200, 2800]);
  const three = noddi.describe(multi.bvals, multi.bvecs);
  assert.deepEqual(three.shells, [700, 1200, 2800]);
  assert.deepEqual(three.shellCounts, [10, 10, 10]);
  assert.equal(three.noddiError, null);
  // b = 700 and 1200 are at or below 1200; b = 2800 is left out of the tensor fit.
  const tensorVolumes = [0, 1, ...Array.from({ length: 30 }, (_, k) => 2 + k).filter((v) => (v - 2) % 3 !== 2)];
  assert.deepEqual(three.dtiVolumes, tensorVolumes);
});

test('WLS and OLS zero FA for negative eigenvalues without changing diffusivities', () => {
  const g = scheme([1000]);
  for (const eigenvalues of [[1.7e-3, 0.4e-3, -0.3e-3], [1e-3, 1e-3, -0.01e-3]]) {
    const data = Float32Array.from(signal(g, 1000, eigenvalues));
    for (const weighted of [false, true]) {
      const maps = noddi.dtiFit(data, 1, g.bvals, g.bvecs, { weighted });
      assert.equal(maps.FA[0], 0);
      assert.ok(Math.abs(maps.AD[0] - eigenvalues[0]) < 1e-9);
      assert.ok(Math.abs(maps.RD[0] - (eigenvalues[1] + eigenvalues[2]) / 2) < 1e-9);
      assert.ok(Math.abs(maps.MD[0] - eigenvalues.reduce((a, b) => a + b) / 3) < 1e-9);
      assert.ok(Math.abs(maps.S0[0] - 1000) < 1e-3);
    }
  }
});

test('describe rejects a table it cannot use', () => {
  assert.throws(() => noddi.describe([0, 1000], [[0, 0], [0, 0], [0, 0]]), /bvec direction has length/);
  assert.throws(() => noddi.describe([0, 1000], [[0], [0], [0]]), /three rows/);
});

test('dtiFit recovers a tensor and leaves masked voxels at zero', () => {
  const g = scheme([1000]);
  const voxels = 3;
  const values = signal(g, 1000, [1.7e-3, 0.3e-3, 0.3e-3]);
  const data = new Float32Array(values.length * voxels);
  values.forEach((s, v) => data.fill(s, v * voxels, (v + 1) * voxels));
  const maps = noddi.dtiFit(data, voxels, g.bvals, g.bvecs, { mask: Uint8Array.from([1, 1, 0]) });
  assert.deepEqual(Object.keys(maps), DTI_MAPS);
  const fa = Math.sqrt(0.5 * (1.4e-3 ** 2 * 2) / (1.7e-3 ** 2 + 2 * 0.3e-3 ** 2));
  assert.ok(Math.abs(maps.FA[0] - fa) < 1e-5, `FA ${maps.FA[0]} vs ${fa}`);
  assert.ok(Math.abs(maps.MD[1] - 0.766667e-3) < 1e-8);
  assert.ok(Math.abs(maps.AD[0] - 1.7e-3) < 1e-8);
  assert.ok(Math.abs(maps.RD[0] - 0.3e-3) < 1e-8);
  assert.ok(Math.abs(maps.S0[0] - 1000) < 1e-2);
  assert.ok(Math.abs(Math.abs(maps.V1x[0]) - 1) < 1e-6);
  assert.equal(maps.FA[2], 0);
  assert.equal(maps.V1x[2], 0);
});

test('dtiFit leaves out shells above b = 1200', () => {
  const g = scheme([700, 2800]);
  const lowest = { bvals: g.bvals.map((b) => (b === 2800 ? 700 : b)), bvecs: g.bvecs };
  // The b = 2800 volumes carry a different signal; a fit that used them would not give this tensor.
  const values = signal(lowest, 500, [1.2e-3, 0.6e-3, 0.4e-3]).map((s, i) => (g.bvals[i] === 2800 ? 1 : s));
  const maps = noddi.dtiFit(Float32Array.from(values), 1, g.bvals, g.bvecs);
  assert.ok(Math.abs(maps.MD[0] - 0.733333e-3) < 1e-8, `MD ${maps.MD[0]}`);
});

test('noddiModel refuses a single shell', () => {
  const g = scheme([995, 1000, 1005]);
  assert.throws(() => noddi.noddiModel(g.bvals, g.bvecs), /two or more non-zero b-value shells/);
});

test('single-shell b-values jittered around a multiple of 50 (745/750/755) form one shell and disable NODDI', () => {
  const jit = scheme([745, 750, 755]);
  const summary = noddi.describe(jit.bvals, jit.bvecs);
  assert.deepEqual(summary.shells, [750]);
  assert.deepEqual(summary.shellCounts, [30]);
  assert.equal(summary.dtiError, null);
  assert.equal(summary.dtiVolumes.length, 32);
  assert.match(summary.noddiError, /two or more non-zero b-value shells/);
  assert.throws(() => noddi.noddiModel(jit.bvals, jit.bvecs), /two or more non-zero b-value shells/);

  // Ordinary multi-shell with jitter around 750 and 1500 remains two shells and enables NODDI.
  const multiJit = scheme([745, 755, 1495, 1505]);
  const two = noddi.describe(multiJit.bvals, multiJit.bvecs);
  assert.deepEqual(two.shells, [750, 1500]);
  assert.equal(two.noddiError, null);
});

test('describe agrees with dtiFit and noddiModel on kernel shell-rounding edge cases', () => {
  const dirs = (n) => {
    const x = [];
    const y = [];
    const z = [];
    for (let i = 0; i < n; i++) {
      const t = Math.PI * (1 + Math.sqrt(5)) * (i + 0.5);
      const c = 1 - (((i * 7) % n) + 0.5) / n;
      const s = Math.sqrt(1 - c * c);
      x.push(s * Math.cos(t));
      y.push(s * Math.sin(t));
      z.push(c);
    }
    return [x, y, z];
  };
  const makeTable = (bvals) => ({ bvals, bvecs: dirs(bvals.length) });
  const synth = (table) => Float32Array.from(
    table.bvals,
    (b, i) => 1000 * Math.exp(-b * (0.3e-3 + 1.4e-3 * table.bvecs[0][i] ** 2)) + 20,
  );

  // 1. 6 b0 + 5x1445 + 6x1450 + 5x1455: clustered as 16x b1450, but kernel rounds 1445->1400 (only 5 dirs) and refuses DTI.
  const split1450 = makeTable([...Array(6).fill(0), ...Array(5).fill(1445), ...Array(6).fill(1450), ...Array(5).fill(1455)]);
  const d1 = noddi.describe(split1450.bvals, split1450.bvecs);
  assert.deepEqual(d1.shells, [1450]);
  assert.deepEqual(d1.shellCounts, [16]);
  assert.match(d1.dtiError, /This data has 5/);
  assert.deepEqual(d1.dtiVolumes, []);
  assert.throws(() => noddi.dtiFit(synth(split1450), 1, split1450.bvals, split1450.bvecs), /This data has 5/);

  // 2. 5 b0 + 15x1000 + 15x1225 + 30x2500: kernel fits 35 volumes (rounding 1225->1200 <= 1200); describe().dtiVolumes matches.
  const mid1225 = makeTable([...Array(5).fill(0), ...Array(15).fill(1000), ...Array(15).fill(1225), ...Array(30).fill(2500)]);
  const d2 = noddi.describe(mid1225.bvals, mid1225.bvecs);
  assert.equal(d2.dtiError, null);
  assert.equal(d2.dtiVolumes.length, 35);
  const baseSignal = synth(mid1225);
  const sigKey = (m) => [m.FA[0], m.MD[0], m.S0[0]].map((v) => v.toPrecision(7)).join(',');
  const ref = sigKey(noddi.dtiFit(baseSignal, 1, mid1225.bvals, mid1225.bvecs));
  const actuallyUsed = [];
  for (let v = 0; v < mid1225.bvals.length; v++) {
    const perturbed = baseSignal.slice();
    perturbed[v] *= 1.3;
    if (sigKey(noddi.dtiFit(perturbed, 1, mid1225.bvals, mid1225.bvecs)) !== ref) actuallyUsed.push(v);
  }
  assert.deepEqual(d2.dtiVolumes, actuallyUsed);

  // 3. 5 b0 + 15x955 + 15x1045: JS clusters two groups (gap 90 > 50) but kernel rounds both to 1000 and refuses NODDI.
  const wide1000 = makeTable([...Array(5).fill(0), ...Array(15).fill(955), ...Array(15).fill(1045)]);
  const d3 = noddi.describe(wide1000.bvals, wide1000.bvecs);
  assert.deepEqual(d3.shells, [950, 1050]);
  assert.equal(d3.noddiError, 'b950 and b1050 are closer than the kernel can separate and count as one shell; NODDI needs two.');
  assert.throws(() => noddi.noddiModel(wide1000.bvals, wide1000.bvecs), /b950 and b1050 are closer than the kernel can separate/);
});

test('noddiModel fits a multi-shell voxel and skips masked voxels', () => {
  const g = scheme([700, 2800]);
  const values = signal(g, 1000, [1.7e-3, 0.3e-3, 0.3e-3]);
  const data = new Float32Array(values.length * 2);
  values.forEach((s, v) => data.fill(s, v * 2, v * 2 + 2));
  const model = noddi.noddiModel(g.bvals, g.bvecs);
  try {
    const maps = model.fit(data, 2, Uint8Array.from([1, 0]));
    assert.deepEqual(Object.keys(maps), NODDI_MAPS);
    for (const name of ['ICVF', 'ISOVF', 'OD']) {
      assert.ok(maps[name][0] >= 0 && maps[name][0] <= 1, `${name} ${maps[name][0]}`);
      assert.equal(maps[name][1], 0);
    }
    // A single tensor along x: the fibre direction is x and dispersion is low.
    assert.ok(Math.abs(Math.abs(maps.dirx[0]) - 1) < 1e-6);
    assert.ok(maps.OD[0] < 0.2, `OD ${maps.OD[0]}`);
  } finally {
    model.free();
  }
});

test('dtiFit checks the image against the gradient table', () => {
  const g = scheme([1000]);
  assert.throws(() => noddi.dtiFit(new Float32Array(10), 1, g.bvals, g.bvecs), /gradient table has 32/);
  assert.throws(() => noddi.dtiFit(new Float32Array(32), 1, g.bvals, g.bvecs, { mask: new Uint8Array(2) }), /not on the image grid/);
});

test('noddiModel supports directionFit ols and rejects invalid directionFit', () => {
  const g = scheme([1000, 2000]);
  assert.throws(() => noddi.noddiModel(g.bvals, g.bvecs, { directionFit: 'invalid' }), /wls or ols/);
  const values = signal(g, 1000, [1.7e-3, 0.3e-3, 0.3e-3]);
  const wls = noddi.noddiModel(g.bvals, g.bvecs, { directionFit: 'wls' });
  const ols = noddi.noddiModel(g.bvals, g.bvecs, { directionFit: 'ols' });
  try {
    const cleanWls = wls.fit(Float32Array.from(values), 1);
    const cleanOls = ols.fit(Float32Array.from(values), 1);
    assert.ok(Math.abs(cleanWls.OD[0] - cleanOls.OD[0]) < 1e-6);

    const noisy = Float32Array.from(values.map((s, i) => (g.bvals[i] === 2000 && Math.abs(g.bvecs[0][i]) > 0.7 ? 0 : s)));
    const noisyWls = wls.fit(noisy, 1);
    const noisyOls = ols.fit(noisy, 1);
    const dot = Math.abs(noisyWls.dirx[0] * noisyOls.dirx[0] + noisyWls.diry[0] * noisyOls.diry[0] + noisyWls.dirz[0] * noisyOls.dirz[0]);
    assert.ok(dot < 0.999, `expected clamped b=2000 sample to separate OLS and WLS, dot=${dot}`);
  } finally {
    wls.free();
    ols.free();
  }
});
