import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createNiftiFromVolume } from '@neurodesk/webapp-components/file-io/nifti';
import { createMuscleMapPipeline } from '../src/pipeline.js';
import { MODELS } from '../src/model-catalog.generated.js';
import { metricsCsv, outputNames } from '../src/results.js';

const model = MODELS.find(item => item.id === 'abdomen');
const wholebody = MODELS.find(item => item.id === 'wholebody' && item.modelVersion === '1.4');
const nifti = img => createNiftiFromVolume({
  dims: [10, 10, 2],
  pixDims: [1, 1, 1],
  hdr: { affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] },
  img
});
const pipeline = () => createMuscleMapPipeline({ decompress: gunzipSync });
const dense = new Uint16Array(200).fill(1);
const config = {
  segmentationInputs: [{
    data: nifti(dense),
    labelSpaceId: model.labelSpaceId,
    labelSpace: model.labelSpace,
    encoding: 'class-index'
  }]
};

function parseCsvRows(csv) {
  const lines = csv.split('\n');
  const columns = lines[0].split(',');
  return lines.slice(1).map(line => {
    const values = line.split(',');
    return Object.fromEntries(columns.map((column, idx) => [column, values[idx] ?? '']));
  });
}

test('volume and Dixon fat fraction have independently known values', async () => {
  const result = await pipeline().metrics({
    ...config,
    dixonFatData: nifti(new Float32Array(200).fill(20)),
    dixonWaterData: nifti(new Float32Array(200).fill(80)),
    settings: { imfMetrics: { enabled: true, mode: 'dixon' } }
  });
  assert.equal(result.metrics.totalVolumeMl, 0.2);
  assert.equal(result.metrics.muscleRegionVolumeMl, 0.2);
  assert.deepEqual(result.metrics.muscleLabelIndices, [1]);
  assert.equal(result.metrics.labelSliceCounts[1], 2);
  assert.equal(result.metrics.imfDixon.labelFatPercentages[1], 20);
  assert.equal(result.metrics.imfDixon.labelMusclePercentages[1], 80);
  assert.ok(Math.abs(result.metrics.imfDixon.totalFatVolumeMl - 0.04) < 1e-12);
  const csv = metricsCsv(result.metrics, [model.labelSpace.labels[1]]);
  assert.match(csv, /dixon,dixon,,80\.00,20\.00,0\.2000,0\.0400,0\.1600/);
  assert.deepEqual(outputNames('image.nii.gz'), {
    segmentation: 'image_segmentation.nii',
    display: 'image_segmentation_display.nii',
    metrics: 'musclemap_metrics.csv'
  });
});

for (const method of ['kmeans', 'gmm']) {
  for (const components of [2, 3]) {
    test(`${method} ${components}-component IMF recovers separated synthetic tissues with consistent boundaries`, async () => {
      const source = Float32Array.from(
        { length: 200 },
        (_, i) => components === 2 ? (i < 100 ? 10 : 100) : (i < 80 ? 10 : i < 120 ? 50 : 100)
      );
      const result = await pipeline().metrics({
        ...config,
        metricSourceData: nifti(source),
        settings: { imfMetrics: { enabled: true, mode: 'threshold', method, components } }
      });
      const imf = result.metrics.imfThreshold;
      assert.equal(imf.labelMusclePercentages[1], components === 2 ? 50 : 40);
      assert.equal(imf.labelFatPercentages[1], components === 2 ? 50 : 40);
      assert.ok(Math.abs(imf.labelMuscleVolumesMl[1] - (components === 2 ? 0.1 : 0.08)) < 1e-12);
      assert.ok(Math.abs(imf.labelFatVolumesMl[1] - (components === 2 ? 0.1 : 0.08)) < 1e-12);
      if (components === 3) {
        assert.equal(imf.labelUndefinedPercentages[1], 20);
        assert.ok(Math.abs(imf.labelUndefinedVolumesMl[1] - 0.04) < 1e-12);
        assert.ok(imf.thresholds[1].muscleMax < imf.thresholds[1].fatMin);
      }
      assert.deepEqual(imf.skippedLabels, []);
    });
  }
}

