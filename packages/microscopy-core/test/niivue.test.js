import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  channelColormap,
  channelNifti,
  createFloat32Nifti2,
  displayAffine,
  displayGeometry,
  displayLabels,
  displayNifti,
  displaySpacing,
  displayWindow,
  indexedLabelColormap,
  labelColormap,
  niftiBufferNm,
  niftiFile,
  niftiGeometry,
  niftiSpacingUm,
  resolveVoxelSpacingMm,
  rgbaNiftiFile,
  roiColormap,
  setNiftiSpacing,
  stackNifti,
  trueMicrometres,
  zoneColormap,
} from '../src/niivue.js';

describe('@neurodesk/microscopy-core/niivue', () => {
  it('computes calibrated NIfTI spacing, display geometry, and round-trips trueMicrometres', () => {
    assert.deepEqual(niftiSpacingUm({ xyztUnits: 2, voxelSize: [0.0005, -0.0005, 0.002] }), { x: 0.5, y: 0.5, z: 2 });
    assert.deepEqual(niftiSpacingUm({ xyztUnits: 3, voxelSize: [0.25, 0.25, 1.0] }), { x: 0.25, y: 0.25, z: 1.0 });

    assert.deepEqual(displaySpacing({ x: 0.5, y: 0.25 }, 2), [0.0005, 0.00025]);
    assert.deepEqual(displaySpacing({ x: 0.5, z: 2 }, 3), [0.0005, 0.0005, 0.002]);
    assert.deepEqual(displaySpacing(null, 3), [1, 1, 1]);

    // StarDist mode (preferAnisotropy=false) vs Cellpose mode (preferAnisotropy=true)
    const spacing = { x: 0.5, y: null, z: 2, unit: 'micron' };
    assert.deepEqual(resolveVoxelSpacingMm(spacing, { is3d: true, anisotropy: 3 }), [0.0005, 0.0005, 0.002]);
    assert.deepEqual(resolveVoxelSpacingMm(spacing, { is3d: true, anisotropy: 3, preferAnisotropy: true }), [0.0005, 0.0005, 0.0015]);

    const geom = displayGeometry([10, 100, 200], [0.002, 0.0005, 0.0005], 100);
    assert.ok(Math.abs(geom.factor - 1000) < 1e-9);
    const um = trueMicrometres([25, geom.top - 10, 10], geom);
    assert.ok(Math.abs(um[0] - 25) < 1e-6);
    assert.ok(Math.abs(um[1] - 10) < 1e-6);
    assert.ok(Math.abs(um[2] - 10) < 1e-6);

    assert.deepEqual(displayAffine(10, [0.5, 0.25, 2]), [
      [0.5, 0, 0, 0],
      [0, -0.25, 0, 2.25],
      [0, 0, 2, 0],
      [0, 0, 0, 1],
    ]);
  });

  it('builds 3D and 2D+T NIfTI-1 and NIfTI-2 buffers with matching qform/sform and in-place spacing updates', () => {
    const geom3d = niftiGeometry([4, 6, 8], { x: 0.2, y: 0.2, z: 0.5 });
    assert.deepEqual(geom3d.dims, [3, 8, 6, 4, 1, 1, 1, 1]);
    assert.equal(geom3d.xyztUnits, 2);

    const movieBuf = stackNifti(new Float32Array(3 * 4 * 5), [3, 4, 5], { x: 0.5, y: 0.5, z: 1 }, { axisKind: 't', frameInterval: 0.2, validate: true });
    const movieView = new DataView(movieBuf);
    assert.equal(movieView.getInt16(40, true), 4); // ndim = 4
    assert.equal(movieView.getInt16(48, true), 3); // dim[4] = nt
    assert.equal(movieView.getUint8(123), 10); // mm | sec
    assert.ok(Math.abs(movieView.getFloat32(92, true) - 0.2) < 1e-6);

    setNiftiSpacing(movieBuf, { x: 1.0, y: 2.0, z: 4.0 });
    assert.ok(Math.abs(movieView.getFloat32(80, true) - 0.001) < 1e-6);
    assert.ok(Math.abs(movieView.getFloat32(84, true) - 0.002) < 1e-6);
    assert.ok(Math.abs(movieView.getFloat32(300, true) - (-0.002)) < 1e-6);

    // NIfTI-2 creation + spacing override
    const n2 = createFloat32Nifti2(
      Float32Array.from([1, 2, 3, 4]),
      {
        nx: 2,
        ny: 2,
        nz: 1,
        pixDims: [1, 0.001, 0.001, 0.001, 1, 1, 1, 1],
        qformCode: 1,
        sformCode: 1,
        quatern: [0, 0, 0],
        qoffset: [0, 0, 0],
        srow: [
          [0.001, 0, 0, 0],
          [0, 0.001, 0, 0],
          [0, 0, 0.001, 0],
        ],
        xyztUnits: 2,
      },
      { x: 2.5, y: 2.5, z: 5.0 },
    );
    const v2 = new DataView(n2);
    assert.equal(v2.getInt32(0, true), 540);
    assert.ok(Math.abs(v2.getFloat64(112, true) - 0.0025) < 1e-9);
    assert.ok(Math.abs(v2.getFloat64(400, true) - 0.0025) < 1e-9);
    assert.ok(Math.abs(v2.getFloat64(480, true) - 0.005) < 1e-9);
  });

  it('builds scalar, RGBA32, windowed display, channel, and nanometre NIfTI files', async () => {
    const scalar = niftiFile({ width: 4, height: 3 }, new Float32Array(12), 'img.nii', 1, [0.5, 0.5, 1]);
    assert.equal(scalar.name, 'img.nii');
    assert.equal(scalar.size, 352 + 12 * 4);

    const rgba = rgbaNiftiFile(
      { width: 2, height: 2 },
      [
        { data: Float32Array.from([0, 0.5, 1, 0]) },
        { data: Float32Array.from([1, 0, 0.5, 0]) },
        { data: Float32Array.from([0, 0, 0, 1]) },
      ],
      'rgb.nii',
      [1, 1, 1],
      { scaleUnitInterval: true },
    );
    const rgbaBuf = await rgba.arrayBuffer();
    const rgbaView = new DataView(rgbaBuf);
    assert.equal(rgbaView.getInt16(70, true), 2304); // DT_RGBA32
    assert.equal(rgbaView.getInt16(72, true), 32);
    const bytes = new Uint8Array(rgbaBuf, 352);
    assert.deepEqual(Array.from(bytes.subarray(0, 4)), [0, 255, 0, 255]);
    assert.deepEqual(Array.from(bytes.subarray(4, 8)), [128, 0, 0, 255]);

    const windowed = displayNifti('movie.nii', Float32Array.from([0, 10, 20, 30, 40, 50, 60, 70]), {
      width: 2,
      height: 2,
      frames: 2,
      spacing: [0.5, 0.5, 1],
      frameInterval: 0.1,
    });
    const wBuf = await windowed.arrayBuffer();
    assert.equal(new DataView(wBuf).getInt16(40, true), 4);

    const chFile = channelNifti(new Uint16Array(2 * 3 * 4), [2, 3, 4], [1, 0.5, 0.5], 'ch0.nii');
    assert.equal(chFile.size, 352 + 24 * 2);

    const nmBuf = niftiBufferNm({ shape: [2, 3, 4], data: new Float32Array(24) }, [200, 100, 100]);
    const nmView = new DataView(nmBuf);
    assert.ok(Math.abs(nmView.getFloat32(80, true) - 0.0001) < 1e-7);
    assert.throws(() => niftiBufferNm({ shape: [2, 2], data: new Float32Array(4) }, [0, 100, 100]), /not representable/);
  });

  it('computes percentile display windows and builds discrete, ROI, zone, channel, and atlas colormaps', () => {
    const vals = Float32Array.from({ length: 1000 }, (_, i) => i);
    const [lo, hi] = displayWindow(vals);
    assert.ok(lo >= 5 && lo <= 15);
    assert.ok(hi >= 990 && hi <= 999);
    assert.deepEqual(displayWindow(Float32Array.from([0, 0, 5, 5]), { excludeZero: true }), [5, 6]);

    const lut = labelColormap(5, { maxLabels: 3 });
    assert.deepEqual(lut.I, [0, 1, 2, 3]);
    assert.equal(lut.A[0], 0);
    assert.equal(lut.A[3], 255);

    const roi = roiColormap(2);
    assert.deepEqual(roi.labels, ['background', 'ROI 1', 'ROI 2']);

    const wrapped = displayLabels(Int32Array.from([0, 1, 4096, 4097, 8192]), 4096);
    assert.deepEqual(Array.from(wrapped), [0, 1, 4096, 1, 4096]);

    const zones = zoneColormap(25);
    assert.equal(zones.labels.length, 6);
    assert.equal(zones.labels[5], '100%');

    assert.equal(channelColormap('ff0000'), 'red');
    assert.equal(channelColormap('00ff00'), 'green');
    assert.equal(channelColormap('123456'), 'gray');

    const atlas = indexedLabelColormap(
      { byIndex: new Map([[2, { acronym: 'CTX', name: 'Cortex', rgb: [10, 20, 30] }], [5, { acronym: 'HPF', name: 'Hippocampus', rgb: [40, 50, 60] }]]) },
      Uint16Array.from([0, 5, 0, 2, 5]),
    );
    assert.deepEqual(atlas.I, [0, 2, 5]);
    assert.deepEqual(atlas.labels, ['', 'CTX · Cortex', 'HPF · Hippocampus']);
  });
});
