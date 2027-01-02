// Deterministic HistoQC digital pathology quality-control pipeline.
// Pure ESM with zero DOM dependencies so the exact same code runs in the browser
// Web Worker and in Node unit & reference-container parity tests.

import { rgbChannelStd, rgbToGray, separateStains } from "./color.js";
import {
  detectBlurryRegions,
  detectDarkArtifacts,
  detectFatlikeTissue,
  detectPenMarks,
  detectSmoothRegions,
  detectTissueBackground,
  detectTissueFolds,
  removeSpurs,
} from "./artifacts.js";
import { computeBrightnessContrast, computeRgbHistogram, maskRemovalFraction } from "./metrics.js";
import {
  countMask,
  fillSmallHoles,
  getMaskRegionsStats,
  removeSmallObjects,
} from "./mask-morphology.js";

export const DEFAULT_CONFIG = Object.freeze({
  // Tissue detection (LightDarkModule)
  tissueMethod: "threshold", // "threshold" | "otsu"
  brightThreshold: 0.9,
  brightLowerStd: 10,
  detectDark: true,
  darkThreshold: 0.15,

  // Pen markings (deterministic HSV/RGB multi-color pen detector)
  detectPen: true,
  penMinArea: 64,
  penDilateSize: 3,

  // Tissue folds (high-OD saturated H&E fold detector)
  detectFolds: true,
  foldMaxLuminance: 0.42,
  foldMinSaturation: 0.34,
  foldMinArea: 64,

  // Coverslip / air-bubble / flat smoothness removal (BubbleRegionByRegion)
  detectSmoothness: false,
  smoothThreshold: 0.01,
  smoothKernelSize: 10,
  smoothMinObjectSize: 500,

  // Fat-like tissue removal (MorphologyModule)
  removeFatlike: false,
  fatCellSize: 64,
  fatKernelSize: 10,
  fatMaxKeepSize: 1000,

  // Morphology cleanup (MorphologyModule & BasicModule)
  fillHolesMinSize: 1000,
  removeSmallMinSize: 64,
  detectBlur: true,
  blurRadius: 7,
  blurThreshold: 0.015,
  spurDiskRadius: 5,
  finalAreaThreshold: 1000,

  // Stain deconvolution (DeconvolutionModule)
  stainMatrix: "hed_from_rgb",
  limitMetricsToMask: true,
});

function checkAbort(signal) {
  if (signal?.aborted) {
    const err = new Error("Processing cancelled");
    err.name = "AbortError";
    throw err;
  }
}

function subtractMask(base, remove) {
  const out = new Uint8Array(base.length);
  for (let i = 0; i < base.length; i++) {
    out[i] = base[i] && !remove[i] ? 1 : 0;
  }
  return out;
}

/**
 * Run the full HistoQC modular QC pipeline on an 8-bit RGBA image.
 *
 * @param {Uint8Array | Uint8ClampedArray} rgba
 * @param {number} width
 * @param {number} height
 * @param {Partial<typeof DEFAULT_CONFIG>} [userConfig]
 * @param {{ slideInfo?: object, onProgress?: (fraction: number, message: string) => void, signal?: AbortSignal }} [hooks]
 */
