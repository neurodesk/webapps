import assert from 'node:assert/strict';
import test from 'node:test';
import { NNUNET_NUM_CLASSES, NNUNET_PATCH_SIZE } from '../src/nnunet.js';
import { runHippUnfold } from '../src/pipeline.js';

function createMockPipelineDeps({ failDentateFetch = false, dentateWarning = null } = {}) {
  const dummy = new Uint8Array([1, 2, 3, 4]);
  const [pD, pH, pW] = NNUNET_PATCH_SIZE;
  const nPatch = pD * pH * pW;
  const mockOrt = {
    Tensor: class {
      constructor(type, data, dims) {
        this.type = type;
        this.data = data;
        this.dims = dims;
      }
      dispose() {}
    },
    InferenceSession: {
      async create() {
        return {
          inputNames: ['input'],
          outputNames: ['logits'],
          async run() {
            const out = new Float32Array(NNUNET_NUM_CLASSES * nPatch);
            out.fill(3.0, nPatch, 2 * nPatch);
            return { logits: { data: out, dispose() {} } };
          },
          async release() {},
        };
      },
    },
  };

  const identityItk = [
    '#Insight Transform File V1.0',
    '#Transform 0',
    'Transform: AffineTransform_double_3_3',
    'Parameters: 1 0 0 0 1 0 0 0 1 0 0 0',
    'FixedParameters: 0 0 0',
  ].join('\n');

  const kernels = {
    ort: mockOrt,
    ants3d: {
      async run(args) {
        const outIdx = args.indexOf('-o');
        const outName = outIdx >= 0 ? args[outIdx + 1] : 'out.nii.gz';
        return { outputs: { [outName]: dummy } };
      },
    },
    laynii: {
      async runLayersAndProfile() {
        return { metricEquidist: dummy };
      },
    },
    wasm: {
      decode_nifti_f32() {
        const data = new Float32Array(8).fill(1);
        return { dims: [2, 2, 2], affine: new Float64Array(16), data };
      },
      encode_nifti_u8() {
        return dummy;
      },
      shape_inject(_pred, _tplHipp, _tplDentate, _smooth, includeDentate) {
        return {
          hipp_dseg: dummy,
          dentate_dseg: includeDentate && !dentateWarning ? dummy : null,
          dentate_warning: includeDentate ? dentateWarning : null,
          qc_dice: 0.99,
        };
      },
      prep_laynii_rim() {
        return dummy;
      },
      native_surfaces_and_unfold() {
        return {
          inner: dummy,
          midthickness: dummy,
          outer: dummy,
          unfolded_inner: dummy,
          unfolded_midthickness: dummy,
          unfolded_outer: dummy,
          thickness: dummy,
          curvature: dummy,
          gyrification: dummy,
          coords_ap: dummy,
          coords_pd: dummy,
          unfold2d_curvature: dummy,
          unfold2d_thickness: dummy,
          unfold2d_gyrification: dummy,
          vertex_count: 100,
          face_count: 180,
        };
      },
      unfoldreg_resample_and_subfields() {
        return {
          inner_orig: dummy,
          midthickness_orig: dummy,
          outer_orig: dummy,
          unfold: dummy,
          thickness: dummy,
          curvature: dummy,
          gyrification: dummy,
          subfields_label: dummy,
          subfields_corobl: dummy,
        };
      },
      build_crop_ref() {
        return dummy;
      },
      compute_subfield_volumes_nifti() {
        return JSON.stringify([{ label: 1, name: 'Sub', voxels: 50, volume_mm3: 100.0 }]);
      },
    },
  };

  const assets = {
    async loadText() {
      return identityItk;
    },
    async loadAsset(key) {
      if (failDentateFetch && key.includes('dentate')) {
        throw new Error('Simulated dentate template network failure');
      }
      return dummy;
    },
  };

  return { kernels, assets, dummy };
}

test('runHippUnfold isolates dentate template fetch failure into partial warning without aborting hippocampus', async () => {
  const { kernels, assets, dummy } = createMockPipelineDeps({ failDentateFetch: true });
  const res = await runHippUnfold({
    imageBytes: dummy,
    hemispheres: ['R'],
    density: '512',
    runN4: false,
    skipTemplateReg: true,
    unfoldReg: false,
    includeDentate: true,
    executionProviders: ['wasm'],
    kernels,
    assets,
  });
  assert.ok(res.hemispheres.R, 'expected hippocampal output for R');
  assert.equal(res.hemispheres.R.dentate, null);
  assert.equal(res.qc.partial, true);
  assert.ok(
    res.qc.warnings.some((w) => w.includes('dentate template fetch failed')),
    `expected dentate fetch warning, got ${JSON.stringify(res.qc.warnings)}`,
  );
});

test('runHippUnfold isolates dentate shape_inject crop warning into partial result without aborting hippocampus', async () => {
  const { kernels, assets, dummy } = createMockPipelineDeps({
    dentateWarning: 'Dentate gyrus shape injection skipped (empty dentate label mask)',
  });
  const res = await runHippUnfold({
    imageBytes: dummy,
    hemispheres: ['R'],
    density: '512',
    runN4: false,
    skipTemplateReg: true,
    unfoldReg: false,
    includeDentate: true,
    executionProviders: ['wasm'],
    kernels,
    assets,
  });
  assert.ok(res.hemispheres.R, 'expected hippocampal output for R');
  assert.equal(res.hemispheres.R.dentate, null);
  assert.equal(res.qc.partial, true);
  assert.ok(
    res.qc.warnings.some((w) => w.includes('Dentate gyrus shape injection skipped')),
    `expected dentate shape_inject warning, got ${JSON.stringify(res.qc.warnings)}`,
  );
});
