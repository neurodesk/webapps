import { parseGeometry, resolveLabels } from "./geometry.js";
import { validateMaskData, computeTimeVolumes, selectPhasesAndDynamics } from "./simpson.js";
import {
  DEFAULT_RADIAL_RAYS,
  measureSliceWall,
  paintWallThicknessSlice,
  checkLabelTopology,
} from "./wall.js";
import { resolveSliceOrderAndLevels, computeRegionalSectors } from "./aha.js";

/**
 * Analyze a 4D short-axis cardiac cine MRI segmentation mask with physical NIfTI geometry.
 *
 * Returns whole-stack disk-summation (Simpson's rule) volumetry & myocardial mass,
 * optional RV function & full-cycle PER/PFR, physical-space radial wall thickness,
 * systolic wall thickening, equivalent-radius shortening descriptors, per-slice &
 * regional sector / gated AHA 17-segment breakdowns, and per-voxel 3D ED/ES wall
 * thickness maps.
 */
export function analyzeCardiacCine(input) {
  if (!input || typeof input !== "object") {
    throw new Error("Input object is required.");
  }
  const { maskData, dims, affine, dtSeconds = null } = input;
  if (!Array.isArray(dims) || dims.length !== 4 || dims.some((d) => !Number.isInteger(d) || d < 1)) {
    throw new Error("dims must be a 4-element positive integer array [nx, ny, nz, nt].");
  }
  const [nx, ny, nz, nt] = dims;
  if (nt < 2) {
    throw new Error("Cardiac cine analysis requires at least 2 time frames (nt >= 2).");
  }

  const myocardialDensity =
    input.myocardialDensity === undefined || input.myocardialDensity === ""
      ? 1.05
      : Number(input.myocardialDensity);
  if (!Number.isFinite(myocardialDensity) || myocardialDensity < 0.9 || myocardialDensity > 1.2) {
    throw new Error("Myocardial density must be between 0.90 and 1.20 g/mL (standard: 1.05 g/mL).");
  }

  const geom = parseGeometry(affine);
  const labels = resolveLabels(input);
  const maskValidation = validateMaskData(maskData, nx, ny, nz, nt, labels);

  const warnings = [];
  if (maskValidation.unexpectedLabels.length > 0) {
    warnings.push(
      `Segmentation mask contains label value(s) [${maskValidation.unexpectedLabels.join(", ")}] outside the selected "${labels.convention}" convention; verify label convention.`
    );
  }
  if (geom.inPlaneCosine > 0.05) {
    warnings.push(
      `In-plane axes are non-orthogonal (|cos| = ${geom.inPlaneCosine.toFixed(3)}); radial measurements use the exact 2D affine metric tensor.`
    );
  }

  const timeVolumes = computeTimeVolumes(
    maskData,
    nx,
    ny,
    nz,
    nt,
    labels,
    geom.voxelVolumeMl,
    myocardialDensity
  );
  const { global, rv, dynamics, warnings: phaseWarnings } = selectPhasesAndDynamics(timeVolumes, {
    ...input,
    dtSeconds,
  });
  warnings.push(...phaseWarnings);

  const edFrame = global.edFrame;
  const esFrame = global.esFrame;
  const edEntry = timeVolumes[edFrame];
  const esEntry = timeVolumes[esFrame];

  const topoWarning = checkLabelTopology(maskData, nx, ny, nz, edFrame, labels, geom);
  if (topoWarning) warnings.push(topoWarning);

  const levels = resolveSliceOrderAndLevels(
    edEntry.sliceLv,
    edEntry.sliceMyo,
    nz,
    input.sliceOrder ?? "auto"
  );
  warnings.push(...levels.warnings);

  const nSlice = nx * ny;
  const nVol = nSlice * nz;
  const nRays = input.nRays ?? DEFAULT_RADIAL_RAYS;

  const wallThicknessEdVolume = new Float32Array(nVol);
  const wallThicknessEsVolume = global.myoVoxelsEs > 0 ? new Float32Array(nVol) : null;

  const sliceResults = new Array(nz);
  let totalHolesFilledEd = 0;
  let totalHolesFilledEs = 0;
  let totalStrayRemovedEd = 0;
  let totalStrayRemovedEs = 0;
  const openRingEdSlices = [];
  const openRingEsSlices = [];
  const centroidFallbackSlices = [];

  const edSliceMyoMassG = new Float64Array(nz);
  const edOnlyLvSlices = [];
  const esOnlyLvSlices = [];

  for (let z = 0; z < nz; z++) {
    const edOff = edFrame * nVol + z * nSlice;
    const esOff = esFrame * nVol + z * nSlice;

    const edEndoMask = new Uint8Array(nSlice);
    const edMyoMask = new Uint8Array(nSlice);
    const esEndoMask = new Uint8Array(nSlice);
    const esMyoMask = new Uint8Array(nSlice);

    for (let p = 0; p < nSlice; p++) {
      const ve = Math.round(maskData[edOff + p]);
      if (ve === labels.lv) edEndoMask[p] = 1;
      else if (labels.myo > 0 && ve === labels.myo) edMyoMask[p] = 1;
      const vs = Math.round(maskData[esOff + p]);
      if (vs === labels.lv) esEndoMask[p] = 1;
      else if (labels.myo > 0 && vs === labels.myo) esMyoMask[p] = 1;
    }

    const edLvAreaMm2 = edEntry.sliceLv[z] * geom.pixelAreaMm2;
    const esLvAreaMm2 = esEntry.sliceLv[z] * geom.pixelAreaMm2;
    const edMyoAreaMm2 = edEntry.sliceMyo[z] * geom.pixelAreaMm2;
    const esMyoAreaMm2 = esEntry.sliceMyo[z] * geom.pixelAreaMm2;
    edSliceMyoMassG[z] = edEntry.sliceMyo[z] * geom.voxelVolumeMl * myocardialDensity;

    if (edEntry.sliceLv[z] > 0 && esEntry.sliceLv[z] === 0) edOnlyLvSlices.push(z);
    if (edEntry.sliceLv[z] === 0 && esEntry.sliceLv[z] > 0) esOnlyLvSlices.push(z);

    const edWall =
      edEntry.sliceLv[z] > 0 && edEntry.sliceMyo[z] > 0
        ? measureSliceWall(edEndoMask, edMyoMask, nx, ny, geom, nRays)
        : null;
    const esWall =
      esEntry.sliceLv[z] > 0 && esEntry.sliceMyo[z] > 0
        ? measureSliceWall(esEndoMask, esMyoMask, nx, ny, geom, nRays)
        : null;

    if (edWall) {
      totalHolesFilledEd += edWall.holesFilled;
      totalStrayRemovedEd += edWall.strayMyoRemoved;
      if (edWall.ringStatus === "open") openRingEdSlices.push(z);
      if (edWall.centroidFallback) centroidFallbackSlices.push(`ED:${z}`);
      paintWallThicknessSlice(wallThicknessEdVolume, z * nSlice, nx, ny, edWall, geom);
    }
    if (esWall && wallThicknessEsVolume) {
      totalHolesFilledEs += esWall.holesFilled;
      totalStrayRemovedEs += esWall.strayMyoRemoved;
      if (esWall.ringStatus === "open") openRingEsSlices.push(z);
      if (esWall.centroidFallback) centroidFallbackSlices.push(`ES:${z}`);
      paintWallThicknessSlice(wallThicknessEsVolume, z * nSlice, nx, ny, esWall, geom);
    }

    const rEndoEdMm = edLvAreaMm2 > 0 ? Math.sqrt(edLvAreaMm2 / Math.PI) : null;
    const rEndoEsMm = esLvAreaMm2 > 0 ? Math.sqrt(esLvAreaMm2 / Math.PI) : null;
    const rEpiEdMm =
      edLvAreaMm2 > 0 && edMyoAreaMm2 > 0 ? Math.sqrt((edLvAreaMm2 + edMyoAreaMm2) / Math.PI) : null;
    const rEpiEsMm =
      esLvAreaMm2 > 0 && esMyoAreaMm2 > 0 ? Math.sqrt((esLvAreaMm2 + esMyoAreaMm2) / Math.PI) : null;
    const rMidEdMm = rEndoEdMm !== null && rEpiEdMm !== null ? 0.5 * (rEndoEdMm + rEpiEdMm) : null;
    const rMidEsMm = rEndoEsMm !== null && rEpiEsMm !== null ? 0.5 * (rEndoEsMm + rEpiEsMm) : null;

    const wallThickeningPct =
      edWall && esWall && edWall.meanThicknessMm > 0
        ? (100 * (esWall.meanThicknessMm - edWall.meanThicknessMm)) / edWall.meanThicknessMm
        : null;
    const endoEquivRadiusChangePct =
      rEndoEdMm !== null && rEndoEsMm !== null && rEndoEdMm > 0
        ? (100 * (rEndoEsMm - rEndoEdMm)) / rEndoEdMm
        : null;
    const midEquivRadiusChangePct =
      rMidEdMm !== null && rMidEsMm !== null && rMidEdMm > 0
        ? (100 * (rMidEsMm - rMidEdMm)) / rMidEdMm
        : null;

    sliceResults[z] = {
      slice: z,
      level: levels.sliceLevel.get(z) ?? "Empty",
      edLvVoxels: edEntry.sliceLv[z],
      esLvVoxels: esEntry.sliceLv[z],
      edMyoVoxels: edEntry.sliceMyo[z],
      esMyoVoxels: esEntry.sliceMyo[z],
      edLvAreaMm2,
      esLvAreaMm2,
      edMyoAreaMm2,
      esMyoAreaMm2,
      edLvVolumeMl: edEntry.sliceLv[z] * geom.voxelVolumeMl,
      esLvVolumeMl: esEntry.sliceLv[z] * geom.voxelVolumeMl,
      edWallThicknessMm: edWall ? edWall.meanThicknessMm : null,
      esWallThicknessMm: esWall ? esWall.meanThicknessMm : null,
      edCoveragePct: edWall ? edWall.coveragePct : null,
      esCoveragePct: esWall ? esWall.coveragePct : null,
      edRingStatus: edWall ? edWall.ringStatus : null,
      esRingStatus: esWall ? esWall.ringStatus : null,
      wallThickeningPct,
      rEndoEdMm,
      rEndoEsMm,
      rMidEdMm,
      rMidEsMm,
      endoEquivRadiusChangePct,
      midEquivRadiusChangePct,
      edWall,
      esWall,
    };
  }

  if (edOnlyLvSlices.length > 0 || esOnlyLvSlices.length > 0) {
    warnings.push(
      `Through-plane basal/apical shift detected (ED-only LV slices: [${edOnlyLvSlices.join(", ") || "none"}], ES-only LV slices: [${esOnlyLvSlices.join(", ") || "none"}]). Whole-stack volumetry uses all slices; paired slice descriptors exclude unmatched slices and do not assume material tissue correspondence.`
    );
  }
  if (openRingEdSlices.length > 0 || openRingEsSlices.length > 0) {
    warnings.push(
      `Open myocardial ring (<75% angular coverage) on ED slices [${openRingEdSlices.join(", ") || "none"}], ES slices [${openRingEsSlices.join(", ") || "none"}]; wall thickness averages the intact myocardial arc only.`
    );
  }
  if (centroidFallbackSlices.length > 0) {
    warnings.push(
      `LV blood-pool centroid fell outside a crescentic cavity on slice(s) [${centroidFallbackSlices.join(", ")}] and snapped to the nearest interior pixel; radial chords may be oblique.`
    );
  }

  // Global wall-mechanics summaries
  const edWallSlices = sliceResults.filter((s) => s.edWallThicknessMm !== null);
  const esWallSlices = sliceResults.filter((s) => s.esWallThicknessMm !== null);
  const pairedWallSlices = sliceResults.filter(
    (s) => s.edWallThicknessMm !== null && s.esWallThicknessMm !== null
  );
  const pairedEndoSlices = sliceResults.filter((s) => s.rEndoEdMm !== null && s.rEndoEsMm !== null);
  const pairedMidSlices = sliceResults.filter((s) => s.rMidEdMm !== null && s.rMidEsMm !== null);

  const meanEdWallMmAll =
    edWallSlices.length > 0
      ? edWallSlices.reduce((a, s) => a + s.edWallThicknessMm, 0) / edWallSlices.length
      : null;
  const meanEdWallMmPaired =
    pairedWallSlices.length > 0
      ? pairedWallSlices.reduce((a, s) => a + s.edWallThicknessMm, 0) / pairedWallSlices.length
      : null;
  const meanEsWallMmPaired =
    pairedWallSlices.length > 0
      ? pairedWallSlices.reduce((a, s) => a + s.esWallThicknessMm, 0) / pairedWallSlices.length
      : null;

  const globalWallThickeningPct =
    meanEdWallMmPaired !== null && meanEsWallMmPaired !== null && meanEdWallMmPaired > 0
      ? (100 * (meanEsWallMmPaired - meanEdWallMmPaired)) / meanEdWallMmPaired
      : null;

  const globalEndoEquivRadiusChangePct =
    pairedEndoSlices.length > 0
      ? (100 *
          (pairedEndoSlices.reduce((a, s) => a + s.rEndoEsMm, 0) -
            pairedEndoSlices.reduce((a, s) => a + s.rEndoEdMm, 0))) /
        pairedEndoSlices.reduce((a, s) => a + s.rEndoEdMm, 0)
      : null;

  const globalMidEquivRadiusChangePct =
    pairedMidSlices.length > 0
      ? (100 *
          (pairedMidSlices.reduce((a, s) => a + s.rMidEsMm, 0) -
            pairedMidSlices.reduce((a, s) => a + s.rMidEdMm, 0))) /
        pairedMidSlices.reduce((a, s) => a + s.rMidEdMm, 0)
      : null;

  const regional = computeRegionalSectors(
    sliceResults,
    maskData,
    nx,
    ny,
    nz,
    edFrame,
    geom,
    levels,
    labels,
    input,
    edSliceMyoMassG
  );
  warnings.push(...regional.warnings);

  const mechanics = {
    meanEdWallThicknessMm: pairedWallSlices.length > 0 ? meanEdWallMmPaired : meanEdWallMmAll,
    meanEdWallThicknessAllSlicesMm: meanEdWallMmAll,
    meanEsWallThicknessMm: meanEsWallMmPaired,
    wallThickeningPct: globalWallThickeningPct,
    endoEquivRadiusChangePct: globalEndoEquivRadiusChangePct,
    midEquivRadiusChangePct: globalMidEquivRadiusChangePct,
    edWallSliceCount: edWallSlices.length,
    esWallSliceCount: esWallSlices.length,
    pairedWallSliceCount: pairedWallSlices.length,
    pairedEndoSliceCount: pairedEndoSlices.length,
    totalEdLvSliceCount: levels.baseToApex.length,
    edOnlyLvSlices,
    esOnlyLvSlices,
    basalDescentFlag: edOnlyLvSlices.length > 0 || esOnlyLvSlices.length > 0,
    holesFilledEd: totalHolesFilledEd,
    holesFilledEs: totalHolesFilledEs,
    strayMyoRemovedEd: totalStrayRemovedEd,
    strayMyoRemovedEs: totalStrayRemovedEs,
  };

  // Strip internal ray arrays from public slice summary objects
  const slices = sliceResults.map(({ edWall, esWall, ...rest }) => rest);

  return {
    global,
    rv,
    dynamics,
    mechanics,
    slices,
    sectors: regional.sectors,
    regionalMode: regional.mode,
    orientationSource: regional.orientationSource,
    timeVolume: timeVolumes.map(({ sliceLv, sliceMyo, sliceRv, ...f }) => f),
    wallThicknessEdVolume,
    wallThicknessEsVolume,
    warnings,
    provenance: {
      dims: [nx, ny, nz, nt],
      voxelSpacingMm: [geom.dxNorm, geom.dyNorm, geom.sliceSpacingMm],
      pixelAreaMm2: geom.pixelAreaMm2,
      voxelVolumeMm3: geom.voxelVolumeMm3,
      detSign: geom.detSign,
      isAxisAlignedAffine: geom.isAxisAligned,
      myocardialDensityGMl: myocardialDensity,
      labelConvention: labels.convention,
      labels: { lv: labels.lv, myo: labels.myo, rv: labels.rv },
      sliceOrderResolved: levels.resolvedOrder,
      sliceOrderInferred: levels.orderInferred,
      baseSlice: levels.baseSlice,
      apexSlice: levels.apexSlice,
      apicalCapSlices: levels.apicalCapSlices,
      regionalMode: regional.mode,
      orientationSource: regional.orientationSource,
      timingSource: dynamics.timingSource,
      dtSeconds: dynamics.dtSeconds,
    },
  };
}
