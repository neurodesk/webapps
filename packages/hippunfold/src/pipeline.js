/**
 * End-to-end HippUnfold v2.4.1 browser & Node pipeline orchestrator.
 *
 * Stages:
 * 1. Optional N4 bias field correction (`@neurodesk/n4`, upstream default `-d 3 -i in -o [out,bias]`)
 * 2. Registration to CITI168 template (`@neurodesk/niftyreg` `reg_aladin`, affine or rigid)
 * 3. Coronal-oblique transform composition (`transforms.js`) + warp to L/R 0.3 mm crops (`antsApplyTransforms`)
 * 4. nnU-Net v1 tissue prediction (`nnunet.js`, single best fold or 5-fold ensemble, serial per hemisphere)
 * 5. Optional template shape injection (`hippunfold_wasm.shape_inject`) + QC Dice
 * 6. Equidistant laminar IO coordinates (`hippunfold_wasm.prep_laynii_rim` -> `@neurodesk/laynii` `LN2_LAYERS`)
 * 7. Native surfaces (`inner`, `midthickness`, `outer`), AP/PD Laplace-Beltrami, morphometry (thickness,
 *    curvature, sGI), unfolded flat surfaces, and 2D metric slices (`hippunfold_wasm.native_surfaces_and_unfold`)
 * 8. Optional 2D unfolded SyN registration (`ants2d.runUnfoldReg2D`)
 * 9. Resampling to atlas density (`512`|`2k`|`8k`|`18k`), native-space surfaces, volumetric subfields
 *    (`corobl`, `orig`, `crop` 0.2 mm), regional volumes TSV, and provenance/QC JSON.
 */

import { foldListForMode, SUPPORTED_DENSITIES, SUPPORTED_HEMIS, SUPPORTED_MODELS } from './assets.js';
import { runNnuNetInference } from './nnunet.js';
import { composeCoronalObliqueTransforms, mat4Identity } from './transforms.js';

export const PIPELINE_VERSION = '2.4.1';

/** Upstream HippUnfold v2.4.1 runs `N4BiasFieldCorrection -d 3 -i in -o out` (all ANTs defaults). */
export function upstreamN4BuildArguments({ input, corrected, bias }) {
  return ['-d', '3', '-i', input, '-o', `[${corrected},${bias}]`];
}

function checkAbort(signal) {
  if (signal?.aborted) {
    throw new DOMException('HippUnfold run cancelled', 'AbortError');
  }
}

function niftiFilename(stem, bytes) {
  const isGz = bytes && bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  return `${stem}${isGz ? '.nii.gz' : '.nii'}`;
}

const SUBFIELD_COLUMNS = ['Sub', 'CA1', 'CA2', 'CA3', 'CA4', 'DG', 'SRLM', 'Cyst'];

/**
 * Format subfield volumes in upstream HippUnfold v2.4.1 wide TSV schema:
 * `subject\themi\tSub\tCA1\tCA2\tCA3\tCA4\tDG\tSRLM\tCyst`.
 */
export function formatSubfieldVolumesTsv(subjectId, rowsByHemi) {
  const header = ['subject', 'hemi', ...SUBFIELD_COLUMNS];
  const lines = [header.join('\t')];
  for (const hemi of ['L', 'R']) {
    const rows = rowsByHemi[hemi];
    if (!rows) continue;
    const byName = new Map(rows.map((r) => [r.name, Number(r.volume_mm3 || 0)]));
    const vals = SUBFIELD_COLUMNS.map((col) => String(byName.get(col) ?? 0));
    lines.push([subjectId, hemi, ...vals].join('\t'));
  }
  return lines.join('\n') + '\n';
}

/**
 * Run the complete HippUnfold v2.4.1 pipeline.
 *
 * All compute kernels (`n4`, `niftyreg`, `ants3d`, `ants2d`, `laynii`, `wasm`, `ort`) and
 * `assets` (`loadAsset`, `loadText`) are injected so the same orchestrator runs in Web Workers
 * (browser) and Node.js (parity & reference tests).
 */