test('two-component and three-component GMM prevent wide-variance tail threshold inversion', async () => {
  const twoCompSource = Float32Array.from(
    { length: 200 },
    (_, i) => i < 119 ? (i % 40) : (i < 199 ? 100 : 105)
  );
  const twoRes = await pipeline().metrics({
    ...config,
    metricSourceData: nifti(twoCompSource),
    settings: { imfMetrics: { enabled: true, mode: 'threshold', method: 'gmm', components: 2 } }
  });
  const imf2 = twoRes.metrics.imfThreshold;
  assert.equal(imf2.thresholds[1].muscleMax, 39);
  assert.equal(imf2.thresholds[1].fatMin, null);
  assert.equal(imf2.labelMusclePercentages[1], 59.5);
  assert.equal(imf2.labelFatPercentages[1], 40.5);
  assert.ok(Math.abs((imf2.labelMuscleVolumesMl[1] + imf2.labelFatVolumesMl[1]) - imf2.labelTotalVolumesMl[1]) < 1e-12);

  const threeCompSource = Float32Array.from(
    { length: 200 },
    (_, i) => i < 119 ? (i % 45) : (i < 159 ? 65 : (i < 199 ? 100 : 105))
  );
  const threeRes = await pipeline().metrics({
    ...config,
    metricSourceData: nifti(threeCompSource),
    settings: { imfMetrics: { enabled: true, mode: 'threshold', method: 'gmm', components: 3 } }
  });
  const imf3 = threeRes.metrics.imfThreshold;
  assert.equal(imf3.thresholds[1].muscleMax, 44);
  assert.equal(imf3.thresholds[1].fatMin, 100);
  assert.ok(imf3.thresholds[1].muscleMax < imf3.thresholds[1].fatMin);
  assert.equal(imf3.labelMusclePercentages[1], 59.5);
  assert.equal(imf3.labelUndefinedPercentages[1], 20);
  assert.equal(imf3.labelFatPercentages[1], 20.5);
  assert.ok(Math.abs(imf3.labelMuscleVolumesMl[1] - 0.119) < 1e-12);
  assert.ok(Math.abs(imf3.labelUndefinedVolumesMl[1] - 0.04) < 1e-12);
  assert.ok(Math.abs(imf3.labelFatVolumesMl[1] - 0.041) < 1e-12);
  assert.ok(
    Math.abs((imf3.labelMuscleVolumesMl[1] + imf3.labelUndefinedVolumesMl[1] + imf3.labelFatVolumesMl[1]) - imf3.labelTotalVolumesMl[1]) < 1e-12
  );

  // Three distinct intensities where both boundaries collapse across a large gap,
  // leaving zero observed voxels strictly between muscleMax and fatMin, must be skipped.
  const emptyMiddleBand = Float32Array.from(
    { length: 200 },
    (_, i) => i < 99 ? 0 : i === 99 ? 1 : 1000
  );
  const skippedRes = await pipeline().metrics({
    ...config,
    metricSourceData: nifti(emptyMiddleBand),
    settings: { imfMetrics: { enabled: true, mode: 'threshold', method: 'kmeans', components: 3 } }
  });
  assert.deepEqual(skippedRes.metrics.imfThreshold.skippedLabels, [1]);
  assert.equal(skippedRes.metrics.imfThreshold.labelFatPercentages[1], undefined);
});

