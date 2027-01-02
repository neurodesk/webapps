import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  boundedNumber,
  buildProvenance,
  cellsCsv,
  cellsCsv3D,
  compareInstanceLabels,
  csvCell,
  exportSpacingFor,
  formatCsv,
  labelOutlines,
  measureLabels2D,
  morphometryCsv,
  nucleiCsv,
  nucleiCsv3D,
  objectsCsv,
  objectsCsv3D,
  outputName,
} from '../src/segmentation.js';

describe('@neurodesk/microscopy-core/segmentation', () => {
  it('validates bounded parameters, builds safe output names, and resolves export spacing', () => {
    assert.equal(boundedNumber(undefined, 0.5, 0, 1, 'Threshold'), 0.5);
    assert.equal(boundedNumber('', 10, 1, 100, 'Diameter', { emptyAsFallback: true }), 10);
    assert.equal(boundedNumber('42', 10, 1, 100, 'Diameter', { integer: true, emptyAsFallback: true }), 42);
    assert.throws(() => boundedNumber(1.5, 1, 0, 10, 'Count', { integer: true }), /whole number/);
    assert.throws(() => boundedNumber(12, 5, 0, 10, 'Count'), /between 0 and 10/);

    assert.equal(outputName('sample (1) final', 'stardist', 'labels.tif'), 'sample_1_final_stardist_labels.tif');
    assert.equal(outputName('___foo___', 'stardist', 'labels.tif'), 'foo_stardist_labels.tif');
    assert.equal(outputName('___', 'stardist', 'labels.tif'), 'image_stardist_labels.tif');

    assert.deepEqual(
      exportSpacingFor({ x: 0.4, y: null, z: null, unit: 'micron' }, { is3d: true, anisotropy: 2.5 }),
      { x: 0.4, y: 0.4, z: 1.0, unit: 'micron' },
    );
    assert.deepEqual(
      exportSpacingFor({ x: 0.4, y: 0.4, z: 3.0, unit: 'micron' }, { is3d: true, anisotropy: 2.0, preferAnisotropy: true }),
      { x: 0.4, y: 0.4, z: 0.8, unit: 'micron' },
    );
  });

  it('computes 2D morphometry, 4-connected outlines, and permutation-invariant instance metrics', () => {
    // 5x5 image with two disjoint squares: ID 1 at (0..1, 0..1) [4px], ID 2 at (2..4, 2..4) [9px]
    const labels = new Int32Array(25);
    for (let y = 0; y < 2; y += 1) for (let x = 0; x < 2; x += 1) labels[y * 5 + x] = 1;
    for (let y = 2; y < 5; y += 1) for (let x = 2; x < 5; x += 1) labels[y * 5 + x] = 2;

    const rows = measureLabels2D(labels, 5, 5, 0.5);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0].bbox, [0, 0, 2, 2]);
    assert.equal(rows[0].areaPx, 4);
    assert.equal(rows[0].areaUm2, 1);
    assert.deepEqual(rows[1].bbox, [2, 2, 3, 3]);
    assert.equal(rows[1].centroidX, 3);
    assert.equal(rows[1].centroidY, 3);

    const outlines = labelOutlines(labels, 5, 5);
    // Center of 3x3 square (x=3, y=3) is strictly interior -> 0 in outlines, border remains 2
    assert.equal(outlines[3 * 5 + 3], 0);
    assert.equal(outlines[2 * 5 + 2], 2);
    assert.equal(outlines[0], 1);

    // Relabel IDs (1 -> 10, 2 -> 20) to verify permutation invariance
    const relabeled = labels.map((v) => (v === 1 ? 10 : v === 2 ? 20 : 0));
    const perfect = compareInstanceLabels(relabeled, labels);
    assert.equal(perfect.f1At90, 1);
    assert.equal(perfect.meanMatchedIou, 1);
    assert.equal(perfect.foregroundDice, 1);

    // Drop object 2 from prediction -> 1/2 recall, F1 = 2/3
    const partial = labels.map((v) => (v === 1 ? 1 : 0));
    const metrics = compareInstanceLabels(partial, labels);
    assert.equal(metrics.predCount, 1);
    assert.equal(metrics.refCount, 2);
    assert.ok(Math.abs(metrics.f1At50 - 2 / 3) < 1e-5);
  });

  it('escapes RFC 4180 CSV cells and formats StarDist, Cellpose, InstanSeg, and micro-sam CSVs + provenance', () => {
    assert.equal(csvCell('plain'), 'plain');
    assert.equal(csvCell('a,"b"\nc'), '"a,""b""\nc"');
    assert.equal(formatCsv(['col', 'val'], [['x,y', 1]]), 'col,val\n"x,y",1\n');

    assert.equal(
      nucleiCsv([{ id: 1, x: 1.5, y: 2.25, area: 12, mean: 100.5, probability: 0.91234 }]),
      'id,centroid_x,centroid_y,area_px,mean_intensity,probability\n1,1.500,2.250,12,100.5000,0.9123\n',
    );
    assert.equal(
      nucleiCsv3D([{ id: 2, x: 1, y: 2, z: 3, volume: 27, mean: 50, probability: 0.8 }]),
      'id,centroid_x,centroid_y,centroid_z,volume_vox,mean_intensity,probability\n2,1.000,2.000,3.000,27,50.00000,0.8000\n',
    );
    assert.equal(
      cellsCsv([{ id: 1, x: 3, y: 4, area: 16, mean: 42.5 }]),
      'id,centroid_x,centroid_y,area_px,mean_intensity\n1,3.000,4.000,16,42.500\n',
    );
    assert.equal(
      cellsCsv3D([{ id: 1, x: 3, y: 4, z: 5, volume: 64, mean: 42.5 }]),
      'id,centroid_x,centroid_y,centroid_z,volume_vox,mean_intensity\n1,3.000,4.000,5.000,64,42.50000\n',
    );

    const morph = morphometryCsv([
      { id: 1, centroidX: 1, centroidY: 2, areaPx: 4, areaUm2: 1, equivDiameterPx: 2.257, equivDiameterUm: 1.128, bbox: [0, 0, 2, 2] },
    ]);
    assert.match(morph, /^id,centroid_x_px,centroid_y_px,area_px,area_um2,equiv_diameter_um/);

    const obj2d = objectsCsv(
      [{ id: 1, area: 9, x: 1, y: 2, box: [0, 0, 2, 2], means: [10, 20, 30], score: 0.95, prompt: { box: [0, 0, 2, 2], points: [[1, 1, 1], [2, 2, 0]] } }],
      [{ kind: 'red' }, { kind: 'green' }, { kind: 'blue' }],
    );
    assert.match(obj2d, /mean_red,mean_green,mean_blue,predicted_iou,prompt\n1,9,1\.000,2\.000,0,0,2,2,10\.00000,20\.00000,30\.00000,0\.9500,box 1\+ 1-/);

    const obj3d = objectsCsv3D(
      [{ id: 1, volume: 18, slices: 2, x: 1, y: 2, z: 0.5, box: [0, 0, 0, 2, 2, 1], means: [15], score: 0.9, prompt: { box: null, points: [[1, 1, 1]] } }],
      [{ kind: 'sample 1' }],
    );
    assert.match(obj3d, /^id,volume_vx,slices,centroid_x,centroid_y,centroid_z,/);

    const prov = buildProvenance({ app: 'stardist', version: '0.1.0', summary: { count: 4 }, seconds: 1.2 });
    assert.deepEqual(prov, { app: 'stardist', version: '0.1.0', summary: { count: 4 }, seconds: 1.2 });
  });
});