export async function runHippUnfold({
  imageBytes,
  subjectId = 'sub-01',
  model = 't1w',
  inputModality = null,
  templateContrast = null,
  hemispheres = ['L', 'R'],
  density = '8k',
  runN4 = true,
  shapeInjection = true,
  shapeInjectionSmoothing = 1.0,
  rigidTemplateReg = false,
  skipTemplateReg = false,
  unfoldReg = true,
  includeDentate = false,
  ensemble = false,
  defaultFold = null,
  executionProviders = ['webgpu', 'wasm'],
  kernels,
  assets,
  signal,
  onProgress,
  onLog,
}) {
  if (!SUPPORTED_MODELS.includes(model)) {
    throw new Error(`Unsupported model: ${model}`);
  }
  if (!SUPPORTED_DENSITIES.includes(density)) {
    throw new Error(`Unsupported surface density: ${density}`);
  }
  const activeHemis = hemispheres.filter((h) => SUPPORTED_HEMIS.includes(h));
  if (!activeHemis.length) {
    throw new Error('Select at least one hemisphere (L or R).');
  }

  const contrast = templateContrast || (model === 't2w' ? 'T2w' : 'T1w');
  const modTag = inputModality || (model === 't2w' ? 'T2w' : contrast);
  const folds = foldListForMode(model, ensemble, defaultFold);
  const startTime = Date.now();
  const report = (stage, fraction, message) => {
    onProgress?.({ stage, fraction, message });
    onLog?.(`[HippUnfold] ${message}`);
  };

  checkAbort(signal);

  // Stage 1: Optional N4 bias field correction
  let preprocBytes = imageBytes instanceof Uint8Array ? imageBytes : new Uint8Array(imageBytes);
  if (runN4 && kernels.n4) {
    report('n4', 0.04, 'Running N4 bias field correction...');
    const n4Res = await kernels.n4.correct({ image: preprocBytes });
    preprocBytes = n4Res.corrected;
    checkAbort(signal);
  }

  // Stage 2: Template registration (NiftyReg reg_aladin -> CITI168)
  let xfmSet;
  const coroblRigidText = await assets.loadText('template:CITI168:CoronalOblique_rigid.txt', { signal });
  if (skipTemplateReg) {
    xfmSet = composeCoronalObliqueTransforms(mat4Identity(), coroblRigidText);
  } else {
    report('register', 0.12, `Registering image to CITI168 (${contrast}) template...`);
    const tplImg = await assets.loadAsset(`template:CITI168:${contrast}`, { signal });
    const regRes = await kernels.niftyreg.runAladin({
      floating: preprocBytes,
      reference: tplImg,
      rigidOnly: rigidTemplateReg,
      returnResampled: false,
    });
    xfmSet = composeCoronalObliqueTransforms(regRes.affine, coroblRigidText);
    checkAbort(signal);
  }

  const perHemiOutputs = {};
  const subfieldVolsByHemi = {};
  const qcSummary = {
    pipeline_version: PIPELINE_VERSION,
    model,
    modality: modTag,
    folds,
    density,
    template_contrast: contrast,
    run_n4: runN4,
    shape_injection: shapeInjection,
    unfold_reg: unfoldReg,
    include_dentate: includeDentate,
    partial: false,
    warnings: [],
    hemispheres: {},
  };

  if (includeDentate && !shapeInjection) {
    const warn = 'Dentate gyrus reconstruction skipped because template shape injection is disabled.';
    qcSummary.partial = true;
    qcSummary.warnings.push(warn);
    onLog?.(`[HippUnfold] Warning: ${warn}`);
  }

  // Process hemispheres serially to keep browser peak memory bounded
  for (let hi = 0; hi < activeHemis.length; hi++) {
    const hemi = activeHemis[hi];
    const isLeft = hemi === 'L';
    const hemiBase = 0.18 + hi * (0.78 / activeHemis.length);
    const hemiSpan = 0.78 / activeHemis.length;
    const hProg = (subFrac, msg) => report(`hemi-${hemi}`, hemiBase + subFrac * hemiSpan, `${hemi}: ${msg}`);

    checkAbort(signal);

    // Stage 3: Warp preprocessed image to coronal-oblique 0.3 mm crop
    hProg(0.05, 'Warping to coronal-oblique 0.3 mm crop...');
    const cropRef = await assets.loadAsset(`template:CITI168:corobl_ref_${hemi}`, { signal });
    const preprocName = niftiFilename('in', preprocBytes);
    const warpOut = await kernels.ants3d.run(
      [
        'antsApplyTransforms',
        '-d', '3',
        '--interpolation', 'Linear',
        '-i', preprocName,
        '-r', 'ref.nii.gz',
        '-t', 'xfm.txt',
        '-o', 'out.nii.gz',
      ],
      {
        [preprocName]: preprocBytes,
        'ref.nii.gz': cropRef,
        'xfm.txt': new TextEncoder().encode(xfmSet.modToCoroblItkText),
      },
    );
    const coroblImgBytes = warpOut.outputs['out.nii.gz'];
    if (!coroblImgBytes) {
      throw new Error(`antsApplyTransforms did not produce corobl crop for hemisphere ${hemi}.`);
    }
    checkAbort(signal);

    // Stage 4: nnU-Net v1 tissue segmentation
    hProg(0.15, `Running nnU-Net tissue segmentation (${folds.length} fold${folds.length > 1 ? 's' : ''})...`);
    const decodedCorobl = kernels.wasm.decode_nifti_f32(coroblImgBytes);
    const loadFoldModels = folds.map((f) => () => assets.loadAsset(`model:${model}:fold${f}`, { signal }));
    const nnRes = await runNnuNetInference({
      niftiData: decodedCorobl.data,
      dimsXyz: Array.from(decodedCorobl.dims),
      loadFoldModels,
      ort: kernels.ort,
      executionProviders,
      signal,
      onProgress: ({ foldIndex, foldCount, patchIndex, patchCount }) => {
        const done = (foldIndex * patchCount + patchIndex) / (foldCount * patchCount);
        hProg(0.15 + done * 0.30, `Tissue segmentation fold ${foldIndex + 1}/${foldCount} patch ${patchIndex}/${patchCount}...`);
      },
    });
    const predDsegBytes = kernels.wasm.encode_nifti_u8(
      decodedCorobl.dims,
      decodedCorobl.affine,
      nnRes.labels,
      true,
    );
    checkAbort(signal);

    // Stage 5: Optional template shape injection
    let hippDsegBytes;
    let dentateDsegBytes = null;
    let shapeInjectDice = null;
    const runDentateForHemi = includeDentate && shapeInjection;

    if (shapeInjection) {
      hProg(0.48, 'Running template shape injection...');
      const tplHipp = await assets.loadAsset(`template:upenn:hipp_${hemi}`, { signal });
      let tplDentate = null;
      let runDentateInject = runDentateForHemi;
      if (runDentateForHemi) {
        try {
          tplDentate = await assets.loadAsset(`template:upenn:dentate_${hemi}`, { signal });
        } catch (dgLoadErr) {
          if (dgLoadErr?.name === 'AbortError' || signal?.aborted) throw dgLoadErr;
          runDentateInject = false;
          const warn = `${hemi}: dentate template fetch failed (${dgLoadErr?.message || dgLoadErr})`;
          qcSummary.partial = true;
          qcSummary.warnings.push(warn);
          onLog?.(`[HippUnfold] Warning: ${warn}`);
        }
      }
      const si = kernels.wasm.shape_inject(
        predDsegBytes,
        tplHipp,
        tplDentate,
        shapeInjectionSmoothing,
        runDentateInject,
      );
      hippDsegBytes = si.hipp_dseg;
      dentateDsegBytes = runDentateInject ? si.dentate_dseg : null;
      shapeInjectDice = si.qc_dice;
      if (si.dentate_warning) {
        const warn = `${hemi}: ${si.dentate_warning}`;
        qcSummary.partial = true;
        qcSummary.warnings.push(warn);
        onLog?.(`[HippUnfold] Warning: ${warn}`);
      }
    } else {
      hProg(0.48, 'Preparing tissue segmentation without shape injection...');
      hippDsegBytes = kernels.wasm.prep_noinject(predDsegBytes, false);
    }
    checkAbort(signal);

    // Stage 6: LayNii equidistant IO coordinates (hipp)
    hProg(0.58, 'Computing laminar (IO) coordinates with LayNii...');
    const hippRim = kernels.wasm.prep_laynii_rim(hippDsegBytes, false);
    const hippLayers = await kernels.laynii.runLayersAndProfile({ rim: hippRim });
    checkAbort(signal);

    // Stage 7: Native surfaces, AP/PD Laplace-Beltrami, morphometry, unfolding (hipp)
    hProg(0.68, 'Generating hippocampal surfaces, Laplace-Beltrami coordinates, and morphometry...');
    const hippSurf = kernels.wasm.native_surfaces_and_unfold(
      hippDsegBytes,
      hippLayers.metricEquidist,
      isLeft,
      false,
    );
    checkAbort(signal);

    // Optional dentate surfaces (inner/midthickness/outer in native & unfolded space + morphometry)
    let dentateOut = null;
    if (runDentateForHemi && dentateDsegBytes) {
      hProg(0.76, 'Computing dentate gyrus coordinates and surfaces...');
      try {
        const dgRim = kernels.wasm.prep_laynii_rim(dentateDsegBytes, true);
        const dgLayers = await kernels.laynii.runLayersAndProfile({ rim: dgRim });
        const dgSurf = kernels.wasm.native_surfaces_and_unfold(
          dentateDsegBytes,
          dgLayers.metricEquidist,
          isLeft,
          true,
        );
        dentateOut = {
          innerOrig: kernels.wasm.transform_surface_affine(dgSurf.inner, xfmSet.modToCoroblRas),
          midthicknessOrig: kernels.wasm.transform_surface_affine(dgSurf.midthickness, xfmSet.modToCoroblRas),
          outerOrig: kernels.wasm.transform_surface_affine(dgSurf.outer, xfmSet.modToCoroblRas),
          unfoldedInner: dgSurf.unfolded_inner,
          unfoldedMidthickness: dgSurf.unfolded_midthickness,
          unfoldedOuter: dgSurf.unfolded_outer,
          thickness: dgSurf.thickness,
          curvature: dgSurf.curvature,
          gyrification: dgSurf.gyrification,
          coordsAP: dgSurf.coords_ap,
          coordsPD: dgSurf.coords_pd,
          vertexCount: dgSurf.vertex_count,
          faceCount: dgSurf.face_count,
        };
      } catch (dgErr) {
        if (dgErr?.name === 'AbortError' || signal?.aborted) throw dgErr;
        const warn = `${hemi}: dentate gyrus reconstruction failed (${dgErr?.message || dgErr})`;
        qcSummary.partial = true;
        qcSummary.warnings.push(warn);
        onLog?.(`[HippUnfold] Warning: ${warn}`);
      }
    }
    checkAbort(signal);

    // Stage 8: Optional 2D unfolded SyN registration (hipp)
    let warp2d = null;
    if (unfoldReg && kernels.ants2d) {
      hProg(0.82, 'Registering unfolded surfaces to multihist7sgi atlas (2D SyN)...');
      const [atlasCurv2d, atlasThick2d, atlasGyr2d] = await Promise.all([
        assets.loadAsset(`atlas:multihist7sgi:unfold2d_curvature_${hemi}`, { signal }),
        assets.loadAsset(`atlas:multihist7sgi:unfold2d_thickness_${hemi}`, { signal }),
        assets.loadAsset(`atlas:multihist7sgi:unfold2d_gyrification_${hemi}`, { signal }),
      ]);
      const reg2d = await kernels.ants2d.runUnfoldReg2D({
        fixedImages: [
          hippSurf.unfold2d_curvature,
          hippSurf.unfold2d_thickness,
          hippSurf.unfold2d_gyrification,
        ],
        movingImages: [atlasCurv2d, atlasThick2d, atlasGyr2d],
      });
      warp2d = reg2d.warp;
    }
    checkAbort(signal);

    // Stage 9: Resample surfaces/metrics to target density + subfield volumetric parcellation
    hProg(0.90, `Resampling surfaces (${density}) and parcellating subfields...`);
    const [atlasUnfold, atlasSubfields] = await Promise.all([
      assets.loadAsset(`atlas:multihist7sgi:unfold_${density}_hipp_${hemi}`, { signal }),
      assets.loadAsset(`atlas:multihist7sgi:subfields_${density}_hipp_${hemi}`, { signal }),
    ]);

    const resamp = kernels.wasm.unfoldreg_resample_and_subfields(
      hippSurf.inner,
      hippSurf.midthickness,
      hippSurf.outer,
      hippSurf.unfolded_midthickness,
      hippSurf.thickness,
      hippSurf.curvature,
      hippSurf.gyrification,
      warp2d,
      atlasUnfold,
      atlasSubfields,
      hippDsegBytes,
      xfmSet.modToCoroblRas,
      isLeft,
    );

    // Resample subfields back to original modality space + cropped 0.2mm space
    const origRefName = niftiFilename('orig', preprocBytes);
    const sfOrigRun = await kernels.ants3d.run(
      [
        'antsApplyTransforms',
        '-d', '3',
        '--interpolation', 'MultiLabel',
        '-i', 'sf_corobl.nii.gz',
        '-r', origRefName,
        '-t', 'corobl_to_orig.txt',
        '-o', 'sf_orig.nii.gz',
      ],
      {
        'sf_corobl.nii.gz': resamp.subfields_corobl,
        [origRefName]: preprocBytes,
        'corobl_to_orig.txt': new TextEncoder().encode(xfmSet.coroblToModItkText),
      },
    );
    const subfieldsOrigBytes = sfOrigRun.outputs['sf_orig.nii.gz'];

    const cropRefBytes = kernels.wasm.build_crop_ref(subfieldsOrigBytes);
    const sfCropRun = await kernels.ants3d.run(
      [
        'antsApplyTransforms',
        '-d', '3',
        '--interpolation', 'MultiLabel',
        '-i', 'sf_corobl.nii.gz',
        '-r', 'crop_ref.nii.gz',
        '-t', 'corobl_to_orig.txt',
        '-o', 'sf_crop.nii.gz',
      ],
      {
        'sf_corobl.nii.gz': resamp.subfields_corobl,
        'crop_ref.nii.gz': cropRefBytes,
        'corobl_to_orig.txt': new TextEncoder().encode(xfmSet.coroblToModItkText),
      },
    );
    const subfieldsCropBytes = sfCropRun.outputs['sf_crop.nii.gz'];

    // Measure subfield volumes on the native-space 0.2 mm cropped dseg (matching upstream qc.smk:compute_subfield_volumes)
    const vols = JSON.parse(kernels.wasm.compute_subfield_volumes_nifti(subfieldsCropBytes));
    subfieldVolsByHemi[hemi] = vols;
    qcSummary.hemispheres[hemi] = {
      provider: nnRes.provider,
      shape_injection_dice: shapeInjectDice,
      native_vertices: hippSurf.vertex_count,
      native_faces: hippSurf.face_count,
      dentate_vertices: dentateOut?.vertexCount ?? null,
    };

    perHemiOutputs[hemi] = {
      subfieldsOrig: subfieldsOrigBytes,
      subfieldsCrop: subfieldsCropBytes,
      subfieldsCorobl: resamp.subfields_corobl,
      predDsegCorobl: predDsegBytes,
      surfaces: {
        innerOrig: resamp.inner_orig,
        midthicknessOrig: resamp.midthickness_orig,
        outerOrig: resamp.outer_orig,
        unfold: resamp.unfold,
        nativeInnerCorobl: hippSurf.inner,
        nativeMidthicknessCorobl: hippSurf.midthickness,
        nativeOuterCorobl: hippSurf.outer,
        nativeUnfold: hippSurf.unfolded_midthickness,
      },
      dentate: dentateOut,
      metrics: {
        thickness: resamp.thickness,
        curvature: resamp.curvature,
        gyrification: resamp.gyrification,
        subfieldsLabel: resamp.subfields_label,
        coordsIO: hippLayers.metricEquidist,
        coordsAP: hippSurf.coords_ap,
        coordsPD: hippSurf.coords_pd,
      },
      subfieldVolumes: vols,
    };
  }

  qcSummary.elapsed_ms = Date.now() - startTime;
  const volumesTsv = formatSubfieldVolumesTsv(subjectId, subfieldVolsByHemi);
  const qcJson = JSON.stringify(qcSummary, null, 2) + '\n';

  report('complete', 1.0, `HippUnfold complete (${(qcSummary.elapsed_ms / 1000).toFixed(1)} s)`);

  return {
    subjectId,
    modality: modTag,
    density,
    hemispheres: perHemiOutputs,
    volumesTsv,
    qcJson,
    qc: qcSummary,
    transforms: xfmSet,
  };
}
