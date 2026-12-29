import {
  makeBodyMask,
  mat4Multiply,
  resampleFseToAcqMatrix,
  resampleVolumeToGrid,
} from "./geometry.js";
import { stitchStacks } from "./stitch.js";
import { computeDes } from "./ute.js";
import {
  bvecsFslToRas,
  bvecsRasToFsl,
  combineApPaDwi,
  computeMeanB0,
  findB0Indices,
  fitDiffusionTensor,
  reexpressBvecs,
  rotateBvecs,
  synthesizeDwiFromTensor,
} from "./dti.js";
import { buildBinaryRoiMask, detectLabelSpace, extractMuscleRois } from "./muscles.js";
import { trackMuscleFibers } from "./tractography.js";
import { computeMuscleMetrics } from "./metrics.js";

function throwIfCancelled(signal) {
  if (!signal?.aborted) return;
  const err = new Error("Processing cancelled.");
  err.name = "AbortError";
  throw err;
}

/** A seed that depends on the muscle, not on its place in the list, so erasing one leaves the fibres of the others alone. */
function roiSeed(seed, code) {
  let hash = seed;
  for (let i = 0; i < code.length; i++) hash = Math.imul(hash ^ code.charCodeAt(i), 16777619);
  return hash >>> 0;
}

/**
 * Stage 5: per-muscle deterministic fibre tractography (optional) and quantitative metrics.
 * Shared by the full pipeline and the worker's label-edit / re-tracking path.
 */
export function runMuscleTractographyAndMetrics(state, options = {}) {
  const {
    runTractography = true,
    trackScale = 1.0,
    faCutoff = 0.1,
    maxAngleDeg = 60,
    seed = 1337,
    progressStart = 0.82,
    progressSpan = 0.16,
    onProgress = () => {},
    onLog = () => {},
    signal = null,
  } = options;

  const checkAbort = () => throwIfCancelled(signal);

  const tracts = [];
  const metrics = [];
  const rois = state.rois ?? [];
  if (rois.length === 0) return { tracts, metrics };

  checkAbort();
  const dtiGrid = state.dtiStitched
    ? { dims: state.dtiStitched.dims.slice(0, 3), affine: state.dtiStitched.affine }
    : null;
  const uteGrid = state.uteDes
    ? { dims: state.uteDes.dims.slice(0, 3), affine: state.uteDes.affine }
    : null;

  const gapByModality = [
    ["FSE", state.fseSeams],
    ["DTI", state.dtiSeams],
    ["UTE", state.uteSeams],
  ]
    .map(([label, seams]) => {
      const gaps = (seams || []).filter((s) => s.gapSlices > 0);
      if (!gaps.length) return null;
      return {
        label,
        slices: gaps.reduce((sum, s) => sum + s.gapSlices, 0),
        mm: gaps.reduce((sum, s) => sum + (s.gapMm ?? 0), 0),
      };
    })
    .filter(Boolean);
  const gapNote = gapByModality.length > 0
    ? `Station gap (${
      gapByModality.length === 1
        ? `${gapByModality[0].slices} missing slices, ${gapByModality[0].mm.toFixed(1)} mm`
        : gapByModality.map((g) => `${g.label}: ${g.slices} missing slices (${g.mm.toFixed(1)} mm)`).join("; ")
    }); volumes and lengths may be affected`
    : "";

  for (let rIdx = 0; rIdx < rois.length; rIdx++) {
    checkAbort();
    const roi = rois[rIdx];
    const anatMask = roi.maskVolume ?? buildBinaryRoiMask(state.segmentation, roi.labelValues);
    const dtiMask = dtiGrid
      ? resampleVolumeToGrid(anatMask, dtiGrid, { interpolation: "nearest" })
      : null;
    const uteMask = uteGrid
      ? resampleVolumeToGrid(anatMask, uteGrid, { interpolation: "nearest" })
      : null;

    let tractResult = null;
    const willTrack = runTractography && dtiMask;
    onProgress(
      progressStart + (rIdx / rois.length) * progressSpan,
      willTrack
        ? `Tracking ${roi.code} (${roi.name})…`
        : `Computing metrics for ${roi.code} (${roi.name})…`,
    );
    if (willTrack) {
      const targetCount = Math.max(10, Math.round(roi.defaultTracks * trackScale));
      tractResult = trackMuscleFibers({
        dwiVol: state.dtiStitched,
        bvals: state.dtiBvals,
        bvecs: state.dtiBvecs,
        roiMask: dtiMask,
        select: targetCount,
        faCutoff,
        maxAngleDeg,
        seed: roiSeed(seed, roi.code),
      });
      tracts.push({ roi, ...tractResult });
      onLog(
        `Tractography ${roi.code}: ${tractResult.accepted}/${targetCount} tracts (${tractResult.attempted} attempts)`,
        "analysis",
      );
    }

    const row = computeMuscleMetrics({
      roi,
      anatomicalMaskVol: anatMask,
      dtiRoiMaskVol: dtiMask,
      tensorResult: state.tensor,
      uteRoiMaskVol: uteMask,
      desVol: state.uteDes,
      desValidMask: state.uteValidMask,
      tractResult,
    });
    if (gapNote) {
      row.note = row.note ? `${row.note}; ${gapNote}` : gapNote;
    }
    metrics.push(row);
  }

  return { tracts, metrics };
}