export function runHistoQc(rgba, width, height, userConfig = {}, hooks = {}) {
  const config = { ...DEFAULT_CONFIG, ...userConfig };
  const { slideInfo = {}, onProgress, signal } = hooks;
  const count = width * height;
  const warnings = [];
  const steps = [];
  const t0 = performance.now();

  const report = (fraction, message) => {
    checkAbort(signal);
    onProgress?.(fraction, message);
  };

  report(0.05, "Converting RGB to luminance and channel dispersion");
  const gray = rgbToGray(rgba, count);
  const rgbStd = rgbChannelStd(rgba, count);

  // Start with all pixels usable, matching BaseImage["img_mask_use"] = ones(H, W)
  let maskUse = new Uint8Array(count);
  maskUse.fill(1);
  let prevCount = count;

  // 1. Tissue detection (bright background removal)
  report(0.14, "Detecting tissue foreground");
  const tissueResult = detectTissueBackground(gray, rgbStd, width, height, {
    method: config.tissueMethod,
    upperThreshold: config.brightThreshold,
    lowerStd: config.brightLowerStd,
  });
  maskUse = tissueResult.keepMask;
  const brightMask = tissueResult.removedMask;
  const afterBrightCount = countMask(maskUse);
  const brightRemovedRel = maskRemovalFraction(prevCount, afterBrightCount, count, "relative2mask");
  const initialTissueMask = Uint8Array.from(maskUse);
  steps.push({
    module: config.tissueMethod === "otsu" ? "LightDarkModule.getIntensityThresholdOtsu" : "LightDarkModule.getIntensityThresholdPercent:tissue",
    removedPixels: prevCount - afterBrightCount,
    removedFraction: brightRemovedRel,
  });
  if (afterBrightCount === 0) {
    warnings.push("After bright background removal NO tissue remains detectable.");
  }
  prevCount = afterBrightCount;

  // 2. Dark artifact detection
  let darkMask = new Uint8Array(count);
  let darkRemovedRel = 0;
  if (config.detectDark) {
    report(0.22, "Detecting dark artifacts");
    darkMask = detectDarkArtifacts(gray, maskUse, width, height, config.darkThreshold);
    maskUse = subtractMask(maskUse, darkMask);
    const currCount = countMask(maskUse);
    darkRemovedRel = maskRemovalFraction(prevCount, currCount, count, "relative2mask");
    steps.push({
      module: "LightDarkModule.getIntensityThresholdPercent:darktissue",
      removedPixels: prevCount - currCount,
      removedFraction: darkRemovedRel,
    });
    if (currCount === 0 && prevCount > 0) {
      warnings.push("After dark artifact removal NO tissue remains detectable.");
    }
    prevCount = currCount;
  }

  // 3. Pen marking detection
  let penMask = new Uint8Array(count);
  let penCountsByColor = { green: 0, blue: 0, red: 0, pink: 0 };
  let penRemovedRel = 0;
  if (config.detectPen) {
    report(0.30, "Detecting pen markings");
    const pen = detectPenMarks(rgba, maskUse, width, height, {
      minArea: config.penMinArea,
      dilateSize: config.penDilateSize,
    });
    penMask = pen.mask;
    penCountsByColor = pen.countsByColor;
    maskUse = subtractMask(maskUse, penMask);
    const currCount = countMask(maskUse);
    penRemovedRel = maskRemovalFraction(prevCount, currCount, count, "relative2mask");
    steps.push({
      module: "PenMarkingDetection",
      removedPixels: prevCount - currCount,
      removedFraction: penRemovedRel,
    });
    if (currCount === 0 && prevCount > 0) {
      warnings.push("After pen marking removal NO tissue remains detectable.");
    }
    prevCount = currCount;
  }

  // 4. Tissue fold detection
  let foldMask = new Uint8Array(count);
  let foldRemovedRel = 0;
  if (config.detectFolds) {
    report(0.38, "Detecting tissue folds");
    foldMask = detectTissueFolds(rgba, gray, maskUse, width, height, {
      maxLuminance: config.foldMaxLuminance,
      minSaturation: config.foldMinSaturation,
      minArea: config.foldMinArea,
    });
    maskUse = subtractMask(maskUse, foldMask);
    const currCount = countMask(maskUse);
    foldRemovedRel = maskRemovalFraction(prevCount, currCount, count, "relative2mask");
    steps.push({
      module: "TissueFoldDetection",
      removedPixels: prevCount - currCount,
      removedFraction: foldRemovedRel,
    });
    if (currCount === 0 && prevCount > 0) {
      warnings.push("After tissue fold removal NO tissue remains detectable.");
    }
    prevCount = currCount;
  }

  // 5. Smooth / coverslip / air-bubble flat region detection
  let smoothMask = new Uint8Array(count);
  let flatRemovedRel = 0;
  if (config.detectSmoothness) {
    report(0.45, "Detecting coverslip and flat regions");
    const smooth = detectSmoothRegions(gray, maskUse, width, height, {
      threshold: config.smoothThreshold,
      kernelSize: config.smoothKernelSize,
      minObjectSize: config.smoothMinObjectSize,
    });
    smoothMask = smooth.removedMask;
    maskUse = subtractMask(maskUse, smoothMask);
    const currCount = countMask(maskUse);
    flatRemovedRel = maskRemovalFraction(prevCount, currCount, count, "relative2mask");
    steps.push({
      module: "BubbleRegionByRegion.detectSmoothness",
      removedPixels: prevCount - currCount,
      removedFraction: flatRemovedRel,
    });
    if (currCount === 0 && prevCount > 0) {
      warnings.push("After smoothness detection NO tissue remains detectable.");
    }
    prevCount = currCount;
  }

  // 6. Fat-like tissue removal (optional)
  let fatlikeMask = new Uint8Array(count);
  let fatlikeStats = { num: 0, areaMin: 0, areaMax: 0, areaMean: 0 };
  let fatlikeRemovedRel = 0;
  if (config.removeFatlike) {
    report(0.50, "Removing fat-like tissue");
    fatlikeMask = detectFatlikeTissue(maskUse, width, height, {
      fatCellSize: config.fatCellSize,
      kernelSize: config.fatKernelSize,
      maxKeepSize: config.fatMaxKeepSize,
    });
    maskUse = subtractMask(maskUse, fatlikeMask);
    fatlikeStats = getMaskRegionsStats(fatlikeMask, width, height);
    const currCount = countMask(maskUse);
    fatlikeRemovedRel = maskRemovalFraction(prevCount, currCount, count, "relative2mask");
    steps.push({
      module: "MorphologyModule.removeFatlikeTissue",
      removedPixels: prevCount - currCount,
      removedFraction: fatlikeRemovedRel,
    });
    prevCount = currCount;
  }

  // 7. Fill small holes
  report(0.56, "Filling small tissue holes");
  let holesFilledMask = new Uint8Array(count);
  let holesFilledStats = { num: 0, areaMin: 0, areaMax: 0, areaMean: 0 };
  let holesFilledRel = 0;
  if (config.fillHolesMinSize > 1) {
    const filled = fillSmallHoles(maskUse, width, height, config.fillHolesMinSize);
    for (let i = 0; i < count; i++) {
      if (filled[i] && !maskUse[i]) holesFilledMask[i] = 1;
    }
    maskUse = filled;
    holesFilledStats = getMaskRegionsStats(holesFilledMask, width, height);
    const currCount = countMask(maskUse);
    holesFilledRel = maskRemovalFraction(prevCount, currCount, count, "relative2mask");
    steps.push({
      module: "MorphologyModule.fillSmallHoles",
      removedPixels: prevCount - currCount,
      removedFraction: holesFilledRel,
    });
    prevCount = currCount;
  }

  // 8. Remove small objects
  report(0.62, "Removing small specks");
  let smallRemovedMask = new Uint8Array(count);
  let smallRemovedStats = { num: 0, areaMin: 0, areaMax: 0, areaMean: 0 };
  let smallRemovedRel = 0;
  if (config.removeSmallMinSize > 1) {
    const cleaned = removeSmallObjects(maskUse, width, height, config.removeSmallMinSize);
    for (let i = 0; i < count; i++) {
      if (maskUse[i] && !cleaned[i]) smallRemovedMask[i] = 1;
    }
    maskUse = cleaned;
    smallRemovedStats = getMaskRegionsStats(smallRemovedMask, width, height);
    const currCount = countMask(maskUse);
    smallRemovedRel = maskRemovalFraction(prevCount, currCount, count, "relative2mask");
    steps.push({
      module: "MorphologyModule.removeSmallObjects",
      removedPixels: prevCount - currCount,
      removedFraction: smallRemovedRel,
    });
    prevCount = currCount;
  }

  // 9. Blur / out-of-focus region detection
  let blurMask = new Uint8Array(count);
  let blurStats = { num: 0, areaMin: 0, areaMax: 0, areaMean: 0 };
  let blurRemovedRel = 0;
  let laplacianVariance = 0;
  let meanAbsLaplace = 0;
  if (config.detectBlur) {
    report(0.70, "Detecting blurry / out-of-focus regions");
    const blur = detectBlurryRegions(gray, maskUse, width, height, {
      blurRadius: config.blurRadius,
      blurThreshold: config.blurThreshold,
    });
    blurMask = blur.blurMask;
    laplacianVariance = blur.lapVariance;
    meanAbsLaplace = blur.meanAbsLaplace;
    maskUse = subtractMask(maskUse, blurMask);
    blurStats = getMaskRegionsStats(blurMask, width, height);
    const currCount = countMask(maskUse);
    blurRemovedRel = maskRemovalFraction(prevCount, currCount, count, "relative2mask");
    steps.push({
      module: "BlurDetectionModule.identifyBlurryRegions",
      removedPixels: prevCount - currCount,
      removedFraction: blurRemovedRel,
    });
    if (currCount === 0 && prevCount > 0) {
      warnings.push("After BlurDetectionModule.identifyBlurryRegions NO tissue remains detectable.");
    }
    prevCount = currCount;
  }

  // 10. Spur removal (binary opening with disk)
  report(0.78, "Removing thin morphological spurs");
  let spurMask = new Uint8Array(count);
  let spurRemovedRel = 0;
  if (config.spurDiskRadius > 0) {
    const spur = removeSpurs(maskUse, width, height, config.spurDiskRadius);
    maskUse = spur.nextMask;
    spurMask = spur.spurMask;
    const currCount = countMask(maskUse);
    spurRemovedRel = maskRemovalFraction(prevCount, currCount, count, "relative2mask");
    steps.push({
      module: "BasicModule.finalProcessingSpur",
      removedPixels: prevCount - currCount,
      removedFraction: spurRemovedRel,
    });
    if (currCount === 0 && prevCount > 0) {
      warnings.push("After BasicModule.finalProcessingSpur NO tissue remains detectable.");
    }
    prevCount = currCount;
  }

  // 11. Final area threshold
  report(0.84, "Filtering small tissue fragments");
  let areaRemovedMask = new Uint8Array(count);
  let areaRemovedRel = 0;
  if (config.finalAreaThreshold > 1) {
    const filtered = removeSmallObjects(maskUse, width, height, config.finalAreaThreshold);
    for (let i = 0; i < count; i++) {
      if (maskUse[i] && !filtered[i]) areaRemovedMask[i] = 1;
    }
    maskUse = filtered;
    const currCount = countMask(maskUse);
    areaRemovedRel = maskRemovalFraction(prevCount, currCount, count, "relative2mask");
    steps.push({
      module: "BasicModule.finalProcessingArea",
      removedPixels: prevCount - currCount,
      removedFraction: areaRemovedRel,
    });
    if (currCount === 0 && prevCount > 0) {
      warnings.push("After BasicModule.finalProcessingArea NO tissue remains detectable.");
    }
    prevCount = currCount;
  }

  // Enforce hard exclusion of pen marks & folds from final usable mask (matching img_mask_force),
  // then re-apply finalAreaThreshold if forced exclusion fragmented any remaining regions.
  let forcedRemoved = 0;
  if (config.detectPen || config.detectFolds) {
    for (let i = 0; i < count; i++) {
      if (maskUse[i] && ((config.detectPen && penMask[i]) || (config.detectFolds && foldMask[i]))) {
        maskUse[i] = 0;
        forcedRemoved++;
      }
    }
    if (forcedRemoved > 0 && config.finalAreaThreshold > 1) {
      const refiltered = removeSmallObjects(maskUse, width, height, config.finalAreaThreshold);
      for (let i = 0; i < count; i++) {
        if (maskUse[i] && !refiltered[i]) areaRemovedMask[i] = 1;
      }
      maskUse = refiltered;
    }
  }
  const pixelsToUse = countMask(maskUse);
  const tissuePieces = getMaskRegionsStats(maskUse, width, height);

  // 12. Brightness, contrast, RGB/YUV metrics
  report(0.90, "Computing brightness and contrast metrics");
  const bc = computeBrightnessContrast(rgba, gray, maskUse, width, height, {
    limitToMask: config.limitMetricsToMask,
  });
  if (bc.emptyMask) {
    warnings.push("No usable tissue detected for brightness/contrast metrics; values default to -100.");
  }

  // 13. Color histogram
  const histogram = computeRgbHistogram(rgba, maskUse, width, height, {
    bins: 20,
    limitToMask: config.limitMetricsToMask,
  });

  // 14. Stain deconvolution
  report(0.95, "Separating stain channels");
  const deconv = separateStains(rgba, width, height, maskUse, {
    stain: config.stainMatrix,
    useMask: config.limitMetricsToMask,
  });
  if (deconv.emptyMask) {
    warnings.push("No usable tissue detected for stain deconvolution; values default to -100.");
  }

  const penPixels = countMask(penMask);
  const blurPixels = countMask(blurMask);
  const darkPixels = countMask(darkMask);
  const foldPixels = countMask(foldMask);
  const smoothPixels = countMask(smoothMask);
  const fatlikePixels = countMask(fatlikeMask);
  const brightPixels = countMask(brightMask);

  // Count pixels actually excluded in the final usable mask (not refilled by hole-filling)
  const countExcluded = (artifactMask) => {
    let n = 0;
    for (let i = 0; i < count; i++) {
      if (artifactMask[i] && !maskUse[i]) n++;
    }
    return n;
  };
  const darkExcludedPixels = countExcluded(darkMask);
  const smoothExcludedPixels = countExcluded(smoothMask);
  const fatlikeExcludedPixels = countExcluded(fatlikeMask);

  const usablePercent = count > 0 ? (pixelsToUse / count) * 100 : 0;
  const initialTissuePercent = count > 0 ? (afterBrightCount / count) * 100 : 0;
  const denomTissue = afterBrightCount > 0 ? afterBrightCount : count;

  const penPercentOfTissue = (penPixels / denomTissue) * 100;
  const blurPercentOfTissue = (blurPixels / denomTissue) * 100;
  const foldPercentOfTissue = (foldPixels / denomTissue) * 100;
  const darkPercentOfTissue = (darkPixels / denomTissue) * 100;
  const darkExcludedPercentOfTissue = (darkExcludedPixels / denomTissue) * 100;
  const smoothPercentOfTissue = (smoothPixels / denomTissue) * 100;
  const smoothExcludedPercentOfTissue = (smoothExcludedPixels / denomTissue) * 100;
  const fatlikePercentOfTissue = (fatlikePixels / denomTissue) * 100;
  const fatlikeExcludedPercentOfTissue = (fatlikeExcludedPixels / denomTissue) * 100;

  // Slide-level QC summary flags
  const flags = [];
  if (pixelsToUse === 0) flags.push("no_usable_tissue");
  else if (usablePercent < 5) flags.push("low_usable_tissue");
  if (blurPercentOfTissue > 15) flags.push("high_blur");
  if (penPercentOfTissue > 5) flags.push("pen_markings");
  if (foldPercentOfTissue > 10) flags.push("tissue_folds");
  if (darkExcludedPercentOfTissue > 10) flags.push("dark_artifacts");
  const qcStatus =
    pixelsToUse === 0
      ? "fail"
      : flags.length > 0
        ? "warn"
        : "pass";

  const metrics = {
    filename: slideInfo.filename ?? "slide",
    type: slideInfo.vendor ?? "raster",
    levels: slideInfo.levels ?? 1,
    width: slideInfo.baseWidth ?? width,
    height: slideInfo.baseHeight ?? height,
    base_width: slideInfo.baseWidth ?? width,
    base_height: slideInfo.baseHeight ?? height,
    work_width: width,
    work_height: height,
    image_bounding_box: `(0, 0, ${slideInfo.baseWidth ?? width}, ${slideInfo.baseHeight ?? height})`,
    comment: slideInfo.comment ?? "",
    mpp_x: slideInfo.mppX ?? "NA",
    mpp_y: slideInfo.mppY ?? "NA",
    base_mag: slideInfo.baseMag ?? "NA",
    bright: brightRemovedRel,
    dark: darkRemovedRel,
    pen_markings: penRemovedRel,
    tissue_folds: foldRemovedRel,
    flat_areas: flatRemovedRel,
    fatlike_tissue_removed_num_regions: fatlikeStats.num,
    fatlike_tissue_removed_mean_area: fatlikeStats.areaMean,
    fatlike_tissue_removed_max_area: fatlikeStats.areaMax,
    fatlike_tissue_removed_percent: fatlikeRemovedRel,
    small_tissue_filled_num_regions: holesFilledStats.num,
    small_tissue_filled_mean_area: holesFilledStats.areaMean,
    small_tissue_filled_max_area: holesFilledStats.areaMax,
    small_tissue_filled_percent: holesFilledRel,
    small_tissue_removed_num_regions: smallRemovedStats.num,
    small_tissue_removed_mean_area: smallRemovedStats.areaMean,
    small_tissue_removed_max_area: smallRemovedStats.areaMax,
    small_tissue_removed_percent: smallRemovedRel,
    blurry_removed_num_regions: blurStats.num,
    blurry_removed_mean_area: blurStats.areaMean,
    blurry_removed_max_area: blurStats.areaMax,
    blurry_removed_percent: blurRemovedRel,
    spur_pixels: spurRemovedRel,
    areaThresh: areaRemovedRel,
    tenenGrad_contrast: bc.tenenGrad_contrast,
    michelson_contrast: bc.michelson_contrast,
    rms_contrast: bc.rms_contrast,
    laplacian_variance: laplacianVariance,
    mean_abs_laplace: meanAbsLaplace,
    grayscale_brightness: bc.grayscale_brightness,
    grayscale_brightness_std: bc.grayscale_brightness_std,
    chan1_brightness: bc.chan1_brightness,
    chan1_brightness_std: bc.chan1_brightness_std,
    chan2_brightness: bc.chan2_brightness,
    chan2_brightness_std: bc.chan2_brightness_std,
    chan3_brightness: bc.chan3_brightness,
    chan3_brightness_std: bc.chan3_brightness_std,
    chan1_brightness_YUV: bc.chan1_brightness_YUV,
    chan1_brightness_std_YUV: bc.chan1_brightness_std_YUV,
    chan2_brightness_YUV: bc.chan2_brightness_YUV,
    chan2_brightness_std_YUV: bc.chan2_brightness_std_YUV,
    chan3_brightness_YUV: bc.chan3_brightness_YUV,
    chan3_brightness_std_YUV: bc.chan3_brightness_std_YUV,
    deconv_c0_mean: deconv.stats[0].mean,
    deconv_c0_std: deconv.stats[0].std,
    deconv_c1_mean: deconv.stats[1].mean,
    deconv_c1_std: deconv.stats[1].std,
    deconv_c2_mean: deconv.stats[2].mean,
    deconv_c2_std: deconv.stats[2].std,
    pieces_of_tissue: tissuePieces.num,
    pixels_to_use: pixelsToUse,
    usable_tissue_percent: usablePercent,
    initial_tissue_percent: initialTissuePercent,
    pen_percent_of_tissue: penPercentOfTissue,
    blur_percent_of_tissue: blurPercentOfTissue,
    fold_percent_of_tissue: foldPercentOfTissue,
    dark_percent_of_tissue: darkPercentOfTissue,
    dark_excluded_percent_of_tissue: darkExcludedPercentOfTissue,
    smooth_percent_of_tissue: smoothPercentOfTissue,
    smooth_excluded_percent_of_tissue: smoothExcludedPercentOfTissue,
    fatlike_percent_of_tissue: fatlikePercentOfTissue,
    fatlike_excluded_percent_of_tissue: fatlikeExcludedPercentOfTissue,
    bright_background_percent: count > 0 ? (brightPixels / count) * 100 : 0,
    qc_status: qcStatus,
    warnings: warnings.join(" | "),
  };

  report(1, "Quality control complete");

  return {
    width,
    height,
    config,
    slideInfo,
    qcStatus,
    flags,
    warnings,
    steps,
    elapsedMs: Math.round(performance.now() - t0),
    metrics,
    histogram,
    penCountsByColor,
    stainChannels: deconv.channels,
    deconvMaps: deconv.maps,
    masks: {
      usable: maskUse,
      initialTissue: initialTissueMask,
      bright: brightMask,
      dark: darkMask,
      pen: penMask,
      blur: blurMask,
      fold: foldMask,
      smooth: smoothMask,
      fatlike: fatlikeMask,
      spur: spurMask,
      smallRemoved: smallRemovedMask,
      holesFilled: holesFilledMask,
      areaRemoved: areaRemovedMask,
    },
  };
}
