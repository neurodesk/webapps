import { zipSync } from "fflate";
import { formatBundleStatsTsv, writeNiftiGz } from "@neurodesk/tractseg";

/**
 * Package worker results into downloadable File objects and WebMCP artifacts.
 * Prefers pre-serialized gzipped buffers generated off the main thread in the worker,
 * with a synchronous fallback when called directly in unit tests.
 */
export function buildOutputs(result, subjectPrefix = "subject") {
  const {
    task,
    names,
    dims,
    affine,
    xyztUnits = 2,
    binary4d,
    probs4d,
    combinedLabels,
    bundleStats,
    computedPeaks,
    detectedCount,
    totalSegmentedVoxels,
    backendUsed,
    elapsedSeconds,
    csdMeta,
    inputMode = csdMeta ? "dwi" : "peaks",
    accumulatorMode = "uint16-scale-60000",
    parameters = null,
    modelMeta = null,
    maskMeta = null,
    headerBytes = null,
    serialized = null,
  } = result;

  const isEndings = task === "endings_segmentation";
  const prefix = subjectPrefix || "subject";
  const entries = {};
  const artifacts = [];

  // 1. 3D combined multi-label atlas for instant NiiVue overlay & download
  const atlasName = `${prefix}_tractseg_${isEndings ? "endings" : "bundles"}_atlas.nii.gz`;
  const atlasBytes =
    serialized?.atlasBytes ??
    writeNiftiGz(combinedLabels, [dims[0], dims[1], dims[2]], affine, {
      descrip: `TractSeg ${task} combined label atlas`,
      sourceHeader: headerBytes,
      xyztUnits,
    });
  const atlasFile = new File([atlasBytes], atlasName, { type: "application/gzip" });
  entries.atlas = {
    label: isEndings ? "Endings atlas (3D)" : "Bundle atlas (3D)",
    file: atlasFile,
    kind: "overlay",
    viewable: true,
  };
  artifacts.push({
    role: "atlas",
    file: atlasFile,
    mediaType: "application/gzip",
  });

  // 2. Full 4D binary segmentation mask matching `TractSeg --single_output_file`
  const seg4dName = `${prefix}_${isEndings ? "bundle_endings" : "bundle_segmentations"}.nii.gz`;
  const seg4dBytes =
    serialized?.seg4dBytes ??
    writeNiftiGz(binary4d, dims, affine, {
      descrip: `TractSeg ${task} 4D binary masks (${names.length} classes)`,
      sourceHeader: headerBytes,
      xyztUnits,
    });
  const seg4dFile = new File([seg4dBytes], seg4dName, { type: "application/gzip" });
  entries.segmentation4d = {
    label: isEndings ? "Bundle endings (4D, 144 ch)" : "Bundle segmentations (4D, 72 ch)",
    file: seg4dFile,
    kind: "download",
    viewable: false,
  };
  artifacts.push({
    role: "segmentations",
    file: seg4dFile,
    mediaType: "application/gzip",
  });

  // 3. Optional 4D probability map
  const probsBytes =
    serialized?.probsBytes ??
    (probs4d
      ? writeNiftiGz(probs4d, dims, affine, {
          descrip: `TractSeg ${task} 4D probability map`,
          sourceHeader: headerBytes,
          xyztUnits,
        })
      : null);
  if (probsBytes) {
    const probsName = `${prefix}_${isEndings ? "endings" : "bundle"}_probabilities.nii.gz`;
    const probsFile = new File([probsBytes], probsName, { type: "application/gzip" });
    entries.probabilities4d = {
      label: "Probability map (4D)",
      file: probsFile,
      kind: "download",
      viewable: false,
    };
    artifacts.push({
      role: "probabilities",
      file: probsFile,
      mediaType: "application/gzip",
    });
  }

  // 4. Optional computed CSD peaks when input was raw DWI
  const peaksBytes =
    serialized?.peaksBytes ??
    (computedPeaks
      ? writeNiftiGz(computedPeaks, [dims[0], dims[1], dims[2], 9], affine, {
          descrip: "TractSeg approximate browser CSD FOD peaks (9 ch)",
          sourceHeader: headerBytes,
          xyztUnits,
        })
      : null);
  if (peaksBytes) {
    const peaksName = `${prefix}_csd_peaks.nii.gz`;
    const peaksFile = new File([peaksBytes], peaksName, { type: "application/gzip" });
    entries.peaks = {
      label: "Browser CSD peaks (4D, 9 ch)",
      file: peaksFile,
      kind: "download",
      viewable: false,
    };
    artifacts.push({
      role: "peaks",
      file: peaksFile,
      mediaType: "application/gzip",
    });
  }

  // 5. Volumetric summary TSV
  const tsvText = formatBundleStatsTsv(bundleStats);
  const tsvFile = new File([tsvText], `${prefix}_tractseg_volumes.tsv`, {
    type: "text/tab-separated-values",
  });
  entries.volumes = {
    label: "Tract volumes (TSV)",
    file: tsvFile,
    kind: "table",
    viewable: false,
  };
  artifacts.push({
    role: "volumes",
    file: tsvFile,
    mediaType: "text/tab-separated-values",
  });

  // 6. JSON provenance & QC report (explicit id "qc" avoids colliding with reserved automation "report")
  const summaryPayload = {
    tool: "TractSeg",
    upstreamVersion: "2.10.0",
    task,
    inputMode,
    backend: backendUsed,
    accumulatorMode,
    elapsedSeconds,
    dimensions: dims,
    parameters: parameters || null,
    model: modelMeta || null,
    mask: maskMeta || { source: inputMode === "dwi" ? "auto_b0" : "none", filename: null },
    detectedBundles: detectedCount,
    totalBundles: names.length,
    totalSegmentedVoxels,
    csd: csdMeta || null,
    bundles: bundleStats,
  };
  const qcFile = new File([`${JSON.stringify(summaryPayload, null, 2)}\n`], `${prefix}_tractseg_report.json`, {
    type: "application/json",
  });
  entries.report = {
    label: "Segmentation report (JSON)",
    file: qcFile,
    kind: "report",
    viewable: false,
  };
  artifacts.push({
    id: "qc",
    role: "report",
    file: qcFile,
    mediaType: "application/json",
  });

  // 7. Individual per-tract NIfTI ZIP archive (synchronous fallback when binary4d is provided)
  const buildIndividualZip = binary4d
    ? () => {
        const [nx, ny, nz] = dims;
        const nxyz = nx * ny * nz;
        const zipEntries = {};
        for (let c = 0; c < names.length; c++) {
          if (bundleStats[c].voxels === 0) continue;
          const mask3d = binary4d.subarray(c * nxyz, (c + 1) * nxyz);
          zipEntries[`${names[c]}.nii.gz`] = writeNiftiGz(mask3d, [nx, ny, nz], affine, {
            descrip: `TractSeg ${names[c]}`,
            sourceHeader: headerBytes,
            xyztUnits,
          });
        }
        zipEntries[`${prefix}_tractseg_volumes.tsv`] = new TextEncoder().encode(tsvText);
        const zipped = zipSync(zipEntries, { level: 0 });
        return new File([zipped], `${prefix}_tractseg_individual_tracts.zip`, { type: "application/zip" });
      }
    : null;

  return { entries, artifacts, summaryPayload, tsvText, buildIndividualZip };
}

export function formatSummaryStatus(result) {
  const unit = result.task === "endings_segmentation" ? "endings" : "tracts";
  return `${result.detectedCount}/${result.names.length} ${unit} segmented (${result.backendUsed})`;
}
