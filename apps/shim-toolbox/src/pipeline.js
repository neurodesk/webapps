// Pure DOM-free Shimming Toolbox pipeline (runs inside Web Worker and Node parity tests).
import {
  buildAutoMask,
  computeB0DualEcho,
  convertPhaseToRadians,
  detectPhaseUnits,
  voxelSpacingFromAffine,
} from "@neurodesk/b1-b0-mapping";
import {
  MAX_CUSTOM_COIL_CHANNELS,
  RAD_PER_SEC_TO_HZ,
  buildDefaultShimMask,
  extractBidsScannerMetadata,
  formatPerCoilTxtFiles,
  formatShimJson,
  formatSliceMetricsTsv,
  gridsMatch,
  resampleVolume,
  runB0Shimming,
} from "@neurodesk/shim-toolbox";
import { encodeNiftiGzBytes, readNiftiVolume, toFloat32Finite } from "./nifti-io.js";

export function parseOrdersPreset(preset) {
  if (!preset || preset === "none") return [];
  if (Array.isArray(preset)) return preset.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 3);
  return String(preset)
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 3);
}

export function parseIsocenterInput(raw) {
  if (raw == null || raw === "") return null;
  if (Array.isArray(raw)) {
    if (raw.length !== 3 || raw.some((v) => !Number.isFinite(Number(v)))) {
      throw new Error("Isocenter must be 3 finite numbers [x, y, z] in mm.");
    }
    return raw.map(Number);
  }
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/[\s,]+/).filter(Boolean).map(Number);
  if (parts.length !== 3 || parts.some((v) => !Number.isFinite(v))) {
    throw new Error("Isocenter must be three comma-separated numbers (x, y, z) in mm.");
  }
  return parts;
}