test('threshold IMF handles zeros, nonfinite voxels, and skips constant or low-cardinality labels', async () => {
  const labels = new Uint16Array(200);
  const source = new Float32Array(200);
  // Label 1: zeros + mid + high + 2 NaNs (98 finite voxels -> 30 zeros, 30 at 50, 38 at 120)
  for (let i = 0; i < 100; i++) {
    labels[i] = 1;
    source[i] = i < 2 ? Number.NaN : i < 32 ? 0 : i < 62 ? 50 : 120;
  }
  // Label 2: constant intensity (only 1 distinct value -> must be skipped)
  for (let i = 100; i < 160; i++) {
    labels[i] = 2;
    source[i] = 42;
  }
  // Label 3: only 2 distinct values (valid for 2-comp, skipped for 3-comp)
  for (let i = 160; i < 200; i++) {
    labels[i] = 3;
    source[i] = i < 180 ? 0 : 100;
  }
  const segConfig = {
    segmentationInputs: [{
      data: nifti(labels),
      labelSpaceId: model.labelSpaceId,
      labelSpace: model.labelSpace,
      encoding: 'class-index'
    }]
  };

  for (const method of ['kmeans', 'gmm']) {
    const res3 = await pipeline().metrics({
      ...segConfig,
      metricSourceData: nifti(source),
      settings: { imfMetrics: { enabled: true, mode: 'threshold', method, components: 3 } }
    });
    const imf = res3.metrics.imfThreshold;
    assert.deepEqual(imf.skippedLabels, [2, 3]);
    assert.equal(imf.skippedNonFinite, 2);
    assert.equal(imf.thresholds[1].muscleMax, 0);
    assert.equal(imf.thresholds[1].fatMin, 120);
    assert.ok(imf.thresholds[1].muscleMax < imf.thresholds[1].fatMin);
    assert.ok(Math.abs(imf.labelMuscleVolumesMl[1] - 0.03) < 1e-12);
    assert.ok(Math.abs(imf.labelUndefinedVolumesMl[1] - 0.03) < 1e-12);
    assert.ok(Math.abs(imf.labelFatVolumesMl[1] - 0.038) < 1e-12);
    assert.equal(imf.labelMusclePercentages[1], 30.61);
    assert.equal(imf.labelUndefinedPercentages[1], 30.61);
    assert.equal(imf.labelFatPercentages[1], 38.78);
    assert.ok(Math.abs(imf.totalMeasuredVolumeMl - 0.098) < 1e-12);
    assert.equal(imf.totalFatPercentage, 38.78);
  }
});

test('bone labels are excluded from IMF calculations and totals while retaining volume rows', async () => {
  const femurIndex = wholebody.labelSpace.labels.find(l => l.anatomy === 'femur' && l.side === 'right').index;
  const patellaIndex = wholebody.labelSpace.labels.find(l => l.anatomy === 'patella' && l.side === 'right').index;
  const muscleA = wholebody.labelSpace.labels.find(l => l.anatomy === 'vastus medialis' && l.side === 'right').index;
  const muscleB = wholebody.labelSpace.labels.find(l => l.anatomy === 'sartorius' && l.side === 'right').index;

  const labels = new Uint16Array(200);
  const fat = new Float32Array(200);
  const water = new Float32Array(200);
  const anat = new Float32Array(200);
  // 100 voxels femur (95% fat), 20 voxels patella (85% fat), 60 voxels muscleA (10% fat), 20 voxels muscleB (30% fat)
  for (let i = 0; i < 200; i++) {
    if (i < 100) {
      labels[i] = femurIndex;
      fat[i] = 95;
      water[i] = 5;
      anat[i] = i < 50 ? 20 : 200;
    } else if (i < 120) {
      labels[i] = patellaIndex;
      fat[i] = 85;
      water[i] = 15;
      anat[i] = i < 110 ? 20 : 200;
    } else if (i < 180) {
      labels[i] = muscleA;
      fat[i] = 10;
      water[i] = 90;
      anat[i] = i < 168 ? 10 : 100; // 12/60 = 20% fat
    } else {
      labels[i] = muscleB;
      fat[i] = 30;
      water[i] = 70;
      anat[i] = i < 190 ? 10 : 100; // 10/20 = 50% fat
    }
  }

  const mixedConfig = {
    segmentationInputs: [{
      data: nifti(labels),
      labelSpaceId: wholebody.labelSpaceId,
      labelSpace: wholebody.labelSpace,
      encoding: 'class-index'
    }]
  };

  // Volume-only CSV stays unchanged and includes all 4 structures
  const volOnly = await pipeline().metrics({ ...mixedConfig, settings: { imfMetrics: { enabled: false } } });
  const detected = volOnly.detectedLabels.map(idx => wholebody.labelSpace.labels[idx]);
  assert.ok(Math.abs(volOnly.metrics.totalVolumeMl - 0.2) < 1e-12);
  assert.ok(Math.abs(volOnly.metrics.muscleRegionVolumeMl - 0.08) < 1e-12);
  assert.deepEqual(volOnly.metrics.muscleLabelIndices, [muscleA, muscleB]);
  const volCsv = metricsCsv(volOnly.metrics, detected);
  assert.equal(volCsv.split('\n')[0], 'label_index,label_name,volume_ml,slice_count');
  assert.equal(volCsv.split('\n').length, 6); // header + 4 structures + TOTAL

  // Combined threshold + Dixon IMF
  const both = await pipeline().metrics({
    ...mixedConfig,
    metricSourceData: nifti(anat),
    dixonFatData: nifti(fat),
    dixonWaterData: nifti(water),
    settings: { imfMetrics: { enabled: true, mode: 'both', method: 'kmeans', components: 2 } }
  });
  // Weighted muscle-only Dixon fat % = (60*10 + 20*30) / 80 = 15%
  assert.equal(both.metrics.imfDixon.totalFatPercentage, 15);
  assert.equal(both.metrics.imfDixon.totalMeasuredVolumeMl, 0.08);
  assert.equal(both.metrics.imfDixon.labelFatPercentages[femurIndex], undefined);
  assert.equal(both.metrics.imfDixon.labelFatPercentages[patellaIndex], undefined);
  // Weighted muscle-only threshold fat % = (12 + 10) / 80 = 27.5%
  assert.equal(both.metrics.imfThreshold.totalFatPercentage, 27.5);
  assert.equal(both.metrics.imfThreshold.totalMeasuredVolumeMl, 0.08);
  assert.equal(both.metrics.imfThreshold.labelFatPercentages[femurIndex], undefined);

  const rows = parseCsvRows(metricsCsv(both.metrics, detected));
  const femurRows = rows.filter(r => r.label_name === 'Femur R');
  const patellaRows = rows.filter(r => r.label_name === 'Patella R');
  const muscleARows = rows.filter(r => r.label_name === 'Vastus Medialis R');
  const totalRows = rows.filter(r => r.label_name === 'TOTAL');
  assert.equal(femurRows.length, 1);
  assert.equal(patellaRows.length, 1);
  assert.equal(femurRows[0].volume_ml, '0.1000');
  assert.equal(femurRows[0].imf_mode, '');
  assert.equal(femurRows[0].fat_percent, '');
  assert.equal(patellaRows[0].fat_percent, '');
  assert.equal(muscleARows.length, 2);
  assert.equal(totalRows.length, 2);
  const dixonTotal = totalRows.find(r => r.imf_mode === 'dixon');
  const thresholdTotal = totalRows.find(r => r.imf_mode === 'threshold');
  assert.equal(dixonTotal.volume_ml, '0.2000');
  assert.equal(dixonTotal.total_volume_ml, '0.0800');
  assert.equal(dixonTotal.fat_percent, '15.00');
  assert.equal(thresholdTotal.volume_ml, '0.2000');
  assert.equal(thresholdTotal.total_volume_ml, '0.0800');
  assert.equal(thresholdTotal.fat_percent, '27.50');
});