/**
 * End-to-end DOM-free multi-stack limb MRI processing pipeline.
 *
 * Accepts pluggable engine hooks for WASM/ONNX accelerators (used in the browser
 * workers or CLI) while gracefully running pure-JS fallbacks in offline unit tests:
 *   engines = {
 *     denoise?: async (dwiVol, bvals, bvecs, log) => dwiVol,
 *     degibbs?: async (dwiVol, log) => dwiVol,
 *     correctDwiPair?: async ({ ap, pa, mask, totalReadoutTime, log }) => { ap, pa },
 *     registerToFse?: async ({ fixedFse, movingVol, mode, log }) => forwardRasMat4,
 *     segmentMuscles?: async ({ fseVol, modelId, log }) => { labelMapVolume, labelSpaceId },
 *   }
 */
export async function runLimbStackPipeline(study, options = {}, engines = {}) {
  const {
    bodyPart = study.bodyPart ?? "leg",
    acqMatrix = study.acqMatrixFromSidecar
      ? study.acqMatrix
      : (options.bodyPart !== undefined
          ? (bodyPart === "arm" ? 192 : 256)
          : (study.acqMatrix ?? (bodyPart === "arm" ? 192 : 256))),
    blendMode = "linear",
    scaleFseIntensity = true,
    scaleDtiIntensity = true,
    scaleUteIntensity = false,
    seamOverrides = [],
    registrationMode = "rigid", // 'rigid' | 'affine' | 'none'
    bodyMaskMode = "auto", // 'auto' | 'generate' | 'none'
    bodyMaskThreshold = 0.25,
    editedBodyMask = null,
    editedLabels = null, // { volume, labelSpaceId, engine }: labels of an earlier result, edited by hand
    denoise = false,
    degibbs = true,
    sdcAndEddy = true,
    jointApPaTensor = true,
    runSegmentation = false,
    muscleMapModel = bodyPart === "arm" ? "forearm" : "wholebody",
    labelScheme = "auto",
    runTractography = true,
    trackScale = 1.0,
    faCutoff = 0.1,
    maxAngleDeg = 60,
    seed = 1337,
    onProgress = () => {},
    onLog = () => {},
    signal = null,
  } = options;

  const checkAbort = () => throwIfCancelled(signal);

  const results = {
    fseNative: null,
    fseResampled: null,
    fseSeams: [],
    fseCoverage: null,
    bodyMask: null,
    bodyMaskSource: "none",
    uteDes: null,
    uteSeams: [],
    dtiStitched: null,
    dtiBvals: null,
    dtiBvecs: null,
    dtiSeams: [],
    tensor: null,
    segmentation: null,
    labelSpaceId: null,
    rois: [],
    tracts: [],
    metrics: [],
    warnings: [...(study.warnings ?? [])],
    provenance: {
      bodyPart,
      acqMatrix,
      blendMode,
      registrationMode,
      bodyMaskMode,
      bodyMaskThreshold,
      bodyMaskSource: "none",
      denoise,
      degibbs,
      sdcAndEddy,
      jointApPaTensor,
      faCutoff,
      maxAngleDeg,
      trackScale,
      stacksProcessed: study.stacks.length,
      dtiSignalOrigin: null,
      dtiPixdim4: 0,
      engines: {
        degibbs: "not-run",
        denoise: "not-run",
        sdcAndEddy: "not-run",
        registration: "not-run",
        segmentation: "not-run",
      },
    },
  };

  // Apply any per-stack manual 3D Slicer transform by composing into the stack affines (zero double-interpolation!)
  const workingStacks = study.stacks.map((stack) => {
    const tf = stack.transform?.forwardRas ?? null;
    const applyTf = (item) => {
      if (!item || !tf) return item;
      const newAffine = mat4Multiply(tf, item.volume.affine);
      const next = {
        ...item,
        volume: { ...item.volume, affine: newAffine },
      };
      if (item.bval && item.bvec) {
        next.bvec = rotateBvecs(item.bvec, item.bval, tf, item.volume.affine, newAffine);
      }
      return next;
    };
    return {
      ...stack,
      fse: applyTf(stack.fse),
      bodyMask: applyTf(stack.bodyMask),
      ute: { e1: applyTf(stack.ute.e1), e2: applyTf(stack.ute.e2) },
      dwi: { ap: applyTf(stack.dwi.ap), pa: applyTf(stack.dwi.pa) },
    };
  });

  // =========================================================================
  // STAGE 1: FSE Resampling & Z-Stitching
  // =========================================================================
  const fseStacks = workingStacks.filter((s) => s.fse);
  if (fseStacks.length > 0) {
    checkAbort();
    onProgress(0.05, "Resampling and stitching FSE stacks…");
    onLog(`FSE: ${fseStacks.length} stack(s), acquisition matrix ${acqMatrix}×${acqMatrix}`, "analysis");

    const nativeEntries = fseStacks.map((s) => ({
      label: `Stack ${s.index}`,
      volume: s.fse.volume,
    }));
    const stitchedNative = stitchStacks(nativeEntries, {
      blendMode,
      scaleIntensity: scaleFseIntensity,
      seamOverrides,
    });
    results.fseNative = stitchedNative.volume;
    results.fseCoverage = stitchedNative.coverage;
    results.fseSeams = stitchedNative.seams;

    const resampledEntries = fseStacks.map((s) => ({
      label: `Stack ${s.index}`,
      volume: resampleFseToAcqMatrix(s.fse.volume, acqMatrix),
    }));
    const stitchedResampled = stitchStacks(resampledEntries, {
      blendMode,
      scaleIntensity: scaleFseIntensity,
      seamOverrides,
    });
    results.fseResampled = stitchedResampled.volume;

    for (const seam of stitchedNative.seams) {
      const rStr = seam.correlation !== null ? `r=${seam.correlation.toFixed(3)}` : "n/a";
      onLog(
        `FSE seam ${seam.upperLabel}–${seam.lowerLabel}: ${seam.overlapSlices} overlap slices, gain=${seam.gainFactor.toFixed(3)}, ${rStr}`,
        "analysis",
      );
      if (seam.gapSlices > 0) {
        const msg = `Warning: FSE stations ${seam.upperLabel}–${seam.lowerLabel} do not overlap; gap of ${seam.gapSlices} missing slice(s) (${seam.gapMm.toFixed(1)} mm) filled with zeros. Volumes and lengths across the gap are affected.`;
        results.warnings.push(msg);
        onLog(msg, "analysis");
      }
    }
  }

  // =========================================================================
  // STAGE 1b: Limb Compartment Body Mask (Uploaded, Edited, or Auto Otsu + Hole-Fill)
  // =========================================================================
  checkAbort();
  if (editedBodyMask) {
    results.bodyMask = editedBodyMask;
    results.bodyMaskSource = "manual-edited";
    results.provenance.bodyMaskSource = "manual-edited";
    onLog("Body mask: using manually edited limb compartment mask", "analysis");
  } else if (bodyMaskMode !== "none") {
    const uploadedMaskStacks = bodyMaskMode === "auto" ? workingStacks.filter((s) => s.bodyMask) : [];
    if (uploadedMaskStacks.length > 0) {
      const targetGrid = results.fseResampled
        ? { dims: results.fseResampled.dims.slice(0, 3), affine: results.fseResampled.affine }
        : null;
      const maskEntries = uploadedMaskStacks.map((s) => ({
        label: `Stack ${s.index}`,
        volume: targetGrid
          ? resampleVolumeToGrid(
              s.bodyMask.volume,
              { dims: [targetGrid.dims[0], targetGrid.dims[1], s.bodyMask.volume.dims[2]], affine: s.fse ? resampleFseToAcqMatrix(s.fse.volume, targetGrid.dims[0]).affine : s.bodyMask.volume.affine },
              { interpolation: "nearest" },
            )
          : s.bodyMask.volume,
      }));
      const stitchedMaskVol = stitchStacks(maskEntries, { blendMode: "upper", scaleIntensity: false }).volume;
      for (let i = 0; i < stitchedMaskVol.data.length; i++) {
        stitchedMaskVol.data[i] = stitchedMaskVol.data[i] > 0.5 ? 1 : 0;
      }
      results.bodyMask = targetGrid
        ? resampleVolumeToGrid(stitchedMaskVol, targetGrid, { interpolation: "nearest" })
        : stitchedMaskVol;
      results.bodyMaskSource = "uploaded";
      results.provenance.bodyMaskSource = "uploaded";
      onLog(`Body mask: stitched ${uploadedMaskStacks.length} uploaded mask(s)`, "analysis");
    } else if (results.fseResampled) {
      onProgress(0.16, "Generating automatic limb compartment body mask…");
      results.bodyMask = makeBodyMask(results.fseResampled, { thresholdScale: bodyMaskThreshold });
      results.bodyMaskSource = "auto-fse-otsu";
      results.provenance.bodyMaskSource = "auto-fse-otsu";
      onLog(`Body mask: auto-generated from stitched FSE (Otsu scale ${bodyMaskThreshold} + hole-fill + LCC)`, "analysis");
    }
  }

  // =========================================================================
  // STAGE 2: Dual-Echo UTE -> Register to FSE -> dES -> Z-Stitch
  // =========================================================================
  const uteStacks = workingStacks.filter((s) => s.ute.e1 && s.ute.e2);
  if (uteStacks.length > 0) {
    checkAbort();
    onProgress(0.2, "Computing UTE dES tendon maps…");
    onLog(`UTE: ${uteStacks.length} dual-echo stack(s)`, "analysis");

    const desEntries = [];
    for (const s of uteStacks) {
      checkAbort();
      let forwardRas = null;
      let targetGrid = null;

      if (s.fse) {
        const fseTarget = resampleFseToAcqMatrix(s.fse.volume, s.ute.e1.volume.dims[0]);
        targetGrid = { dims: fseTarget.dims.slice(0, 3), affine: fseTarget.affine };
        if (registrationMode !== "none" && engines.registerToFse) {
          onLog(`UTE Stack ${s.index}: registering echo 2 to FSE (${registrationMode})`, "technical");
          try {
            forwardRas = await engines.registerToFse({
              fixedFse: fseTarget,
              movingVol: s.ute.e2.volume,
              mode: registrationMode,
              log: onLog,
            });
            results.provenance.engines.registration = registrationMode;
          } catch (err) {
            results.warnings.push(`UTE Stack ${s.index} registration fell back to scanner alignment: ${err.message}`);
            onLog(`UTE Stack ${s.index}: registration warning (${err.message}); using header alignment`, "analysis");
          }
        }
      }

      const uteBodyMask = editedBodyMask
        ?? (bodyMaskMode === "auto" ? s.bodyMask?.volume : null)
        ?? (bodyMaskMode !== "none" ? results.bodyMask : null)
        ?? null;

      const desOut = computeDes({
        e1: s.ute.e1.volume,
        e2: s.ute.e2.volume,
        bodyMask: uteBodyMask,
        targetGrid,
        forwardTransform: forwardRas,
      });

      onLog(
        `UTE Stack ${s.index} dES: ${desOut.stats.validVoxels} valid voxels (mask: ${desOut.maskSource}), mean=${desOut.stats.mean.toFixed(3)}, p95=${desOut.stats.p95.toFixed(3)}`,
        "analysis",
      );
      desEntries.push({
        label: `Stack ${s.index}`,
        volume: desOut.desVolume,
        validMask: desOut.validMask,
      });
    }

    const stitchedDes = stitchStacks(desEntries, {
      blendMode,
      scaleIntensity: scaleUteIntensity,
    });
    results.uteDes = stitchedDes.volume;
    results.uteValidMask = stitchedDes.validMask;
    results.uteSeams = stitchedDes.seams;
    for (const seam of stitchedDes.seams) {
      if (seam.gapSlices > 0) {
        const msg = `Warning: UTE stations ${seam.upperLabel}–${seam.lowerLabel} do not overlap; gap of ${seam.gapSlices} missing slice(s) (${seam.gapMm.toFixed(1)} mm) filled with zeros.`;
        results.warnings.push(msg);
        onLog(msg, "analysis");
      }
    }
  }

  // =========================================================================
  // STAGE 3: DTI Preprocessing, Correction, Registration, Tensor Fit, Synthesis & Stitching
  // =========================================================================
  const hasValidGradients = (item) => Boolean(item && Array.isArray(item.bval) && item.bval.length > 0 && Array.isArray(item.bvec) && item.bvec.length === 3);
  let skippedIncompleteDwi = 0;
  const dwiStacks = workingStacks.filter((s) => {
    const apOk = hasValidGradients(s.dwi.ap);
    const paOk = hasValidGradients(s.dwi.pa);
    if ((s.dwi.ap && !apOk) || (s.dwi.pa && !paOk)) {
      skippedIncompleteDwi++;
      const msg = `DTI Stack ${s.index}: missing .bval/.bvec sidecar for DWI volume; skipping incomplete polarity.`;
      results.warnings.push(msg);
      onLog(msg, "analysis");
    }
    return apOk || paOk;
  });
  if (dwiStacks.length > 0) {
    checkAbort();
    onProgress(0.35, "Processing DTI stacks…");
    onLog(`DTI: ${dwiStacks.length} stack(s)`, "analysis");

    // Establish one canonical physical (RAS) b-table layout across all stacks before processing.
    // This guarantees consistent frame counts (even if a slab lacks PA or AP) and exact gradient
    // orientation under stack rotations, Slicer transforms, and -Z canonicalization.
    const nominalAp = dwiStacks.find((s) => hasValidGradients(s.dwi.ap))?.dwi.ap ?? null;
    const nominalPa = dwiStacks.find((s) => hasValidGradients(s.dwi.pa))?.dwi.pa ?? null;
    const nominalApBvals = nominalAp ? [...nominalAp.bval] : null;
    const nominalApRasBvecs = nominalAp
      ? bvecsFslToRas(nominalAp.bvec, nominalAp.bval, nominalAp.volume.affine)
      : null;
    const nominalPaBvals = nominalPa ? [...nominalPa.bval] : null;
    const nominalPaRasBvecs = nominalPa
      ? bvecsFslToRas(nominalPa.bvec, nominalPa.bval, nominalPa.volume.affine)
      : null;

    results.provenance.dtiPixdim4 =
      nominalAp?.volume.pixdim?.[3] ?? nominalPa?.volume.pixdim?.[3] ?? 0;

    // Build the combined physical-RAS table matching combineApPaDwi order: [AP b0s, PA b0s, AP DWIs, PA DWIs]
    const buildCombinedPhysicalTable = () => {
      const bvals = [];
      const rasBvecs = [[], [], []];
      const pushSubset = (bv, bg, wantB0) => {
        if (!bv || !bg) return;
        for (let i = 0; i < bv.length; i++) {
          const isB0 = bv[i] <= 50;
          if (isB0 !== wantB0) continue;
          bvals.push(bv[i]);
          rasBvecs[0].push(bg[0][i]);
          rasBvecs[1].push(bg[1][i]);
          rasBvecs[2].push(bg[2][i]);
        }
      };
      pushSubset(nominalApBvals, nominalApRasBvecs, true);
      pushSubset(nominalPaBvals, nominalPaRasBvecs, true);
      pushSubset(nominalApBvals, nominalApRasBvecs, false);
      pushSubset(nominalPaBvals, nominalPaRasBvecs, false);
      return { bvals, rasBvecs };
    };
    const { bvals: commonCombinedBvals, rasBvecs: commonRasBvecs } = buildCombinedPhysicalTable();

    const combinedStackEntries = [];

    for (let idx = 0; idx < dwiStacks.length; idx++) {
      checkAbort();
      const s = dwiStacks[idx];
      const frac = 0.35 + (idx / dwiStacks.length) * 0.35;
      onProgress(frac, `Processing DTI stack ${s.index} of ${dwiStacks.length}…`);

      let apItem = hasValidGradients(s.dwi.ap)
        ? { ...s.dwi.ap, volume: s.dwi.ap.volume, bval: [...s.dwi.ap.bval], bvec: s.dwi.ap.bvec.map((r) => [...r]) }
        : null;
      let paItem = hasValidGradients(s.dwi.pa)
        ? { ...s.dwi.pa, volume: s.dwi.pa.volume, bval: [...s.dwi.pa.bval], bvec: s.dwi.pa.bvec.map((r) => [...r]) }
        : null;

      // 3a. Optional Patch2Self denoising (auto-skip < 10 DWIs)
      if (denoise && engines.denoise) {
        for (const pol of [apItem, paItem].filter(Boolean)) {
          const nDwi = pol.bval.filter((b) => b > 50).length;
          if (nDwi < 10) {
            onLog(`DTI Stack ${s.index} (${pol.polarity.toUpperCase()}): skipping Patch2Self (${nDwi} DWIs < 10)`, "analysis");
            continue;
          }
          pol.volume = await engines.denoise(pol.volume, pol.bval, pol.bvec, onLog);
          results.provenance.engines.denoise = "patch2self";
        }
      }

      // 3b. Optional MRtrix Gibbs unringing
      if (degibbs && engines.degibbs) {
        for (const pol of [apItem, paItem].filter(Boolean)) {
          pol.volume = await engines.degibbs(pol.volume, onLog);
          results.provenance.engines.degibbs = "mrdegibbs";
        }
      }

      // Resample body mask onto DWI grid (preferring edited/uploaded/FSE mask, else auto-mask from b0)
      const refDwi = apItem ?? paItem;
      const refB0 = computeMeanB0(refDwi.volume, refDwi.bval);
      const dwiGrid = { dims: refDwi.volume.dims.slice(0, 3), affine: new Float64Array(refDwi.volume.affine) };
      const stackBodyMaskSource = editedBodyMask
        ?? (bodyMaskMode === "auto" ? s.bodyMask?.volume : null)
        ?? (bodyMaskMode !== "none" ? results.bodyMask : null)
        ?? null;
      const dwiMask = stackBodyMaskSource
        ? resampleVolumeToGrid(stackBodyMaskSource, dwiGrid, { interpolation: "nearest" })
        : makeBodyMask(refB0, { thresholdScale: bodyMaskThreshold });

      // 3c. Susceptibility (PyHySCO) & Eddy/Motion (Shoreline) correction
      if (sdcAndEddy && engines.correctDwiPair && (apItem || paItem)) {
        try {
          const corrected = await engines.correctDwiPair({
            stackIndex: s.index,
            ap: apItem,
            pa: paItem,
            mask: dwiMask,
            totalReadoutTime: apItem?.totalReadoutTime ?? paItem?.totalReadoutTime ?? 0.044488,
            log: onLog,
          });
          if (corrected.ap) apItem = corrected.ap;
          if (corrected.pa) paItem = corrected.pa;
          if (corrected.applied) {
            results.provenance.engines.sdcAndEddy = corrected.engineLabel || "pyhysco+shoreline";
          } else if (corrected.warning) {
            results.warnings.push(`DTI Stack ${s.index} SDC/Eddy: ${corrected.warning}`);
          }
        } catch (err) {
          results.warnings.push(`DTI Stack ${s.index} SDC/Eddy warning: ${err.message}`);
          onLog(`DTI Stack ${s.index}: SDC/Eddy skipped (${err.message})`, "analysis");
        }
      }

      // Ensure PA is on AP's voxel grid if both exist (re-expressing PA bvecs into AP's voxel basis)
      const postSdcRef = apItem ?? paItem;
      const fseDwiGrid = {
        dims: postSdcRef.volume.dims.slice(0, 3),
        affine: new Float64Array(postSdcRef.volume.affine),
      };
      if (apItem && paItem) {
        const sameGrid =
          paItem.volume.dims[0] === fseDwiGrid.dims[0] &&
          paItem.volume.dims[1] === fseDwiGrid.dims[1] &&
          paItem.volume.dims[2] === fseDwiGrid.dims[2] &&
          paItem.volume.affine.every((v, i) => Math.abs(v - fseDwiGrid.affine[i]) <= 1e-2);
        if (!sameGrid) {
          const origPaAffine = new Float64Array(paItem.volume.affine);
          paItem.volume = resampleVolumeToGrid(paItem.volume, fseDwiGrid, { interpolation: "linear" });
          paItem.bvec = reexpressBvecs(paItem.bvec, paItem.bval, origPaAffine, fseDwiGrid.affine);
        }
      }

      // 3d. Register DTI to FSE once per stack (shared transform for AP + PA, preserving source affine for bvec rotation!)
      let registeredToFse = false;
      if (s.fse && registrationMode !== "none" && engines.registerToFse) {
        const fseTarget = resampleFseToAcqMatrix(s.fse.volume, postSdcRef.volume.dims[0]);
        try {
          const movingB0 = computeMeanB0(postSdcRef.volume, postSdcRef.bval);
          const fwdRas = await engines.registerToFse({
            fixedFse: fseTarget,
            movingVol: movingB0,
            mode: registrationMode,
            log: onLog,
          });
          for (const pol of [apItem, paItem].filter(Boolean)) {
            const origAffine = new Float64Array(pol.volume.affine);
            pol.volume = resampleVolumeToGrid(pol.volume, fseDwiGrid, {
              interpolation: "linear",
              forwardTransform: fwdRas,
            });
            pol.bvec = rotateBvecs(pol.bvec, pol.bval, fwdRas, origAffine, fseDwiGrid.affine);
          }
          registeredToFse = true;
          results.provenance.engines.registration = registrationMode;
        } catch (err) {
          results.warnings.push(`DTI Stack ${s.index} registration fallback: ${err.message}`);
        }
      }

      // Re-align body mask (or recompute auto-mask after registration!) on final stack DWI grid
      const finalRef = apItem ?? paItem;
      const fitMask = bodyMaskMode === "none" && !editedBodyMask
        ? null
        : stackBodyMaskSource
          ? resampleVolumeToGrid(stackBodyMaskSource, fseDwiGrid, { interpolation: "nearest" })
          : (registeredToFse
              ? makeBodyMask(computeMeanB0(finalRef.volume, finalRef.bval), { thresholdScale: bodyMaskThreshold })
              : dwiMask);

      // Express the common physical RAS target gradients into THIS stack's voxel basis
      const stackTargetApBvecs = nominalAp
        ? bvecsRasToFsl(nominalApRasBvecs, nominalApBvals, fseDwiGrid.affine)
        : null;
      const stackTargetPaBvecs = nominalPa
        ? bvecsRasToFsl(nominalPaRasBvecs, nominalPaBvals, fseDwiGrid.affine)
        : null;

      // 3e. Fit diffusion tensor(s) and synthesize onto the full common physical b-table layout
      let synthAp = null;
      let synthPa = null;

      if (jointApPaTensor && apItem && paItem) {
        const combinedRaw = combineApPaDwi({
          apVol: apItem.volume,
          apBvals: apItem.bval,
          apBvecs: apItem.bvec,
          paVol: paItem.volume,
          paBvals: paItem.bval,
          paBvecs: paItem.bvec,
        });
        const fit = fitDiffusionTensor(combinedRaw.volume, combinedRaw.bvals, combinedRaw.bvecs, fitMask);
        const apB0 = computeMeanB0(apItem.volume, apItem.bval);
        const paB0 = computeMeanB0(paItem.volume, paItem.bval);
        if (nominalAp) {
          synthAp = synthesizeDwiFromTensor({
            tensorVol: fit.tensor,
            b0Vol: apB0,
            targetBvals: nominalApBvals,
            targetBvecs: stackTargetApBvecs,
            maskVol: fitMask,
          });
        }
        if (nominalPa) {
          synthPa = synthesizeDwiFromTensor({
            tensorVol: fit.tensor,
            b0Vol: paB0,
            targetBvals: nominalPaBvals,
            targetBvecs: stackTargetPaBvecs,
            maskVol: fitMask,
          });
        }
      } else {
        let apFit = null;
        let paFit = null;
        const apB0 = apItem ? computeMeanB0(apItem.volume, apItem.bval) : null;
        const paB0 = paItem ? computeMeanB0(paItem.volume, paItem.bval) : null;
        if (apItem) apFit = fitDiffusionTensor(apItem.volume, apItem.bval, apItem.bvec, fitMask);
        if (paItem) paFit = fitDiffusionTensor(paItem.volume, paItem.bval, paItem.bvec, fitMask);

        const fallbackFit = apFit ?? paFit;
        const fallbackB0 = apB0 ?? paB0;
        if (nominalAp) {
          if (!apFit) {
            const msg = `DTI Stack ${s.index}: AP polarity missing; synthesizing AP frames from PA tensor to preserve common stitch frame layout.`;
            results.warnings.push(msg);
            onLog(msg, "analysis");
          }
          synthAp = synthesizeDwiFromTensor({
            tensorVol: (apFit ?? fallbackFit).tensor,
            b0Vol: apB0 ?? fallbackB0,
            targetBvals: nominalApBvals,
            targetBvecs: stackTargetApBvecs,
            maskVol: fitMask,
          });
        }
        if (nominalPa) {
          if (!paFit) {
            const msg = `DTI Stack ${s.index}: PA polarity missing; synthesizing PA frames from AP tensor to preserve common stitch frame layout.`;
            results.warnings.push(msg);
            onLog(msg, "analysis");
          }
          synthPa = synthesizeDwiFromTensor({
            tensorVol: (paFit ?? fallbackFit).tensor,
            b0Vol: paB0 ?? fallbackB0,
            targetBvals: nominalPaBvals,
            targetBvecs: stackTargetPaBvecs,
            maskVol: fitMask,
          });
        }
      }

      // 3f. Combine AP and PA into a single stack DWI with guaranteed common frame count
      const combined = combineApPaDwi({
        apVol: synthAp,
        apBvals: nominalApBvals ?? [],
        apBvecs: stackTargetApBvecs ?? [[], [], []],
        paVol: synthPa,
        paBvals: nominalPaBvals ?? [],
        paBvecs: stackTargetPaBvecs ?? [[], [], []],
      });

      combinedStackEntries.push({
        label: `Stack ${s.index}`,
        volume: combined.volume,
      });
    }

    // 3g. Stitch synthesized combined DTI across all stacks along Z
    const b0Indices = findB0Indices(commonCombinedBvals);
    const stitchedDti = stitchStacks(combinedStackEntries, {
      blendMode,
      scaleIntensity: scaleDtiIntensity,
      seamOverrides,
      b0Indices,
    });
    results.dtiStitched = stitchedDti.volume;
    results.dtiBvals = commonCombinedBvals;
    // Express the common physical RAS gradient table in the FINAL stitched volume's output voxel basis
    // (automatically accounts for +Z canonicalization and reference-grid alignment!)
    results.dtiBvecs = bvecsRasToFsl(commonRasBvecs, commonCombinedBvals, stitchedDti.volume.affine);
    results.dtiSeams = stitchedDti.seams;
    results.provenance.dtiSignalOrigin = "synthesized-from-tensor";

    for (const seam of stitchedDti.seams) {
      const rStr = seam.correlation !== null ? `r=${seam.correlation.toFixed(3)}` : "n/a";
      onLog(
        `DTI seam ${seam.upperLabel}–${seam.lowerLabel}: ${seam.overlapSlices} overlap slices, b0 gain=${seam.gainFactor.toFixed(3)}, ${rStr}`,
        "analysis",
      );
      if (seam.gapSlices > 0) {
        const msg = `Warning: DTI stations ${seam.upperLabel}–${seam.lowerLabel} do not overlap; gap of ${seam.gapSlices} missing slice(s) (${seam.gapMm.toFixed(1)} mm) filled with zeros. Tract lengths across the gap are affected.`;
        results.warnings.push(msg);
        onLog(msg, "analysis");
      }
    }

    // 3h. Fit final whole-limb tensor maps (FA, MD, AD, RD, V1, 6-comp tensor) on the stitched DWI
    onProgress(0.72, "Fitting whole-limb diffusion tensor…");
    const stitchedB0 = computeMeanB0(results.dtiStitched, results.dtiBvals);
    const dtiStitchedGrid = { dims: results.dtiStitched.dims.slice(0, 3), affine: results.dtiStitched.affine };
    const stitchedMask = bodyMaskMode === "none" && !editedBodyMask
      ? null
      : results.bodyMask
        ? resampleVolumeToGrid(results.bodyMask, dtiStitchedGrid, { interpolation: "nearest" })
        : makeBodyMask(stitchedB0, { thresholdScale: bodyMaskThreshold });
    if (!results.bodyMask && stitchedMask && bodyMaskMode !== "none") {
      results.bodyMask = stitchedMask;
      results.bodyMaskSource = "auto-dti-otsu";
      results.provenance.bodyMaskSource = "auto-dti-otsu";
    }
    results.tensor = fitDiffusionTensor(
      results.dtiStitched,
      results.dtiBvals,
      results.dtiBvecs,
      stitchedMask,
    );
  }

  // =========================================================================
  // STAGE 4: Muscle Segmentation (Uploaded Labels or MuscleMap ONNX)
  // =========================================================================
  checkAbort();
  if (editedLabels) {
    results.segmentation = editedLabels.volume;
    results.labelSpaceId = editedLabels.labelSpaceId;
    results.rois = extractMuscleRois({
      labelMapVolume: results.segmentation,
      labelSpaceId: results.labelSpaceId,
      labelScheme,
    });
    results.provenance.engines.segmentation = editedLabels.engine;
    results.provenance.labelsEdited = true;
    onLog(`Muscles: using ${results.rois.length} ROI(s) with your label edits`, "analysis");
  } else if (study.segmentation?.labelMap || (study.segmentation?.muscleMasks?.length ?? 0) > 0) {
    results.segmentation = study.segmentation.labelMap?.volume ?? null;
    if (results.segmentation) {
      results.labelSpaceId = detectLabelSpace(results.segmentation, labelScheme);
    }
    results.rois = extractMuscleRois({
      labelMapVolume: results.segmentation,
      labelSpaceId: results.labelSpaceId,
      labelScheme,
      muscleMasks: study.segmentation.muscleMasks,
    });
    results.provenance.engines.segmentation = "uploaded";
    onLog(`Muscles: loaded ${results.rois.length} uploaded ROI(s)`, "analysis");
  } else if (runSegmentation && engines.segmentMuscles && (results.fseResampled || results.fseNative)) {
    onProgress(0.78, `Running MuscleMap (${muscleMapModel}) segmentation…`);
    const segInput = results.fseResampled ?? results.fseNative;
    const segOut = await engines.segmentMuscles({
      fseVol: segInput,
      modelId: muscleMapModel,
      log: onLog,
    });
    results.segmentation = segOut.labelMapVolume;
    results.labelSpaceId = segOut.labelSpaceId;
    results.rois = extractMuscleRois({
      labelMapVolume: results.segmentation,
      labelSpaceId: results.labelSpaceId,
    });
    results.provenance.engines.segmentation = segOut.labelSpaceId || `musclemap-${muscleMapModel}`;
    onLog(`MuscleMap (${segOut.labelSpaceId}): found ${results.rois.length} trackable muscle ROI(s)`, "analysis");
  }

  // =========================================================================
  // STAGE 5: Per-Muscle Deterministic Tractography & Quantitative Metrics
  // =========================================================================
  const stage5 = runMuscleTractographyAndMetrics(results, {
    runTractography,
    trackScale,
    faCutoff,
    maxAngleDeg,
    seed,
    progressStart: 0.82,
    progressSpan: 0.16,
    onProgress,
    onLog,
    signal,
  });
  results.tracts = stage5.tracts;
  results.metrics = stage5.metrics;

  const producedAny = Boolean(
    results.fseNative
    || results.fseResampled
    || results.bodyMask
    || results.uteDes
    || results.dtiStitched
    || results.tensor
    || results.segmentation
    || results.rois.length
    || results.tracts.length
    || results.metrics.length,
  );
  if (!producedAny) {
    if (skippedIncompleteDwi > 0) {
      throw new Error("4D series needs matching .bval and .bvec files; nothing was processed.");
    }
    throw new Error("No complete FSE, dual-echo UTE, or DTI (.bval/.bvec) series found; nothing was processed.");
  }

  return results;
}