function parseJsonConstraintFile(entry, label) {
  if (!entry?.text) return null;
  let parsed;
  try {
    parsed = JSON.parse(entry.text);
  } catch {
    throw new Error(`Invalid ${label} JSON (${entry.name || "unnamed"}).`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} JSON must be an object.`);
  }
  return parsed;
}

function resolveConstraintsInputs(files, hasCustomCoil) {
  let scannerConstraints = parseJsonConstraintFile(files.scannerConstraints, "scanner constraints");
  let customCoilConstraints = parseJsonConstraintFile(files.customCoilConstraints, "custom coil constraints");

  // Backward-compatible single `files.constraints` slot for programmatic callers/tests
  if (files.constraints?.text) {
    const legacy = parseJsonConstraintFile(files.constraints, "constraints");
    if (legacy.scanner || legacy.custom) {
      if (legacy.scanner && !scannerConstraints) scannerConstraints = legacy.scanner;
      if (legacy.custom && !customCoilConstraints) customCoilConstraints = legacy.custom;
    } else {
      const minmax = legacy.coef_channel_minmax;
      const hasCoilKey = Boolean(minmax && typeof minmax === "object" && "coil" in minmax);
      const hasScannerOrderKeys = Boolean(
        minmax && typeof minmax === "object" && ["0", "1", "2", "3"].some((k) => k in minmax)
      );
      if (hasCoilKey && hasScannerOrderKeys) {
        if (!customCoilConstraints) {
          customCoilConstraints = {
            ...legacy,
            coef_channel_minmax: { coil: minmax.coil },
          };
        }
        if (!scannerConstraints) {
          const scannerMinmax = {};
          for (const k of ["0", "1", "2", "3"]) {
            if (k in minmax) scannerMinmax[k] = minmax[k];
          }
          scannerConstraints = {
            ...legacy,
            coef_channel_minmax: scannerMinmax,
          };
        }
      } else if (hasCoilKey || hasCustomCoil) {
        if (!customCoilConstraints) customCoilConstraints = legacy;
      } else if (!scannerConstraints) {
        scannerConstraints = legacy;
      }
    }
  }

  if (customCoilConstraints && !hasCustomCoil) {
    throw new Error("Custom coil constraints JSON was provided without a 4D custom coil profile NIfTI.");
  }
  return { scannerConstraints, customCoilConstraints };
}

function validateTargetSidecarCompatibility(fmapSidecar, targetSidecar, presetId) {
  if (!fmapSidecar || !targetSidecar) return;
  const fmapMeta = extractBidsScannerMetadata(fmapSidecar, presetId);
  const targetMeta = extractBidsScannerMetadata(targetSidecar, presetId);

  if (
    typeof fmapSidecar.PatientPosition === "string" &&
    typeof targetSidecar.PatientPosition === "string" &&
    fmapSidecar.PatientPosition.trim().toUpperCase() !== targetSidecar.PatientPosition.trim().toUpperCase()
  ) {
    throw new Error(
      `Field map PatientPosition (${fmapSidecar.PatientPosition}) does not match target PatientPosition (${targetSidecar.PatientPosition}).`
    );
  }
  if (fmapMeta.hasTablePosition && targetMeta.hasTablePosition) {
    const diff = fmapMeta.isocenter.map((v, i) => Math.abs(v - targetMeta.isocenter[i]));
    if (diff.some((d) => d > 0.5)) {
      throw new Error(
        `Field map isocenter [${fmapMeta.isocenter.join(", ")}] mm does not match target isocenter [${targetMeta.isocenter.join(", ")}] mm.`
      );
    }
  }
}

/**
 * Execute the full Shimming Toolbox workflow:
 *   1. Decode NIfTI-1/NIfTI-2 inputs (preserving NaN validity and full header transforms)
 *   2. Prepare B0 field map in Hz (direct Hz, rad/s conversion, unwrapped phase, or dual-echo phase unwrapping)
 *   3. Extract BIDS scanner metadata (isocenter, existing shim currents)
 *   4. Run static or dynamic B0 shimming optimization via @neurodesk/shim-toolbox
 *   5. Package NIfTI-1/NIfTI-2 outputs, per-coil TXT exports, TSV metrics, and provenance JSON
 */
export async function runShimPipeline({ files, params }, onProgress = () => {}) {
  if (!files?.fmap?.buffer) {
    throw new Error("Load a B0 field map or dual-echo phase volume before running.");
  }

  onProgress(0.1, "Reading NIfTI volumes…");
  const fmapVol = await readNiftiVolume(files.fmap.buffer, files.fmap.name);
  const targetVol = files.target?.buffer
    ? await readNiftiVolume(files.target.buffer, files.target.name)
    : null;
  const maskVol = files.mask?.buffer
    ? await readNiftiVolume(files.mask.buffer, files.mask.name)
    : null;
  const echo2Vol = files.echo2?.buffer
    ? await readNiftiVolume(files.echo2.buffer, files.echo2.name)
    : null;
  const customCoilVol = files.customCoil?.buffer
    ? await readNiftiVolume(files.customCoil.buffer, files.customCoil.name)
    : null;

  if (targetVol && targetVol.frameCount > 1) {
    throw new Error(
      `Target / magnitude volume (${targetVol.name || "target"}) must be 3D (received ${targetVol.frameCount} frames).`
    );
  }
  if (maskVol && maskVol.frameCount > 1) {
    throw new Error(
      `ROI mask volume (${maskVol.name || "mask"}) must be 3D (received ${maskVol.frameCount} frames).`
    );
  }
  if (echo2Vol && echo2Vol.frameCount > 1) {
    throw new Error(
      `Echo-2 phase volume (${echo2Vol.name || "echo2"}) must be 3D (received ${echo2Vol.frameCount} frames).`
    );
  }
  if (customCoilVol && customCoilVol.frameCount > MAX_CUSTOM_COIL_CHANNELS) {
    throw new Error(
      `Custom coil volume has ${customCoilVol.frameCount} channels, exceeding maximum ${MAX_CUSTOM_COIL_CHANNELS}.`
    );
  }

  const inputMode = params.inputMode ?? "dual_echo_phase";
  const autoMaskThreshold = Number(params.autoMaskThreshold ?? 0.1);
  if (!Number.isFinite(autoMaskThreshold) || autoMaskThreshold < 0 || autoMaskThreshold >= 1) {
    throw new Error("Auto-mask threshold must be in [0, 1).");
  }

  const warnings = [];
  let fieldmapHz;
  let preparedAutoMask = null;
  let preparedAutoMaskSource = null;
  let resolvedPhaseUnits = null;
  let usedDeltaTeMs = null;
  let usedUnwrapMethod = null;

  if (inputMode === "fieldmap_hz") {
    if (fmapVol.frameCount > 1) {
      throw new Error(
        `Pre-computed B0 field map (Hz) must be 3D (received ${fmapVol.frameCount} frames).`
      );
    }
    fieldmapHz = Float64Array.from(fmapVol.frames[0]);
  } else if (inputMode === "fieldmap_rads") {
    if (fmapVol.frameCount > 1) {
      throw new Error(
        `Pre-computed B0 field map (rad/s) must be 3D (received ${fmapVol.frameCount} frames).`
      );
    }
    const src = fmapVol.frames[0];
    fieldmapHz = new Float64Array(src.length);
    for (let i = 0; i < src.length; i += 1) {
      fieldmapHz[i] = Number.isFinite(src[i]) ? src[i] * RAD_PER_SEC_TO_HZ : Number.NaN;
    }
  } else if (inputMode === "dual_echo_phase") {
    onProgress(0.25, "Converting dual-echo phase to B0 (Hz)…");
    const deltaTeMs = Number(params.deltaTeMs);
    if (!Number.isFinite(deltaTeMs) || deltaTeMs <= 0) {
      throw new Error("Echo-time difference ΔTE (ms) must be a positive number for dual-echo phase mode.");
    }
    usedDeltaTeMs = deltaTeMs;
    const phaseUnits = params.phaseUnits ?? "auto";
    const unwrapMethod = params.unwrapMethod ?? "laplacian_congruent";
    usedUnwrapMethod = unwrapMethod;

    if (echo2Vol && fmapVol.frameCount > 1) {
      throw new Error("Primary phase volume must be 3D when a separate Echo-2 phase volume is supplied.");
    }
    if (!echo2Vol && fmapVol.frameCount > 2) {
      throw new Error(
        `Dual-echo phase input expects 1 (phase difference) or 2 (echo pair) frames, received ${fmapVol.frameCount}.`
      );
    }

    const phase1Raw = fmapVol.frames[0];
    let phase2Raw = null;
    if (echo2Vol) {
      if (!gridsMatch(fmapVol.dims, fmapVol.affine, echo2Vol.dims, echo2Vol.affine)) {
        throw new Error("Echo-2 phase volume must match the voxel grid and affine of Echo-1.");
      }
      phase2Raw = echo2Vol.frames[0];
    } else if (fmapVol.frameCount === 2) {
      phase2Raw = fmapVol.frames[1];
    }

    // Track finite phase samples so non-finite voxels are excluded from unwrapping and ROI
    const nVox = phase1Raw.length;
    const phaseFinite = new Uint8Array(nVox);
    const p1Sanitized = new Float64Array(nVox);
    const p2Sanitized = phase2Raw ? new Float64Array(nVox) : null;
    for (let i = 0; i < nVox; i += 1) {
      const ok1 = Number.isFinite(phase1Raw[i]);
      const ok2 = phase2Raw ? Number.isFinite(phase2Raw[i]) : true;
      if (ok1 && ok2) {
        phaseFinite[i] = 1;
        p1Sanitized[i] = phase1Raw[i];
        if (p2Sanitized) p2Sanitized[i] = phase2Raw[i];
      }
    }

    const phaseInputs = p2Sanitized ? [p1Sanitized, p2Sanitized] : [p1Sanitized];
    const detected = detectPhaseUnits(phaseInputs, phaseUnits);
    resolvedPhaseUnits = detected.resolvedPhaseUnits;
    if (detected.note) warnings.push(detected.note);

    const p1 = convertPhaseToRadians(p1Sanitized, detected.resolvedPhaseUnits).radians;
    const p2 = p2Sanitized ? convertPhaseToRadians(p2Sanitized, detected.resolvedPhaseUnits).radians : null;

    // Resample magnitude/target onto fieldmap grid if provided for masking & sunwrap
    let magOnFmap = null;
    if (targetVol) {
      const tFrame = targetVol.frames[0];
      const tFinite = new Float64Array(tFrame.length);
      for (let i = 0; i < tFrame.length; i += 1) tFinite[i] = Number.isFinite(tFrame[i]) ? tFrame[i] : 0;
      magOnFmap = gridsMatch(targetVol.dims, targetVol.affine, fmapVol.dims, fmapVol.affine)
        ? tFinite
        : resampleVolume(tFinite, targetVol.dims, targetVol.affine, fmapVol.dims, fmapVol.affine, {
            order: 1,
            mode: "grid-constant",
            cval: 0,
          });
    }

    // Build unwrapping mask on fieldmap grid (excluding non-finite phase samples)
    let unwrapMask;
    if (maskVol) {
      const mRes = resampleVolume(maskVol.frames[0], maskVol.dims, maskVol.affine, fmapVol.dims, fmapVol.affine, {
        order: 0,
        mode: "grid-constant",
        cval: 0,
      });
      unwrapMask = new Uint8Array(mRes.length);
      for (let i = 0; i < mRes.length; i += 1) {
        unwrapMask[i] = Number.isFinite(mRes[i]) && mRes[i] > 0 && phaseFinite[i] ? 1 : 0;
      }
    } else if (magOnFmap) {
      const auto = buildAutoMask(magOnFmap, autoMaskThreshold);
      unwrapMask = new Uint8Array(nVox);
      for (let i = 0; i < nVox; i += 1) unwrapMask[i] = auto.mask[i] && phaseFinite[i] ? 1 : 0;
      preparedAutoMask = unwrapMask;
      preparedAutoMaskSource = "auto_magnitude";
    } else {
      unwrapMask = Uint8Array.from(phaseFinite);
      preparedAutoMask = unwrapMask;
      preparedAutoMaskSource = "full_fov_finite";
      warnings.push("No magnitude or mask volume supplied for dual-echo phase conversion; using full finite FOV mask.");
    }

    if (unwrapMethod === "none") {
      // Explicit already-unwrapped phase path: convert directly without rewrapping to [-pi, pi].
      // Voxels outside unwrapMask or with non-finite phase stay NaN so target-grid resampling
      // never introduces spurious 0 Hz field observations.
      const deltaTeSec = deltaTeMs * 1e-3;
      const scale = 1 / (2 * Math.PI * deltaTeSec);
      fieldmapHz = new Float64Array(nVox);
      for (let i = 0; i < nVox; i += 1) {
        if (!phaseFinite[i] || !unwrapMask[i]) {
          fieldmapHz[i] = Number.NaN;
        } else {
          const deltaPhi = p2 ? p2[i] - p1[i] : p1[i];
          fieldmapHz[i] = deltaPhi * scale;
        }
      }
    } else {
      const spacingMm = voxelSpacingFromAffine(fmapVol.affine);
      const b0 = computeB0DualEcho(p1, p2, magOnFmap, null, unwrapMask, fmapVol.dims, spacingMm, {
        deltaTeMs,
        fieldStrengthT: 3.0,
        unwrapMethod,
        smoothingFwhmMm: 0,
      });
      if (b0.warnings?.length) warnings.push(...b0.warnings);
      fieldmapHz = new Float64Array(b0.b0Hz.length);
      for (let i = 0; i < b0.b0Hz.length; i += 1) {
        if (!phaseFinite[i] || !unwrapMask[i] || !Number.isFinite(b0.b0Hz[i])) {
          fieldmapHz[i] = Number.NaN;
        } else {
          fieldmapHz[i] = b0.b0Hz[i];
        }
      }
    }
  } else {
    throw new Error(`Unsupported input mode '${inputMode}'.`);
  }

  // Determine target grid and effective mask
  const targetDims = targetVol ? targetVol.dims : fmapVol.dims;
  const targetAffine = targetVol ? targetVol.affine : fmapVol.affine;
  let maskData = null;
  let maskDims = null;
  let maskAffine = null;
  let maskSource = "user_mask";

  if (maskVol) {
    maskData = maskVol.frames[0];
    maskDims = maskVol.dims;
    maskAffine = maskVol.affine;
  } else if (preparedAutoMask) {
    maskData = preparedAutoMask;
    maskDims = fmapVol.dims;
    maskAffine = fmapVol.affine;
    maskSource = preparedAutoMaskSource ?? "auto_magnitude";
  } else if (targetVol && gridsMatch(targetVol.dims, targetVol.affine, fmapVol.dims, fmapVol.affine)) {
    const auto = buildDefaultShimMask(fieldmapHz, targetVol.frames[0], autoMaskThreshold);
    maskData = auto.mask;
    maskDims = fmapVol.dims;
    maskAffine = fmapVol.affine;
    maskSource = auto.source;
  } else {
    const auto = buildDefaultShimMask(fieldmapHz, null, autoMaskThreshold);
    maskData = auto.mask;
    maskDims = fmapVol.dims;
    maskAffine = fmapVol.affine;
    maskSource = auto.source;
  }

  const orders = parseOrdersPreset(params.ordersPreset ?? "0,1,2");
  const includeScannerCoil = orders.length > 0;
  const hasCustomCoil = Boolean(customCoilVol && customCoilVol.frameCount > 0);
  if (!includeScannerCoil && !hasCustomCoil) {
    throw new Error("Select spherical harmonic orders or supply a 4D custom coil profile NIfTI.");
  }

  const { scannerConstraints, customCoilConstraints } = resolveConstraintsInputs(files, hasCustomCoil);

  // Extract BIDS scanner metadata (isocenter & existing scanner shim currents)
  const scannerPreset = params.scannerPreset ?? "siemens_prisma_fit";
  const bidsMeta = extractBidsScannerMetadata(files.fmap.sidecar ?? null, scannerPreset);
  validateTargetSidecarCompatibility(files.fmap.sidecar ?? null, files.target?.sidecar ?? null, scannerPreset);

  const explicitIso = parseIsocenterInput(params.isocenterMm ?? params.isocenter);
  let isocenter;
  let isocenterSource;
  if (explicitIso) {
    isocenter = explicitIso;
    isocenterSource = "explicit";
  } else if (bidsMeta.hasTablePosition) {
    isocenter = bidsMeta.isocenter;
    isocenterSource = "bids_sidecar";
  } else {
    isocenter = [0, 0, 0];
    isocenterSource = "default_origin";
    if (includeScannerCoil) {
      warnings.push("No BIDS TablePosition/PatientPosition sidecar found; scanner spherical harmonics assume isocenter [0, 0, 0] mm and zero baseline shim currents.");
    }
  }

  onProgress(0.55, "Optimizing B0 shim currents…");
  const shimResult = runB0Shimming({
    fieldmapHz,
    fmapDims: fmapVol.dims,
    fmapAffine: fmapVol.affine,
    targetDims,
    targetAffine,
    maskData,
    maskDims,
    maskAffine,
    customCoilFrames: hasCustomCoil ? customCoilVol.frames : null,
    customCoilDims: hasCustomCoil ? customCoilVol.dims : null,
    customCoilAffine: hasCustomCoil ? customCoilVol.affine : null,
    customCoilConstraints,
    options: {
      orders,
      includeScannerCoil,
      scannerPreset,
      shimMode: params.shimMode ?? "ascending",
      sliceFactor: Math.max(1, Math.trunc(Number(params.sliceFactor ?? 1))),
      optimizerMethod: params.optimizerMethod ?? "lin_lsq",
      maskDilationKernel: params.maskDilationKernel ?? "sphere",
      maskDilationSize: Math.trunc(Number(params.maskDilationSize ?? 3)),
      regFactor: Math.max(0, Number(params.regFactor ?? 0)),
      externalScannerConstraints: scannerConstraints,
      isocenter,
      coefsUsed: bidsMeta.coefsUsed,
    },
  });

  if (shimResult.warnings?.length) warnings.push(...shimResult.warnings);

  onProgress(0.85, "Packaging NIfTI volumes and shim tables…");

  // Shared symmetric B0 display range (95th percentile of |unshimmed| inside mask * 1.25, clamped >= 25 Hz)
  const displayLimitHz = Math.max(25, Math.ceil((shimResult.metrics.overall.unshimmed.p95Abs ?? 80) * 1.25));
  const b0Range = [-displayLimitHz, displayLimitHz];

  const commonNiftiMeta = {
    dims: fmapVol.dims,
    affine: fmapVol.affine,
    transforms: fmapVol.transforms,
    version: fmapVol.version,
  };

  const [shimmedMaskedBytes, shimmedFullBytes, unshimmedBytes, correctionBytes, maskBytes] = await Promise.all([
    encodeNiftiGzBytes({
      ...commonNiftiMeta,
      data: toFloat32Finite(shimResult.maps.shimmedMaskedHz),
      description: "Shimmed B0 map (masked, Hz)",
      fileName: "shimmed_b0_masked.nii.gz",
    }),
    encodeNiftiGzBytes({
      ...commonNiftiMeta,
      data: toFloat32Finite(shimResult.maps.shimmedFullHz),
      description: "Shimmed B0 map (full volume, Hz)",
      fileName: "shimmed_b0_full.nii.gz",
    }),
    encodeNiftiGzBytes({
      ...commonNiftiMeta,
      data: toFloat32Finite(shimResult.maps.unshimmedHz),
      description: "Unshimmed B0 map (Hz)",
      fileName: "unshimmed_b0.nii.gz",
    }),
    encodeNiftiGzBytes({
      ...commonNiftiMeta,
      data: toFloat32Finite(shimResult.maps.correctionMaskedHz),
      description: "Applied B0 shim correction (Hz)",
      fileName: "shim_correction_hz.nii.gz",
    }),
    encodeNiftiGzBytes({
      ...commonNiftiMeta,
      data: Uint8Array.from(shimResult.maps.maskFmap),
      description: "Evaluated B0 ROI shim mask",
      fileName: "shim_mask.nii.gz",
    }),
  ]);

  const perCoilTxt = formatPerCoilTxtFiles(shimResult);
  const tsvContent = formatSliceMetricsTsv(shimResult);
  const provenance = {
    inputMode,
    deltaTeMs: usedDeltaTeMs,
    resolvedPhaseUnits,
    unwrapMethod: usedUnwrapMethod,
    maskSource,
    autoMaskThreshold,
    fmapDims: fmapVol.dims,
    targetDims,
    gridsAligned: shimResult.gridsAligned,
    fmapNiftiVersion: fmapVol.version,
    isocenter,
    isocenterSource,
    bidsCoefsUsed: bidsMeta.coefsUsed ?? null,
    indexShimmed: shimResult.indexShimmed,
    indexNotShimmed: shimResult.indexNotShimmed,
    extendedDuringOptimization: shimResult.extendedDuringOptimization,
    warnings,
  };
  const jsonContent = formatShimJson(shimResult, provenance);

  onProgress(1, "B0 shimming complete");

  return {
    summary: {
      inputMode,
      maskSource,
      fmapDims: fmapVol.dims,
      targetDims,
      isocenter,
      isocenterSource,
      bidsCoefsUsed: bidsMeta.coefsUsed ?? null,
      settings: shimResult.settings,
      coils: shimResult.coilsSummary,
      channels: shimResult.channelInfo,
      slices: shimResult.slices,
      sliceCoefs: shimResult.sliceCoefs,
      metrics: shimResult.metrics,
      displayRangeHz: b0Range,
      warnings,
    },
    artifacts: {
      shimmed_b0_masked: {
        name: "shimmed_b0_masked.nii.gz",
        mime: "application/gzip",
        bytes: shimmedMaskedBytes,
        range: b0Range,
      },
      shimmed_b0_full: {
        name: "shimmed_b0_full.nii.gz",
        mime: "application/gzip",
        bytes: shimmedFullBytes,
        range: b0Range,
      },
      unshimmed_b0: {
        name: "unshimmed_b0.nii.gz",
        mime: "application/gzip",
        bytes: unshimmedBytes,
        range: b0Range,
      },
      shim_correction: {
        name: "shim_correction_hz.nii.gz",
        mime: "application/gzip",
        bytes: correctionBytes,
        range: b0Range,
      },
      shim_mask: {
        name: "shim_mask.nii.gz",
        mime: "application/gzip",
        bytes: maskBytes,
        range: [0, 1],
      },
      metrics_tsv: {
        name: "shim_slice_metrics.tsv",
        mime: "text/tab-separated-values",
        text: tsvContent,
      },
      coefficients_txt: {
        name: perCoilTxt[0]?.fileName ?? "coefs_coil0_scanner.txt",
        mime: "text/plain",
        text: perCoilTxt[0]?.content ?? "",
      },
      per_coil_txt: perCoilTxt.map((entry) => ({
        coilIndex: entry.coilIndex,
        coilName: entry.coilName,
        kind: entry.kind,
        name: entry.fileName,
        mime: "text/plain",
        text: entry.content,
      })),
      coefficients_json: {
        name: "shim_coefficients.json",
        mime: "application/json",
        text: jsonContent,
      },
    },
  };
}