test('bone-only segmentation produces zero muscle regions and nonfinite IMF totals', async () => {
  const femurIndex = wholebody.labelSpace.labels.find(l => l.anatomy === 'femur' && l.side === 'right').index;
  const boneOnly = new Uint16Array(200).fill(femurIndex);
  const res = await pipeline().metrics({
    segmentationInputs: [{
      data: nifti(boneOnly),
      labelSpaceId: wholebody.labelSpaceId,
      labelSpace: wholebody.labelSpace,
      encoding: 'class-index'
    }],
    dixonFatData: nifti(new Float32Array(200).fill(90)),
    dixonWaterData: nifti(new Float32Array(200).fill(10)),
    settings: { imfMetrics: { enabled: true, mode: 'dixon' } }
  });
  assert.deepEqual(res.metrics.muscleLabelIndices, []);
  assert.equal(res.metrics.muscleRegionVolumeMl, 0);
  assert.equal(res.metrics.totalVolumeMl, 0.2);
  assert.ok(Number.isNaN(res.metrics.imfDixon.totalFatPercentage));
  assert.equal(res.metrics.imfDixon.totalMeasuredVolumeMl, 0);
  const rows = parseCsvRows(metricsCsv(res.metrics, [wholebody.labelSpace.labels[femurIndex]]));
  assert.equal(rows[0].label_name, 'Femur R');
  assert.equal(rows[0].fat_percent, '');
  assert.equal(rows[1].label_name, 'TOTAL');
  assert.equal(rows[1].volume_ml, '0.2000');
  assert.equal(rows[1].total_volume_ml, '0.0000');
  assert.equal(rows[1].fat_percent, '');
});

test('metrics refuse unattributed labels and mismatched Dixon geometry', async () => {
  await assert.rejects(pipeline().metrics({ segmentationInputs: [{ data: nifti(dense) }] }), /attribution/);
  const wrong = createNiftiFromVolume({ dims: [2, 2, 2], img: new Float32Array(8).fill(1) });
  await assert.rejects(pipeline().metrics({
    ...config,
    dixonFatData: wrong,
    dixonWaterData: wrong,
    settings: { imfMetrics: { enabled: true, mode: 'dixon' } }
  }), /geometry/);
});

for (const orientation of [
  {
    name: 'coronal (RAS Z on source axis 1)',
    dims: [8, 6, 4],
    affine: [[-1, 0, 0, 10], [0, 0, -1, 10], [0, -1, 0, 10], [0, 0, 0, 1]],
    expectedSlices: 6,
    expectedChunks: 3
  },
  {
    name: 'sagittal (RAS Z on source axis 0)',
    dims: [6, 8, 4],
    affine: [[0, 0, -1, 10], [0, -1, 0, 10], [-1, 0, 0, 10], [0, 0, 0, 1]],
    expectedSlices: 6,
    expectedChunks: 3
  }
]) {
  test(`source chunking slices ${orientation.name} along RAS Z and matches full-volume inference`, async () => {
    const [nx, ny, nz] = orientation.dims;
    const img = new Float32Array(nx * ny * nz);
    // Give each axial slice a distinct spatial mask with identical slice mean/variance
    // so chunked and full-volume z-score normalization match exactly while catching any axis/stride bug.
    const zAxis = orientation.name.startsWith('coronal') ? 1 : 0;
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          const sliceIdx = zAxis === 1 ? y : x;
          const inPlaneA = zAxis === 1 ? x : y;
          const inPlaneB = z;
          const isHigh = ((inPlaneA + sliceIdx) % 4 < 2) && (inPlaneB < 2);
          img[x + y * nx + z * nx * ny] = isHigh ? 100 : 10;
        }
      }
    }
    const inputData = createNiftiFromVolume({
      dims: orientation.dims,
      pixDims: [1, 1, 1],
      hdr: { affine: orientation.affine },
      img
    });
    const fakeModel = {
      ...model,
      numClasses: 2,
      roiSize: [16, 16],
      preprocessing: { targetSpacing: [1, 1, -1], spatialPad: [16, 16] }
    };
    const makeRunner = () => {
      const logs = [];
      let inferCalls = 0;
      const runner = createMuscleMapPipeline({
        decompress: gunzipSync,
        Tensor: class { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } dispose() {} },
        loadModel: async () => new Uint8Array(1),
        createSession: async () => ({
          inputNames: ['input'],
          outputNames: ['output'],
          async run({ input }) {
            inferCalls++;
            const [batch, , h, w] = input.dims;
            const out = new Float32Array(batch * 2 * h * w);
            const plane = h * w;
            for (let b = 0; b < batch; b++) {
              for (let i = 0; i < plane; i++) {
                const v = input.data[b * plane + i];
                out[b * 2 * plane + i] = v > 0 ? 0 : 1;
                out[b * 2 * plane + plane + i] = v > 0 ? 1 : 0;
              }
            }
            return { output: { data: out, dispose() {} } };
          },
          async release() {}
        }),
        events: { log: message => logs.push(message) }
      });
      return { runner, logs, getInferCalls: () => inferCalls };
    };

    const chunked = makeRunner();
    const chunkedResult = await chunked.runner.run({
      inputData,
      settings: { model: fakeModel, overlap: 0, chunkSize: 1, sourceChunkSize: 2 }
    });
    assert.equal(chunked.getInferCalls(), orientation.expectedSlices);
    assert.ok(chunked.logs.some(line => line.includes(`${orientation.expectedChunks} source chunks`)));
    assert.ok(chunked.logs.some(line => line.includes(`Inference complete: ${orientation.expectedSlices} working slices`)));

    const full = makeRunner();
    const fullResult = await full.runner.run({
      inputData,
      settings: { model: fakeModel, overlap: 0, chunkSize: 1, sourceChunkSize: 'full' }
    });
    assert.equal(full.getInferCalls(), orientation.expectedSlices);
    assert.ok(chunkedResult.detectedLabels.includes(1));
    assert.deepEqual(
      new Uint8Array(chunkedResult.stages.segmentation_display.niftiData),
      new Uint8Array(fullResult.stages.segmentation_display.niftiData)
    );
  });
}
